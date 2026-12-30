"""Provider sign-in driven from this machine's Studio; the CLI's login runs headless on this machine. Copyright 2026 OpenRig contributors. Licensed under the
Apache License, Version 2.0.

The machine's owner approves the provider's sign-in in their own browser:
  - Claude: `claude auth login` shows a link; Claude then shows a code, which the owner pastes into the Studio, and this
    controller types it ONCE into the login it owns (the code-return module, vendor/auth_code.py).
  - Codex: `codex login --device-auth` shows a link and a one-time code; the owner enters the code on OpenAI's page.
    Nothing comes back to this machine.

The reservation, binding and receipt code is vendor/auth_code.py. This file is the local controller. It keeps one handoff file (openrig.signin-handoff.v1) in SIGNIN_HOME.

The sign-in lands where the box's agents read it, or nowhere. The programs and homes are required and explicit: SIGNIN_CLAUDE and
SIGNIN_CODEX (the absolute paths of the CLIs the agents run), SIGNIN_AGENT_HOME (their HOME), SIGNIN_CODEX_HOME (their
CODEX_HOME) and SIGNIN_CLAUDE_CONFIG_DIR (their CLAUDE_CONFIG_DIR). Every status check and every login runs with exactly those,
whatever this process's own environment says. A missing or relative one refuses everything: no program is looked up on PATH and
no home is guessed, because a sign-in into a home the agents don't read is a second, unused login.
SIGNIN_CLAUDE_AGENTS_ENV says how the agents run Claude, since their account (oauthAccount) lives in a file that depends on it:
'config-dir' (unset) = with CLAUDE_CONFIG_DIR, so the CLI's file in that dir; 'default' = without it,
so <HOME>/.claude.json by the CLI's own rule, with SIGNIN_CLAUDE_CONFIG_DIR = <HOME>/.claude. Anything else refuses everything.

The controller order: reconcile the exact owned terminal, the attempt and its status -> write verifying -> consume() (the code in
memory; the reservation becomes a code-free receipt) -> recheck the attempt isn't superseded -> submit ONCE to that terminal ->
verified needs the CLI's completion plus the identity the owner asked for. A crash, timeout or unknown result is never replayed:
the attempt stays verifying and reconcile() settles it from the CLI's status alone.
Failure reasons are the contract's closed list. No code or credential is ever logged, written to the handoff or returned.

Codex's own login (`codex login --device-auth`, seen on codex-cli 0.164.0) DELETES the existing CODEX_HOME/auth.json the moment it
starts, before anything is approved. So a Codex login never runs in the agents' CODEX_HOME: it runs in the attempt's own private
scratch CODEX_HOME under SIGNIN_HOME, and only when that login itself succeeds is its auth.json put, atomically and 0600, where the
agents read it. An unapproved, expired, refused or replaced sign-in leaves the existing one exactly as it was.

Codex accounts are a workspace pool, not one login (this machine's accounts, not one person's: anyone who can open this Studio may add, re-authenticate or
choose an account, and the person who added it is recorded only as attribution). The pool is Core's own `rig auth` layout in the
agents' CODEX_HOME: each account is auth-profiles/<accountId>.json (0600) and the account the seats use is auth.json, so `rig auth
list|switch` see the same files. An account is one person in one ChatGPT workspace (codex_login, the rule Core's sign-out uses too):
<accountId> is "codex-" + the first 12 hex of sha256 of "<workspace id>:<person id>" from the token, so signing in again as the same
person in the same workspace re-authenticates it, and anyone else (a teammate in the same Team workspace included) is added beside
the others. A legacy pool file is named by the workspace alone; it is renamed to its person's id the first time it is
seen (_housekeep). A new sign-in
("add") never replaces another account; "reauth" must come back as that same account. Seats sharing one CODEX_HOME use its one
active account; choosing another ("use") syncs the active account's newest tokens back to its profile first, then puts the chosen
one in place. Agents that start afterwards use it; agents sharing that CODEX_HOME may pick it up sooner, when they next refresh
their sign-in (Core's switch has the same effect), so a choice is never promised to wait for a restart. An auth.json that is there
but isn't a pool account (an API-key login, bytes that don't parse, a file that can't be read) is never replaced by an add or a
"use": present is not absent. Automatic rotation or balancing isn't this page's; people and their agents do that with Core.

Terminals: each login runs in its own tmux session on a DEDICATED socket (`tmux -L <socket>`), so this controller never sees or
types into the box's agent seats, and the agents' tmux server never sees a login.
"""
import base64, fcntl, hashlib, json, os, re, secrets, shutil, stat, subprocess, sys, time, urllib.error, urllib.request
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).with_name('vendor')))
import auth_code as FAC  # noqa: E402  (see vendor/SHA256SUMS)

SCHEMA = 'openrig.signin-handoff.v1'
PROVIDERS = ('claude', 'codex')
# The env var names that sign a provider's CLI in with a token: Claude Code reads any of the three Anthropic ones. Names that point the CLI
# at ANOTHER backend (OpenRouter, Bedrock and the like) aren't a Claude account, so the card claims nothing for them.
TOKEN_ENV = {'claude': {'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'}}   # Codex: not until it's checked that the
# seats' Codex CLI really signs in from an env OPENAI_API_KEY without a login.
ENV_NAME = re.compile(r'[A-Z][A-Z0-9_]{0,63}')
TOKEN_NAMES = frozenset().union(*TOKEN_ENV.values())
REASONS = FAC.FAILURE_REASONS
LINK_WAIT_S, VERIFY_WAIT_S, LINK_TTL_S = 20.0, 30.0, 900
# How long a Claude sign-in stays open for its code. The person may first sign in to claude.ai, then approve, then copy the code back;
# ten minutes ran out on a slow approval and the code was wasted. `claude auth login` itself still waited after 45 minutes, so the
# limit here is this record's. Codex's is LINK_TTL_S: its device code ends at 15 minutes by itself, so the record ends with it.
CLAUDE_LINK_TTL_S = 1800
VERIFY_STALE_S = 600   # still verifying after this long: the login didn't finish (lost to a restart, say), so the page offers Start again
DEVICE_HOSTS = ('https://auth.openai.com/',)
USER_CODE = re.compile(r'\b[A-Z0-9]{4,8}-[A-Z0-9]{4,8}\b')
EMAIL = re.compile(r'^[^@\s]{1,64}@[^@\s]{1,190}$')
ATTEMPT_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9._:-]{0,79}')
CHANGED = 'That sign-in changed before a new one started. Nothing was started.'
ACCOUNT = re.compile(r'codex-[0-9a-f]{12}')
MODES = ('add', 'reauth')
CLAUDE_ACCOUNT = re.compile(r'claude-[0-9a-f]{12}')
CLAUDE_LOCK_STALE_S = 30
CLAUDE_LOCK_WAIT_S = 10   # how long a write waits for the CLI's config lock before giving up (nothing written)
# A crashed config write's temp copy (<config>.<pid>.<6 hex>.tmp, a whole config) is swept once its writer is gone and it's this old.
CLAUDE_TMP_STALE_S = 300
CLAUDE_TMP = re.compile(r'^\.(?:claude|config)\.json\.(\d{1,10})\.[0-9a-f]{6}\.tmp$')
PENDING = 'pending'   # an earlier Claude account change didn't finish and can't be finished now: nothing else is changed
PENDING_WORDS = ("The change of the agents' Claude account didn't finish. Your machine finishes it the next time a Claude account is "
                 "chosen, added or removed; until then no Claude account is shown as set.")


def _unfinished():
    """An unfinished Claude account change (journaled; finished by the next pool action): not "nothing happened", so it has its own
    id-shaped kind and the page says it in its own words."""
    e = FAC.Refused(409, PENDING_WORDS); e.kind = 'change_unfinished'; return e
OTHER = 'other'   # the agents' auth.json is there but names no pool account: kept as it is, never replaced from here
# ---- Ending a sign-in at the provider. A sign-out removes this machine's copies only once the login is PROVEN ended at the provider:
# its own CLI's logout revokes it (codex logout, and claude auth logout), then every distinct copy is checked dead.
# Codex is checked with Codex's own refresh request, sent ONLY to auth.openai.com (a login naming another issuer is never sent anywhere);
# Claude with its own CLI (`claude -p` from a scratch copy, no tools), since its token endpoint refuses other clients. A copy that is still
# live is revoked in turn, at most REVOKE_ROUNDS times. Anything not proven keeps every copy: "not confirmed", never "signed out".
CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token'
CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'   # Codex's own public client id (codex-rs, oauth_client_id)
CODEX_DEAD_CODES = {'refresh_token_invalidated', 'refresh_token_expired', 'refresh_token_reused', 'invalid_grant'}
CLAUDE_DEAD = 'OAuth session expired and could not be refreshed'   # the CLI's own words for a revoked or expired login (seen on 2.1.314)
CLAUDE_PROBE_WORD = 'ready'
REVOKE_ROUNDS = 2
LOGOUT_TIMEOUT_S, PROBE_TIMEOUT_S = 30, 90
END_BUDGET_S = 60   # below signin-server's 90 s controller bound, including time waiting for this controller's lock
MINTED_LOGOUT_FLOOR_S = 10   # a login a probe minted is still ended past the budget (60 + 10 stays under the 90 s bound)


def codex_token_url(environ=None):
    """Where a Codex refresh token may be sent: auth.openai.com, or a LOOPBACK test server named by SIGNIN_CODEX_TOKEN_URL, and only
    while SIGNIN_TEST_HOOKS=1 says this is a test (so a stray variable alone can't point refresh tokens at a local listener). The server
    never passes either variable to this controller."""
    e = os.environ if environ is None else environ
    v = e.get('SIGNIN_CODEX_TOKEN_URL') or ''
    return v if e.get('SIGNIN_TEST_HOOKS') == '1' and re.fullmatch(r'http://127\.0\.0\.1:\d{1,5}/oauth/token', v) else CODEX_TOKEN_URL
CLAUDE_OTHER_WORDS = ("The agents' Claude sign-in isn't one of these accounts (it was set up outside this page, for example with an API key). "
                      "It's kept as it is; nothing here replaces it.")
# When a chosen account takes effect: agents that start afterwards use it; a running one may pick it up sooner (Codex re-reads the
# shared CODEX_HOME when it refreshes its sign-in; Claude watches its credentials file). The timing depends on the CLI.
TIMING = 'Agents that start from now use that account; a running agent may switch to it sooner.'
NOT_A_SIGNIN_WORDS = ("Your agents' Codex sign-in file can't be read as a sign-in. Nothing here changes it. Ask your OpenRig operator "
                      "to check it.")
OTHER_WORDS = ("The agents' Codex sign-in isn't one of these accounts (it was set up outside this page, for example with an API key). "
               "It's kept as it is; nothing here replaces it.")


AUTH_CLAIM = 'https://api.openai.com/auth'
UNSURE = 'unsure'   # a same-workspace login whose person can't be told apart from this one: kept, and the sign-out isn't complete


def _jwt_claims(tok):
    """The payload of a JWT kept as its raw string, decoded in memory only (nothing is verified, logged or stored), or None."""
    parts = tok.split('.') if isinstance(tok, str) else []
    if len(parts) != 3: return None
    try: c = json.loads(base64.urlsafe_b64decode(parts[1] + '=' * (-len(parts[1]) % 4)))
    except (ValueError, TypeError): return None
    return c if isinstance(c, dict) else None


def codex_login(raw):
    """What Codex auth.json bytes are. ('chatgpt', workspace, person or None, e-mail or None) for a ChatGPT login; ('key',) for an
    API-key login; None for anything else (not JSON, or neither). One rule with Core's `rig auth` sign-out:
      - the workspace is tokens.account_id, which Codex calls the organization/workspace id: in a Team or Enterprise workspace two
        people share it;
      - the person is the id_token's "https://api.openai.com/auth" claim object's chatgpt_user_id, or user_id when that is missing (how
        Codex reads it), and only as a non-empty string;
      - an e-mail is a label, never an identity."""
    try: d = json.loads(raw)
    except (ValueError, UnicodeDecodeError, TypeError): return None
    if not isinstance(d, dict): return None
    t = d.get('tokens')
    acc = t.get('account_id') if isinstance(t, dict) else None
    if isinstance(acc, str) and acc:
        c = _jwt_claims(t.get('id_token')) or {}
        a = c.get(AUTH_CLAIM) if isinstance(c.get(AUTH_CLAIM), dict) else {}
        p = a.get('chatgpt_user_id') if 'chatgpt_user_id' in a and a.get('chatgpt_user_id') is not None else a.get('user_id')
        return ('chatgpt', acc, p if isinstance(p, str) and p else None, c.get('email') if isinstance(c.get('email'), str) else None)
    key = d.get('OPENAI_API_KEY')
    return ('key',) if isinstance(key, str) and key else None


def codex_id(workspace, person):
    """The pool id of a Codex login: "codex-" + 12 hex of sha256 of "<workspace>:<person>", or of the workspace alone when the login names
    no person (the legacy workspace-only id)."""
    return 'codex-' + hashlib.sha256((f'{workspace}:{person}' if person else workspace).encode()).hexdigest()[:12]


def account_of(raw):
    """The pool identity of Codex auth.json bytes: ("codex-<12 hex>", the account e-mail or None), or None when the bytes aren't a
    ChatGPT login (see codex_login)."""
    g = codex_login(raw)
    return (codex_id(g[1], g[2]), g[3]) if g and g[0] == 'chatgpt' else None
def claude_account_of(cfg_raw):
    """The pool identity of a Claude config (.claude.json bytes): ("claude-<12 hex>", the account e-mail or None), or None when it names
    no account. The CLI keeps the signed-in account there as oauthAccount (accountUuid, organizationUuid, emailAddress); the
    sign-in itself is .credentials.json beside it. Only those three fields are read; nothing is verified or logged."""
    try:
        o = json.loads(cfg_raw).get('oauthAccount') or {}
        acc, org = o.get('accountUuid'), o.get('organizationUuid')
        if not isinstance(acc, str) or not acc: return None
        label = o.get('emailAddress') if isinstance(o.get('emailAddress'), str) else None
        return 'claude-' + hashlib.sha256(f"{acc}:{org if isinstance(org, str) else ''}".encode()).hexdigest()[:12], label
    except (ValueError, AttributeError, TypeError): return None
# The environment names of the required bindings, and the variable each one sets for the CLIs.
BINDINGS = {'SIGNIN_CLAUDE': None, 'SIGNIN_CODEX': None, 'SIGNIN_AGENT_HOME': 'HOME', 'SIGNIN_CODEX_HOME': 'CODEX_HOME',
            'SIGNIN_CLAUDE_CONFIG_DIR': 'CLAUDE_CONFIG_DIR'}
ENV = '/usr/bin/env'   # runs each login with the bound homes set, whatever the tmux server's own environment holds
# Runs a login and records its exit status beside it ($0 is the record's path), then exits WITH that status, so tmux's own status is the
# login's too when the record can't be written (a full disk). See Box._exit.
LOGIN_WRAP = '"$@"; s=$?; printf %s "$s" > "$0.tmp" && mv -f "$0.tmp" "$0"; exit "$s"'


def _iso(t=None): return FAC._iso(time.time() if t is None else t)


def _pid_alive(pid):
    """Whether a process with this id is running (one we may not signal still counts as running)."""
    if pid <= 0: return True
    try: os.kill(pid, 0)
    except ProcessLookupError: return False
    except OSError: return True
    return True


def actor_of(environ):
    """Who is acting, from the provider's environment: SIGNIN_BY (a verified e-mail) and SIGNIN_OWNER ('1' the owner, '0' not). Unset
    SIGNIN_OWNER is the owner only when nobody is named either (the operator at the command line); the Studio's provider always passes
    both, so a person named without the flag is never taken for the owner."""
    flag = environ.get('SIGNIN_OWNER')
    return {'actor': environ.get('SIGNIN_BY'), 'actor_owner': flag == '1' or (flag is None and not environ.get('SIGNIN_BY'))}




def _not_set_up(msg):
    """A refusal that means this box isn't set up for sign-in: its kind is id-shaped, so a page can say it in its own words."""
    e = FAC.Refused(503, msg); e.kind = 'not_set_up'; return e


AGENTS_ENVS = ('config-dir', 'default')


def bindings(environ):
    """The required programs and homes from an environment, or a plain refusal naming the missing ones (names only)."""
    bad = [k for k in ('SIGNIN_HOME', *BINDINGS) if not os.path.isabs(environ.get(k) or '')] + \
        ([] if FAC.INSTANCE.fullmatch(environ.get('SIGNIN_MACHINE') or '') else ['SIGNIN_MACHINE'])
    # How the box's agents run Claude (the installer says; nothing here can see the agents' environment): 'config-dir' = with
    # CLAUDE_CONFIG_DIR = SIGNIN_CLAUDE_CONFIG_DIR (unset means this, as before), 'default' = without it.
    # In 'default' the CLI's config dir is <HOME>/.claude, so SIGNIN_CLAUDE_CONFIG_DIR must be exactly that.
    mode = environ.get('SIGNIN_CLAUDE_AGENTS_ENV') or 'config-dir'
    if mode not in AGENTS_ENVS: bad.append('SIGNIN_CLAUDE_AGENTS_ENV')
    elif mode == 'default' and not bad and os.path.normpath(environ['SIGNIN_CLAUDE_CONFIG_DIR']) \
            != os.path.join(os.path.normpath(environ['SIGNIN_AGENT_HOME']), '.claude'):
        bad += ['SIGNIN_CLAUDE_AGENTS_ENV', 'SIGNIN_CLAUDE_CONFIG_DIR']   # either one may be the wrong one: name both
    if bad: raise _not_set_up(f"Sign-in isn't set up on this machine: {', '.join(bad)} isn't set as it must be. Nothing was started.")
    return {**{k: environ[k] for k in BINDINGS}, 'SIGNIN_CLAUDE_AGENTS_ENV': mode}


class Box:
    def __init__(self, home, box_id, *, claude, codex, agent_home, codex_home, claude_config_dir, socket='openrig-signin',
                 requested_by='studio@box', clock=time.time, env=None, claude_agents_env='config-dir', actor=None, actor_owner=True):
        self.home, self.box, self.socket = Path(home), box_id, socket
        # Who is acting (the Studio's verified person, SIGNIN_BY, recorded as addedBy and on attempts) and whether they're this machine's
        # owner (SIGNIN_OWNER, a record only). Anyone who can open this Studio may add, use, remove, sign out and sign in again any of the pool's accounts.
        self.actor = actor.lower() if isinstance(actor, str) and EMAIL.fullmatch(actor) else None
        self.actor_owner = actor_owner is not False
        self.bins = {'claude': claude, 'codex': codex}
        self.requested_by, self.clock, self.env = requested_by, clock, env
        if not (FAC.INSTANCE.fullmatch(box_id) and FAC.SESSION.fullmatch(requested_by)): raise ValueError('bad box id or requester')
        if not all(isinstance(x, str) and os.path.isabs(x) for x in (claude, codex, agent_home, codex_home, claude_config_dir)):
            raise ValueError('the programs and homes must be absolute paths')
        # What every status check and login sees: the agents' own homes, set explicitly over anything inherited.
        self.homes = {'HOME': agent_home, 'CODEX_HOME': codex_home, 'CLAUDE_CONFIG_DIR': claude_config_dir}
        if claude_agents_env not in AGENTS_ENVS: raise ValueError('claude_agents_env must be config-dir or default')
        if claude_agents_env == 'default' and os.path.normpath(claude_config_dir) != os.path.join(os.path.normpath(agent_home), '.claude'):
            raise ValueError("with claude_agents_env 'default', claude_config_dir must be <agent_home>/.claude (the CLI's own)")
        self.claude_agents_env = claude_agents_env
        # A provider token in THIS process's environment (the Studio's) must not answer for the agents: the CLI's status and logins see only
        # the stored sign-in, and a token is reported from Core's word alone (env_tokens).
        # Only when Core speaks (SIGNIN_AGENT_ENV_TOKENS set, '' included): unset is an older Core, where everything stays as it was.
        inherited = os.environ if env is None else env
        speaks = 'SIGNIN_AGENT_ENV_TOKENS' in inherited
        self.cli_env = {**{k: v for k, v in inherited.items() if not (speaks and k in TOKEN_NAMES)}, **self.homes}
        # 'default': the agents run Claude WITHOUT CLAUDE_CONFIG_DIR, so their status is read the same way (the CLI's own <HOME>/.claude,
        # which bindings() checked is SIGNIN_CLAUDE_CONFIG_DIR, and <HOME>/.claude.json). A login's scratch still sets its own explicitly.
        if self.claude_agents_env == 'default': self.cli_env.pop('CLAUDE_CONFIG_DIR', None)
        self.handoff = self.home / 'handoff.json'
        self.home.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.codex_token_url = codex_token_url(inherited)   # auth.openai.com, or a loopback test server

    # ---- The local handoff, written atomically 0600 under one lock
    def _lock(self):
        fd = os.open(self.home / '.handoff.lock', os.O_RDWR | os.O_CREAT, 0o600); fcntl.flock(fd, fcntl.LOCK_EX); return fd

    def _read(self):
        try: d = json.loads(self.handoff.read_text())
        except FileNotFoundError: d = {'schema': SCHEMA, 'attempts': []}
        if d.get('schema') != SCHEMA or not isinstance(d.get('attempts'), list): raise RuntimeError('unknown handoff shape')
        return d

    def _write(self, d):
        d['updatedAt'] = _iso(self.clock())
        tmp = self.home / f'.handoff.{os.getpid()}.tmp'
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'w') as f: json.dump(d, f, indent=1)
        os.replace(tmp, self.handoff)

    def _update(self, aid, **fields):
        fd = self._lock()
        try:
            d = self._read(); a = next(x for x in d['attempts'] if x['attemptId'] == aid)
            a.update(fields, updatedAt=_iso(self.clock())); self._write(d); return dict(a)
        finally: os.close(fd)

    def _get(self, aid): return next((x for x in self._read()['attempts'] if x['attemptId'] == aid), None)

    def _settle(self, aid, expect, **fields):
        """Write a settled state only if the attempt is still in the state this settle read (expect), under the one lock. Two reads
        that settle the same attempt at once then agree, and a later one never writes over an earlier result (otherwise a second
        read's stale snapshot could write verifying over verified). Returns (the record now, whether this call wrote it)."""
        fd = self._lock()
        try:
            d = self._read(); x = next((y for y in d['attempts'] if y['attemptId'] == aid), None)
            if x is None or x['status'] != expect: return (dict(x) if x else None), False
            x.update(fields, updatedAt=_iso(self.clock())); self._write(d); return dict(x), True
        finally: os.close(fd)

    # ---- owned terminals: one tmux session per attempt, on this controller's own socket
    def _tmux(self, *args, check=False):
        return subprocess.run(['tmux', '-L', self.socket, *args], capture_output=True, text=True, timeout=10, check=check, env=self.env)

    def _exists(self, pane): return bool(pane) and self._tmux('has-session', '-t', f'={pane}').returncode == 0

    def _exit(self, pane, a=None):
        """The login's own result: None while it runs, its exit status once it ended, 'gone' if its terminal no longer exists or its
        status can't be known. The login's shell writes its exit status into the attempt's scratch folder as it ends, and that file is read
        first: tmux can report a pane dead with no status at all, which would read as a rejected code after a login that
        had succeeded. Without the file, tmux's own status (remain-on-exit keeps it) is the fallback, and dead with none is 'gone'."""
        f = self._exit_file(a) if a else None
        if f is not None:
            try:
                txt = f.read_text().strip()
                if txt.lstrip('-').isdigit(): return int(txt)
            except OSError: pass
        if not self._exists(pane): return 'gone'
        r = self._tmux('display-message', '-p', '-t', f'={pane}:', '#{pane_dead} #{pane_dead_status} #{pane_dead_signal}')
        if r.returncode != 0: return 'gone'
        dead, status, signal = (r.stdout.strip().split(' ') + ['', '', ''])[:3]
        if dead != '1': return None
        if status.lstrip('-').isdigit(): return int(status)
        return -1 if signal.isdigit() else 'gone'

    def _exit_file(self, a):
        aid = a.get('attemptId') if isinstance(a, dict) else None
        return self._scratch(aid, a.get('provider') or 'codex') / '.login-exit' if aid else None

    def _alive(self, pane): return self._exit(pane) is None

    def _screen(self, pane):
        r = self._tmux('capture-pane', '-p', '-J', '-S', '-200', '-t', f'={pane}:')   # '=name:' (a bare '=name' finds no pane)
        return r.stdout if r.returncode == 0 else ''

    def _end(self, pane):
        if self._exists(pane): self._tmux('kill-session', '-t', f'={pane}')

    # ---- a Codex login's own scratch CODEX_HOME (see the header): private to this controller, one per attempt
    def _scratch(self, aid, provider='codex'): return self.home / f'{provider}-login' / aid

    def _promote(self, aid):
        """Put the auth.json the attempt's own login wrote where the agents read it: a complete 0600 file, then one rename, so the
        agents' CODEX_HOME holds the old file or the new one, never a partial or missing one. Only called once that login ended
        successfully. Returns whether there was one to put."""
        src = self._scratch(aid) / 'auth.json'
        if not src.is_file(): return False
        dst = Path(self.homes['CODEX_HOME']); dst.mkdir(mode=0o700, parents=True, exist_ok=True)
        tmp = dst / f'.auth.json.{os.getpid()}.{secrets.token_hex(3)}.tmp'
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'wb') as f: f.write(src.read_bytes()); f.flush(); os.fsync(f.fileno())
        os.replace(tmp, dst / 'auth.json')
        return True

    def _place(self, a):
        """Put a successful Codex login in the pool (called under the handoff lock, only while its attempt is still open):
        - its account is saved as auth-profiles/<accountId>.json; adding never replaces another account's profile;
        - "reauth" must be the same account, else nothing is saved ({'other': label});
        - it becomes the account the seats use when there is none yet, or when it IS the account they use (a re-authentication);
          otherwise the seats keep theirs, and the new account waits in the pool to be chosen.
        Returns None when the login wrote nothing usable, else {'accountId', 'label', 'active'}."""
        try: raw = (self._scratch(a['attemptId']) / 'auth.json').read_bytes()
        except OSError: return None
        acct = account_of(raw)
        if acct is None: return None
        self._housekeep()
        # reauth must come back as the same person in the same workspace. (A legacy attempt named its account by the workspace
        # alone, which any teammate there would match: it answers 'other', and the person signs in again.)
        if a.get('mode') == 'reauth' and a.get('target') != acct[0]: return {'other': acct[1] or 'another account'}
        # A login whose id_token names no person has only its workspace for an id, which a teammate's person-less login shares. One that
        # differs from what is saved under that id can't be told apart from it (another person, or the same one signed in again): it never
        # replaces it, nor becomes the agents'. (A login with a person can't collide: its id is its person's.)
        if not codex_login(raw)[2] and self._codex_conflicts(acct[0], raw): return {'other': acct[1] or 'another account', 'ambiguous': True}
        active = self._keep_active()
        self._put(raw, self._pool() / f'{acct[0]}.json')
        m = self._meta().get(acct[0]) or {}
        self._set_meta(acct[0], label=acct[1] or m.get('label'), addedAt=m.get('addedAt') or _iso(self.clock()), addedBy=m.get('addedBy') if 'addedBy' in m else self._finisher(a))
        self._clear_signed_out(acct[0])   # signed in again on this page: no longer signed out (only here)
        self._resolve_legacy_record(raw)  # and a legacy record of its workspace is never copied onto it afterwards
        make_active = active is None or active == acct[0]
        if make_active: self._put(raw, Path(self.homes['CODEX_HOME']) / 'auth.json'); self._clear_signed_out_here('codex')
        return {'accountId': acct[0], 'label': acct[1], 'active': make_active}

    # ---- the Codex account pool (see the header): Core's rig auth layout in the agents' CODEX_HOME
    def _pool(self): return Path(self.homes['CODEX_HOME']) / 'auth-profiles'

    # ---- ending a sign-in at the provider (see CODEX_TOKEN_URL above)
    def _revoke_scratch(self):
        root = self.home / 'revoke'; root.mkdir(mode=0o700, exist_ok=True)
        d = root / secrets.token_hex(8); d.mkdir(mode=0o700); return d

    def _sweep_revoke(self):
        """The private copies under SIGNIN_HOME/revoke exist only while one action holds the lock, and each is removed in its
        finally. One that's still there was left by a controller that was killed; it may hold a whole (even freshly minted) login. Removed
        here, under the lock, before any other work, so no copy outlives a crash and a later sign-out can't say ended while it remains.
        Returns how many; a sign-out's record counts them."""
        root, n = self.home / 'revoke', 0
        try: left = list(root.iterdir()) if root.is_dir() else []
        except OSError: left = []
        for x in left:
            if x.is_dir() and not x.is_symlink(): shutil.rmtree(x, ignore_errors=True)
            else:
                try: x.unlink()
                except OSError: continue
            n += 1
        return n

    def _revoke_timeout(self, limit):
        return max(0.001, min(limit, getattr(self, '_provider_deadline', time.monotonic() + END_BUDGET_S) - time.monotonic()))

    def _codex_logout(self, raw, floor=0):
        """The CLI's own revoke (codex logout) on a private COPY of one login, never the agents' home. Its exit says nothing about the
        revoke (it prints success either way), so the caller proves it with _codex_probe. The copy is always removed."""
        d = self._revoke_scratch()
        try:
            fd = os.open(d / 'auth.json', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, 'wb') as f: f.write(raw)
            subprocess.run([self.bins['codex'], 'logout'], capture_output=True, timeout=max(floor, self._revoke_timeout(LOGOUT_TIMEOUT_S)), env={**self.cli_env, 'CODEX_HOME': str(d)}, cwd=d)
        except (OSError, subprocess.SubprocessError): pass
        finally: shutil.rmtree(d, ignore_errors=True)

    def _codex_probe(self, raw):
        """Is this Codex login still live at OpenAI? Codex's own refresh request (read from codex-rs 0.164.0's source). Returns 'dead',
        'none' (no refresh token: nothing online to end), 'unknown', or ('live', bytes): a 2xx hands back a NEW live login, held only in
        memory, which the caller revokes at once. Never logs or returns a token otherwise."""
        try: t = (json.loads(raw).get('tokens') or {})
        except (ValueError, UnicodeDecodeError, AttributeError): return 'unknown'
        rt = t.get('refresh_token')
        if not isinstance(rt, str) or not rt: return 'none'
        cid, prov = CODEX_CLIENT_ID, t.get('oauth_provenance')
        if isinstance(prov, dict):
            iss = prov.get('issuer')
            if isinstance(iss, str) and iss and iss.rstrip('/') != 'https://auth.openai.com': return 'unknown'   # never sent to another issuer
            if isinstance(prov.get('client_id'), str) and prov['client_id']: cid = prov['client_id']
        body = json.dumps({'client_id': cid, 'grant_type': 'refresh_token', 'refresh_reason': 'forced', 'refresh_token': rt}, sort_keys=True).encode()
        req = urllib.request.Request(self.codex_token_url, data=body, headers={'Content-Type': 'application/json'}, method='POST')
        try:
            with urllib.request.urlopen(req, timeout=self._revoke_timeout(20)) as r: j = json.loads(r.read(1 << 20) or b'{}')
        except urllib.error.HTTPError as e:
            code = None
            try:
                j = json.loads(e.read(65536) or b'{}'); err = j.get('error') if isinstance(j, dict) else None
                code = err.get('code') if isinstance(err, dict) else err
            except (ValueError, AttributeError, OSError): pass
            finally: e.close()
            # An unreadable 401 (or invalid_client) says nothing about this refresh token. Only the provider's token-death codes prove it.
            return 'dead' if e.code in (400, 401) and code in CODEX_DEAD_CODES else 'unknown'
        except (OSError, ValueError): return 'unknown'
        if not (isinstance(j, dict) and isinstance(j.get('refresh_token'), str) and j['refresh_token']): return 'unknown'
        try:
            d = json.loads(raw); d['tokens'].update({k: j[k] for k in ('access_token', 'refresh_token', 'id_token') if isinstance(j.get(k), str)})
            return ('live', json.dumps(d).encode())
        except (ValueError, KeyError, TypeError, AttributeError): return 'unknown'

    def _claude_files(self, d, creds, oa):
        for name, text in (('.credentials.json', creds), ('.claude.json', json.dumps({'oauthAccount': oa} if oa else {}))):
            fd = os.open(d / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, 'w') as f: f.write(text)

    def _claude_logout(self, creds, oa):
        """The CLI's own revoke (claude auth logout) on a private copy."""
        d = self._revoke_scratch()
        try:
            self._claude_files(d, creds, oa)
            subprocess.run([self.bins['claude'], 'auth', 'logout'], capture_output=True, timeout=self._revoke_timeout(LOGOUT_TIMEOUT_S), cwd=d,
                           env={**self.cli_env, 'CLAUDE_CONFIG_DIR': str(d), 'HOME': str(d)})
        except (OSError, subprocess.SubprocessError): pass
        finally: shutil.rmtree(d, ignore_errors=True)

    def _claude_probe(self, creds, oa, end_live=True):
        """Is this Claude login still live at Anthropic? The vendor's own CLI from a private copy: one fixed word, no tools, no session kept,
        a short timeout. 'dead' only on the CLI's own words for an ended login; its answer means 'live' (that copy is revoked here at once,
        in the same private dir, before it is removed); anything else (429, overloaded, network) is 'unknown'. It spends a little usage."""
        try: rt = (json.loads(creds).get('claudeAiOauth') or {}).get('refreshToken')
        except (ValueError, AttributeError, TypeError): return 'unknown'
        if not isinstance(rt, str) or not rt: return 'none'
        d = self._revoke_scratch()
        try:
            self._claude_files(d, creds, oa)
            env = {**self.cli_env, 'CLAUDE_CONFIG_DIR': str(d), 'HOME': str(d)}
            r = subprocess.run([self.bins['claude'], '-p', f'Reply with exactly the word {CLAUDE_PROBE_WORD} and nothing else.', '--tools', '',
                                '--no-session-persistence', '--disable-slash-commands', '--strict-mcp-config'], capture_output=True, text=True,
                               timeout=self._revoke_timeout(PROBE_TIMEOUT_S), cwd=d, env=env)
            out = f'{r.stdout}\n{r.stderr}'
            if CLAUDE_DEAD in out: return 'dead'
            if r.returncode == 0 and CLAUDE_PROBE_WORD in r.stdout.lower():
                if not end_live: return 'live'   # asked only whether it's live: a login this sign-out didn't end is never ended here
                subprocess.run([self.bins['claude'], 'auth', 'logout'], capture_output=True, timeout=self._revoke_timeout(LOGOUT_TIMEOUT_S), cwd=d, env=env)
                return 'live'
            return 'unknown'
        except (OSError, subprocess.SubprocessError): return 'unknown'
        finally: shutil.rmtree(d, ignore_errors=True)

    def _end_at_provider(self, provider, copies, first):
        """Revoke `first` (the agents' copy, else a saved one) with the CLI's own logout, then prove EVERY distinct login in `copies` dead
        Codex: copies are auth.json bytes, re-checked after revoking the live login a probe hands back. Claude: (credentials text,
        oauthAccount) pairs; a live probe revokes its own copy. Returns {'revoke': 'ended' | 'notConfirmed' | 'none', 'probes': n}."""
        if not hasattr(self, '_provider_deadline'): self._provider_deadline = time.monotonic() + END_BUDGET_S
        def key(c):
            try: return (json.loads(c).get('tokens') or {}).get('refresh_token') if provider == 'codex' else (json.loads(c[0]).get('claudeAiOauth') or {}).get('refreshToken')
            except (ValueError, AttributeError, TypeError, IndexError): return None
        logins = {}
        for c in copies:
            k = key(c)
            if isinstance(k, str) and k: logins.setdefault(k, c)
        if not logins: return {'revoke': 'none', 'probes': 0}
        if provider == 'codex': self._codex_logout(first if first is not None else next(iter(logins.values())))
        else: self._claude_logout(*(first if first is not None else next(iter(logins.values()))))
        probes = 0
        for c in logins.values():
            cur = c
            for rnd in range(REVOKE_ROUNDS + 1):
                if time.monotonic() >= self._provider_deadline: return {'revoke': 'notConfirmed', 'probes': probes}
                res = self._codex_probe(cur) if provider == 'codex' else self._claude_probe(*cur); probes += 1
                if res == 'dead': break
                if res in ('unknown', 'none'): return {'revoke': 'notConfirmed', 'probes': probes}
                # A live answer: Codex's probe minted a NEW login (held only in memory); it is ended at once, the last round's too with no exception for the last round, with a short floor past the budget so a minted login is never just dropped. Claude's probe revoked its copy itself.
                if provider == 'codex': cur = res[1]; self._codex_logout(cur, floor=MINTED_LOGOUT_FLOOR_S)
                if rnd == REVOKE_ROUNDS: return {'revoke': 'notConfirmed', 'probes': probes}
        return {'revoke': 'ended', 'probes': probes}

    @staticmethod
    def _proof_matches(provider, copies):
        """Match the login actually checked, not just its person. Core/CLIs write outside this lock while a probe is waiting."""
        def key(copy):
            try:
                raw = copy if provider == 'codex' else copy[0]
                j = json.loads(raw)
                rt = (j.get('tokens') or {}).get('refresh_token') if provider == 'codex' else (j.get('claudeAiOauth') or {}).get('refreshToken')
                value = 'refresh:' + rt if isinstance(rt, str) and rt else 'file:' + json.dumps(j, sort_keys=True)
                return hashlib.sha256(value.encode()).digest()
            except (ValueError, UnicodeDecodeError, AttributeError, TypeError, IndexError): return None
        known = {k for c in copies if (k := key(c)) is not None}
        return lambda copy: (k := key(copy)) is not None and k in known

    def _signout_copies(self, provider, account_id, same):
        """Current copies in the folders Sign out owns, including a login waiting to be placed. Read again after the provider wait."""
        attempts = [self._scratch(a['attemptId'], provider) for a in self._read()['attempts']
                    if a['provider'] == provider and a['status'] in ('waiting', 'verifying')]
        if provider == 'codex':
            d = Path(self.homes['CODEX_HOME']); pool = self._pool()
            paths = [d / 'auth.json', *(pool.iterdir() if pool.is_dir() else []), *d.glob('.auth.json.*.tmp'), *d.glob('auth.json.tmp-*'),
                     *(sc / 'auth.json' for sc in attempts)]
            return [raw for p in paths if (raw := self._read_login(p)) is not None and same(raw) is True]
        copies = []
        for d in [self._cdir(), *attempts]:
            cur = self._claude_signin(d)
            if isinstance(cur, tuple) and cur[0] == account_id: copies.append((cur[2], cur[3]))
        for p in (self._cpool().iterdir() if self._cpool().is_dir() else []):
            raw = self._read_login(p)
            if raw is not None and same(raw) is True:
                prof = json.loads(raw); copies.append((prof['credentials'], prof.get('oauthAccount')))
        known = self._claude_creds_same([c[0] for c in copies])
        for p in self._cdir().glob('..credentials.json.*.tmp'):
            raw = self._read_login(p)
            if raw is not None and known(raw) is True: copies.append((raw.decode(), None))
        return copies

    @staticmethod
    def _scan_pool(pool, same, pattern=None):
        """Every NAME in a pool folder whose CONTENT is this login, whatever wrote it: our pool file, Core's copies in the same home (rig
        provider switch's before-switch-<stamp>.json, rig auth save's <name>.json), and a crashed _put's .<name>.<pid>.<hex>.tmp. Regular
        files, hardlinks and links alike: unlinking a name only removes that name, so skipping one protects nothing .
        `same(bytes)` says whether the bytes are this login: True, False (another login's: kept), None (not a login that can be told:
        unchecked) or UNSURE (a login that can't be told apart from this one: kept). Every name in the folder is read, whatever its
        suffix (a copy saved as "work" or "work.bak" is a copy too). A name that can't be read, or is too big to tell, is unchecked
        whatever its suffix; one that reads as no login counts as unchecked only when it is .json or .tmp, so a readable stray file
        elsewhere in the folder never makes a sign-out incomplete.
        Returns (names, held, unchecked, unsure): held keeps each matched file open (one per file), so after the unlinks the caller can
        tell whether its bytes still exist under another name; unchecked and unsure are the NAMES (never the content) left as they were,
        which make the sign-out incomplete, never "signed out"."""
        names, held, unchecked, unsure = [], {}, [], []
        cands = (sorted(pool.glob(pattern)) if pattern else sorted(pool.iterdir())) if pool.is_dir() else []
        for q in cands:
            strict = bool(pattern) or q.name.endswith('.json') or q.name.endswith('.tmp')
            try: fd = os.open(q, os.O_RDONLY | os.O_NONBLOCK)
            except OSError: unchecked.append(q.name); continue   # a dangling link, or a name that can't be opened: maybe a copy
            try:
                st = os.fstat(fd)
                if not stat.S_ISREG(st.st_mode): os.close(fd); continue   # a FIFO, a socket, a folder: never a saved login, never waited on
                f = os.fdopen(fd, 'rb'); raw = f.read((1 << 20) + 1)
            except OSError:
                try: os.close(fd)
                except OSError: pass
                unchecked.append(q.name); continue   # can't be read: maybe a copy, whatever its name
            if len(raw) > (1 << 20): f.close(); unchecked.append(q.name); continue   # too big to tell, whatever its name
            verdict = same(raw)
            if verdict is None:   # doesn't read as a login that can be told
                f.close()
                if strict: unchecked.append(q.name)
                continue
            if verdict == UNSURE: f.close(); unsure.append(q.name); continue
            if not verdict: f.close(); continue                        # another account's: kept
            names.append(q)
            if (st.st_dev, st.st_ino) in held: f.close()
            else: held[(st.st_dev, st.st_ino)] = f
        return names, held, unchecked, unsure

    @staticmethod
    def _still_named(held_files):
        """How many of these held files still have a name somewhere (st_nlink > 0) after the unlinks; each is closed."""
        n = 0
        for f in held_files:
            try:
                if os.fstat(f.fileno()).st_nlink > 0: n += 1
            finally: f.close()
        return n

    def _unlink_all(self, names, held, same=None):
        """Unlink every name; then count the files whose bytes still exist under a name outside the pool (another hard name, a link's
        target elsewhere). Returns (removed, kept)."""
        removed = 0
        for q in names:
            if same is not None:
                # Reuse the active-file fence: a replacement after the scan is not the login we proved dead.
                if self._remove_active_if(q, lambda raw: same(raw) is True): removed += 1
                continue
            try: os.unlink(q); removed += 1
            except FileNotFoundError: pass
        kept = 0
        for f in held.values():
            try:
                if os.fstat(f.fileno()).st_nlink > 0: kept += 1
            finally: f.close()
        return removed, kept

    def _clear_signed_out(self, aid):
        m = self._meta()
        if isinstance(m.get('_signedOut'), dict) and aid in m['_signedOut']:
            m['_signedOut'].pop(aid); self._put(json.dumps(m).encode(), self.home / 'accounts.json')

    def signed_out_here(self, provider):
        """Whether the agents' sign-in is missing BECAUSE of this page's sign-out, so the page offers Use on the saved accounts (a
        login ended elsewhere, by /logout in a terminal, is never put back by Use). True only while this page's last sign-out removed the
        agents' sign-in and none has been the agents' since: Use and a sign-in here clear it, and _housekeep clears it at the next read or
        action that finds any sign-in there. (Left: a sign-in made and ended elsewhere entirely between two reads of the page.)"""
        flags = self._meta().get('_signedOutActive')
        return isinstance(flags, dict) and provider in flags and not self._agents_signin_present(provider)

    @staticmethod
    def _left(meta, aid):
        """Whether this account was signed out here: a record that isn't 'notConfirmed'. A sign-out the provider didn't confirm removed
        nothing, so the account never left: its newest tokens are still saved, and the record says only that the sign-out wasn't confirmed."""
        r = (meta.get('_signedOut') or {}).get(aid) if isinstance(meta.get('_signedOut'), dict) else None
        return r is not None and not (isinstance(r, dict) and r.get('revoke') == 'notConfirmed')

    @staticmethod
    def _came_back(meta, aid, active):
        """An account signed out here that is the agents' sign-in again WITHOUT a sign-in on this page (an agent that was still
        running renewed its login and wrote it back). Said on the page, with Sign out again."""
        rec = meta.get('_signedOut') if isinstance(meta.get('_signedOut'), dict) else {}
        r = rec.get(aid) if isinstance(rec.get(aid), dict) else None
        if r and r.get('revoke') == 'notConfirmed': return {'signOutNotConfirmed': r.get('at')}   # it never left: said on its row until a sign-out is
        return {'cameBack': True, 'signedOutAt': (rec.get(aid) or {}).get('at')} if active and aid in rec else {}

    def _codex_conflicts(self, account_id, raw):
        """Whether a saved file under this id (the pool profile, the agents' sign-in) holds a DIFFERENT login than these bytes."""
        for p in (self._pool() / f'{account_id}.json', Path(self.homes['CODEX_HOME']) / 'auth.json'):
            cur = self._read_regular(p)
            if isinstance(cur, bytes) and (account_of(cur) or (None,))[0] == account_id and cur != raw: return True
        return False

    def _resolve_legacy_record(self, raw):
        """A sign-in here of a person whose workspace has a legacy _signedOut record: that record is marked migrated for this person, so
        _housekeep never copies it onto them (they signed in again; they aren't signed out)."""
        g = codex_login(raw)
        if not (g and g[0] == 'chatgpt' and g[2]): return
        m = self._meta(); rec = m.get('_signedOut') if isinstance(m.get('_signedOut'), dict) else {}
        old, new = codex_id(g[1], None), codex_id(g[1], g[2])
        if isinstance(rec.get(old), dict) and not (rec[old].get('migrated') or {}).get(new):
            rec[old] = {**rec[old], 'migrated': {**(rec[old].get('migrated') or {}), new: True}}
            self._put(json.dumps(m).encode(), self.home / 'accounts.json')

    def _codex_ident(self, account_id):
        """The account's (workspace, person or None, its ONE anchor's bytes): the agents' sign-in when it is this account, else its pool
        profile. None when neither is (the match then falls back to the id, and a login with no person never matches on it)."""
        for p in (Path(self.homes['CODEX_HOME']) / 'auth.json', self._pool() / f'{account_id}.json'):
            try: raw = p.read_bytes() if p.is_file() else None
            except OSError: raw = None
            g = codex_login(raw) if raw is not None else None
            if g and g[0] == 'chatgpt' and codex_id(g[1], g[2]) == account_id: return g[1], g[2], {raw}
        return None

    def _codex_same(self, account_id):
        """Whether bytes are this account's login, by the one rule (codex_login; Core's sign-out uses the same):
          - True: the same workspace and the same person (a refreshed copy keeps both);
          - False: another workspace, another person in the same workspace, or an API-key login (or a backup of one);
          - UNSURE: the same workspace where either side names no person: kept, unless it is byte-identical to this account's ONE anchor
            (the agents' sign-in when it is this account, else its pool profile), which the person named; with no anchor, never True;
          - None: not a login that can be told (bytes that don't parse, or JSON that is neither a ChatGPT login nor a key)."""
        ident = self._codex_ident(account_id)
        def same(raw):
            g = codex_login(raw)
            if g is None: return None
            if g[0] != 'chatgpt': return False
            if ident is None: return (UNSURE if codex_id(g[1], None) == account_id else False) if not g[2] else codex_id(g[1], g[2]) == account_id
            ws, person, selected = ident
            if g[1] != ws: return False
            if person and g[2]: return g[2] == person
            return True if raw in selected else UNSURE
        return same

    def _housekeep(self, provider='codex'):
        """Under the handoff lock, at the start of every pool action and of the page's read:
          - A legacy pool file saved under its workspace-only id (every Codex login had one before) is renamed to its person's id, never
            over an existing file, and its accounts.json entry moves with it. A _signedOut record under the old id is copied to the
            person's id of the agents' sign-in and of each pool file in that workspace (legacy sign-out removed every copy in the workspace).
          - the "signed out here" flag goes once any sign-in is the agents' again (see signed_out_here).
          - Claude: a crashed config write's temp copy is removed (_sweep_claude_tmp)."""
        self._swept = self._sweep_revoke()
        m, changed = self._meta(), False
        if provider == 'codex':
            pool = self._pool()
            for p in (sorted(pool.glob('codex-*.json')) if pool.is_dir() else []):
                if not ACCOUNT.fullmatch(p.stem) or p.is_symlink() or not p.is_file(): continue
                try: g = codex_login(p.read_bytes())
                except OSError: continue
                if not (g and g[0] == 'chatgpt' and g[2]) or p.stem != codex_id(g[1], None): continue
                new = pool / f'{codex_id(g[1], g[2])}.json'
                try: os.link(p, new)   # the same file under its new name; never over an existing one
                except FileExistsError:
                    # Core or a newer sign-in may already have saved this person before the first page read. Keep that profile and
                    # the older bytes too, but not a second workspace-only account row whose Use would now refuse. This copy name
                    # is scanned by Sign out, so both versions go when the person signs out.
                    try:
                        if new.is_symlink() or not new.is_file() or (account_of(new.read_bytes()) or (None,))[0] != new.stem: continue
                        os.link(p, pool / f'.migrated-{p.stem}-{secrets.token_hex(6)}.json')
                    except OSError: continue
                except OSError: continue
                # Its record moves BEFORE the old name goes : a crash here leaves both names and the record on the
                # new one, which the next read finishes; never a renamed file with its attribution left behind under the old id.
                if isinstance(m.get(p.stem), dict):
                    m[new.stem] = {**m.pop(p.stem), **(m.get(new.stem) or {})}; self._put(json.dumps(m).encode(), self.home / 'accounts.json')
                os.unlink(p)
            rec = m.get('_signedOut') if isinstance(m.get('_signedOut'), dict) else {}
            for p in [Path(self.homes['CODEX_HOME']) / 'auth.json', *(sorted(pool.glob('*.json')) if pool.is_dir() else [])]:
                try: g = codex_login(p.read_bytes()) if p.is_file() else None
                except OSError: g = None
                if not (g and g[0] == 'chatgpt' and g[2]): continue
                old, new = codex_id(g[1], None), codex_id(g[1], g[2])
                if self._left(m, old) and new not in rec and not (rec[old] or {}).get('migrated', {}).get(new):
                    rec[new] = {**rec[old], 'from': old}; rec[old] = {**rec[old], 'migrated': {**(rec[old].get('migrated') or {}), new: True}}; changed = True
        if provider == 'claude': self._sweep_claude_tmp()
        flags = m.get('_signedOutActive') if isinstance(m.get('_signedOutActive'), dict) else {}
        if provider in flags and self._agents_signin_present(provider): flags.pop(provider); changed = True
        if changed: self._put(json.dumps(m).encode(), self.home / 'accounts.json')

    def _sweep_claude_tmp(self):
        """A config write (placing or clearing the agents' account) writes a whole copy of the config to <config>.<pid>.<6 hex>.tmp beside
        it and renames it in; a crash between the two leaves that copy (with the account in it) behind. Removed here: only our own name
        shape (CLAUDE_TMP), only a regular file (never a link), only once its writing process is gone and it's older than
        CLAUDE_TMP_STALE_S. Both config folders are swept (the agents' and the config dir's), whichever mode wrote it."""
        now = time.time()
        for folder in {self._agents_claude_config().parent, self._cdir()}:
            try: names = sorted(folder.iterdir()) if folder.is_dir() else []
            except OSError: continue
            for q in names:
                m = CLAUDE_TMP.fullmatch(q.name)
                if not m: continue
                try:
                    st = os.lstat(q)
                    if not stat.S_ISREG(st.st_mode) or now - st.st_mtime <= CLAUDE_TMP_STALE_S or _pid_alive(int(m.group(1))): continue
                    os.unlink(q)
                except OSError: continue

    def _agents_signin_present(self, provider):
        """Whether the agents have a sign-in file there now, of any kind (a pool account, a key, one that can't be read)."""
        if provider == 'codex': return os.path.lexists(Path(self.homes['CODEX_HOME']) / 'auth.json')
        return os.path.lexists(self._cdir() / '.credentials.json')

    def _mark_signed_out_here(self, meta, provider):
        """This page's sign-out removed the agents' sign-in (see signed_out_here)."""
        flags = meta.get('_signedOutActive') if isinstance(meta.get('_signedOutActive'), dict) else {}
        flags[provider] = _iso(self.clock()); meta['_signedOutActive'] = flags

    def _clear_signed_out_here(self, provider):
        """A sign-in on this page, or a Use, made one the agents' again: the "signed out here" flag goes."""
        m = self._meta()
        if isinstance(m.get('_signedOutActive'), dict) and provider in m['_signedOutActive']:
            m['_signedOutActive'].pop(provider); self._put(json.dumps(m).encode(), self.home / 'accounts.json')

    def _remove_active_if(self, path, same, hold=None):
        """Core's switch writes the agents' sign-in OUTSIDE this lock. So right before the unlink it is read
        again, by the same open file, and unlinked only if that path still names that same file and its bytes are still this login. A
        switch in between (to another account) is never deleted. Returns True when it removed it."""
        try: before = os.lstat(path)
        except OSError: return False
        try: f = open(path, 'rb')
        except OSError: return False
        keep = False
        try:
            raw = f.read(1 << 20)
            if not same(raw): return False
            now = os.lstat(path)   # the NAME itself (a link stays a link): unchanged since before the read, or a switch landed
            if (now.st_dev, now.st_ino, now.st_mtime_ns) != (before.st_dev, before.st_ino, before.st_mtime_ns): return False
            os.unlink(path)
            # For a link only the link goes; the file it names (or another hard name of it) may hold the same login
            # OUTSIDE the pool. The open file is held, so the caller counts it kept when its bytes still have a name after the pool scan.
            if hold is not None: hold.append(f); keep = True
            return True
        except OSError: return False
        finally:
            if not keep: f.close()

    def _end_attempts_for(self, provider, account_id, same_dir):
        """A sign-in still open for this account (a re-authentication of it, or a login whose
        scratch home already holds it) would be placed on the next read and, with nothing active, become the agents' again. Each one is
        ended, its terminal closed and its scratch home (which holds the full login) removed. Under the lock; returns how many."""
        d, n = self._read(), 0
        for a in d['attempts']:
            if a.get('provider') != provider or a.get('status') not in ('waiting', 'verifying'): continue
            sc = self._scratch(a['attemptId'], provider)
            if not (a.get('target') == account_id or same_dir(sc)): continue
            # Best effort: a tmux that doesn't answer in time never stops the sign-out half-way. The attempt is canceled and its scratch
            # (the login) removed either way, so a login still running there has nowhere to be placed from.
            try: self._end(a.get('pane'))
            except (OSError, subprocess.SubprocessError): pass
            a.update(status='canceled', updatedAt=_iso(self.clock()), verificationUrl=None, userCode=None)
            shutil.rmtree(sc, ignore_errors=True); n += 1
        if n: self._write(d)
        return n

    def _signed_out_record(self, meta, account_id, provider, complete, kept, unchecked=(), unsure=(), end=None):
        """The record a sign-out leaves (anything left is an incomplete sign-out): when, whether it was whole,
        and what couldn't be removed, with the NAMES of the files left as they were (never their content), so the page can say so and an
        operator can find them, and so the page can tell when that login comes back."""
        rec = meta.get('_signedOut') if isinstance(meta.get('_signedOut'), dict) else {}
        rec[account_id] = {'provider': provider, 'at': _iso(self.clock()), 'complete': complete, 'kept': kept, 'unchecked': len(unchecked),
                           'unsure': len(unsure), 'uncheckedNames': sorted(unchecked), 'unsureNames': sorted(unsure),
                           'revoke': (end or {}).get('revoke'), 'probes': (end or {}).get('probes', 0), 'revokeLeftovers': getattr(self, '_swept', 0)}
        meta['_signedOut'] = rec

    @staticmethod
    def _read_login(p):
        """A login file's bytes, read through a link; None when there is none or it can't be read. Codex writes auth.json IN PLACE (truncate,
        then write; read from its source), so bytes that don't parse are read once more after a short pause before they count."""
        for i in (0, 1):
            try: raw = p.read_bytes() if p.is_file() else None
            except OSError: return None
            if raw is None: return None
            try: json.loads(raw); return raw
            except (ValueError, UnicodeDecodeError):
                if i == 0: time.sleep(0.05)
        return raw

    def _active(self):
        """(accountId, label) of the account the seats use now, or None."""
        raw = self._read_login(Path(self.homes['CODEX_HOME']) / 'auth.json')
        return account_of(raw) if raw is not None else None

    def _put(self, src_bytes, dst):
        """Write bytes as a complete 0600 file and one rename: the destination holds the old bytes or the new ones."""
        dst.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        tmp = dst.parent / f'.{dst.name}.{os.getpid()}.{secrets.token_hex(3)}.tmp'
        with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as f: f.write(src_bytes); f.flush(); os.fsync(f.fileno())
        os.replace(tmp, dst)

    def _meta(self):
        try: m = json.loads((self.home / 'accounts.json').read_text())
        except (OSError, ValueError): m = {}
        return m if isinstance(m, dict) else {}

    def _set_meta(self, aid, **fields):
        m = self._meta(); m[aid] = {**(m.get(aid) or {}), **fields}
        self._put(json.dumps(m).encode(), self.home / 'accounts.json')

    def _keep_active(self):
        """Copy the active account's current bytes to its own profile (adopting a login that predates the pool, and keeping the
        newest refreshed tokens before anything else is put in place). Called under the handoff lock.
        Returns None only when there is no auth.json at all; OTHER when one is there but names no pool account (an API-key login,
        bytes that don't parse, a file that can't be read). That sign-in is never copied, moved or replaced from here."""
        cur = Path(self.homes['CODEX_HOME']) / 'auth.json'
        if not os.path.lexists(cur): return None
        try: raw = cur.read_bytes() if cur.is_file() and not cur.is_symlink() else None
        except OSError: raw = None
        acct = account_of(raw) if raw is not None else None
        if acct is None: return OTHER
        if self._left(self._meta(), acct[0]): return acct[0]   # signed out here and came back: never re-saved
        if not codex_login(raw)[2] and self._codex_conflicts(acct[0], raw):
            # No person, and different from the saved profile: maybe a teammate's (Core's switch), maybe a refresh. Never written over
            # it; kept beside it under a name that isn't an account (Sign out scans it: unsure), so a Use that follows loses nothing.
            pool = self._pool()
            if not any(self._read_regular(q) == raw for q in pool.glob(f'.unsure-{acct[0]}-*.json')): self._put(raw, pool / f'.unsure-{acct[0]}-{secrets.token_hex(4)}.json')
            return acct[0]
        self._put(raw, self._pool() / f'{acct[0]}.json')
        if acct[0] not in self._meta(): self._set_meta(acct[0], label=acct[1], addedAt=_iso(self.clock()), addedBy=None)
        return acct[0]

    def accounts(self, provider='codex'):
        """The workspace's accounts for a provider, code- and token-free: accountId, label, whether the seats use it, who added it, when."""
        if provider == 'claude': return self._claude_accounts()
        active, meta, out = self._active(), self._meta(), []
        pool = self._pool()
        ids = sorted({p.stem for p in pool.glob('codex-*.json') if ACCOUNT.fullmatch(p.stem) and p.is_file() and not p.is_symlink()} | ({active[0]} if active else set()))
        for i in ids:
            m = meta.get(i) or {}
            out.append({'accountId': i, 'label': m.get('label') or (active[1] if active and active[0] == i else None), 'active': bool(active and active[0] == i),
                        'addedAt': m.get('addedAt'), 'addedBy': m.get('addedBy'), **self._came_back(meta, i, bool(active and active[0] == i))})
        return out

    def other_active(self):
        """True when the agents' auth.json is there but isn't one of the pool's accounts (see _keep_active). Read only."""
        cur = Path(self.homes['CODEX_HOME']) / 'auth.json'
        if not os.path.lexists(cur): return False
        try: return account_of(cur.read_bytes()) is None if cur.is_file() and not cur.is_symlink() else True
        except OSError: return True

    def _may_change(self, account_id):
        """Removing, signing out or signing in again an account: anyone who can open this Studio may change any of the pool's accounts.
        They are this machine's accounts, not the adder's (accounts.json addedBy stays as a record of who added it, never a permission)."""
        return

    def _finisher(self, a):
        """Who added an account a sign-in settles: the person (or agent) whose step finished it here, so someone finishing another
        person's sign-in with their own account is recorded as its adder; with no one acting (the operator's sweep), its starter."""
        return self.actor if self.actor is not None else a.get('by')

    def _mine(self, attempt):
        """Whether this actor may see and act on a sign-in attempt: anyone who can open this Studio, whoever started it (who started it is a record)."""
        return True

    def _live(self, a):
        """An open sign-in still in progress: waiting with its link not yet expired, or verifying and not stuck."""
        if a.get('status') == 'verifying': return not self._stale(a)
        if a.get('status') != 'waiting': return False
        try: return self.clock() < datetime.fromisoformat(str(a.get('expiresAt')).replace('Z', '+00:00')).timestamp()
        except (TypeError, ValueError): return True

    def _own_open(self, a):
        """Whether a plain new start by this actor ends this open sign-in by itself: their own, or one started with no person recorded
        (the operator's, or one from before attempts recorded who started them). Someone else's live one isn't ended silently: one open
        sign-in per provider is a real limit, so the start says whose is open, and anyone may then finish it or replace it explicitly."""
        by = a.get('by')
        if isinstance(by, str) and self.actor is not None and by.lower() == self.actor: return True
        return not isinstance(by, str)

    def _may_stop(self, attempt):
        """Acting on a sign-in someone started (pasting its code, cancelling or replacing it): anyone who can open this Studio may; the account it settles
        is this machine's."""
        return

    def use(self, account_id):
        """Choose the account the seats use. The current one's newest tokens go back to its profile first; then the chosen profile
        is put in place as auth.json (complete file, one rename). See TIMING for when running seats take it."""
        if isinstance(account_id, str) and CLAUDE_ACCOUNT.fullmatch(account_id): return self._claude_use(account_id)
        if not (isinstance(account_id, str) and ACCOUNT.fullmatch(account_id)): raise FAC.Refused(400, 'Unknown account.')
        fd = self._lock()
        try:
            self._housekeep()
            src = self._pool() / f'{account_id}.json'
            if not src.is_file() or src.is_symlink(): raise FAC.Refused(404, 'That account is no longer on this machine.')
            if self._keep_active() == OTHER: raise FAC.Refused(409, OTHER_WORDS)
            raw = src.read_bytes()
            if (account_of(raw) or (None,))[0] != account_id: raise FAC.Refused(409, "That account's saved sign-in doesn't match it; sign in to it again.")
            self._put(raw, Path(self.homes['CODEX_HOME']) / 'auth.json')
            self._clear_signed_out_here('codex')
        finally: os.close(fd)
        return {'accounts': self.accounts(), 'note': TIMING}

    def _scan_all(self, folder, same, removed=0, kept=0, unchecked=(), unsure=()):
        """The pool scan after the first unlinks, as Sign out and Remove both run it: up to three fresh passes, so a copy written meanwhile
        (Core's switch, outside this lock) goes too. Unchecked and unsure are NAME sets across every pass, so a file seen twice counts once.
        Returns (removed, kept, unchecked names, unsure names)."""
        unchecked, unsure = set(unchecked), set(unsure)
        for _ in range(3):
            more, held, u, s = self._scan_pool(folder, same)
            unchecked |= set(u); unsure |= set(s)
            if not more: break
            r, k = self._unlink_all(more, held, same); removed += r; kept += k
        return removed, kept, unchecked, unsure

    def remove(self, account_id):
        """Remove an account from the workspace (an explicit choice). The account the seats use now can't be removed. Like Sign out, it
        takes every copy of that login in the pool and ends its open sign-ins, and answers what it had to leave."""
        if isinstance(account_id, str) and (CLAUDE_ACCOUNT.fullmatch(account_id) or ACCOUNT.fullmatch(account_id)): self._may_change(account_id)
        if isinstance(account_id, str) and CLAUDE_ACCOUNT.fullmatch(account_id): return self._claude_remove(account_id)
        if not (isinstance(account_id, str) and ACCOUNT.fullmatch(account_id)): raise FAC.Refused(400, 'Unknown account.')
        fd = self._lock()
        try:
            self._housekeep()
            if (self._active() or (None,))[0] == account_id: raise FAC.Refused(409, 'Choose another account for the agents before removing this one.')
            same = self._codex_same(account_id)
            ended = self._end_attempts_for('codex', account_id, self._scratch_is(same))
            removed, kept, unchecked, unsure = self._scan_all(self._pool(), same)
            m = self._meta(); m.pop(account_id, None); self._put(json.dumps(m).encode(), self.home / 'accounts.json')
        finally: os.close(fd)
        return {'accounts': self.accounts(), 'removed': {'provider': 'codex', 'accountId': account_id, 'copies': removed, 'kept': kept,
                'unchecked': len(unchecked), 'unsure': len(unsure), 'attemptsEnded': ended, 'complete': kept == 0 and not unchecked and not unsure}}

    def _scratch_is(self, same):
        """For _end_attempts_for: whether an attempt's scratch CODEX_HOME holds this login."""
        def holds(sc):
            raw = self._read_regular(sc / 'auth.json')
            return isinstance(raw, bytes) and same(raw) is True
        return holds

    def signout(self, account_id, anyway=False):
        """Sign an account out: first END it at the provider, then remove EVERY stored copy of its login.
        Ending it: _end_at_provider revokes it with the CLI's own logout and proves every distinct copy dead. Only then is anything
        removed (revoke 'ended'). Not proven (offline, a timeout, an answer that can't be read, still live after REVOKE_ROUNDS): NOTHING is
        removed, nothing is ended, and the answer says so (revoke 'notConfirmed'; the agents are still signed in). anyway=True is the page's
        second choice after that: the copies go without ending the sign-in (revoke 'removedUnconfirmed', never "signed out"). A login with
        no refresh token has nothing online to end (revoke 'none').
        Removing auth.json alone would leave full logins in the pool. Every stored copy is handled.
        Unlike Remove, it serves the account the seats use. Under the one lock, in this order:
          1. the agents' sign-in, when it IS this account (auth.json): their login stops working now;
          2. every copy of that login in auth-profiles/ (ours and Core's, links and crashed .tmp files: _scan_pool), and a crashed _put's
             .auth.json.<pid>.<hex>.tmp beside the agents' sign-in;
          3. its record in accounts.json, and a _signedOut record of what was done.
        Anything left (a copy with a name outside, a file that can't be told, the account still active) makes it INCOMPLETE, said as such.
        An auth.json that isn't a pool account (an API key) is never touched here. It can't end the sign-in at the provider, nor stop an
        agent that is already running; the page says both."""
        self._provider_deadline = time.monotonic() + END_BUDGET_S
        if isinstance(account_id, str) and (CLAUDE_ACCOUNT.fullmatch(account_id) or ACCOUNT.fullmatch(account_id)): self._may_change(account_id)
        if isinstance(account_id, str) and CLAUDE_ACCOUNT.fullmatch(account_id): return self._claude_signout(account_id, anyway)
        if not (isinstance(account_id, str) and ACCOUNT.fullmatch(account_id)): raise FAC.Refused(400, 'Unknown account.')
        fd = self._lock()
        held = {}
        try:
            self._housekeep()
            same = self._codex_same(account_id)
            active, meta = self._active(), self._meta()
            names, held, unchecked, unsure = self._scan_pool(self._pool(), same)
            was_active = bool(active and active[0] == account_id)
            if not was_active and not names and account_id not in meta: raise FAC.Refused(404, 'That account is no longer on this machine.')
            label = (meta.get(account_id) or {}).get('label') or (active[1] if was_active else None)
            if anyway: end = {'revoke': 'removedUnconfirmed', 'probes': 0}
            else:
                copies = self._signout_copies('codex', account_id, same)
                proven = self._proof_matches('codex', copies)
                end = self._end_at_provider('codex', copies, copies[0] if copies else None)
                if end['revoke'] == 'notConfirmed' or any(not proven(c) for c in self._signout_copies('codex', account_id, same)):
                    end['revoke'] = 'notConfirmed'   # the provider may have ended the older login; the current one isn't proven
                    meta = self._meta(); self._signed_out_record(meta, account_id, 'codex', False, 0, end=end); self._put(json.dumps(meta).encode(), self.home / 'accounts.json')
                    return {'accounts': self.accounts(), 'signedOut': {'provider': 'codex', 'accountId': account_id, 'label': label, 'wasActive': was_active,
                            'removedActive': False, 'stillActive': was_active, 'copies': 0, 'kept': 0, 'unchecked': 0, 'unsure': 0, 'attemptsEnded': 0,
                            'complete': False, 'revoke': 'notConfirmed', 'probes': end['probes']}}
                account_same = same
                same = lambda raw: (True if proven(raw) else UNSURE) if account_same(raw) is True else account_same(raw)
            ended = self._end_attempts_for('codex', account_id, self._scratch_is(same))
            active_held = []
            removed_active = self._remove_active_if(Path(self.homes['CODEX_HOME']) / 'auth.json', lambda raw: same(raw) is True, hold=active_held) if was_active else False
            tmpn, tmph, tmpu, tmps = self._scan_pool(Path(self.homes['CODEX_HOME']), same, '.auth.json.*.tmp')   # one folder up
            cn, ch, cu, cs = self._scan_pool(Path(self.homes['CODEX_HOME']), same, 'auth.json.tmp-*')   # Core's switch temp (a crash leaves a copy)
            removed, kept = self._unlink_all(names + tmpn + cn, {**held, **tmph, **ch}, same)
            removed, kept, unchecked, unsure = self._scan_all(self._pool(), same, removed, kept, [*unchecked, *tmpu, *cu], [*unsure, *tmps, *cs])
            kept += self._still_named(active_held)   # the active sign-in's file, if it lives on under a name outside the pool
            self._drop_scratch(keep=[x['attemptId'] for x in self._read()['attempts'] if x['status'] in ('waiting', 'verifying')])
            still_active = bool((self._active() or (None,))[0] == account_id)
            complete = kept == 0 and not unchecked and not unsure and not still_active
            meta = self._meta(); meta.pop(account_id, None)
            self._signed_out_record(meta, account_id, 'codex', complete, kept, unchecked, unsure, end)
            if removed_active: self._mark_signed_out_here(meta, 'codex')
            self._put(json.dumps(meta).encode(), self.home / 'accounts.json')
        finally:
            for f in held.values():
                if not f.closed: f.close()
            os.close(fd)
        return {'accounts': self.accounts(), 'signedOut': {'provider': 'codex', 'accountId': account_id, 'label': label, 'wasActive': was_active,
                'removedActive': removed_active, 'stillActive': still_active, 'copies': removed, 'kept': kept, 'unchecked': len(unchecked),
                'unsure': len(unsure), 'attemptsEnded': ended, 'complete': complete, 'revoke': end['revoke'], 'probes': end['probes']}}

    # ---- the Claude account pool: the same model as Codex's. The agents' sign-in is CLAUDE_CONFIG_DIR/.credentials.json and
    # its account is .claude.json's oauthAccount (the CLI's own files). Each account is CLAUDE_CONFIG_DIR/auth-profiles/<accountId>.json
    # (0600): {"credentials": the .credentials.json text, "oauthAccount": {...}}. Core's `rig auth` reads Codex profiles only; this
    # layout mirrors it so a Claude runtime there can read the same files. Metadata (label, addedBy, addedAt) is in accounts.json.
    def _cdir(self): return Path(self.homes['CLAUDE_CONFIG_DIR'])
    def _cpool(self): return self._cdir() / 'auth-profiles'

    @staticmethod
    def _read_regular(path):
        """Bytes of a regular file (not a link), None when there is no such file, OTHER when one is there but can't be read."""
        if not os.path.lexists(path): return None
        try: return path.read_bytes() if path.is_file() and not path.is_symlink() else OTHER
        except OSError: return OTHER

    @staticmethod
    def _claude_config(d, cur=None):
        """The config file the CLI itself reads in config dir d (2.1.316, getGlobalClaudeFile): a legacy .config.json when it is a
        file that isn't empty, or an empty writable one with no .claude.json; else .claude.json. The account and the lock follow this file."""
        legacy, cur = d / '.config.json', (cur or d / '.claude.json')
        try:
            st = legacy.stat()
            if legacy.is_file() and not legacy.is_symlink() and (st.st_size > 0 or (st.st_mode & 0o222 and not os.path.lexists(cur))): return legacy
        except OSError: pass
        return cur

    def _agents_claude_config(self):
        """The global config file the box's AGENTS' Claude reads, which holds their signed-in account (oauthAccount). With
        CLAUDE_CONFIG_DIR set on them ('config-dir'), the CLI's file in that dir; without it ('default': a lead launched with no
        CLAUDE_CONFIG_DIR), the CLI's own rule for that case: the legacy <config dir>/.config.json when it
        counts, else <HOME>/.claude.json. Their credentials stay <config dir>/.credentials.json either way."""
        d = self._cdir()
        return self._claude_config(d, Path(self.homes['HOME']) / '.claude.json' if self.claude_agents_env == 'default' else None)

    def _cfg_for(self, d):
        """The config file for config dir d: the agents' own (above) for their config dir, else (a login's scratch dir) d's own."""
        return self._agents_claude_config() if Path(d) == self._cdir() else self._claude_config(d)

    def _claude_signin(self, d):
        """The sign-in in Claude config dir d: None (no .credentials.json), OTHER (one is there but names no account, or can't be
        read), or (accountId, label, credentials text, oauthAccount)."""
        creds = self._read_regular(d / '.credentials.json')
        if creds is None: return None
        cfg = self._read_regular(self._cfg_for(d))
        acct = claude_account_of(cfg) if isinstance(cfg, bytes) else None
        if creds is OTHER or acct is None: return OTHER
        try: return acct[0], acct[1], creds.decode(), json.loads(cfg)['oauthAccount']
        except (UnicodeDecodeError, ValueError, KeyError): return OTHER

    def _claude_profile(self, aid):
        """A saved Claude account: (credentials text, oauthAccount), or None when it isn't there or doesn't match its id."""
        raw = self._read_regular(self._cpool() / f'{aid}.json')
        if not isinstance(raw, bytes): return None
        try:
            prof = json.loads(raw); creds, oa = prof['credentials'], prof['oauthAccount']
            if not isinstance(creds, str) or (claude_account_of(json.dumps({'oauthAccount': oa})) or (None,))[0] != aid: return None
            return creds, oa
        except (ValueError, KeyError, TypeError): return None

    def _claude_journal(self): return self.home / 'claude-placing.json'

    def _claude_recover(self):
        """Finish a Claude placement that did not complete. The agents' two files are then not a trusted pair, so nothing is copied from them:
        the placement is rolled forward from the target's own saved profile, which nothing has touched. True when there is nothing
        left to finish; False (journal kept) when it can't be finished now. Called under the handoff lock."""
        j = self._claude_journal()
        if not j.exists(): return True
        try: target = json.loads(j.read_text()).get('target')
        except (OSError, ValueError, AttributeError): target = None
        prof = self._claude_profile(target) if isinstance(target, str) and CLAUDE_ACCOUNT.fullmatch(target) else None
        if prof is None: return False
        done = self._claude_make_active(target, *prof)
        if done: self._claude_mark_set(target)
        return done

    def _claude_keep_active(self):
        """Save the agents' current Claude sign-in (its newest refreshed tokens) to its own profile before anything else is put in
        place, adopting one that predates the pool. None when there is none; OTHER when one is there but isn't a pool account (it
        is never copied, moved or replaced from here). Called under the handoff lock."""
        if not self._claude_recover(): return PENDING
        cur = self._claude_signin(self._cdir())
        if cur is None or cur is OTHER: return cur
        aid, label, creds, oa = cur
        if self._left(self._meta(), aid): return aid   # signed out here and came back: never re-saved
        pending = self._claude_verified_attempt(aid, self._read())
        if pending and pending.get('activation') in ('failed', 'unfinished'):
            # A newer login for this SAME account is saved but not installed. Do not sync the agents' old credentials back over
            # it while the owner retries Use (or adds another account). The saved login is the one that still needs placing.
            return aid
        self._put(json.dumps({'credentials': creds, 'oauthAccount': oa}).encode(), self._cpool() / f'{aid}.json')
        if aid not in self._meta(): self._set_meta(aid, label=label, addedAt=_iso(self.clock()), addedBy=None)
        return aid

    def _claude_journal_target(self):
        """The account an unfinished placement is putting in place, or None."""
        try: t = json.loads(self._claude_journal().read_text()).get('target')
        except (OSError, ValueError, AttributeError): return None
        return t if isinstance(t, str) and CLAUDE_ACCOUNT.fullmatch(t) else None

    def _claude_mark_set(self, aid):
        """The account is now the agents' sign-in: its latest verified attempt that said failed/unfinished says set, so the page's
        retry warning goes (whether Use or the recovery of an unfinished change put it in place). Called under the handoff lock."""
        d = self._read(); a = self._claude_verified_attempt(aid, d)
        if a and a.get('activation') in ('failed', 'unfinished'):
            a.update(activation='set', updatedAt=_iso(self.clock())); self._write(d)

    @staticmethod
    def _claude_verified_attempt(aid, handoff):
        return next((a for a in reversed(handoff['attempts'])
                     if a['provider'] == 'claude' and a['status'] == 'verified' and a.get('accountId') == aid), None)

    def _claude_config_lock(self, cfg):
        """The CLI's own lock on its config file: the directory "<config path>.lock" that its config save takes through its lock
        library (2.1.316: lockfilePath `${path}.lock`, the path as written, made with mkdir), so this write never interleaves with
        that save. Returns the lock path, or None when it stays taken for CLAUDE_LOCK_WAIT_S (10 s). (The CLI also has a newer storage write path with
        its own lock; that one isn't established from here.)
        A lock nobody holds any more (a save that crashed or was killed) is taken over the way the CLI's lock library does it: only
        when its mtime is older than CLAUDE_LOCK_STALE_S (a live holder refreshes it every ~5 s), re-checked just before, and only an
        empty directory is removed (rmdir, never a recursive delete), then made again; if another taker wins that mkdir, this keeps
        waiting. The lock records no holder pid, so its mtime age IS the liveness signal. A fresh lock is never removed."""
        lock = Path(str(cfg) + '.lock')
        end = time.time() + CLAUDE_LOCK_WAIT_S
        while True:
            try: os.mkdir(lock); return lock
            except FileExistsError:
                if self._claude_lock_stale(lock):
                    # An empty directory only. Removed: try the mkdir again at once (another taker may win it; then this waits).
                    # Not removable (not empty, gone, no permission): it is left as it is and this waits like any taken lock.
                    try: os.rmdir(lock); continue
                    except OSError: pass
                if time.time() >= end: return None
                time.sleep(0.1)

    @staticmethod
    def _claude_lock_stale(lock):
        """True when the CLI's config lock is a directory whose mtime is older than CLAUDE_LOCK_STALE_S (no live holder)."""
        try: st = os.lstat(lock)
        except OSError: return False     # gone (the next mkdir takes it) or unreadable (left alone)
        return stat.S_ISDIR(st.st_mode) and (time.time() - st.st_mtime) > CLAUDE_LOCK_STALE_S

    def _claude_make_active(self, aid, creds, oa):
        """Put a Claude account in place as the agents' sign-in: its oauthAccount into .claude.json under the CLI's lock (every
        other setting kept), then .credentials.json as a complete 0600 file in one rename. False, with nothing changed, when the
        config is locked for 10 s or isn't JSON (it is never overwritten whole).
        The two files are one change: a journal names the target first and is removed only after both are written, so a failure
        between them is finished by _claude_recover, never read as a pair."""
        d = self._cdir(); d.mkdir(mode=0o700, parents=True, exist_ok=True); cfg = self._agents_claude_config()
        lock = self._claude_config_lock(cfg)
        if lock is None: return False
        had = self._claude_journal().exists()   # an unfinished earlier placement keeps its journal whatever happens here
        try:
            try: self._put(json.dumps({'target': aid}).encode(), self._claude_journal())
            except OSError: return False        # nothing was written (the finally below releases the lock)
            raw = self._read_regular(cfg)
            try: conf = json.loads(raw) if isinstance(raw, bytes) else ({} if raw is None else None)
            except ValueError: conf = None
            if not isinstance(conf, dict):
                if not had: self._claude_journal().unlink(missing_ok=True)
                return False   # nothing was written
            conf['oauthAccount'] = oa
            mode = (cfg.stat().st_mode & 0o777) if raw else 0o600
            tmp = cfg.parent / f'{cfg.name}.{os.getpid()}.{secrets.token_hex(3)}.tmp'
            with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode), 'w') as f: json.dump(conf, f, indent=2); f.flush(); os.fsync(f.fileno())
            os.replace(tmp, cfg)
        finally:
            try: os.rmdir(lock)
            except OSError: pass
        try: self._put(creds.encode(), d / '.credentials.json')
        except OSError: return False   # the journal stays: the next pool action finishes this placement from the saved profile
        self._claude_journal().unlink(missing_ok=True)
        return True

    def _claude_place(self, a):
        """Put a successful Claude login in the pool (under the handoff lock, only while its attempt is still open), as _place does
        for Codex: never replaces another account; reauth must be the same account ({'other': label}); it becomes the agents'
        sign-in only when there is none yet or it IS that account. None when the login left nothing usable; else its 'activation'."""
        got = self._claude_signin(self._scratch(a['attemptId'], 'claude'))
        if got is None or got is OTHER: return None
        aid, label, creds, oa = got
        if a.get('mode') == 'reauth' and aid != a.get('target'): return {'other': label or 'another account'}
        self._housekeep('claude')
        active = self._claude_keep_active()
        self._put(json.dumps({'credentials': creds, 'oauthAccount': oa}).encode(), self._cpool() / f'{aid}.json')
        m = self._meta().get(aid) or {}
        self._set_meta(aid, label=label or m.get('label'), addedAt=m.get('addedAt') or _iso(self.clock()), addedBy=m.get('addedBy') if 'addedBy' in m else self._finisher(a))
        self._clear_signed_out(aid)   # signed in again on this page: no longer signed out (only here)
        # activation: 'set' (the agents' sign-in is now this account, read back) | 'not_requested' (another account, or a non-pool
        # sign-in, stays the agents': a correct inactive add) | 'failed' (it was meant to be set and nothing changed: the lock stayed
        # taken, or the config isn't JSON) | 'unfinished' (an earlier or this change is half done; the next pool action finishes it).
        if active == PENDING:
            # An earlier change to the agents' sign-in is half done. Only ITS target is unfinished; any other account added now is a
            # plain add (its Use would switch to it rather than finish the earlier change).
            activation = 'unfinished' if self._claude_journal_target() == aid else 'not_requested'
        elif active is None or active == aid:
            made = self._claude_make_active(aid, creds, oa)
            now = self._claude_signin(self._cdir())
            if self._claude_journal().exists(): activation = 'unfinished'
            else: activation = 'set' if made and isinstance(now, tuple) and now[0] == aid else 'failed'
            if activation == 'set': self._clear_signed_out_here('claude')
        else: activation = 'not_requested'
        return {'accountId': aid, 'label': label, 'active': activation == 'set', 'activation': activation}

    def _claude_accounts(self):
        cur, meta, out = self._claude_signin(self._cdir()), self._meta(), []
        active = cur[0] if isinstance(cur, tuple) and not self._claude_journal().exists() else None
        ids = sorted({p.stem for p in self._cpool().glob('claude-*.json') if CLAUDE_ACCOUNT.fullmatch(p.stem) and p.is_file() and not p.is_symlink()} | ({active} if active else set()))
        for i in ids:
            m = meta.get(i) or {}
            out.append({'accountId': i, 'label': m.get('label') or (cur[1] if active == i else None), 'active': active == i,
                        'addedAt': m.get('addedAt'), 'addedBy': m.get('addedBy'), **self._came_back(meta, i, active == i)})
        return out

    def claude_other_active(self):
        """True when the agents' Claude sign-in is there but isn't one of the pool's accounts. Read only."""
        return self._claude_signin(self._cdir()) is OTHER

    def _claude_use(self, account_id):
        fd = self._lock()
        try:
            self._housekeep('claude')
            prof = self._claude_profile(account_id)
            if prof is None: raise FAC.Refused(404, 'That account is no longer on this machine.')
            kept = self._claude_keep_active()
            if kept == OTHER: raise FAC.Refused(409, CLAUDE_OTHER_WORDS)
            if kept == PENDING: raise _unfinished()
            if not self._claude_make_active(account_id, *prof):
                if self._claude_journal().exists(): raise _unfinished()
                raise FAC.Refused(409, "Claude's settings were busy or unreadable; nothing was changed. Try again.")
            self._claude_mark_set(account_id)
            self._clear_signed_out_here('claude')
        finally: os.close(fd)
        return {'accounts': self.accounts('claude'), 'note': TIMING}

    def _claude_remove(self, account_id):
        fd = self._lock()
        try:
            if not self._claude_recover(): raise _unfinished()
            self._housekeep('claude')
            cur = self._claude_signin(self._cdir())
            if isinstance(cur, tuple) and cur[0] == account_id: raise FAC.Refused(409, 'Choose another account for the agents before removing this one.')
            # The same scope as Codex's Remove: every copy of that login in the pool, and its open sign-ins ended.
            same = self._claude_same(account_id)
            ended = self._end_attempts_for('claude', account_id, lambda sc: (lambda g: isinstance(g, tuple) and g[0] == account_id)(self._claude_signin(sc)))
            removed, kept, unchecked, unsure = self._scan_all(self._cpool(), same)
            m = self._meta(); m.pop(account_id, None); self._put(json.dumps(m).encode(), self.home / 'accounts.json')
        finally: os.close(fd)
        return {'accounts': self.accounts('claude'), 'removed': {'provider': 'claude', 'accountId': account_id, 'copies': removed, 'kept': kept,
                'unchecked': len(unchecked), 'unsure': len(unsure), 'attemptsEnded': ended, 'complete': kept == 0 and not unchecked and not unsure}}

    def _claude_signout(self, account_id, anyway=False):
        """signout() for Claude: first ended at Anthropic and proven (as for Codex; the probe is the CLI itself), then, in the same order: the agents' .credentials.json when it IS this account (the login stops working now),
        then its oauthAccount in the CLI's config under the CLI's lock (every other setting kept; a config that's locked or unreadable is
        left as it is, since the account's name and email there aren't a credential), then the pool's copy, then its record."""
        fd = self._lock()
        held = {}
        try:
            if not self._claude_recover(): raise _unfinished()
            self._housekeep('claude')
            d, meta = self._cdir(), self._meta()
            same = self._claude_same(account_id)
            cur = self._claude_signin(d)
            names, held, unchecked, unsure = self._scan_pool(self._cpool(), same)
            was_active = isinstance(cur, tuple) and cur[0] == account_id
            if not was_active and not names and account_id not in meta: raise FAC.Refused(404, 'That account is no longer on this machine.')
            label = (meta.get(account_id) or {}).get('label') or (cur[1] if was_active else None)
            if anyway: end, proven = {'revoke': 'removedUnconfirmed', 'probes': 0}, (lambda _c: True)   # waives the proof, not identity
            else:
                copies = self._signout_copies('claude', account_id, same)
                proofs = [self._proof_matches('claude', copies)]
                proven = lambda c: any(p(c) for p in proofs)   # every login proven ended so far, a renewed one included
                end = self._end_at_provider('claude', copies, copies[0] if copies else None)
                if end['revoke'] == 'ended': end = self._claude_end_renewed(account_id, same, proofs, end)
                if end['revoke'] == 'notConfirmed' or any(not proven(c) for c in self._signout_copies('claude', account_id, same)):
                    end['revoke'] = 'notConfirmed'
                    # Recorded (the record and every copy kept), so the page says so on the account's row after any reload.
                    meta = self._meta(); self._signed_out_record(meta, account_id, 'claude', False, 0, end=end); self._put(json.dumps(meta).encode(), self.home / 'accounts.json')
                    return {'accounts': self.accounts('claude'), 'signedOut': {'provider': 'claude', 'accountId': account_id, 'label': label, 'wasActive': was_active,
                            'removedActive': False, 'stillActive': was_active, 'copies': 0, 'kept': 0, 'unchecked': 0, 'unsure': 0, 'attemptsEnded': 0,
                            'complete': False, 'revoke': 'notConfirmed', 'probes': end['probes']}}
                account_same = same
                def same(raw):
                    verdict = account_same(raw)
                    if verdict is not True: return verdict
                    prof = json.loads(raw)
                    return True if proven((prof['credentials'], prof.get('oauthAccount'))) else UNSURE
            ended = self._end_attempts_for('claude', account_id, lambda sc: (lambda g: isinstance(g, tuple) and g[0] == account_id)(self._claude_signin(sc)))
            removed_active, active_held, account_left = False, [], False
            known = [cur[2]] if was_active else []
            prof = self._claude_profile(account_id)
            if prof: known.append(prof[0])
            if was_active:
                # Re-read right before the unlink (the CLI refreshes .credentials.json itself): only while it's still this account.
                again = self._claude_signin(d)
                if isinstance(again, tuple) and again[0] == account_id:
                    known.append(again[2])
                    # The account identity fence: the bytes opened for the unlink must still be THIS login (its tokens), proven or not: a switch to another
                    # person between that read and this one is never deleted, with or without "remove anyway".
                    ids = self._claude_creds_same(known)
                    removed_active = self._remove_active_if(d / '.credentials.json', lambda raw: ids(raw) is True and proven((raw, None)), hold=active_held)
                    if not removed_active and not anyway:
                        # A running Claude renewed it between that read and the remove: still this account, with tokens no proof has seen.
                        # That login is ended and proven too (the same budget), then removed; one it can't prove is left, and said.
                        again = self._claude_signin(d)
                        if isinstance(again, tuple) and again[0] == account_id and not proven((again[2], None)):
                            end = self._claude_end_renewed(account_id, same, proofs, end)
                            known.append(again[2]); ids = self._claude_creds_same(known)
                            if end['revoke'] == 'ended':
                                removed_active = self._remove_active_if(d / '.credentials.json', lambda raw: ids(raw) is True and proven((raw, None)), hold=active_held)
                    if removed_active: account_left = self._claude_clear_account(d, account_id) is False
            creds_same = self._claude_creds_same(known)
            def safe_creds(raw):
                verdict = creds_same(raw)
                return (True if proven((raw, None)) else UNSURE) if verdict is True else verdict
            tmpn, tmph, tmpu, tmps = self._scan_pool(d, safe_creds, '..credentials.json.*.tmp')   # one folder up
            removed, kept = self._unlink_all(names, held, same)
            r, k = self._unlink_all(tmpn, tmph, safe_creds); removed += r; kept += k
            removed, kept, unchecked, unsure = self._scan_all(self._cpool(), same, removed, kept, [*unchecked, *tmpu], [*unsure, *tmps])   # as Codex's
            kept += self._still_named(active_held)   # As for Codex
            self._drop_scratch(keep=[x['attemptId'] for x in self._read()['attempts'] if x['status'] in ('waiting', 'verifying')])
            still = self._claude_signin(d)
            still_active = isinstance(still, tuple) and still[0] == account_id
            # The agents' config read only as a regular file: a link (or an unreadable file) means who they're signed in as can't be
            # told from here, so this Sign out can't say it's complete (their credentials and account may still be in place).
            config_unreadable = self._read_regular(self._agents_claude_config()) is OTHER
            complete = kept == 0 and not unchecked and not unsure and not still_active and not account_left and not config_unreadable
            meta = self._meta()
            if not still_active: meta.pop(account_id, None)   # still the agents' sign-in: its row keeps its name and who added it
            self._signed_out_record(meta, account_id, 'claude', complete, kept, unchecked, unsure, end)
            if removed_active: self._mark_signed_out_here(meta, 'claude')
            self._put(json.dumps(meta).encode(), self.home / 'accounts.json')
        finally:
            for f in held.values():
                if not f.closed: f.close()
            os.close(fd)
        return {'accounts': self.accounts('claude'), 'signedOut': {'provider': 'claude', 'accountId': account_id, 'label': label, 'wasActive': was_active,
                'removedActive': removed_active, 'stillActive': still_active, 'copies': removed, 'kept': kept, 'unchecked': len(unchecked),
                'unsure': len(unsure), 'attemptsEnded': ended, 'complete': complete, 'accountLeft': account_left,
                'configUnreadable': config_unreadable, 'revoke': end['revoke'], 'probes': end['probes']}}

    def _claude_end_renewed(self, account_id, same, proofs, end):
        """A copy of this account with tokens no proof has seen, found after the sign-out ended the login it proved: a running Claude that
        renewed its login meanwhile, or the person signing in again. Each is only ASKED whether it still works (the CLI's own
        probe, nothing ended): one that's dead (its session ended with the sign-out) is proven and added to `proofs`, so it's removed with the
        rest. One that's live or can't be told is never ended or removed here: the end says 'notConfirmed' and the page says so."""
        logins = {}
        for c in self._signout_copies('claude', account_id, same):
            if any(p(c) for p in proofs): continue
            try: k = (json.loads(c[0]).get('claudeAiOauth') or {}).get('refreshToken')
            except (ValueError, AttributeError, TypeError): k = None
            logins.setdefault(k, c)
        if not logins: return end
        probes = end.get('probes', 0)
        for k, c in logins.items():
            if not k or time.monotonic() >= self._provider_deadline: return {'revoke': 'notConfirmed', 'probes': probes}
            res = self._claude_probe(*c, end_live=False); probes += 1
            if res != 'dead': return {'revoke': 'notConfirmed', 'probes': probes}
        proofs.append(self._proof_matches('claude', list(logins.values())))
        return {'revoke': end['revoke'], 'probes': probes}

    def _claude_same(self, account_id):
        """Whether a Claude pool file's bytes are this login ({credentials, oauthAccount} naming this account); None when they don't read
        as a saved Claude login at all."""
        def same(raw):
            try: prof = json.loads(raw)
            except (ValueError, UnicodeDecodeError): return None
            if not isinstance(prof, dict) or not isinstance(prof.get('oauthAccount'), dict) or not isinstance(prof.get('credentials'), str): return False
            got = claude_account_of(json.dumps({'oauthAccount': prof['oauthAccount']}))
            return bool(got and got[0] == account_id)
        return same

    def _claude_creds_same(self, creds_texts):
        """A crashed _put of .credentials.json leaves ..credentials.json.<pid>.<hex>.tmp holding a Claude login that names no account.
        It's this login when its refresh (or access) token is one of this account's known credentials; another token is not; bytes that
        don't parse are unchecked."""
        toks = set()
        for t in creds_texts:
            try: o = (json.loads(t).get('claudeAiOauth') or {})
            except (ValueError, AttributeError, TypeError): continue
            toks |= {v for v in (o.get('refreshToken'), o.get('accessToken')) if isinstance(v, str) and v}
        def same(raw):
            try: o = (json.loads(raw).get('claudeAiOauth') or {})
            except (ValueError, UnicodeDecodeError, AttributeError): return None
            mine = {v for v in (o.get('refreshToken'), o.get('accessToken')) if isinstance(v, str) and v}
            return bool(mine & toks)
        return same

    def signout_other(self, provider, anyway=False):
        """Sign out the agents' sign-in that ISN'T a pool account (an API-key login, or a Claude credential file with no named account). Removes only the agents' sign-in file (Codex auth.json;
        Claude .credentials.json, then oauthAccount), re-read right before, and only while it is still not a pool account."""
        self._provider_deadline = time.monotonic() + END_BUDGET_S
        if provider not in ('codex', 'claude'): raise FAC.Refused(400, 'Unknown provider.')
        fd = self._lock()
        removed, copies, kept, unchecked, unsure, active_held, account_left = False, 0, 0, set(), set(), [], False
        end = {'revoke': 'none', 'probes': 0}   # an API key has nothing online to end (the page says where to delete it)
        try:
            self._housekeep(provider)
            if provider == 'codex':
                path = Path(self.homes['CODEX_HOME']) / 'auth.json'
                if not self.other_active(): raise FAC.Refused(404, "The agents' Codex sign-in isn't one set up outside this page.")
                # One rule with Core's sign-out: an API-key login goes with its byte-identical copies only ; a file that isn't a
                # login at all is left as it is, and nothing is removed .
                if self.other_kind() != 'key': raise FAC.Refused(409, NOT_A_SIGNIN_WORDS)
                key = path.read_bytes()
                same = lambda raw: True if raw == key else (None if codex_login(raw) is None else False)
                removed = self._remove_active_if(path, lambda raw: raw == key, hold=active_held)
                if removed:
                    tmpn, tmph, tmpu, _s = self._scan_pool(Path(self.homes['CODEX_HOME']), same, '.auth.json.*.tmp')
                    r0, kept = self._unlink_all(tmpn, tmph)
                    copies, k, unchecked, unsure = self._scan_all(self._pool(), same, r0, 0, tmpu)
                    kept += k + self._still_named(active_held)
            else:
                d = self._cdir()
                if self._claude_signin(d) is not OTHER: raise FAC.Refused(404, "The agents' Claude sign-in isn't one set up outside this page.")
                # A Claude sign-in with no account named is still an online sign-in: ended at Anthropic first, as for a pool account.
                raw = self._read_login(d / '.credentials.json')
                copies = [(raw.decode('utf-8', 'replace'), None)] if raw else []
                mine = self._claude_creds_same([c[0] for c in copies])   # The account identity fence: the sign-in this sign-out was asked for, by its tokens
                if anyway: end, proven = {'revoke': 'removedUnconfirmed', 'probes': 0}, (lambda _c: True)   # waives the proof, not identity
                else:
                    proven = self._proof_matches('claude', copies)
                    end = self._end_at_provider('claude', copies, copies[0] if copies else None)
                    now = self._read_login(d / '.credentials.json')
                    if end['revoke'] == 'notConfirmed' or self._claude_signin(d) is not OTHER or (now is not None and not proven((now, None))):
                        return {'accounts': self.accounts(provider), 'signedOut': {'provider': provider, 'accountId': None, 'other': True, 'removedActive': False,
                                'copies': 0, 'kept': 0, 'unchecked': 0, 'unsure': 0, 'complete': False, 'revoke': 'notConfirmed', 'probes': end['probes']}}
                # Still not a pool account right before the remove (the same tokens newly named are an account now): else nothing goes,
                # and the page says the sign-in changed just now.
                removed = self._claude_signin(d) is OTHER and self._remove_active_if(d / '.credentials.json', lambda raw: mine(raw) is True and proven((raw, None)), hold=active_held)
                if removed: account_left = self._claude_clear_account(d, None) is False; kept = self._still_named(active_held)
            complete = removed and kept == 0 and not unchecked and not unsure and not account_left
            if removed:
                meta = self._meta()
                self._signed_out_record(meta, f'other-{provider}', provider, complete, kept, unchecked, unsure, end)
                self._mark_signed_out_here(meta, provider)
                self._put(json.dumps(meta).encode(), self.home / 'accounts.json')
        finally: os.close(fd)
        return {'accounts': self.accounts(provider), 'signedOut': {'provider': provider, 'accountId': None, 'other': True, 'removedActive': removed,
                'copies': copies, 'kept': kept, 'unchecked': len(unchecked), 'unsure': len(unsure),
                'complete': complete, 'accountLeft': account_left, 'revoke': end['revoke'], 'probes': end['probes']}}

    def other_kind(self):
        """What the agents' Codex sign-in is when it isn't a pool account: 'key' (an API-key login: Sign out is offered), 'unreadable'
        (not a login, or a file that can't be read: kept, and Sign out isn't offered), or None (none there, or a pool account)."""
        if not self.other_active(): return None
        cur = Path(self.homes['CODEX_HOME']) / 'auth.json'
        try: raw = cur.read_bytes() if cur.is_file() else None   # a link is read through: Sign out removes only the link (the target is counted separately)
        except OSError: raw = None
        return 'key' if raw is not None and codex_login(raw) == ('key',) else 'unreadable'

    def tidy(self):
        """The page's read: _housekeep for both providers, under the lock."""
        fd = self._lock()
        try:
            self._housekeep('codex'); self._housekeep('claude')
        finally: os.close(fd)

    def _claude_clear_account(self, d, account_id):
        """Drop oauthAccount from the CLI's config under the CLI's lock, every other setting kept, and only while it still names that
        account (account_id None: the 'other' sign-out, whatever it names). True when it was dropped; None when there was nothing of it
        to drop (no config file, no oauthAccount, or another account named by now: never cleared from here); False when it may still be
        there and couldn't be dropped: the config stayed locked for CLAUDE_LOCK_WAIT_S, isn't a regular file (a link, e.g. a config
        symlinked elsewhere: read only through a regular file, so it's left as it is), can't be read, or isn't a JSON object. Sign out
        counts False as not complete (the credentials are gone, but the account name is still in the config the agents read)."""
        cfg = self._cfg_for(d)
        lock = self._claude_config_lock(cfg)
        if lock is None: return False
        try:
            raw = self._read_regular(cfg)
            if raw is None: return None
            try: conf = json.loads(raw) if isinstance(raw, bytes) else None
            except (ValueError, UnicodeDecodeError): conf = None
            if not isinstance(conf, dict): return False
            if 'oauthAccount' not in conf: return None
            names = (claude_account_of(json.dumps({'oauthAccount': conf['oauthAccount']})) or (None,))[0]
            if account_id is not None and names != account_id: return None   # another account by now: never cleared from here
            conf.pop('oauthAccount')
            tmp = cfg.parent / f'{cfg.name}.{os.getpid()}.{secrets.token_hex(3)}.tmp'
            with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, cfg.stat().st_mode & 0o777), 'w') as f: json.dump(conf, f, indent=2); f.flush(); os.fsync(f.fileno())
            os.replace(tmp, cfg)
            return True
        finally:
            try: os.rmdir(lock)
            except OSError: pass

    def _drop_scratch(self, keep=()):
        """Remove the scratch homes of attempts that are no longer open (their logins have ended or been replaced)."""
        for root in (self.home / 'codex-login', self.home / 'claude-login'):
            if not root.is_dir(): continue
            for p in root.iterdir():
                if p.name not in keep and p.parent == root: shutil.rmtree(p, ignore_errors=True)

    def _status(self, provider, claude_dir=None):
        """The CLI's own login status, in the bound homes: (signed_in, account or None); None when it can't be read. Codex's
        status names no account. Its words are read from both streams: "not logged in" is False, "logged in" with exit 0 is True,
        and anything else is unknown (an unrecognized response must not be inferred from a fixture)."""
        try:
            if provider == 'claude':
                env = {**self.cli_env, 'CLAUDE_CONFIG_DIR': str(claude_dir)} if claude_dir else self.cli_env   # a login's own scratch
                r = subprocess.run([self.bins['claude'], 'auth', 'status', '--json'], capture_output=True, text=True, timeout=15, env=env)
                s = json.loads(r.stdout)
                if not isinstance(s, dict) or not isinstance(s.get('loggedIn'), bool): return None, None
                return s['loggedIn'], (s.get('email') if isinstance(s.get('email'), str) else None)
            # The agents' CODEX_HOME not made yet (a Claude-lead box where nobody has signed in to Codex): nothing can be signed in there, and
            # the CLI errors on a missing home. A Codex sign-in creates it on success (_promote), so the card offers the sign-in.
            if not os.path.lexists(self.homes['CODEX_HOME']): return False, None
            r = subprocess.run([self.bins['codex'], 'login', 'status'], capture_output=True, text=True, timeout=15, env=self.cli_env)
            words = f'{r.stdout}\n{r.stderr}'.lower()
            if re.search(r'\bnot logged in\b', words): return False, None
            if r.returncode == 0 and re.search(r'\blogged in\b', words): return True, None
            return None, None
        except (OSError, subprocess.SubprocessError, ValueError):
            return None, None   # unknown: never a verdict

    # ---- the owner's actions (each is one Studio request)
    def start(self, provider, email=None, replaces=None, mode='add', account=None, by=None):
        """Start a sign-in. Supersedes this provider's open attempt (its login is ended). Returns the code-free view.
        replaces (the owner's "Start a new sign-in" on a sign-in that is still open but not working): start only while THAT
        attempt is still this provider's newest one, and it is waiting or has failed (a login that ended on its own is still the
        sign-in the owner wants to replace). A Codex one first gets its own result, so an approval that was never checked is
        settled, not thrown away. If it was approved or is finishing, or a newer one was started meanwhile, nothing is started
        (409) and the page reads what is true now. Only that waiting attempt is retired; the box's existing sign-in is never
        touched (a new login writes credentials only when it succeeds)."""
        if provider not in PROVIDERS: raise FAC.Refused(400, 'Unknown provider.')
        # '' is a Claude e-mail the owner cleared: no intended account (on a restart it drops the one the replaced sign-in named).
        if email is not None and (provider != 'claude' or not (email == '' or EMAIL.fullmatch(email))): raise FAC.Refused(400, "That isn't an e-mail address.")
        if replaces is not None and not (isinstance(replaces, str) and ATTEMPT_ID.fullmatch(replaces)): raise FAC.Refused(400, 'Unknown sign-in attempt.')
        # Codex: "add" a new account beside the others, or "reauth" one already in the pool (it must come back as that account).
        if mode not in MODES or (mode == 'reauth') != (account is not None): raise FAC.Refused(400, 'Unknown sign-in mode.')
        if account is not None and not ((ACCOUNT if provider == 'codex' else CLAUDE_ACCOUNT).fullmatch(account) and account in {a['accountId'] for a in self.accounts(provider)}): raise FAC.Refused(404, 'That account is no longer on this machine.')
        if by is not None and not EMAIL.fullmatch(by): by = None
        if account is not None: self._may_change(account)   # signing an account in again changes it
        if replaces is not None: self._may_stop(self._get(replaces))
        if not (os.path.isfile(self.bins[provider]) and os.access(self.bins[provider], os.X_OK)):
            raise _not_set_up(f"{provider.capitalize()} isn't installed where this machine's agents run it. Nothing was started.")
        if replaces is not None:
            old = self._get(replaces)
            if old is None or old['provider'] != provider: raise FAC.Refused(404, 'That sign-in attempt no longer exists.')
            if provider == 'codex' and old['status'] == 'waiting': self._advance_codex(old)
            # A sign-in stuck verifying (Start again): checked once more first, so a login that did finish is settled, never thrown away.
            if self._stale(old): self.advance(replaces)
            if email is None: email = old.get('intendedAccount')   # a Claude restart keeps the account the owner named
            if old.get('mode') == 'reauth' and account is None: mode, account = 'reauth', old.get('target')   # a restart keeps its target
        email = email or None                 # cleared ('') or none: no --email, no login hint
        prior = self._status(provider)        # what the box was signed in as before this attempt
        now = self.clock()
        aid = f"{self.box}-{provider}-{datetime.fromtimestamp(now, timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{secrets.token_hex(3)}"
        pane = f'si-{aid}'.replace(':', '-').replace('.', '-')
        fd = self._lock()
        try:
            d = self._read()
            if replaces is not None:
                # Under the one lock: that attempt is still this provider's newest (attempts are appended in order), and it is
                # waiting or failed. Verified or verifying keeps its result; anything newer means the page was out of date.
                last = [x for x in d['attempts'] if x['provider'] == provider][-1:]
                if not last or last[0]['attemptId'] != replaces or not (last[0]['status'] in ('waiting', 'failed') or self._stale(last[0])): raise FAC.Refused(409, CHANGED)
                # Still waiting, but its login may have ended since the read above (the owner approved it just now): its result is
                # settled by Check, never thrown away. A pasted Claude code already taken in for it is never discarded either.
                if last[0]['status'] == 'waiting' and (self._exit(last[0].get('pane'), last[0]) is not None
                                                       or (FAC.inbox_dir(self.handoff) / f'{replaces}.json').exists()): raise FAC.Refused(409, CHANGED)
            # One open sign-in per provider (Start again relies on it): a new one ends the actor's own open one, but not someone else's
            # live one by itself. That one is named, and anyone may finish it or replace it explicitly (replaces, checked above). An expired
            # link or a login stuck verifying doesn't hold anyone up.
            if replaces is None:
                for x in d['attempts']:
                    if x['provider'] == provider and self._live(x) and not self._own_open(x):
                        who = x.get('by') if isinstance(x.get('by'), str) else 'Someone else'
                        e = FAC.Refused(409, f"{who} is signing in to {provider.capitalize()} on this machine right now. Finish that sign-in, or start again to replace it.")
                        e.kind = 'other_signin_open'; raise e
            for x in d['attempts']:
                if x['provider'] == provider and x['status'] in ('waiting', 'verifying'):
                    self._end(x.get('pane')); x.update(status='superseded', updatedAt=_iso(now), verificationUrl=None, userCode=None)
            login = [self.bins['claude'], 'auth', 'login', '--claudeai', *(['--email', email] if email else [])] if provider == 'claude' \
                else [self.bins['codex'], 'login', '--device-auth']
            homes = dict(self.homes)
            if provider == 'codex':
                # Its own scratch CODEX_HOME (the header says why), with the agents' config.toml so the login behaves the same.
                (self.home / 'codex-login').mkdir(mode=0o700, exist_ok=True)
                scratch = self._scratch(aid); scratch.mkdir(mode=0o700)
                cfg = Path(self.homes['CODEX_HOME']) / 'config.toml'
                if cfg.is_file(): shutil.copyfile(cfg, scratch / 'config.toml')
                homes['CODEX_HOME'] = str(scratch)
            else:
                # Claude too: its own scratch CLAUDE_CONFIG_DIR, so the agents' sign-in is placed only from a login that succeeded
                # as the right account; a failed, replaced or wrong-account login changes nothing.
                (self.home / 'claude-login').mkdir(mode=0o700, exist_ok=True)
                scratch = self._scratch(aid, 'claude'); scratch.mkdir(mode=0o700)
                homes['CLAUDE_CONFIG_DIR'] = str(scratch)
            # The login runs under a small shell that records its exit status in the scratch folder as it ends (see _exit).
            exit_file = scratch / '.login-exit'
            argv = ['/bin/sh', '-c', LOGIN_WRAP, str(exit_file),
                    ENV, *(f'{k}={v}' for k, v in homes.items()), *login]
            # A shell first, remain-on-exit on, then the login replaces it: its exit status stays readable after it ends.
            self._tmux('new-session', '-d', '-s', pane, '-x', '220', '-y', '50', check=True)
            self._tmux('set-option', '-w', '-t', f'={pane}:', 'remain-on-exit', 'on', check=True)
            self._tmux('respawn-pane', '-k', '-t', f'={pane}:', *argv, check=True)
            a = {'attemptId': aid, 'instanceId': self.box, 'provider': provider, 'requestedBy': self.requested_by, 'status': 'waiting',
                 'createdAt': _iso(now), 'expiresAt': _iso(now + (CLAUDE_LINK_TTL_S if provider == 'claude' else LINK_TTL_S)), 'pane': pane, 'intendedAccount': email,
                 'flow': 'browser-code-return' if provider == 'claude' else 'device-auth', 'verificationUrl': None, 'userCode': None,
                 'codeReturn': 'inbox' if provider == 'claude' else None,
                 'priorSignedIn': prior[0], 'priorAccount': prior[1],
                 'mode': mode, 'target': account, 'by': by}
            d['attempts'].append(a); self._write(d)
        finally: os.close(fd)
        # Read the link (and Codex's one-time code) from the login's own screen.
        end = time.time() + LINK_WAIT_S
        while time.time() < end:
            scr = self._screen(pane)
            if provider == 'claude':
                url = next((u for u in re.findall(r'https://\S+', scr) if FAC._url_state(u)), None)
                if url: return self.view(self._update(aid, verificationUrl=url))
            else:
                url = next((u for u in re.findall(r'https://\S+', scr) if u.startswith(DEVICE_HOSTS)), None)
                code = USER_CODE.search(scr)
                if url and code: return self.view(self._update(aid, verificationUrl=url, userCode=code.group(0)))
            if not self._alive(pane): break
            time.sleep(0.2)
        self._end(pane)
        return self.view(self._settle(aid, 'waiting', status='failed', failure={'reason': 'login_process_ended'})[0])

    def submit(self, attempt_id, code):
        """The Studio's paste: the code-return module's checks and permanent reservation, unchanged; then the controller runs at once."""
        # Under the handoff lock: the module checks the attempt is waiting and then stores the code under its
        # own inbox lock, so without this a start could supersede the attempt between those two steps and strand a received code
        # that nothing ever consumes. Now a code is stored only while its attempt is still open, and a start that supersedes
        # sees it. Lock order is always handoff, then inbox; nothing takes them the other way round.
        first = self._get(attempt_id)
        if first is not None: self._may_stop(first)
        fd = self._lock()
        try: r = FAC.AuthCode(clock=self.clock, handoff=self.handoff).submit({'attemptId': attempt_id, 'code': code})
        finally: os.close(fd)
        del code
        return {**r, 'attempt': self.advance(attempt_id)}

    def cancel(self, attempt_id):
        """The owner stops a sign-in that is still waiting for them (its browser step failed, or they changed their mind): its login and
        its terminal end, it reads canceled, and nothing about the agents' accounts changes. Only a waiting one: once a code was taken
        (verifying) the login is settling the result, and ending it there could leave a half-placed sign-in, so that's refused."""
        FINISHING = 'This sign-in is already finishing, so it can\'t be canceled now.'
        first = self._get(attempt_id)
        # As Start again does: a Codex login the owner already approved is settled first, so its result is never thrown away.
        if first is not None and first['provider'] == 'codex' and first['status'] == 'waiting': self._advance_codex(first)
        fd = self._lock()
        try:
            d = self._read()
            a = next((x for x in d['attempts'] if x['attemptId'] == attempt_id), None)
            if a is None: raise FAC.Refused(404, 'That sign-in isn\'t here any more.')
            self._may_stop(a)
            if a['status'] == 'canceled': return self.view(a)   # the same request again: already done
            if a['status'] != 'waiting': raise FAC.Refused(409, FINISHING)
            # Still waiting, but its login ended since (approved just now), or a pasted code was already taken in: Check settles it.
            if self._exit(a.get('pane'), a) is not None or (FAC.inbox_dir(self.handoff) / f'{attempt_id}.json').exists():
                raise FAC.Refused(409, FINISHING)
            self._end(a.get('pane'))
            a.update(status='canceled', updatedAt=_iso(self.clock()), verificationUrl=None, userCode=None)
            self._write(d)
        finally: os.close(fd)
        self._drop_scratch(keep=[x['attemptId'] for x in self._read()['attempts'] if x['status'] in ('waiting', 'verifying')])
        return self.view(self._get(attempt_id))

    def advance(self, attempt_id):
        """Claude: the contract's order, once. Codex: settle from the CLI's status. Returns the code-free view."""
        a = self._get(attempt_id)
        if a is None: raise FAC.Refused(404, 'That sign-in attempt no longer exists.')
        # Open to anyone who can open this Studio: it only settles what's true (a page may refresh someone else's sign-in's status); it never takes a code.
        if a['provider'] == 'codex': return self._advance_codex(a)
        if a['status'] == 'verifying': return self.reconcile(attempt_id)
        if a['status'] != 'waiting' or a.get('codeReturn') != 'inbox': return self.view(a)
        # 1. reconcile the exact owned terminal, the attempt and its status
        if not self._alive(a.get('pane')):
            self._end(a.get('pane'))
            return self.view(self._settle(attempt_id, 'waiting', status='failed', failure={'reason': 'login_process_ended'}, verificationUrl=None)[0])
        # 2. verifying first, so a crash after this point is reconciled and never replayed. Only from waiting: if another check, an
        #    expiry or a start settled it meanwhile, this one stops here and never consumes or types.
        now_rec, wrote = self._settle(attempt_id, 'waiting', status='verifying', verifyingAt=_iso(self.clock()))
        if not wrote: return self.view(now_rec)
        try: code = FAC.consume(attempt_id, handoff=self.handoff, clock=self.clock)   # 3. the code in memory; receipt on disk
        except FAC.Refused:
            return self.reconcile(attempt_id)
        # 4. recheck: superseded since? Then the code is never typed anywhere.
        if (self._get(attempt_id) or {}).get('status') != 'verifying':
            del code; return self.view(self._get(attempt_id))
        # 5. submit ONCE to that exact terminal
        sent = self._tmux('send-keys', '-t', f"={a['pane']}:", '-l', code).returncode == 0 and \
            self._tmux('send-keys', '-t', f"={a['pane']}:", 'Enter').returncode == 0
        del code
        if not sent: return self.reconcile(attempt_id)
        # 6. wait for the login to finish, then judge from the CLI's own status
        end = time.time() + VERIFY_WAIT_S
        while time.time() < end and self._alive(a['pane']): time.sleep(0.2)
        return self.reconcile(attempt_id)

    def reconcile(self, attempt_id, screen_ended=None):
        """Settle a verifying Claude attempt. Verified needs the LOGIN'S OWN completion (exit 0) plus the identity; the CLI's status
        alone never verifies, because the box may already be signed in from an earlier login. Never types,
        never replays; unknown stays verifying."""
        a = self._get(attempt_id)
        if a is None or a['status'] != 'verifying': return self.view(a)
        ex = self._exit(a.get('pane'), a)
        if ex is None: return self.view(a)                                         # still running
        if ex not in (0, 'gone'):
            self._end(a.get('pane'))
            return self.view(self._settle(attempt_id, 'verifying', status='failed', failure={'reason': 'code_rejected'}, verificationUrl=None)[0])
        # The login ran in its own scratch config dir, so the CLI's status there speaks for THIS login only.
        scratch = self._scratch(attempt_id, 'claude')
        signed_in, account = self._status('claude', scratch)
        if signed_in is None or (signed_in and not account): return self.view(a)        # status unknown: stay verifying
        if not signed_in:
            if ex == 'gone': return self.view(a)       # no exit status and nothing to see: can't tell, so it stays verifying
            self._end(a.get('pane')); shutil.rmtree(scratch, ignore_errors=True)
            return self.view(self._settle(attempt_id, 'verifying', status='failed', failure={'reason': 'code_rejected'}, verificationUrl=None)[0])
        want = (a.get('intendedAccount') or '').lower()
        if want and account.lower() != want:
            # The CLI signed in as someone else: nothing was saved and the agents' sign-in is unchanged.
            self._end(a.get('pane')); shutil.rmtree(scratch, ignore_errors=True)
            return self.view(self._settle(attempt_id, 'verifying', status='failed', failure={'reason': 'signed_in_as_other_account'}, account=account, verificationUrl=None)[0])
        fd = self._lock()
        try:
            now_rec = self._get(attempt_id)
            placed = self._claude_place(now_rec) if (now_rec and now_rec['status'] == 'verifying') else None
        finally: os.close(fd)
        self._end(a.get('pane'))
        if placed and placed.get('other'):
            shutil.rmtree(scratch, ignore_errors=True)
            return self.view(self._settle(attempt_id, 'verifying', status='failed', failure={'reason': 'signed_in_as_other_account'}, account=placed['other'], ambiguous=placed.get('ambiguous') is True, verificationUrl=None)[0])
        if not placed:
            return self.view(self._settle(attempt_id, 'verifying', status='failed', failure={'reason': 'verification_unavailable'}, verificationUrl=None)[0])
        v = self._settle(attempt_id, 'verifying', status='verified', verifiedAt=_iso(self.clock()), account=placed.get('label') or account, accountId=placed['accountId'], activation=placed.get('activation'), verificationUrl=None)[0]
        shutil.rmtree(scratch, ignore_errors=True)   # its copy of the new credentials is not kept
        return self.view(v)

    def _advance_codex(self, a):
        """Settle a Codex device sign-in from the login's own result. Unknown (its status can't be read) stays verifying with its
        terminal kept, and is settled by a later check; nothing is replayed."""
        if a['status'] not in ('waiting', 'verifying'): return self.view(a)
        ex = self._exit(a.get('pane'), a)
        if ex is None: return self.view(a)                                        # the person hasn't approved yet
        if ex not in (0, 'gone'):
            self._end(a.get('pane'))
            # Its device code ends at 15 minutes and the login with it: at or past expiresAt that's the code running out (expired).
            exp = FAC._ts(a.get('expiresAt'))
            ran_out = exp is not None and self.clock() >= exp - 30
            return self.view(self._settle(a['attemptId'], a['status'], status='failed', failure={'reason': 'login_process_ended'}, **({'expired': True} if ran_out else {}), verificationUrl=None, userCode=None)[0])
        # The login ended on its own: only now does what it wrote in its scratch home replace the agents' sign-in, and only while
        # this attempt is still open, checked under the same lock as superseding an attempt.
        fd = self._lock()
        try:
            now_rec = self._get(a['attemptId'])
            placed = self._place(now_rec) if (now_rec and now_rec['status'] in ('waiting', 'verifying')) else None
        finally: os.close(fd)
        if placed and placed.get('other'):
            # A re-authentication that came back as a different account: nothing was saved or replaced.
            self._end(a.get('pane')); shutil.rmtree(self._scratch(a['attemptId']), ignore_errors=True)
            return self.view(self._settle(a['attemptId'], a['status'], status='failed', failure={'reason': 'signed_in_as_other_account'}, account=placed['other'], ambiguous=placed.get('ambiguous') is True, verificationUrl=None, userCode=None)[0])
        promoted = bool(placed)
        # Only when this login's account became the one the seats use does the CLI's status in their home speak for it.
        signed_in = self._status('codex')[0] if (promoted and placed.get('active')) else (True if promoted else self._status('codex')[0])
        if signed_in is None or (ex == 'gone' and not promoted):
            # The login ended but this box can't confirm it yet: verifying, terminal kept, settled by a later check.
            return self.view(a if a['status'] == 'verifying' else self._settle(a['attemptId'], 'waiting', status='verifying', verifyingAt=_iso(self.clock()), verificationUrl=None, userCode=None)[0])
        self._end(a.get('pane'))
        if signed_in and promoted:
            # Verified needs THIS login's own credentials in place: an earlier sign-in alone never verifies a new attempt.
            v = self._settle(a['attemptId'], a['status'], status='verified', verifiedAt=_iso(self.clock()), account=placed.get('label'), accountId=placed.get('accountId'), verificationUrl=None, userCode=None)[0]
            shutil.rmtree(self._scratch(a['attemptId']), ignore_errors=True)   # its copy of the new credentials is not kept
            return self.view(v)
        return self.view(self._settle(a['attemptId'], a['status'], status='failed', failure={'reason': 'verification_unavailable'}, verificationUrl=None, userCode=None)[0])

    def expire_open(self):
        """Settle every open ('waiting') sign-in whose link has expired, so the page offers a fresh start instead of an old paste box.
        A Codex one first gets its own result (it may have been approved and never checked). Anything still waiting past its
        expiresAt has its own login ended and fails with login_process_ended (the page words that as an expired link). The record
        stays in the history (nothing in it is deleted), no code is typed, and a code already received stays for the sweep. Codex
        scratch homes of attempts that are no longer open are removed."""
        now = self.clock()
        for a in [x for x in self._read()['attempts'] if x['status'] == 'waiting']:
            exp = FAC._ts(a.get('expiresAt'))
            if exp is None or exp > now: continue
            if a['provider'] == 'codex' and self._advance_codex(a)['status'] != 'waiting': continue
            # Still open (a start, a check or another read may have settled it meanwhile, and then this writes nothing).
            # expired: the page says the link ran out (and offers a fresh start), not that the sign-in stopped by itself.
            if self._settle(a['attemptId'], 'waiting', status='failed', failure={'reason': 'login_process_ended'}, expired=True, verificationUrl=None, userCode=None)[1]:
                self._end(a.get('pane'))
        # Codex scratch homes of attempts that are no longer open (ended, expired, refused or replaced) are removed here, on the read,
        # under the one lock: a start creates its scratch home and publishes its attempt inside that lock, so a read can never remove
        # the scratch home of an attempt it hasn't seen yet.
        fd = self._lock()
        try: self._drop_scratch(keep={x['attemptId'] for x in self._read()['attempts'] if x['status'] in ('waiting', 'verifying')})
        finally: os.close(fd)

    def sweep(self):
        """The code-return module's sweep (unclaimed codes older than 15 min become code-free receipts), and those attempts marked failed."""
        r = FAC.sweep(handoff=self.handoff, clock=self.clock)
        for x in r.get('expired', []):
            a = self._get(x['attemptId'])
            if a and a['status'] == 'waiting':
                if self._settle(x['attemptId'], 'waiting', status='failed', failure={'reason': 'code_not_picked_up'}, verificationUrl=None)[1]: self._end(a.get('pane'))
        return {'expired': len(r.get('expired', [])), 'malformed': len(r.get('malformed', []))}

    # ---- what the Studio shows: code-free, credential-free, reasons from the closed list only
    def _stale(self, a):
        """Still verifying VERIFY_STALE_S after its code was taken: the login didn't finish (lost to a restart, say)."""
        if not a or a.get('status') != 'verifying' or not a.get('verifyingAt'): return False
        try: return self.clock() - datetime.fromisoformat(a['verifyingAt'].replace('Z', '+00:00')).timestamp() > VERIFY_STALE_S
        except (TypeError, ValueError): return False

    def view(self, a):
        if a is None: return None
        reason = (a.get('failure') or {}).get('reason')
        # Anyone who can open this Studio sees an open sign-in's link and code, so anyone can finish it (this machine's accounts, not one person's).
        mine = self._mine(a)
        open_ = a['status'] == 'waiting'
        # A sign-in still verifying after VERIFY_STALE_S didn't finish (its login was lost, e.g. to a restart): the page offers Start again.
        stale = self._stale(a)
        interrupted = stale and not self._exists(a.get('pane'))
        return {'attemptId': a['attemptId'], 'provider': a['provider'], 'flow': a.get('flow'), 'status': a['status'],
                'createdAt': a.get('createdAt'), 'expiresAt': a.get('expiresAt'), 'verifiedAt': a.get('verifiedAt'),
                'link': a.get('verificationUrl') if open_ and mine else None, 'userCode': a.get('userCode') if open_ and mine else None,
                'takesPastedCode': open_ and mine and a.get('codeReturn') == 'inbox',
                # The page offers Cancel only when this says so, so a page newer than this provider never shows a link it can't keep.
                'canCancel': open_ and mine,
                # who started it (the verified e-mail, or None), so a page can show each person their own sign-in steps
                'by': a.get('by') if isinstance(a.get('by'), str) else None,
                # Codex: 'mode' add|reauth, the pool account a reauth must come back as, and once settled the account it signed in as.
                'account': a.get('account'), 'accountId': a.get('accountId'), 'mode': a.get('mode'), 'target': a.get('target'),
                'intendedAccount': a.get('intendedAccount'), 'reason': reason if reason in REASONS else ('failed' if reason else None),
                'ambiguous': a.get('ambiguous') is True,
                # A failed sign-in whose link ran out (expiresAt passed while it waited), as opposed to a login that ended by itself.
                'expired': a['status'] == 'failed' and a.get('expired') is True,
                # Claude only, once verified: set | not_requested | failed | unfinished (None for older records and Codex).
                'activation': a.get('activation') if a.get('activation') in ('set', 'not_requested', 'failed', 'unfinished') else None,
                **({'stale': True, 'interrupted': interrupted} if stale else {})}

    def list(self): return [self.view(a) for a in self._read()['attempts']]

    def env_tokens(self):
        """The providers whose agents run on a token set where OpenRig runs, on Core's word only: SIGNIN_AGENT_ENV_TOKENS lists the env var
        NAMES Core passes to the seats (allowlisted, known, set at daemon start; never a value). Other ways a seat might get a token aren't
        reported, so nothing is claimed for them."""
        raw = (os.environ if self.env is None else self.env).get('SIGNIN_AGENT_ENV_TOKENS', '')
        names = {n for n in raw.split(',') if ENV_NAME.fullmatch(n)}
        return {p for p, ns in TOKEN_ENV.items() if names & ns}

    def current(self):
        """What the box is signed in as NOW, per provider, from the CLI's own status (the page's headline; a newer failed attempt
        is a second line). Codex's status names no account. Unknown is None, never 'not signed in'. A provider whose agents run on a token
        from the environment is signed in that way (via: 'token'): the token wins over a stored sign-in, and there's nothing to sign in to."""
        out, attempts, tokens = {}, self._read()['attempts'], self.env_tokens()
        for p in PROVIDERS:
            if p in tokens:
                out[p] = {'signedIn': True, 'via': 'token', 'account': None, 'since': None}
                continue
            signed_in, account = self._status(p) if not (p == 'claude' and self._claude_journal().exists()) else (None, None)   # mid-change: unknown
            last = next((x for x in sorted(attempts, key=lambda x: x.get('verifiedAt') or '', reverse=True)
                         if x['provider'] == p and x.get('verifiedAt') and (p == 'codex' or (x.get('account') or '').lower() == (account or '').lower())), None)
            out[p] = {'signedIn': signed_in, 'account': account if p == 'claude' else None, 'since': last.get('verifiedAt') if (last and signed_in) else None}
        return out


def main(argv):
    """CLI for the box's operator seat and the Studio's provider: start <claude|codex> [email] [--replaces <id>] [--mode add|reauth]
    [--account <accountId>] | submit <id> (code on stdin) | advance <id> | reconcile <id> | sweep | list | use <accountId> |
    remove <accountId> | signout <accountId>. SIGNIN_BY (a verified e-mail) is who is acting, recorded as who added an account;
    SIGNIN_OWNER=0 says they aren't this machine's owner (a record only; anyone who can open this Studio may change every account). JSON out; a refusal is
    {"refused": status, "message": ...}, never a code or a token."""
    cmd, args = (argv[0] if argv else 'list'), argv[1:]
    opts = {}
    if cmd == 'start':
        for flag in ('--replaces', '--mode', '--account'):
            if flag in args:
                i = args.index(flag); opts[flag[2:]] = args[i + 1] if i + 1 < len(args) else ''; args = args[:i] + args[i + 2:]
    try:
        k = bindings(os.environ)
        b = Box(os.environ['SIGNIN_HOME'], os.environ['SIGNIN_MACHINE'], socket=os.environ.get('SIGNIN_TMUX_SOCKET', 'openrig-signin'),
                claude=k['SIGNIN_CLAUDE'], codex=k['SIGNIN_CODEX'], agent_home=k['SIGNIN_AGENT_HOME'], codex_home=k['SIGNIN_CODEX_HOME'],
                claude_config_dir=k['SIGNIN_CLAUDE_CONFIG_DIR'], claude_agents_env=k['SIGNIN_CLAUDE_AGENTS_ENV'],
                **actor_of(os.environ))
        if cmd == 'list': b.expire_open(); b.tidy()   # the page's read settles any open sign-in whose link has expired, and tidies (_housekeep)
        out = (b.start(args[0], args[1] if len(args) > 1 else None, opts.get('replaces'), opts.get('mode') or 'add', opts.get('account'), os.environ.get('SIGNIN_BY'))
               if cmd == 'start' else b.submit(args[0], sys.stdin.readline().strip()) if cmd == 'submit'
               else b.advance(args[0]) if cmd == 'advance' else b.cancel(args[0]) if cmd == 'cancel' else b.reconcile(args[0]) if cmd == 'reconcile' else b.sweep() if cmd == 'sweep'
               else b.use(args[0] if args else '') if cmd == 'use' else b.remove(args[0] if args else '') if cmd == 'remove'
               else b.signout(args[0] if args else '', anyway='--anyway' in args[1:]) if cmd == 'signout' else b.signout_other(args[0] if args else '', anyway='--anyway' in args[1:]) if cmd == 'signout-other'
               else {'attempts': b.list(), 'current': b.current(), 'accounts': {'codex': b.accounts(), 'codexOther': b.other_active(), 'codexOtherKind': b.other_kind(), 'claude': b.accounts('claude'), 'claudeOther': b.claude_other_active(),
                                                                          'codexSignedOutHere': b.signed_out_here('codex'), 'claudeSignedOutHere': b.signed_out_here('claude'),
                                                                          'signoutEnds': True}})   # Sign out ends the sign-in at the provider (the page's confirm says so only then)
    except FAC.Refused as e: out = {'refused': e.code, 'message': str(e), **({'kind': e.kind} if getattr(e, 'kind', None) else {})}
    print(json.dumps(out))


if __name__ == '__main__':
    main(sys.argv[1:])
