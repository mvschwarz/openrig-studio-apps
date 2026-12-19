// Reserve and consume a pasted browser sign-in code exactly once.
//
// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
// The code is a credential; only code-free receipts remain after consumption or expiry.
//
// One private inbox beside the handoff file: signin-inbox/<attemptId>.json (directory 0700, file 0600, owned by this user).
// That PATHNAME is the attempt's permanent reservation:
//   - submit() creates it ONCE, complete, with the code (created by link(2) from a finished temp file, so it never exists
//     half-written and can never be overwritten). Any existing reservation, including a code-free receipt or a malformed file,
//     refuses a second submission. A duplicate never becomes another stdin write.
//   - The controller consumes it: the code is read in memory and the same file is atomically replaced by a CODE-FREE receipt
//     (state consumed). The expiry pass replaces an unclaimed one by a code-free receipt (state expired). Nothing deletes it.
//   - Every replacement keeps the file's mtime at the original receivedAt, so a reader can date "code received" from lstat
//     alone without opening the file, and a redaction never looks like a new submission.
// Consume and sweep share one exclusive lock, so a code is claimed or expired, never both.
//
// An attempt takes a pasted code only when the controller has written codeReturn: "inbox" on it (it will consume it).
// submit() runs behind the caller's Origin allow-list and verified owner gate. consume() and sweep() are plain functions with no
// scheduler of their own. Nothing here starts, polls or completes a login, or writes the handoff file.
//
// Everything here is synchronous: one controller process does one thing at a time, and a lock is held across plain file calls.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { isIPv6 } from "node:net";

const C = fs.constants;
// A whole-string match, as a fullmatch: no partial match ever passes.
const full = (src) => new RegExp(`^(?:${src})$`);

export const SCHEMA = "openrig.signin-code-return.v1";
export const ATTEMPT = full("[A-Za-z0-9][A-Za-z0-9._:-]{0,79}");
export const INSTANCE = full("[A-Za-z0-9][A-Za-z0-9._-]{0,79}");
export const SESSION = full("[a-z][a-z0-9-]*@[a-z][a-z0-9-]*(?:@[a-z0-9-]+)?");
const PART = full("[A-Za-z0-9._~-]+");
// Browser-code-return endpoints, exactly as the installed Claude CLI builds them (host and path, as written).
const AUTHORIZE = new Set([
  "claude.com\n/cai/oauth/authorize",
  "platform.claude.com\n/oauth/authorize",
]);
const AUTHORIZE_OPAQUE = new Set(["claude.ai\n/oauth/authorize"]);
const OPAQUE_STATE = full("z-([A-Za-z0-9_-]{43})");
export const MAX_CODE = 1024,
  MAX_HALF = 512;
// Per sweep: files OPENED (rotating, fair). Names are always listed in full; past LIST_WARN the sweep says so, but never
// truncates (a cap on listing strands a code).
export const MAX_READS = 256,
  LIST_WARN = 20000;
export const RECEIPT_MODE = 0o400; // code-free receipts are read-only: a sweep skips them without opening them
export const EXPIRE_AFTER_S = 900; // the controller's handling policy for an unclaimed code; not the provider's code expiry
// Bounded failure reasons the controller writes to the handoff's failure.reason (never raw CLI or exception text).
export const FAILURE_REASONS = Object.freeze([
  "code_not_picked_up",
  "code_rejected",
  "signed_in_as_other_account",
  "login_process_ended",
  "verification_unavailable",
  "superseded",
]);

export class Refused extends Error {
  constructor(code, msg) {
    super(msg);
    this.name = "Refused";
    this.code = code;
  }
}

// A value that isn't what it must be: JSON that doesn't parse, bytes that aren't UTF-8, a time that isn't one.
export class ValueError extends Error {
  constructor(msg) {
    super(msg);
    this.name = "ValueError";
  }
}

// A failed system call (a file that isn't there, a folder that can't be written, a program that can't start).
export const isOSError = (e) =>
  e instanceof Error && typeof e.code === "string" && typeof e.errno === "number";

const UTF8 = new TextDecoder("utf-8", { fatal: true });
// JSON from bytes (strict UTF-8) or text; throws ValueError when it isn't JSON, TypeError when it isn't bytes or text.
export function loads(raw) {
  let text;
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    try {
      text = UTF8.decode(raw);
    } catch {
      throw new ValueError("not UTF-8");
    }
  } else if (typeof raw === "string") text = raw;
  else throw new TypeError("expected bytes or text");
  try {
    return JSON.parse(text);
  } catch {
    throw new ValueError("not JSON");
  }
}

export const isDict = (o) => o !== null && typeof o === "object" && !Array.isArray(o);
// dict.get: an own key only, never something inherited from Object.prototype.
export const get = (o, k) => (isDict(o) && Object.hasOwn(o, k) ? o[k] : undefined);
export const randomHex = (n) => randomBytes(n).toString("hex");

const SLEEPER = new Int32Array(new SharedArrayBuffer(4));
// A synchronous pause (this process has nothing else to do meanwhile).
export const sleep = (seconds) => Atomics.wait(SLEEPER, 0, 0, Math.max(0, seconds * 1000));

// "YYYY-MM-DDTHH:MM:SS(.ffffff)(Z|±HH:MM)": the timestamp, or null when it isn't a time. A time with no offset is local time.
const ISO =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?)?(Z|[+-]\d{2}(?::?\d{2}(?::?\d{2}(?:\.\d{1,6})?)?)?)?$/;
export function ts(s) {
  const m = ISO.exec(String(s ?? "None"));
  if (!m) return null;
  const [Y, M, D, H, Mi, S] = [m[1], m[2], m[3], m[4] ?? "0", m[5] ?? "0", m[6] ?? "0"].map(Number);
  const frac = m[7] ? Number(`0.${m[7].slice(0, 6)}`) : 0;
  const days = new Date(Date.UTC(Y, M, 0)).getUTCDate();
  // 24:00:00 is the next day's midnight; any other hour past 23 isn't a time.
  const midnight = H === 24 && Mi === 0 && S === 0 && frac === 0;
  if (M < 1 || M > 12 || D < 1 || D > days || (H > 23 && !midnight) || Mi > 59 || S > 59 || Y < 1)
    return null;
  const tz = m[8];
  if (!tz) {
    const local = new Date(Y, M - 1, D, H, Mi, S);
    local.setFullYear(Y);
    return local.getTime() / 1000 + frac;
  }
  let offset = 0;
  if (tz !== "Z") {
    const t = /^([+-])(\d{2})(?::?(\d{2}))?(?::?(\d{2}))?/.exec(tz);
    const [oh, om = "0", os = "0"] = [t[2], t[3], t[4]];
    if (Number(oh) > 23 || Number(om) > 59 || Number(os) > 59) return null;
    offset = (t[1] === "-" ? -1 : 1) * (Number(oh) * 3600 + Number(om) * 60 + Number(os));
  }
  const utc = new Date(Date.UTC(Y, M - 1, D, H, Mi, S));
  utc.setUTCFullYear(Y);
  return utc.getTime() / 1000 + frac - offset;
}

// A UTC timestamp with milliseconds, as every record here writes it: 2026-01-02T03:04:05.678Z.
export function iso(t) {
  const ms = Math.floor(Math.round(t * 1e6) / 1000);
  return new Date(ms).toISOString();
}

export const inboxDir = (handoff) => path.join(path.dirname(String(handoff)), "signin-inbox");

const ownedPrivate = (st) => st.uid === process.getuid() && (st.mode & 0o077) === 0;

// The inbox must be a real directory, owned by this user, closed to everyone else.
function safeDir(d, create = false) {
  if (create) {
    try {
      fs.mkdirSync(d, { mode: 0o700 });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  const st = fs.lstatSync(d);
  if (!st.isDirectory() || !ownedPrivate(st))
    throw new Refused(503, "The private sign-in inbox isn't safe to use; nothing was stored.");
}

// The reservation for one attempt: null if absent, else its lstat (a symlink or non-regular file is unsafe, not absent).
function reservation(d, aid) {
  let st;
  try {
    st = fs.lstatSync(path.join(d, `${aid}.json`));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  if (!st.isFile() || !ownedPrivate(st))
    throw new Refused(
      409,
      "This sign-in's private record isn't a plain private file; nothing was stored.",
    );
  return st;
}

const tmpName = (d, aid) =>
  path.join(d, `.${aid}.${process.pid}.${process.hrtime.bigint()}.${randomHex(2)}.tmp`);

// A new file with exactly these bytes, written and flushed to disk before it is closed.
function writeExclusive(file, text, mode) {
  const fd = fs.openSync(file, C.O_WRONLY | C.O_CREAT | C.O_EXCL, mode);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Create <aid>.json complete or not at all: a finished 0600 temp file, then link(2), which fails if the name exists.
// Done under the inbox lock: a writer that dies mid-way leaves the lock to be taken over (its process is gone), so any temp
// file a sweep finds while holding the lock is an orphan, never a live writer's, and the sweep removes it.
function writeNew(d, aid, record) {
  const lock = new ExclusiveLock(path.join(d, ".lock")).acquire();
  try {
    const tmp = tmpName(d, aid);
    writeExclusive(tmp, JSON.stringify(record), 0o600);
    let linked = null;
    try {
      fs.linkSync(tmp, path.join(d, `${aid}.json`));
    } catch (e) {
      linked = e;
    }
    // The temp name goes whether or not the link was made (a failure to remove it wins over the link's own answer).
    try {
      fs.unlinkSync(tmp);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    if (linked !== null) {
      if (linked.code === "EEXIST")
        throw new Refused(409, "A code for this sign-in was already received.");
      throw linked;
    }
    const t = ts(record.receivedAt);
    fs.utimesSync(path.join(d, `${aid}.json`), t, t);
  } finally {
    lock.release();
  }
}

// Atomically replace the same reservation (never unlink it) with a code-free receipt: read-only (0400), its mtime kept at
// the original receivedAt.
function replace(d, aid, record, receivedAt) {
  const tmp = tmpName(d, aid);
  writeExclusive(tmp, JSON.stringify(record), 0o600);
  fs.chmodSync(tmp, RECEIPT_MODE);
  const t = ts(receivedAt);
  fs.utimesSync(tmp, t, t);
  fs.renameSync(tmp, path.join(d, `${aid}.json`));
}

// ---- One exclusive lock between processes (Node has no flock): a lock FILE that exists only while it is held.
// Taking it: a finished private claim file is linked to the lock's name with link(2), which fails while the name exists, so the
// lock never exists half-written and only one taker wins. The claim's name ends in ".claim", never ".tmp", so an inbox sweep
// never mistakes a waiter's claim for an orphan. Waiting is blocking, as flock(LOCK_EX) is.
// A holder that died (a crash, a kill) releases it the way flock does when its process ends: the lock records its holder's pid,
// and a lock whose holder is gone is taken over. So is one held past LOCK_MAX_HOLD_S, which no holder here ever reaches (every
// action under a lock is bounded well inside it), so a reused pid can't hold a dead holder's lock for ever; and so is a lock file
// that isn't a holder record at all (an empty lock file an earlier controller left beside its handoff, say).
// Taking over is done by one waiter at a time, under a short guard (a ".break" directory), and removes the lock only if it is
// still the very one that was seen to be stale, so a live holder's lock is never removed.
const LOCK_SCHEMA = "openrig.signin-lock.v1";
export const LOCK_MAX_HOLD_S = 600;
const BREAK_GUARD_STALE_S = 30;

export function pidAlive(pid) {
  if (pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== "ESRCH";
  }
}

function lockHolder(file) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  if (!st.isFile()) throw new Error(`the lock ${path.basename(file)} isn't a plain file`);
  let rec = null;
  try {
    rec = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    // A lock that can't be read right now (out of file handles, say) is a holder of unknown standing: never taken over on that.
    if (!(e instanceof SyntaxError))
      return { ino: st.ino, dev: st.dev, token: null, unreadable: true };
  }
  const valid =
    isDict(rec) &&
    rec.schema === LOCK_SCHEMA &&
    Number.isInteger(rec.pid) &&
    rec.pid > 0 &&
    typeof rec.token === "string" &&
    typeof rec.at === "number";
  return valid ? { ino: st.ino, dev: st.dev, ...rec } : { ino: st.ino, dev: st.dev, token: null };
}

const lockStale = (h) =>
  !h.unreadable &&
  (h.token === null || !pidAlive(h.pid) || Date.now() - h.at > LOCK_MAX_HOLD_S * 1000);

const sameHolder = (a, b) =>
  a !== null &&
  b !== null &&
  (a.token === null ? b.token === null && a.ino === b.ino && a.dev === b.dev : a.token === b.token);

// Remove a stale lock if it is still the one seen. True when the guard was taken (the caller retries at once).
function breakStale(file, seen) {
  const guard = `${file}.break`;
  try {
    fs.mkdirSync(guard, { mode: 0o700 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    try {
      if (Date.now() - fs.lstatSync(guard).mtimeMs > BREAK_GUARD_STALE_S * 1000)
        fs.rmdirSync(guard);
    } catch {}
    return false;
  }
  try {
    if (sameHolder(lockHolder(file), seen)) {
      try {
        fs.unlinkSync(file);
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
  } finally {
    try {
      fs.rmdirSync(guard);
    } catch {}
  }
  return true;
}

// For tests: the lock's holder read and its take-over, so a test can change the holder between the two.
export { lockHolder as _lockHolder, breakStale as _breakStale };

export class ExclusiveLock {
  constructor(file) {
    this.path = String(file);
    this.token = null;
  }

  acquire() {
    const token = `${process.pid}.${randomHex(8)}`;
    const claim = `${this.path}.${token}.claim`;
    writeExclusive(
      claim,
      JSON.stringify({ schema: LOCK_SCHEMA, pid: process.pid, token, at: Date.now() }),
      0o600,
    );
    try {
      let wait = 0.002;
      for (;;) {
        // `at` is when the lock is taken, not when the wait began: restamped just before each try, so a holder that waited is never
        // taken over sooner than one that didn't (the claim is ours alone until it's linked in).
        fs.writeFileSync(
          claim,
          JSON.stringify({ schema: LOCK_SCHEMA, pid: process.pid, token, at: Date.now() }),
        );
        try {
          fs.linkSync(claim, this.path);
          this.token = token;
          this.dropDeadClaims();
          return this;
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
        }
        const holder = lockHolder(this.path);
        if (holder === null) continue;
        if (lockStale(holder) && breakStale(this.path, holder)) continue;
        sleep(wait);
        wait = Math.min(wait * 2, 0.05);
      }
    } finally {
      try {
        fs.unlinkSync(claim);
      } catch {}
    }
  }

  // A waiter that was killed while it waited leaves its claim (<lock>.<pid>.<hex>.claim); the next holder removes those whose
  // process is gone. A live waiter's claim is never touched.
  dropDeadClaims() {
    const dir = path.dirname(this.path),
      base = `${path.basename(this.path)}.`;
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {}
    for (const n of names) {
      const m = n.startsWith(base) ? /^(\d+)\.[0-9a-f]+\.claim$/.exec(n.slice(base.length)) : null;
      if (m && !pidAlive(Number(m[1]))) {
        try {
          fs.unlinkSync(path.join(dir, n));
        } catch {}
      }
    }
  }

  // Only this holder's own lock is removed: one taken over (and taken again by someone else) is never removed from here.
  release() {
    if (this.token === null) return;
    const token = this.token;
    this.token = null;
    let h = null;
    try {
      h = lockHolder(this.path);
    } catch {}
    if (h && h.token === token) {
      try {
        fs.unlinkSync(this.path);
      } catch {}
    }
  }
}

function attempts(handoff) {
  let d;
  try {
    d = loads(fs.readFileSync(handoff));
  } catch (e) {
    if (e.code === "ENOENT") throw new Refused(404, "No sign-in is waiting.");
    if (isOSError(e) || e instanceof ValueError)
      throw new Refused(503, "The sign-in handoff can't be read right now; nothing was stored.");
    throw e;
  }
  if (!isDict(d) || get(d, "schema") !== "openrig.signin-handoff.v1" || !Array.isArray(d.attempts))
    throw new Refused(503, "The sign-in handoff has an unknown shape; nothing was stored.");
  return d.attempts.filter(isDict);
}

// ---- A URL split exactly as the CLI's link is checked here: scheme, netloc, path, query and fragment, as written (no
// normalising of the path or the host beyond lower-casing it), so a link passes only when it is literally the endpoint.
const SCHEME_CHARS = /^[A-Za-z0-9+.-]$/;
export function urlsplit(url) {
  // eslint-disable-next-line no-control-regex
  url = url.replace(/^[\x00-\x20]+/, "").replace(/[\t\r\n]/g, "");
  let scheme = "",
    netloc = "",
    query = "",
    fragment = "";
  const i = url.indexOf(":");
  if (
    i > 0 &&
    /^[A-Za-z]$/.test(url[0]) &&
    [...url.slice(0, i)].every((c) => SCHEME_CHARS.test(c))
  ) {
    scheme = url.slice(0, i).toLowerCase();
    url = url.slice(i + 1);
  }
  if (url.slice(0, 2) === "//") {
    let delim = url.length;
    for (const c of "/?#") {
      const w = url.indexOf(c, 2);
      if (w >= 0) delim = Math.min(delim, w);
    }
    netloc = url.slice(2, delim);
    url = url.slice(delim);
    if (netloc.includes("[") !== netloc.includes("]")) throw new ValueError("Invalid IPv6 URL");
    if (netloc.includes("[")) checkBracketedNetloc(netloc);
  }
  const h = url.indexOf("#");
  if (h >= 0) {
    fragment = url.slice(h + 1);
    url = url.slice(0, h);
  }
  const q = url.indexOf("?");
  if (q >= 0) {
    query = url.slice(q + 1);
    url = url.slice(0, q);
  }
  const at = netloc.lastIndexOf("@");
  const userinfo = at >= 0 ? netloc.slice(0, at) : null;
  const hostinfo = at >= 0 ? netloc.slice(at + 1) : netloc;
  let username = null,
    password = null;
  if (userinfo !== null) {
    const c = userinfo.indexOf(":");
    username = c >= 0 ? userinfo.slice(0, c) : userinfo;
    password = c >= 0 ? userinfo.slice(c + 1) : null;
  }
  let hostname, port;
  const br = hostinfo.indexOf("[");
  if (br >= 0) {
    const bracketed = hostinfo.slice(br + 1);
    const close = bracketed.indexOf("]");
    hostname = close >= 0 ? bracketed.slice(0, close) : bracketed;
    const rest = close >= 0 ? bracketed.slice(close + 1) : "";
    const c = rest.indexOf(":");
    port = c >= 0 ? rest.slice(c + 1) : "";
  } else {
    const c = hostinfo.indexOf(":");
    hostname = c >= 0 ? hostinfo.slice(0, c) : hostinfo;
    port = c >= 0 ? hostinfo.slice(c + 1) : "";
  }
  if (hostname) {
    const pct = hostname.indexOf("%");
    hostname =
      pct >= 0
        ? hostname.slice(0, pct).toLowerCase() + hostname.slice(pct)
        : hostname.toLowerCase();
  } else hostname = null;
  let portNumber = null;
  if (port) {
    if (!/^[0-9]+$/.test(port)) throw new ValueError("Port could not be cast to integer value");
    portNumber = Number(port);
    if (portNumber > 65535) throw new ValueError("Port out of range 0-65535");
  }
  return {
    scheme,
    netloc,
    path: url,
    query,
    fragment,
    username,
    password,
    hostname,
    port: portNumber,
  };
}

// A bracketed host must be an IPv6 address (or an IPvFuture literal), with nothing before the bracket and only a port after it.
function checkBracketedNetloc(netloc) {
  const hostport = netloc.slice(netloc.lastIndexOf("@") + 1);
  const br = hostport.indexOf("[");
  if (br < 0) return;
  if (br > 0) throw new ValueError("Invalid IPv6 URL");
  const bracketed = hostport.slice(br + 1),
    close = bracketed.indexOf("]");
  const host = close >= 0 ? bracketed.slice(0, close) : bracketed;
  const port = close >= 0 ? bracketed.slice(close + 1) : "";
  if (port && !port.startsWith(":")) throw new ValueError("Invalid IPv6 URL");
  const ok = host.startsWith("v") ? /^v[a-fA-F0-9]+\..+$/s.test(host) : isIPv6(host);
  if (!ok) throw new ValueError("Invalid bracketed host");
}

// Percent-decoding of a query part ("+" is a space), with bytes that aren't UTF-8 replaced.
function unquote(s) {
  s = s.replace(/\+/g, " ");
  return s.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) =>
    Buffer.from(run.replace(/%/g, ""), "hex").toString("utf8"),
  );
}

// The values of one name in a query string, blank values kept.
function queryValues(query, name) {
  const out = [];
  if (!query) return out;
  for (const nv of query.split("&")) {
    if (!nv) continue;
    const eq = nv.indexOf("=");
    const [k, v] = eq >= 0 ? [nv.slice(0, eq), nv.slice(eq + 1)] : [nv, ""];
    if (unquote(k) === name) out.push(unquote(v));
  }
  return out;
}

// The attempt's own state: its link must be an exact browser-code-return endpoint with exactly one non-empty state.
export function urlState(url) {
  if (typeof url !== "string") return null;
  let u;
  try {
    u = urlsplit(url);
  } catch (e) {
    if (e instanceof ValueError) return null;
    throw e;
  }
  if (u.scheme !== "https" || u.username || u.password || u.port || u.fragment) return null;
  const where = `${u.hostname}\n${u.path}`;
  if (AUTHORIZE_OPAQUE.has(where)) {
    const m = OPAQUE_STATE.exec(u.query);
    return m ? m[1] : null;
  }
  if (!AUTHORIZE.has(where)) return null;
  const states = queryValues(u.query, "state");
  return states.length === 1 && states[0] && PART.test(states[0]) ? states[0] : null;
}

// authorizationCode#state, the line the CLI reads from stdin: exactly one '#', both halves non-empty, a safe charset.
export function checkCode(code) {
  if (typeof code !== "string") return null;
  const n = [...code].length;
  if (n < 3 || n > MAX_CODE || code.split("#").length !== 2) return null;
  const [a, s] = code.split("#");
  if (!(
    a.length > 0 &&
    a.length <= MAX_HALF &&
    s.length > 0 &&
    s.length <= MAX_HALF &&
    PART.test(a) &&
    PART.test(s)
  ))
    return null;
  return [a, s];
}

// The submit side. The caller's verified owner gate runs before this.
export class AuthCode {
  constructor({ clock = () => Date.now() / 1000, handoff } = {}) {
    if (handoff === undefined || handoff === null)
      throw new TypeError("a handoff file is required");
    this.clock = clock;
    this.handoff = String(handoff);
  }

  submit(body) {
    const keys = isDict(body) ? Object.keys(body) : [];
    if (
      !isDict(body) ||
      keys.length !== 2 ||
      !keys.includes("attemptId") ||
      !keys.includes("code") ||
      typeof body.attemptId !== "string" ||
      !ATTEMPT.test(body.attemptId)
    )
      throw new Refused(400, "Expected exactly {attemptId, code}.");
    const parts = checkCode(body.code);
    if (!parts)
      throw new Refused(
        400,
        'That doesn\'t look like the full code. Copy the whole code Claude shows, including the part after "#".',
      );
    const aid = body.attemptId,
      now = this.clock();
    const all = attempts(this.handoff);
    const a = all.find((x) => get(x, "attemptId") === aid);
    if (a === undefined) throw new Refused(404, "That sign-in attempt no longer exists.");
    if (get(a, "status") !== "waiting")
      throw new Refused(409, "That sign-in is already settled; nothing was stored.");
    const exp = ts(get(a, "expiresAt"));
    if (exp !== null && exp <= now)
      throw new Refused(409, "That sign-in link expired; ask for a new link. Nothing was stored.");
    const inst = get(a, "instanceId"),
      prov = get(a, "provider"),
      rb = get(a, "requestedBy");
    if (!(typeof inst === "string" && INSTANCE.test(inst) && prov === "claude"))
      throw new Refused(409, "This sign-in doesn't take a code here; nothing was stored.");
    const same = all.filter(
      (x) =>
        get(x, "instanceId") === inst &&
        get(x, "provider") === prov &&
        get(x, "status") !== "superseded",
    );
    // The newest by createdAt, the first of equals.
    let newest = same[0];
    for (const x of same)
      if ((ts(get(x, "createdAt")) || 0) > (ts(get(newest, "createdAt")) || 0)) newest = x;
    if (newest !== a)
      throw new Refused(409, "A newer link exists for this machine; nothing was stored.");
    if (get(a, "userCode"))
      throw new Refused(
        409,
        "This sign-in uses a device code, not a pasted one; nothing was stored.",
      );
    const state = urlState(get(a, "verificationUrl"));
    if (state === null)
      throw new Refused(409, "This sign-in doesn't take a code here; nothing was stored.");
    if (!(typeof rb === "string" && SESSION.test(rb)))
      throw new Refused(409, "That attempt doesn't record who requested it; nothing was stored.");
    // The controller opts each attempt in when it will consume the inbox for it: no code is taken in before that path exists.
    if (get(a, "codeReturn") !== "inbox")
      throw new Refused(
        409,
        "This sign-in isn't set up to take a pasted code yet; send it in your conversation with the agent. Nothing was stored.",
      );
    if (parts[1] !== state)
      throw new Refused(409, "This code belongs to a different sign-in; nothing was stored.");
    const d = inboxDir(this.handoff);
    safeDir(d, true);
    if (reservation(d, aid) !== null)
      throw new Refused(409, "A code for this sign-in was already received.");
    const received = iso(now);
    writeNew(d, aid, {
      schema: SCHEMA,
      state: "received",
      attemptId: aid,
      instanceId: inst,
      provider: prov,
      requestedBy: rb,
      receivedAt: received,
      code: body.code,
    });
    return { result: "received", attemptId: aid, receivedAt: received };
  }
}

// ---- The controller's side. Plain functions, no scheduler: the controller calls consume() and sweep().
const RECEIPT_KEYS = ["schema", "attemptId", "instanceId", "provider", "requestedBy", "receivedAt"];
const pick = (r, keys) => Object.fromEntries(keys.map((k) => [k, get(r, k) ?? null]));

// Claim one code: returns it IN MEMORY and atomically replaces the reservation with a code-free 'consumed' receipt.
// Call AFTER writing the handoff's verifying/verifyingAt and BEFORE the one stdin submission. A receipt (already consumed or
// expired), a missing, malformed or unsafe record throws Refused: never replay, never guess.
export function consume(attemptId, { handoff, clock = () => Date.now() / 1000 } = {}) {
  if (typeof attemptId !== "string" || !ATTEMPT.test(attemptId))
    throw new Refused(400, "bad attempt id");
  const d = inboxDir(handoff);
  safeDir(d);
  const lock = new ExclusiveLock(path.join(d, ".lock")).acquire();
  try {
    if (reservation(d, attemptId) === null)
      throw new Refused(404, "no code was received for this attempt");
    let r;
    try {
      r = loads(fs.readFileSync(path.join(d, `${attemptId}.json`)));
    } catch (e) {
      if (isOSError(e) || e instanceof ValueError)
        throw new Refused(409, "the reservation is malformed; it is left as it is");
      throw e;
    }
    if (
      !isDict(r) ||
      r.schema !== SCHEMA ||
      get(r, "attemptId") !== attemptId ||
      ts(get(r, "receivedAt")) === null
    )
      throw new Refused(409, "the reservation is malformed; it is left as it is");
    if (get(r, "state") !== "received" || !checkCode(get(r, "code")))
      throw new Refused(
        409,
        `already ${Object.hasOwn(r, "state") ? r.state : "settled"}; nothing to consume`,
      );
    const code = r.code;
    // Every receipt key is read from the reservation itself: one that lacks any is never consumed, so its code is never typed.
    for (const k of RECEIPT_KEYS)
      if (!Object.hasOwn(r, k)) throw new Error(`the reservation has no ${k}; it is left as it is`);
    replace(
      d,
      attemptId,
      { ...pick(r, RECEIPT_KEYS), state: "consumed", consumedAt: iso(clock()) },
      r.receivedAt,
    );
    return code;
  } finally {
    lock.release();
  }
}

// Redact every UNCLAIMED code received at least expireAfterS ago into a code-free 'expired' receipt. Returns what the controller
// must do next (mark each still-waiting attempt failed with reason code_not_picked_up) and what needs a look. Never touches
// a consumed or expired receipt, never returns a code, never deletes a reservation.
// Bounded and fair over PERMANENT reservations: every name is listed every pass (no listing cap: a cap strands whatever sorts
// past it) and every orphan temp is handled; read-only receipts are skipped from lstat alone; at most MAX_READS other files
// are OPENED per pass, starting after a persisted cursor and wrapping, so every file is reached within ceil(n / MAX_READS)
// passes however many receipts accumulate.
// ended: attempt ids the controller has settled (failed, canceled, replaced, done): a code received for one of those is never
// picked up, so it becomes a code-free receipt now, whatever its age, rather than staying on disk for the timed sweep.
export function sweep({
  handoff,
  clock = () => Date.now() / 1000,
  expireAfterS = EXPIRE_AFTER_S,
  ended = null,
} = {}) {
  const d = inboxDir(handoff);
  let exists = true;
  try {
    fs.lstatSync(d);
  } catch {
    exists = false;
  }
  if (!exists) return { expired: [], malformed: [], checked: 0 };
  safeDir(d);
  const out = [],
    bad = [],
    now = clock();
  let opened = 0;
  const note = (x) => {
    if (bad.length < 64) bad.push(x);
  };
  const lock = new ExclusiveLock(path.join(d, ".lock")).acquire();
  try {
    const names = [];
    for (const e of fs.readdirSync(d)) {
      // Under the lock no writer is mid-way, so a temp file here is an orphan from a process that died (it may hold a
      // code): removed now, reported, never turned into a reservation and never reopening one.
      if (e.startsWith(".") && e.endsWith(".tmp")) {
        const p = path.join(d, e);
        const st = fs.lstatSync(p);
        if (st.isFile() && st.uid === process.getuid()) {
          fs.unlinkSync(p);
          note({ file: null, reason: "orphan_temp_removed" });
        } else note({ file: null, reason: "unsafe_temp" });
        continue;
      }
      if (!e.startsWith(".") && e.endsWith(".json")) names.push(e);
    }
    if (names.length > LIST_WARN)
      note({
        file: null,
        reason: `${names.length} reservations (over ${LIST_WARN}); all still swept`,
      });
    names.sort();
    const cur = path.join(d, ".sweep-cursor");
    let after = "";
    try {
      after = fs.readFileSync(cur, "utf8").slice(0, 120);
    } catch {}
    let start = names.findIndex((n) => n > after);
    if (start < 0) start = 0;
    let last = after;
    for (const name of [...names.slice(start), ...names.slice(0, start)]) {
      const p = path.join(d, name),
        aid = name.slice(0, -5);
      const st = fs.lstatSync(p);
      if (!ATTEMPT.test(aid) || !st.isFile() || !ownedPrivate(st)) {
        note({ file: name.slice(0, 90), reason: "unsafe" });
        continue;
      }
      if ((st.mode & 0o777) === RECEIPT_MODE) continue; // a code-free receipt: nothing to expire, nothing to open
      if (opened >= MAX_READS) break;
      opened += 1;
      last = name;
      let r;
      try {
        r = loads(fs.readFileSync(p));
      } catch (e) {
        if (!(isOSError(e) || e instanceof ValueError)) throw e;
        note({ file: name.slice(0, 90), reason: "malformed" });
        continue;
      }
      if (
        !isDict(r) ||
        r.schema !== SCHEMA ||
        get(r, "attemptId") !== aid ||
        ts(get(r, "receivedAt")) === null
      ) {
        note({ file: name.slice(0, 90), reason: "malformed" });
        continue;
      }
      if (get(r, "state") !== "received") continue;
      if (now - ts(r.receivedAt) < expireAfterS && !ended?.has(aid)) continue;
      replace(
        d,
        aid,
        { ...pick(r, RECEIPT_KEYS), state: "expired", expiredAt: iso(now) },
        r.receivedAt,
      );
      out.push({
        attemptId: aid,
        instanceId: get(r, "instanceId") ?? null,
        provider: get(r, "provider") ?? null,
        failureReason: "code_not_picked_up",
      });
    }
    const tmp = path.join(d, `.sweep-cursor.${process.pid}.tmp`);
    const fd = fs.openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_TRUNC, 0o600);
    try {
      fs.writeSync(fd, last);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, cur);
  } finally {
    lock.release();
  }
  return { expired: out, malformed: bad, checked: opened };
}
