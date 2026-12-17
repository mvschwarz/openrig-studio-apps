"""Reserve and consume a pasted browser sign-in code exactly once.

Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
The code is a credential; only code-free receipts remain after consumption or expiry.

One private inbox beside the handoff file: signin-inbox/<attemptId>.json (directory 0700, file 0600, owned by this user).
That PATHNAME is the attempt's permanent reservation:
  - submit() creates it ONCE, complete, with the code (created by link(2) from a finished temp file, so it never exists
    half-written and can never be overwritten). Any existing reservation, including a code-free receipt or a malformed file,
    refuses a second submission. A duplicate never becomes another stdin write.
  - The controller consumes it: the code is read in memory and the same file is atomically replaced by a CODE-FREE receipt
    (state consumed). The expiry pass replaces an unclaimed one by a code-free receipt (state expired). Nothing deletes it.
  - Every replacement keeps the file's mtime at the original receivedAt, so a reader can date "code received" from lstat
    alone without opening the file, and a redaction never looks like a new submission.
Consume and sweep share one exclusive lock, so a code is claimed or expired, never both.

An attempt takes a pasted code only when the controller has written codeReturn: "inbox" on it (it will consume it).
submit() runs behind the caller's Origin allow-list and verified owner gate. consume() and sweep() are plain functions with no
scheduler of their own. Nothing here starts, polls or completes a login, or writes the handoff file.
"""
import fcntl, json, os, re, time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit, parse_qsl

HANDOFF = None   # no default: every caller names its handoff, and an unnamed one fails
SCHEMA = 'openrig.signin-code-return.v1'
ATTEMPT = re.compile(r'[A-Za-z0-9][A-Za-z0-9._:-]{0,79}')
INSTANCE = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,79}')
SESSION = re.compile(r'[a-z][a-z0-9-]*@[a-z][a-z0-9-]*(?:@[a-z0-9-]+)?')
PART = re.compile(r'[A-Za-z0-9._~-]+')
# Browser-code-return endpoints, exactly as the installed Claude CLI builds them.
AUTHORIZE = {('claude.com', '/cai/oauth/authorize'), ('platform.claude.com', '/oauth/authorize')}
AUTHORIZE_OPAQUE = {('claude.ai', '/oauth/authorize')}
OPAQUE_STATE = re.compile(r'z-([A-Za-z0-9_-]{43})')
MAX_CODE, MAX_HALF = 1024, 512
MAX_READS, LIST_WARN = 256, 20000  # per sweep: files OPENED (rotating, fair). Names are always listed in full; past LIST_WARN
                                   # the sweep says so, but never truncates (a cap on listing strands a code).
MAX_FILES = MAX_READS            # the earlier name of the per-pass bound, kept for existing callers
MAX_LIST = LIST_WARN              # the earlier name of the listing threshold; it no longer truncates anything
RECEIPT_MODE = 0o400              # code-free receipts are read-only: a sweep skips them without opening them
EXPIRE_AFTER_S = 900          # the controller's handling policy for an unclaimed code; not the provider's code expiry
# Bounded failure reasons the controller writes to the handoff's failure.reason (never raw CLI or exception text).
FAILURE_REASONS = ('code_not_picked_up', 'code_rejected', 'signed_in_as_other_account', 'login_process_ended', 'verification_unavailable', 'superseded')


class Refused(Exception):
    def __init__(self, code, msg): super().__init__(msg); self.code = code


def _ts(s):
    try: return datetime.fromisoformat(str(s).replace('Z', '+00:00')).timestamp()
    except (TypeError, ValueError): return None


def _iso(t): return datetime.fromtimestamp(t, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3] + 'Z'


def inbox_dir(handoff=HANDOFF): return Path(handoff).parent / 'signin-inbox'


def _safe_dir(d, create=False):
    """The inbox must be a real directory, owned by this user, closed to everyone else."""
    if create:
        try: os.mkdir(d, 0o700)
        except FileExistsError: pass
    st = os.lstat(d)
    import stat as S
    if not S.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise Refused(503, "The private sign-in inbox isn't safe to use; nothing was stored.")


def _reservation(d, aid):
    """The reservation for one attempt: None if absent, else its lstat (a symlink or non-regular file is unsafe, not absent)."""
    import stat as S
    try: st = os.lstat(d / f'{aid}.json')
    except FileNotFoundError: return None
    if not S.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise Refused(409, "This sign-in's private record isn't a plain private file; nothing was stored.")
    return st


def _write_new(d, aid, record):
    """Create <aid>.json complete or not at all: a finished 0600 temp file, then link(2), which fails if the name exists.
    Done under the inbox lock: a writer that dies mid-way releases the lock with its process, so any temp
    file a sweep finds while holding the lock is an orphan, never a live writer's, and the sweep removes it."""
    with _Lock(d):
        tmp = d / f'.{aid}.{os.getpid()}.{time.monotonic_ns()}.tmp'
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, 'w') as f: f.write(json.dumps(record)); f.flush(); os.fsync(f.fileno())
            try: os.link(tmp, d / f'{aid}.json')
            except FileExistsError: raise Refused(409, 'A code for this sign-in was already received.')
        finally:
            try: os.unlink(tmp)
            except FileNotFoundError: pass
        t = _ts(record['receivedAt']); os.utime(d / f'{aid}.json', (t, t))


def _replace(d, aid, record, received_at):
    """Atomically replace the same reservation (never unlink it) with a code-free receipt: read-only (0400), its mtime kept at
    the original receivedAt."""
    tmp = d / f'.{aid}.{os.getpid()}.{time.monotonic_ns()}.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as f: f.write(json.dumps(record)); f.flush(); os.fsync(f.fileno())
    os.chmod(tmp, RECEIPT_MODE); t = _ts(received_at); os.utime(tmp, (t, t)); os.replace(tmp, d / f'{aid}.json')


class _Lock:
    """One exclusive lock for consume and sweep: a code is claimed or expired, never both."""
    def __init__(self, d): self.path = d / '.lock'
    def __enter__(self):
        self.fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o600); fcntl.flock(self.fd, fcntl.LOCK_EX); return self
    def __exit__(self, *a): fcntl.flock(self.fd, fcntl.LOCK_UN); os.close(self.fd)


def _attempts(handoff):
    try: d = json.loads(Path(handoff).read_text())
    except FileNotFoundError: raise Refused(404, 'No sign-in is waiting.')
    except (OSError, ValueError): raise Refused(503, "The sign-in handoff can't be read right now; nothing was stored.")
    if not isinstance(d, dict) or d.get('schema') != 'openrig.signin-handoff.v1' or not isinstance(d.get('attempts'), list):
        raise Refused(503, 'The sign-in handoff has an unknown shape; nothing was stored.')
    return [a for a in d['attempts'] if isinstance(a, dict)]


def _url_state(url):
    """The attempt's own state: its link must be an exact browser-code-return endpoint with exactly one non-empty state."""
    try: u = urlsplit(url)
    except (TypeError, ValueError): return None
    if u.scheme != 'https' or u.username or u.password or u.port or u.fragment: return None
    if (u.hostname, u.path) in AUTHORIZE_OPAQUE:
        m = OPAQUE_STATE.fullmatch(u.query)
        return m.group(1) if m else None
    if (u.hostname, u.path) not in AUTHORIZE: return None
    states = [v for k, v in parse_qsl(u.query, keep_blank_values=True) if k == 'state']
    return states[0] if len(states) == 1 and states[0] and PART.fullmatch(states[0]) else None


def check_code(code):
    """authorizationCode#state, the line the CLI reads from stdin: exactly one '#', both halves non-empty, a safe charset."""
    if not isinstance(code, str) or not 3 <= len(code) <= MAX_CODE or code.count('#') != 1: return None
    a, s = code.split('#')
    if not (0 < len(a) <= MAX_HALF and 0 < len(s) <= MAX_HALF and PART.fullmatch(a) and PART.fullmatch(s)): return None
    return a, s


class AuthCode:
    """The submit side. The caller's verified owner gate runs before this."""
    def __init__(self, clock=time.time, handoff=HANDOFF):
        self.clock, self.handoff = clock, Path(handoff)

    def submit(self, body):
        if not isinstance(body, dict) or set(body) != {'attemptId', 'code'} or not isinstance(body['attemptId'], str) or not ATTEMPT.fullmatch(body['attemptId']):
            raise Refused(400, 'Expected exactly {attemptId, code}.')
        parts = check_code(body['code'])
        if not parts: raise Refused(400, 'That doesn\'t look like the full code. Copy the whole code Claude shows, including the part after "#".')
        aid, now = body['attemptId'], self.clock()
        attempts = _attempts(self.handoff)
        a = next((x for x in attempts if x.get('attemptId') == aid), None)
        if a is None: raise Refused(404, 'That sign-in attempt no longer exists.')
        if a.get('status') != 'waiting': raise Refused(409, 'That sign-in is already settled; nothing was stored.')
        exp = _ts(a.get('expiresAt'))
        if exp is not None and exp <= now: raise Refused(409, 'That sign-in link expired; ask for a new link. Nothing was stored.')
        inst, prov, rb = a.get('instanceId'), a.get('provider'), a.get('requestedBy')
        if not (isinstance(inst, str) and INSTANCE.fullmatch(inst) and prov == 'claude'): raise Refused(409, "This sign-in doesn't take a code here; nothing was stored.")
        same = [x for x in attempts if x.get('instanceId') == inst and x.get('provider') == prov and x.get('status') != 'superseded']
        if max(same, key=lambda x: _ts(x.get('createdAt')) or 0) is not a: raise Refused(409, 'A newer link exists for this machine; nothing was stored.')
        if a.get('userCode'): raise Refused(409, "This sign-in uses a device code, not a pasted one; nothing was stored.")
        state = _url_state(a.get('verificationUrl'))
        if state is None: raise Refused(409, "This sign-in doesn't take a code here; nothing was stored.")
        if not (isinstance(rb, str) and SESSION.fullmatch(rb)): raise Refused(409, "That attempt doesn't record who requested it; nothing was stored.")
        # The controller opts each attempt in when it will consume the inbox for it: no code is taken in before that path exists.
        if a.get('codeReturn') != 'inbox': raise Refused(409, "This sign-in isn't set up to take a pasted code yet; send it in your conversation with the agent. Nothing was stored.")
        if parts[1] != state: raise Refused(409, 'This code belongs to a different sign-in; nothing was stored.')
        d = inbox_dir(self.handoff); _safe_dir(d, create=True)
        if _reservation(d, aid) is not None: raise Refused(409, 'A code for this sign-in was already received.')
        received = _iso(now)
        _write_new(d, aid, {'schema': SCHEMA, 'state': 'received', 'attemptId': aid, 'instanceId': inst, 'provider': prov, 'requestedBy': rb, 'receivedAt': received, 'code': body['code']})
        return {'result': 'received', 'attemptId': aid, 'receivedAt': received}


# ---- The controller's side. Plain functions, no scheduler: the controller calls consume() and sweep().

def consume(attempt_id, handoff=HANDOFF, clock=time.time):
    """Claim one code: returns it IN MEMORY and atomically replaces the reservation with a code-free 'consumed' receipt.
    Call AFTER writing the handoff's verifying/verifyingAt and BEFORE the one stdin submission. A receipt (already consumed or
    expired), a missing, malformed or unsafe record raises Refused: never replay, never guess."""
    if not isinstance(attempt_id, str) or not ATTEMPT.fullmatch(attempt_id): raise Refused(400, 'bad attempt id')
    d = inbox_dir(handoff); _safe_dir(d)
    with _Lock(d):
        if _reservation(d, attempt_id) is None: raise Refused(404, 'no code was received for this attempt')
        try: r = json.loads((d / f'{attempt_id}.json').read_text())
        except (OSError, ValueError): raise Refused(409, 'the reservation is malformed; it is left as it is')
        if not isinstance(r, dict) or r.get('schema') != SCHEMA or r.get('attemptId') != attempt_id or _ts(r.get('receivedAt')) is None: raise Refused(409, 'the reservation is malformed; it is left as it is')
        if r.get('state') != 'received' or not check_code(r.get('code')): raise Refused(409, f"already {r.get('state', 'settled')}; nothing to consume")
        code = r['code']
        _replace(d, attempt_id, {**{k: r[k] for k in ('schema', 'attemptId', 'instanceId', 'provider', 'requestedBy', 'receivedAt')}, 'state': 'consumed', 'consumedAt': _iso(clock())}, r['receivedAt'])
        return code


def sweep(handoff=HANDOFF, clock=time.time, expire_after_s=EXPIRE_AFTER_S):
    """Redact every UNCLAIMED code received at least expire_after_s ago into a code-free 'expired' receipt. Returns what the controller
    must do next (mark each still-waiting attempt failed with reason code_not_picked_up) and what needs a look. Never touches
    a consumed or expired receipt, never returns a code, never deletes a reservation.
    Bounded and fair over PERMANENT reservations: every name is listed every pass (no listing
    cap: a cap strands whatever sorts past it) and every orphan temp is handled; read-only receipts are skipped from lstat
    alone; at most MAX_READS other files are OPENED per pass, starting after a persisted cursor and wrapping, so every file is
    reached within ceil(n / MAX_READS) passes however many receipts accumulate."""
    d = inbox_dir(handoff)
    if not os.path.lexists(d): return {'expired': [], 'malformed': [], 'checked': 0}
    _safe_dir(d)
    out, bad, now, opened = [], [], clock(), 0
    import stat as S
    with _Lock(d):
        names = []
        with os.scandir(d) as it:
            for e in it:
                # Under the lock no writer is mid-way, so a temp file here is an orphan from a process that died (it may hold a
                # code): removed now, reported, never turned into a reservation and never reopening one.
                if e.name.startswith('.') and e.name.endswith('.tmp'):
                    st = os.lstat(e.path)
                    if S.S_ISREG(st.st_mode) and st.st_uid == os.getuid():
                        os.unlink(e.path)
                        if len(bad) < 64: bad.append({'file': None, 'reason': 'orphan_temp_removed'})
                    elif len(bad) < 64: bad.append({'file': None, 'reason': 'unsafe_temp'})
                    continue
                if not e.name.startswith('.') and e.name.endswith('.json'): names.append(e.name)
        if len(names) > LIST_WARN and len(bad) < 64: bad.append({'file': None, 'reason': f'{len(names)} reservations (over {LIST_WARN}); all still swept'})
        names.sort()
        cur = d / '.sweep-cursor'
        try: after = cur.read_text()[:120]
        except OSError: after = ''
        start = next((i for i, n in enumerate(names) if n > after), 0)
        last = after
        for p in [d / n for n in names[start:] + names[:start]]:
            aid = p.name[:-5]
            st = os.lstat(p)
            if not ATTEMPT.fullmatch(aid) or not S.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
                if len(bad) < 64: bad.append({'file': p.name[:90], 'reason': 'unsafe'})
                continue
            if st.st_mode & 0o777 == RECEIPT_MODE: continue            # a code-free receipt: nothing to expire, nothing to open
            if opened >= MAX_READS: break
            opened += 1; last = p.name
            try: r = json.loads(p.read_text())
            except (OSError, ValueError):
                if len(bad) < 64: bad.append({'file': p.name[:90], 'reason': 'malformed'})
                continue
            if not isinstance(r, dict) or r.get('schema') != SCHEMA or r.get('attemptId') != aid or _ts(r.get('receivedAt')) is None:
                if len(bad) < 64: bad.append({'file': p.name[:90], 'reason': 'malformed'})
                continue
            if r.get('state') != 'received': continue
            if now - _ts(r['receivedAt']) < expire_after_s: continue
            _replace(d, aid, {**{k: r.get(k) for k in ('schema', 'attemptId', 'instanceId', 'provider', 'requestedBy', 'receivedAt')}, 'state': 'expired', 'expiredAt': _iso(now)}, r['receivedAt'])
            out.append({'attemptId': aid, 'instanceId': r.get('instanceId'), 'provider': r.get('provider'), 'failureReason': 'code_not_picked_up'})
        tmp = d / f'.sweep-cursor.{os.getpid()}.tmp'
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w') as f: f.write(last)
        os.replace(tmp, cur)
    return {'expired': out, 'malformed': bad, 'checked': opened}
