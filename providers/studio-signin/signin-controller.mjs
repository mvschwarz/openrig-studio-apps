// Provider sign-in driven from this machine's Studio; the CLI's login runs headless on this machine.
// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
//
// The machine's owner approves the provider's sign-in in their own browser:
//   - Claude: `claude auth login` shows a link; Claude then shows a code, which the owner pastes into the Studio, and this
//     controller types it ONCE into the login it owns (the code-return module, vendor/auth-code.mjs).
//   - Codex: `codex login --device-auth` shows a link and a one-time code; the owner enters the code on OpenAI's page.
//     Nothing comes back to this machine.
//
// The reservation, binding and receipt code is vendor/auth-code.mjs. This file is the local controller. It keeps one handoff
// file (openrig.signin-handoff.v1) in SIGNIN_HOME. It runs once per request, as `node signin-controller.mjs <verb> ...`, and
// answers one line of JSON.
//
// The sign-in lands where the box's agents read it, or nowhere. The programs and homes are required and explicit: SIGNIN_CLAUDE and
// SIGNIN_CODEX (the absolute paths of the CLIs the agents run), SIGNIN_AGENT_HOME (their HOME), SIGNIN_CODEX_HOME (their
// CODEX_HOME) and SIGNIN_CLAUDE_CONFIG_DIR (their CLAUDE_CONFIG_DIR). Every status check and every login runs with exactly those,
// whatever this process's own environment says. A missing or relative one refuses everything: no program is looked up on PATH and
// no home is guessed, because a sign-in into a home the agents don't read is a second, unused login.
// SIGNIN_CLAUDE_AGENTS_ENV says how the agents run Claude, since their account (oauthAccount) lives in a file that depends on it:
// 'config-dir' (unset) = with CLAUDE_CONFIG_DIR, so the CLI's file in that dir; 'default' = without it,
// so <HOME>/.claude.json by the CLI's own rule, with SIGNIN_CLAUDE_CONFIG_DIR = <HOME>/.claude. Anything else refuses everything.
//
// The controller order: reconcile the exact owned terminal, the attempt and its status -> write verifying -> consume() (the code in
// memory; the reservation becomes a code-free receipt) -> recheck the attempt isn't superseded -> submit ONCE to that terminal ->
// verified needs the CLI's completion plus the identity the owner asked for. A crash, timeout or unknown result is never replayed:
// the attempt stays verifying and reconcile() settles it from the CLI's status alone.
// Failure reasons are the contract's closed list. No code or credential is ever logged, written to the handoff or returned.
//
// Codex's own login (`codex login --device-auth`, seen on codex-cli 0.164.0) DELETES the existing CODEX_HOME/auth.json the moment it
// starts, before anything is approved. So a Codex login never runs in the agents' CODEX_HOME: it runs in the attempt's own private
// scratch CODEX_HOME under SIGNIN_HOME, and only when that login itself succeeds is its auth.json put, atomically and 0600, where the
// agents read it. An unapproved, expired, refused or replaced sign-in leaves the existing one exactly as it was.
//
// Codex accounts are a workspace pool, not one login (this machine's accounts, not one person's: anyone who can open this Studio may
// add, re-authenticate or choose an account, and the person who added it is recorded only as attribution). The pool is Core's own
// `rig auth` layout in the agents' CODEX_HOME: each account is auth-profiles/<accountId>.json (0600) and the account the seats use is
// auth.json, so `rig auth list|switch` see the same files. An account is one person in one ChatGPT workspace (codexLogin, the rule
// Core's sign-out uses too): <accountId> is "codex-" + the first 12 hex of sha256 of "<workspace id>:<person id>" from the token, so
// signing in again as the same person in the same workspace re-authenticates it, and anyone else (a teammate in the same Team
// workspace included) is added beside the others. A legacy pool file is named by the workspace alone; it is renamed to its person's
// id the first time it is seen (_housekeep). A new sign-in ("add") never replaces another account; "reauth" must come back as that
// same account. Seats sharing one CODEX_HOME use its one active account; choosing another ("use") syncs the active account's newest
// tokens back to its profile first, then puts the chosen one in place. Agents that start afterwards use it; agents sharing that
// CODEX_HOME may pick it up sooner, when they next refresh their sign-in (Core's switch has the same effect), so a choice is never
// promised to wait for a restart. An auth.json that is there but isn't a pool account (an API-key login, bytes that don't parse, a
// file that can't be read) is never replaced by an add or a "use": present is not absent. Automatic rotation or balancing isn't
// this page's; people and their agents do that with Core.
//
// Terminals: each login runs in its own tmux session on a DEDICATED socket (`tmux -L <socket>`), so this controller never sees or
// types into the box's agent seats, and the agents' tmux server never sees a login.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as FAC from "./vendor/auth-code.mjs";

const { Refused, ValueError, isOSError, isDict, get, loads, sleep, randomHex } = FAC;
const C = fs.constants;
const full = (src) => new RegExp(`^(?:${src})$`);
const now = () => Date.now() / 1000;
const monotonic = () => performance.now() / 1000;

export const SCHEMA = "openrig.signin-handoff.v1";
export const PROVIDERS = Object.freeze(["claude", "codex"]);
// The env var names that sign a provider's CLI in with a token: Claude Code reads any of the three Anthropic ones. Names that point
// the CLI at ANOTHER backend (OpenRouter, Bedrock and the like) aren't a Claude account, so the card claims nothing for them.
// Codex: not until it's checked that the seats' Codex CLI really signs in from an env OPENAI_API_KEY without a login.
export const TOKEN_ENV = Object.freeze({
  claude: new Set(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]),
});
const ENV_NAME = full("[A-Z][A-Z0-9_]{0,63}");
const TOKEN_NAMES = new Set(Object.values(TOKEN_ENV).flatMap((s) => [...s]));
export const REASONS = FAC.FAILURE_REASONS;
export const LINK_WAIT_S = 20,
  VERIFY_WAIT_S = 30,
  LINK_TTL_S = 600;
export const VERIFY_STALE_S = 600; // still verifying after this long: the login didn't finish (lost to a restart, say), so the page offers Start again
const DEVICE_HOSTS = ["https://auth.openai.com/"];
const USER_CODE = /\b[A-Z0-9]{4,8}-[A-Z0-9]{4,8}\b/;
const EMAIL = /^[^@\s]{1,64}@[^@\s]{1,190}$/;
const ATTEMPT_ID = full("[A-Za-z0-9][A-Za-z0-9._:-]{0,79}");
export const CHANGED = "That sign-in changed before a new one started. Nothing was started.";
const ACCOUNT = full("codex-[0-9a-f]{12}");
const MODES = ["add", "reauth"];
const CLAUDE_ACCOUNT = full("claude-[0-9a-f]{12}");
export const CLAUDE_LOCK_STALE_S = 30;
// A crashed config write's temp copy (<config>.<pid>.<6 hex>.tmp, a whole config) is swept once its writer is gone and it's this old.
export const CLAUDE_TMP_STALE_S = 300;
const CLAUDE_TMP = /^\.(?:claude|config)\.json\.(\d{1,10})\.[0-9a-f]{6}\.tmp$/;
const PENDING = "pending"; // an earlier Claude account change didn't finish and can't be finished now: nothing else is changed
const PENDING_WORDS =
  "The change of the agents' Claude account didn't finish. Your machine finishes it the next time a Claude account is " +
  "chosen, added or removed; until then no Claude account is shown as set.";
// Bounds a test may shorten: how long a write waits for the CLI's config lock before giving up (nothing written), and the
// whole budget for ending a sign-in at the provider.
export const timing = {
  CLAUDE_LOCK_WAIT_S: 10,
  END_BUDGET_S: 60, // below signin-server's 90 s controller bound, including time waiting for this controller's lock
};

// An unfinished Claude account change (journaled; finished by the next pool action): not "nothing happened", so it has its own
// id-shaped kind and the page says it in its own words.
function unfinished() {
  const e = new Refused(409, PENDING_WORDS);
  e.kind = "change_unfinished";
  return e;
}
const OTHER = "other"; // the agents' auth.json is there but names no pool account: kept as it is, never replaced from here
// ---- Ending a sign-in at the provider. A sign-out removes this machine's copies only once the login is PROVEN ended at the provider:
// its own CLI's logout revokes it (codex logout, and claude auth logout), then every distinct copy is checked dead.
// Codex is checked with Codex's own refresh request, sent ONLY to auth.openai.com (a login naming another issuer is never sent
// anywhere); Claude with its own CLI (`claude -p` from a scratch copy, no tools), since its token endpoint refuses other clients. A
// copy that is still live is revoked in turn, at most REVOKE_ROUNDS times. Anything not proven keeps every copy: "not confirmed",
// never "signed out".
export const CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";
const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"; // Codex's own public client id (codex-rs, oauth_client_id)
const CODEX_DEAD_CODES = new Set([
  "refresh_token_invalidated",
  "refresh_token_expired",
  "refresh_token_reused",
  "invalid_grant",
]);
const CLAUDE_DEAD = "OAuth session expired and could not be refreshed"; // the CLI's own words for a revoked or expired login (seen on 2.1.314)
const CLAUDE_PROBE_WORD = "ready";
export const REVOKE_ROUNDS = 2;
const LOGOUT_TIMEOUT_S = 30,
  PROBE_TIMEOUT_S = 90;
export const MINTED_LOGOUT_FLOOR_S = 10; // a login a probe minted is still ended past the budget (60 + 10 stays under the 90 s bound)

// Where a Codex refresh token may be sent: auth.openai.com, or a LOOPBACK test server named by SIGNIN_CODEX_TOKEN_URL, and only
// while SIGNIN_TEST_HOOKS=1 says this is a test (so a stray variable alone can't point refresh tokens at a local listener). The
// server never passes either variable to this controller.
export function codexTokenUrl(environ = process.env) {
  const v = environ.SIGNIN_CODEX_TOKEN_URL || "";
  return environ.SIGNIN_TEST_HOOKS === "1" &&
    /^http:\/\/127\.0\.0\.1:\d{1,5}\/oauth\/token$/.test(v)
    ? v
    : CODEX_TOKEN_URL;
}
const CLAUDE_OTHER_WORDS =
  "The agents' Claude sign-in isn't one of these accounts (it was set up outside this page, for example with an API key). " +
  "It's kept as it is; nothing here replaces it.";
// When a chosen account takes effect: agents that start afterwards use it; a running one may pick it up sooner (Codex re-reads the
// shared CODEX_HOME when it refreshes its sign-in; Claude watches its credentials file). The timing depends on the CLI.
export const TIMING =
  "Agents that start from now use that account; a running agent may switch to it sooner.";
const NOT_A_SIGNIN_WORDS =
  "Your agents' Codex sign-in file can't be read as a sign-in. Nothing here changes it. Ask your OpenRig operator " +
  "to check it.";
const OTHER_WORDS =
  "The agents' Codex sign-in isn't one of these accounts (it was set up outside this page, for example with an API key). " +
  "It's kept as it is; nothing here replaces it.";

const AUTH_CLAIM = "https://api.openai.com/auth";
const UNSURE = "unsure"; // a same-workspace login whose person can't be told apart from this one: kept, and the sign-out isn't complete

// ---- small file and process helpers (each says what the file system says, and never follows a guess)
const isBytes = (x) => Buffer.isBuffer(x);
const statOr = (p, f = fs.statSync) => {
  try {
    return f(p);
  } catch {
    return null;
  }
};
const isFile = (p) => statOr(p)?.isFile() === true;
const isDirP = (p) => statOr(p)?.isDirectory() === true;
const isSymlink = (p) => statOr(p, fs.lstatSync)?.isSymbolicLink() === true;
const lexists = (p) => statOr(p, fs.lstatSync) !== null;
const exists = (p) => statOr(p) !== null;
// A name without its last suffix ("codex-ab.json" -> "codex-ab"; ".hidden" stays ".hidden").
const stem = (p) => {
  const n = path.basename(p),
    i = n.lastIndexOf(".");
  return i > 0 && i < n.length - 1 ? n.slice(0, i) : n;
};
// Truthiness as the records' readers judge it: null, false, 0, "", an empty list and an empty object are all "nothing".
const truthy = (v) =>
  Array.isArray(v) ? v.length > 0 : isDict(v) ? Object.keys(v).length > 0 : Boolean(v);
const or = (v, d) => (truthy(v) ? v : d);
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const iterdir = (d) => fs.readdirSync(d).map((n) => path.join(d, n));
// The names in a folder matching a pattern whose only wildcard is "*" (which matches a leading dot too).
function glob(d, pattern) {
  if (!isDirP(d)) return [];
  const re = new RegExp(
    `^${pattern
      .split("*")
      .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
    "s",
  );
  let names;
  try {
    names = fs.readdirSync(d);
  } catch {
    return [];
  }
  return names.filter((n) => re.test(n)).map((n) => path.join(d, n));
}
// mkdir -p: the parents with the default mode, the folder itself with this one; an existing folder is fine.
function mkdirs(d, mode = 0o777) {
  if (isDirP(d)) return;
  const parent = path.dirname(d);
  if (parent !== d && !exists(parent)) mkdirs(parent);
  try {
    fs.mkdirSync(d, { mode });
  } catch (e) {
    if (!(e.code === "EEXIST" && isDirP(d))) throw e;
  }
}
// rm -r that never follows a link and never fails (a link itself is left, as a recursive delete refuses one).
function rmtree(p) {
  try {
    if (fs.lstatSync(p).isSymbolicLink()) return;
    fs.rmSync(p, { recursive: true, force: true });
  } catch {}
}
function unlinkMissingOk(p) {
  try {
    fs.unlinkSync(p);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}
const normpath = (p) => {
  let n = path.posix.normalize(p);
  if (n.length > 1 && n.endsWith("/")) n = n.slice(0, -1);
  return n;
};
const samePath = (a, b) => normpath(String(a)) === normpath(String(b));
// "codex-" / "claude-" + 12 hex of sha256 of the text's UTF-8 (text that can't be UTF-8 has no id).
function sha12(text) {
  if (!text.isWellFormed()) throw new ValueError("not encodable as UTF-8");
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}
// A new private file with exactly these bytes, flushed to disk, then closed.
function writeNewFile(file, bytes, mode = 0o600, sync = true) {
  const fd = fs.openSync(file, C.O_WRONLY | C.O_CREAT | C.O_EXCL, mode);
  try {
    fs.writeSync(fd, bytes);
    if (sync) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export class SubprocessError extends Error {}
export class TimeoutExpired extends SubprocessError {
  constructor(cmd, timeout) {
    super(`${path.basename(String(cmd))} timed out after ${timeout} seconds`);
    this.name = "TimeoutExpired";
  }
}
export class CalledProcessError extends SubprocessError {
  constructor(cmd, returncode) {
    super(`${path.basename(String(cmd))} exited with ${returncode}`);
    this.name = "CalledProcessError";
    this.returncode = returncode;
  }
}
// One program run to its end: its exit status and what it wrote. A program that can't start throws its OSError; one that
// outlives its timeout is killed and throws TimeoutExpired. Its stdin is empty unless input is given, so no program ever reads
// what this controller was handed on its own stdin.
function run(argv, { timeout, env, cwd, check = false, input } = {}) {
  const r = spawnSync(argv[0], argv.slice(1), {
    env,
    cwd,
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    timeout: timeout === undefined ? undefined : Math.max(1, Math.ceil(timeout * 1000)),
    killSignal: "SIGKILL",
    encoding: "utf8",
    maxBuffer: 64 << 20,
  });
  if (r.error) {
    if (r.error.code === "ETIMEDOUT") throw new TimeoutExpired(argv[0], timeout);
    throw r.error;
  }
  const returncode = r.status ?? -1;
  if (check && returncode !== 0) throw new CalledProcessError(argv[0], returncode);
  return { returncode, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}
const isSubprocessError = (e) => e instanceof SubprocessError;

// A file held open by number, so a scan can ask afterwards whether its bytes still have a name (st_nlink) after the unlinks.
class HeldFile {
  constructor(fd) {
    this.fd = fd;
    this.closed = false;
  }
  read(n) {
    const buf = Buffer.alloc(n);
    let off = 0;
    while (off < n) {
      const k = fs.readSync(this.fd, buf, off, n - off, null);
      if (!k) break;
      off += k;
    }
    return buf.subarray(0, off);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      fs.closeSync(this.fd);
    } catch {}
  }
}

// The payload of a JWT kept as its raw string, decoded in memory only (nothing is verified, logged or stored), or null.
function jwtClaims(tok) {
  const parts = typeof tok === "string" ? tok.split(".") : [];
  if (parts.length !== 3) return null;
  let c;
  try {
    c = loads(Buffer.from(parts[1], "base64url"));
  } catch (e) {
    if (e instanceof ValueError) return null;
    throw e;
  }
  return isDict(c) ? c : null;
}

// What Codex auth.json bytes are. ['chatgpt', workspace, person or null, e-mail or null] for a ChatGPT login; ['key'] for an
// API-key login; null for anything else (not JSON, or neither). One rule with Core's `rig auth` sign-out:
//   - the workspace is tokens.account_id, which Codex calls the organization/workspace id: in a Team or Enterprise workspace two
//     people share it;
//   - the person is the id_token's "https://api.openai.com/auth" claim object's chatgpt_user_id, or user_id when that is missing (how
//     Codex reads it), and only as a non-empty string;
//   - an e-mail is a label, never an identity.
export function codexLogin(raw) {
  let d;
  try {
    d = loads(raw);
  } catch (e) {
    if (e instanceof ValueError || e instanceof TypeError) return null;
    throw e;
  }
  if (!isDict(d)) return null;
  const t = get(d, "tokens");
  const acc = isDict(t) ? get(t, "account_id") : undefined;
  if (typeof acc === "string" && acc) {
    const c = jwtClaims(get(t, "id_token")) || {};
    const a = isDict(get(c, AUTH_CLAIM)) ? c[AUTH_CLAIM] : {};
    const p =
      Object.hasOwn(a, "chatgpt_user_id") && a.chatgpt_user_id !== null
        ? a.chatgpt_user_id
        : get(a, "user_id");
    const email = get(c, "email");
    return [
      "chatgpt",
      acc,
      typeof p === "string" && p ? p : null,
      typeof email === "string" ? email : null,
    ];
  }
  const key = get(d, "OPENAI_API_KEY");
  return typeof key === "string" && key ? ["key"] : null;
}

// The pool id of a Codex login: "codex-" + 12 hex of sha256 of "<workspace>:<person>", or of the workspace alone when the login
// names no person (the legacy workspace-only id).
export const codexId = (workspace, person) =>
  "codex-" + sha12(person ? `${workspace}:${person}` : workspace);

// The pool identity of Codex auth.json bytes: ["codex-<12 hex>", the account e-mail or null], or null when the bytes aren't a
// ChatGPT login (see codexLogin).
export function accountOf(raw) {
  const g = codexLogin(raw);
  return g && g[0] === "chatgpt" ? [codexId(g[1], g[2]), g[3]] : null;
}

// The pool identity of a parsed Claude config: ["claude-<12 hex>", the account e-mail or null], or null when it names no account.
function claudeAccountOfConfig(conf) {
  if (!isDict(conf)) return null;
  const o = get(conf, "oauthAccount") || {};
  if (!isDict(o)) return null;
  const acc = get(o, "accountUuid"),
    org = get(o, "organizationUuid");
  if (typeof acc !== "string" || !acc) return null;
  const label = typeof get(o, "emailAddress") === "string" ? o.emailAddress : null;
  try {
    return ["claude-" + sha12(`${acc}:${typeof org === "string" ? org : ""}`), label];
  } catch (e) {
    if (e instanceof ValueError) return null;
    throw e;
  }
}
// The pool identity of a Claude config (.claude.json bytes): ["claude-<12 hex>", the account e-mail or null], or null when it names
// no account. The CLI keeps the signed-in account there as oauthAccount (accountUuid, organizationUuid, emailAddress); the
// sign-in itself is .credentials.json beside it. Only those three fields are read; nothing is verified or logged.
export function claudeAccountOf(cfgRaw) {
  try {
    return claudeAccountOfConfig(loads(cfgRaw));
  } catch (e) {
    if (e instanceof ValueError || e instanceof TypeError) return null;
    throw e;
  }
}
// The environment names of the required bindings, and the variable each one sets for the CLIs.
export const BINDINGS = Object.freeze({
  SIGNIN_CLAUDE: null,
  SIGNIN_CODEX: null,
  SIGNIN_AGENT_HOME: "HOME",
  SIGNIN_CODEX_HOME: "CODEX_HOME",
  SIGNIN_CLAUDE_CONFIG_DIR: "CLAUDE_CONFIG_DIR",
});
const ENV = "/usr/bin/env"; // runs each login with the bound homes set, whatever the tmux server's own environment holds
// Runs a login and records its exit status beside it ($0 is the record's path), then exits WITH that status, so tmux's own status is
// the login's too when the record can't be written (a full disk). See Box._exit.
export const LOGIN_WRAP = '"$@"; s=$?; printf %s "$s" > "$0.tmp" && mv -f "$0.tmp" "$0"; exit "$s"';

export const iso = (t = null) => FAC.iso(t === null ? now() : t);

// Whether a process with this id is running (one we may not signal still counts as running).
export const pidAlive = FAC.pidAlive;

// Who is acting, from the provider's environment: SIGNIN_BY (a verified e-mail) and SIGNIN_OWNER ('1' the owner, '0' not). Unset
// SIGNIN_OWNER is the owner only when nobody is named either (the operator at the command line); the Studio's provider always passes
// both, so a person named without the flag is never taken for the owner.
export function actorOf(environ) {
  const flag = environ.SIGNIN_OWNER;
  return {
    actor: environ.SIGNIN_BY ?? null,
    actorOwner: flag === "1" || (flag === undefined && !environ.SIGNIN_BY),
  };
}

// A refusal that means this box isn't set up for sign-in: its kind is id-shaped, so a page can say it in its own words.
function notSetUp(msg) {
  const e = new Refused(503, msg);
  e.kind = "not_set_up";
  return e;
}

const AGENTS_ENVS = ["config-dir", "default"];

// The required programs and homes from an environment, or a plain refusal naming the missing ones (names only).
export function bindings(environ) {
  const bad = ["SIGNIN_HOME", ...Object.keys(BINDINGS)].filter(
    (k) => !path.isAbsolute(environ[k] || ""),
  );
  if (!FAC.INSTANCE.test(environ.SIGNIN_MACHINE || "")) bad.push("SIGNIN_MACHINE");
  // How the box's agents run Claude (the installer says; nothing here can see the agents' environment): 'config-dir' = with
  // CLAUDE_CONFIG_DIR = SIGNIN_CLAUDE_CONFIG_DIR (unset means this, as before), 'default' = without it.
  // In 'default' the CLI's config dir is <HOME>/.claude, so SIGNIN_CLAUDE_CONFIG_DIR must be exactly that.
  const mode = environ.SIGNIN_CLAUDE_AGENTS_ENV || "config-dir";
  if (!AGENTS_ENVS.includes(mode)) bad.push("SIGNIN_CLAUDE_AGENTS_ENV");
  else if (
    mode === "default" &&
    !bad.length &&
    normpath(environ.SIGNIN_CLAUDE_CONFIG_DIR) !==
      path.join(normpath(environ.SIGNIN_AGENT_HOME), ".claude")
  )
    bad.push("SIGNIN_CLAUDE_AGENTS_ENV", "SIGNIN_CLAUDE_CONFIG_DIR"); // either one may be the wrong one: name both
  if (bad.length)
    throw notSetUp(
      `Sign-in isn't set up on this machine: ${bad.join(", ")} isn't set as it must be. Nothing was started.`,
    );
  return {
    ...Object.fromEntries(Object.keys(BINDINGS).map((k) => [k, environ[k]])),
    SIGNIN_CLAUDE_AGENTS_ENV: mode,
  };
}

export class Box {
  constructor(
    home,
    boxId,
    {
      claude,
      codex,
      agentHome,
      codexHome,
      claudeConfigDir,
      socket = "openrig-signin",
      requestedBy = "studio@box",
      clock = now,
      env = null,
      claudeAgentsEnv = "config-dir",
      actor = null,
      actorOwner = true,
    } = {},
  ) {
    this.home = String(home);
    this.box = boxId;
    this.socket = socket;
    // Who is acting (the Studio's verified person, SIGNIN_BY, recorded as addedBy and on attempts) and whether they're this
    // machine's owner (SIGNIN_OWNER, a record only). Anyone who can open this Studio may add, use, remove, sign out and sign in
    // again any of the pool's accounts.
    this.actor = typeof actor === "string" && EMAIL.test(actor) ? actor.toLowerCase() : null;
    this.actorOwner = actorOwner !== false;
    this.bins = { claude, codex };
    this.requestedBy = requestedBy;
    this.clock = clock;
    this.env = env;
    if (!(
      typeof boxId === "string" &&
      FAC.INSTANCE.test(boxId) &&
      typeof requestedBy === "string" &&
      FAC.SESSION.test(requestedBy)
    ))
      throw new ValueError("bad box id or requester");
    if (
      ![claude, codex, agentHome, codexHome, claudeConfigDir].every(
        (x) => typeof x === "string" && path.isAbsolute(x),
      )
    )
      throw new ValueError("the programs and homes must be absolute paths");
    // What every status check and login sees: the agents' own homes, set explicitly over anything inherited.
    this.homes = { HOME: agentHome, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeConfigDir };
    if (!AGENTS_ENVS.includes(claudeAgentsEnv))
      throw new ValueError("claudeAgentsEnv must be config-dir or default");
    if (
      claudeAgentsEnv === "default" &&
      normpath(claudeConfigDir) !== path.join(normpath(agentHome), ".claude")
    )
      throw new ValueError(
        "with claudeAgentsEnv 'default', claudeConfigDir must be <agentHome>/.claude (the CLI's own)",
      );
    this.claudeAgentsEnv = claudeAgentsEnv;
    // A provider token in THIS process's environment (the Studio's) must not answer for the agents: the CLI's status and logins see
    // only the stored sign-in, and a token is reported from Core's word alone (envTokens).
    // Only when Core speaks (SIGNIN_AGENT_ENV_TOKENS set, '' included): unset is an older Core, where everything stays as it was.
    const inherited = env === null ? process.env : env;
    const speaks = Object.hasOwn(inherited, "SIGNIN_AGENT_ENV_TOKENS");
    this.cliEnv = {
      ...Object.fromEntries(
        Object.entries(inherited).filter(([k]) => !(speaks && TOKEN_NAMES.has(k))),
      ),
      ...this.homes,
    };
    // 'default': the agents run Claude WITHOUT CLAUDE_CONFIG_DIR, so their status is read the same way (the CLI's own
    // <HOME>/.claude, which bindings() checked is SIGNIN_CLAUDE_CONFIG_DIR, and <HOME>/.claude.json). A login's scratch still sets
    // its own explicitly.
    if (this.claudeAgentsEnv === "default") delete this.cliEnv.CLAUDE_CONFIG_DIR;
    this.handoff = path.join(this.home, "handoff.json");
    mkdirs(this.home, 0o700);
    this.codexTokenUrl = codexTokenUrl(inherited); // auth.openai.com, or a loopback test server
  }

  // ---- The local handoff, written atomically 0600 under one lock
  _lock() {
    return new FAC.ExclusiveLock(path.join(this.home, ".handoff.lock")).acquire();
  }

  _read() {
    let d;
    try {
      d = loads(fs.readFileSync(this.handoff));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      d = { schema: SCHEMA, attempts: [] };
    }
    if (!isDict(d) || d.schema !== SCHEMA || !Array.isArray(d.attempts))
      throw new Error("unknown handoff shape");
    return d;
  }

  _write(d) {
    d.updatedAt = iso(this.clock());
    const tmp = path.join(this.home, `.handoff.${process.pid}.tmp`);
    writeNewFile(tmp, JSON.stringify(d, null, 1), 0o600, false);
    fs.renameSync(tmp, this.handoff);
  }

  _update(aid, fields) {
    const lk = this._lock();
    try {
      const d = this._read();
      const a = d.attempts.find((x) => x.attemptId === aid);
      if (a === undefined) throw new Error("no such attempt");
      Object.assign(a, fields, { updatedAt: iso(this.clock()) });
      this._write(d);
      return { ...a };
    } finally {
      lk.release();
    }
  }

  _get(aid) {
    const a = this._read().attempts.find((x) => x.attemptId === aid);
    return a === undefined ? null : a;
  }

  // Write a settled state only if the attempt is still in the state this settle read (expect), under the one lock. Two reads
  // that settle the same attempt at once then agree, and a later one never writes over an earlier result (otherwise a second
  // read's stale snapshot could write verifying over verified). Returns [the record now, whether this call wrote it].
  _settle(aid, expect, fields) {
    const lk = this._lock();
    try {
      const d = this._read();
      const x = d.attempts.find((y) => y.attemptId === aid);
      if (x === undefined || x.status !== expect) return [x ? { ...x } : null, false];
      Object.assign(x, fields, { updatedAt: iso(this.clock()) });
      this._write(d);
      return [{ ...x }, true];
    } finally {
      lk.release();
    }
  }

  // ---- owned terminals: one tmux session per attempt, on this controller's own socket
  _tmux(...args) {
    const opts = isDict(args[args.length - 1]) ? args.pop() : {};
    return run(["tmux", "-L", this.socket, ...args], {
      timeout: 10,
      check: opts.check === true,
      env: this.env === null ? undefined : this.env,
    });
  }

  _exists(pane) {
    return Boolean(pane) && this._tmux("has-session", "-t", `=${pane}`).returncode === 0;
  }

  // The login's own result: null while it runs, its exit status once it ended, 'gone' if its terminal no longer exists or its
  // status can't be known. The login's shell writes its exit status into the attempt's scratch folder as it ends, and that file is
  // read first: tmux can report a pane dead with no status at all, which would read as a rejected code after a login that
  // had succeeded. Without the file, tmux's own status (remain-on-exit keeps it) is the fallback, and dead with none is 'gone'.
  _exit(pane, a = null) {
    const f = a ? this._exitFile(a) : null;
    if (f !== null) {
      try {
        const txt = fs.readFileSync(f, "utf8").trim();
        if (/^-?[0-9]+$/.test(txt)) return Number(txt);
      } catch {}
    }
    if (!this._exists(pane)) return "gone";
    const r = this._tmux(
      "display-message",
      "-p",
      "-t",
      `=${pane}:`,
      "#{pane_dead} #{pane_dead_status} #{pane_dead_signal}",
    );
    if (r.returncode !== 0) return "gone";
    const [dead, status, signal] = [...r.stdout.trim().split(" "), "", "", ""].slice(0, 3);
    if (dead !== "1") return null;
    if (/^-?[0-9]+$/.test(status)) return Number(status);
    return /^[0-9]+$/.test(signal) ? -1 : "gone";
  }

  _exitFile(a) {
    const aid = isDict(a) ? get(a, "attemptId") : null;
    return aid ? path.join(this._scratch(aid, get(a, "provider") || "codex"), ".login-exit") : null;
  }

  _alive(pane) {
    return this._exit(pane) === null;
  }

  _screen(pane) {
    const r = this._tmux("capture-pane", "-p", "-J", "-S", "-200", "-t", `=${pane}:`); // '=name:' (a bare '=name' finds no pane)
    return r.returncode === 0 ? r.stdout : "";
  }

  _end(pane) {
    if (this._exists(pane)) this._tmux("kill-session", "-t", `=${pane}`);
  }

  // ---- a login's own scratch home (see the header): private to this controller, one per attempt
  _scratch(aid, provider = "codex") {
    return path.join(this.home, `${provider}-login`, aid);
  }

  // Put a successful Codex login in the pool (called under the handoff lock, only while its attempt is still open):
  // - its account is saved as auth-profiles/<accountId>.json; adding never replaces another account's profile;
  // - "reauth" must be the same account, else nothing is saved ({other: label});
  // - it becomes the account the seats use when there is none yet, or when it IS the account they use (a re-authentication);
  //   otherwise the seats keep theirs, and the new account waits in the pool to be chosen.
  // Returns null when the login wrote nothing usable, else {accountId, label, active}.
  _place(a) {
    let raw;
    try {
      raw = fs.readFileSync(path.join(this._scratch(a.attemptId), "auth.json"));
    } catch (e) {
      if (isOSError(e)) return null;
      throw e;
    }
    const acct = accountOf(raw);
    if (acct === null) return null;
    this._housekeep();
    // reauth must come back as the same person in the same workspace. (A legacy attempt named its account by the workspace
    // alone, which any teammate there would match: it answers 'other', and the person signs in again.)
    if (get(a, "mode") === "reauth" && get(a, "target") !== acct[0])
      return { other: acct[1] || "another account" };
    // A login whose id_token names no person has only its workspace for an id, which a teammate's person-less login shares. One
    // that differs from what is saved under that id can't be told apart from it (another person, or the same one signed in again):
    // it never replaces it, nor becomes the agents'. (A login with a person can't collide: its id is its person's.)
    if (!codexLogin(raw)[2] && this._codexConflicts(acct[0], raw))
      return { other: acct[1] || "another account", ambiguous: true };
    const active = this._keepActive();
    this._put(raw, path.join(this._pool(), `${acct[0]}.json`));
    const m = or(get(this._meta(), acct[0]), {});
    this._setMeta(acct[0], {
      label: acct[1] || get(m, "label") || null,
      addedAt: get(m, "addedAt") || iso(this.clock()),
      addedBy: Object.hasOwn(m, "addedBy") ? m.addedBy : this._finisher(a),
    });
    this._clearSignedOut(acct[0]); // signed in again on this page: no longer signed out (only here)
    this._resolveLegacyRecord(raw); // and a legacy record of its workspace is never copied onto it afterwards
    const makeActive = active === null || active === acct[0];
    if (makeActive) {
      this._put(raw, path.join(this.homes.CODEX_HOME, "auth.json"));
      this._clearSignedOutHere("codex");
    }
    return { accountId: acct[0], label: acct[1], active: makeActive };
  }

  // ---- the Codex account pool (see the header): Core's rig auth layout in the agents' CODEX_HOME
  _pool() {
    return path.join(this.homes.CODEX_HOME, "auth-profiles");
  }

  // ---- ending a sign-in at the provider (see CODEX_TOKEN_URL above)
  _revokeScratch() {
    const root = path.join(this.home, "revoke");
    try {
      fs.mkdirSync(root, { mode: 0o700 });
    } catch (e) {
      if (!(e.code === "EEXIST" && isDirP(root))) throw e;
    }
    const d = path.join(root, randomHex(8));
    fs.mkdirSync(d, { mode: 0o700 });
    return d;
  }

  // The private copies under SIGNIN_HOME/revoke exist only while one action holds the lock, and each is removed in its
  // finally. One that's still there was left by a controller that was killed; it may hold a whole (even freshly minted) login.
  // Removed here, under the lock, before any other work, so no copy outlives a crash and a later sign-out can't say ended while it
  // remains. Returns how many; a sign-out's record counts them.
  _sweepRevoke() {
    const root = path.join(this.home, "revoke");
    let n = 0,
      left;
    try {
      left = isDirP(root) ? iterdir(root) : [];
    } catch {
      left = [];
    }
    for (const x of left) {
      if (isDirP(x) && !isSymlink(x)) rmtree(x);
      else {
        try {
          fs.unlinkSync(x);
        } catch (e) {
          if (isOSError(e)) continue;
          throw e;
        }
      }
      n += 1;
    }
    return n;
  }

  _revokeTimeout(limit) {
    const deadline = this._providerDeadline ?? monotonic() + timing.END_BUDGET_S;
    return Math.max(0.001, Math.min(limit, deadline - monotonic()));
  }

  // The CLI's own revoke (codex logout) on a private COPY of one login, never the agents' home. Its exit says nothing about the
  // revoke (it prints success either way), so the caller proves it with _codexProbe. The copy is always removed.
  _codexLogout(raw, floor = 0) {
    const d = this._revokeScratch();
    try {
      writeNewFile(path.join(d, "auth.json"), raw, 0o600, false);
      run([this.bins.codex, "logout"], {
        timeout: Math.max(floor, this._revokeTimeout(LOGOUT_TIMEOUT_S)),
        env: { ...this.cliEnv, CODEX_HOME: d },
        cwd: d,
      });
    } catch (e) {
      if (!(isOSError(e) || isSubprocessError(e))) throw e;
    } finally {
      rmtree(d);
    }
  }

  // Is this Codex login still live at OpenAI? Codex's own refresh request (read from codex-rs 0.164.0's source). Returns 'dead',
  // 'none' (no refresh token: nothing online to end), 'unknown', or ['live', bytes]: a 2xx hands back a NEW live login, held only in
  // memory, which the caller revokes at once. Never logs or returns a token otherwise.
  async _codexProbe(raw) {
    let t;
    try {
      const d = loads(raw);
      if (!isDict(d)) return "unknown";
      t = or(get(d, "tokens"), {});
    } catch (e) {
      if (e instanceof ValueError) return "unknown";
      throw e;
    }
    if (!isDict(t)) throw new TypeError("tokens isn't an object");
    const rt = get(t, "refresh_token");
    if (typeof rt !== "string" || !rt) return "none";
    let cid = CODEX_CLIENT_ID;
    const prov = get(t, "oauth_provenance");
    if (isDict(prov)) {
      const iss = get(prov, "issuer");
      if (typeof iss === "string" && iss && iss.replace(/\/+$/, "") !== "https://auth.openai.com")
        return "unknown"; // never sent to another issuer
      if (typeof get(prov, "client_id") === "string" && prov.client_id) cid = prov.client_id;
    }
    // Keys in sorted order, as Codex's own request body is.
    const body = JSON.stringify({
      client_id: cid,
      grant_type: "refresh_token",
      refresh_reason: "forced",
      refresh_token: rt,
    });
    let res;
    try {
      res = await fetch(this.codexTokenUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(Math.max(1, Math.ceil(this._revokeTimeout(20) * 1000))),
      });
    } catch {
      return "unknown";
    }
    if (res.status >= 400) {
      let code = null;
      try {
        const j = loads(await readCapped(res, 65536));
        const err = isDict(j) ? get(j, "error") : undefined;
        code = isDict(err) ? get(err, "code") : err;
      } catch {}
      if (code !== null && typeof code === "object")
        throw new TypeError("an error code that isn't a value");
      // An unreadable 401 (or invalid_client) says nothing about this refresh token. Only the provider's token-death codes prove it.
      return (res.status === 400 || res.status === 401) && CODEX_DEAD_CODES.has(code)
        ? "dead"
        : "unknown";
    }
    // Anything but a 2xx answer (a redirect, say) is never followed: the refresh token goes only where it was sent.
    if (res.status < 200 || res.status > 299) {
      res.body?.cancel().catch(() => {});
      return "unknown";
    }
    let j;
    try {
      const got = await readCapped(res, 1 << 20);
      j = loads(got.length ? got : Buffer.from("{}"));
    } catch {
      return "unknown";
    }
    if (!(isDict(j) && typeof get(j, "refresh_token") === "string" && j.refresh_token))
      return "unknown";
    try {
      const d = loads(raw);
      if (!isDict(d.tokens)) return "unknown";
      for (const k of ["access_token", "refresh_token", "id_token"])
        if (typeof get(j, k) === "string") d.tokens[k] = j[k];
      return ["live", Buffer.from(JSON.stringify(d))];
    } catch {
      return "unknown";
    }
  }

  _claudeFiles(d, creds, oa) {
    for (const [name, text] of [
      [".credentials.json", creds],
      [".claude.json", JSON.stringify(truthy(oa) ? { oauthAccount: oa } : {})],
    ])
      writeNewFile(path.join(d, name), text, 0o600, false);
  }

  // The CLI's own revoke (claude auth logout) on a private copy.
  _claudeLogout(creds, oa) {
    const d = this._revokeScratch();
    try {
      this._claudeFiles(d, creds, oa);
      run([this.bins.claude, "auth", "logout"], {
        timeout: this._revokeTimeout(LOGOUT_TIMEOUT_S),
        cwd: d,
        env: { ...this.cliEnv, CLAUDE_CONFIG_DIR: d, HOME: d },
      });
    } catch (e) {
      if (!(isOSError(e) || isSubprocessError(e))) throw e;
    } finally {
      rmtree(d);
    }
  }

  // Is this Claude login still live at Anthropic? The vendor's own CLI from a private copy: one fixed word, no tools, no session
  // kept, a short timeout. 'dead' only on the CLI's own words for an ended login; its answer means 'live' (that copy is revoked here
  // at once, in the same private dir, before it is removed); anything else (429, overloaded, network) is 'unknown'. It spends a
  // little usage.
  _claudeProbe(creds, oa) {
    let rt;
    try {
      const j = loads(creds);
      if (!isDict(j)) return "unknown";
      const o = or(get(j, "claudeAiOauth"), {});
      if (!isDict(o)) throw new TypeError("claudeAiOauth isn't an object");
      rt = get(o, "refreshToken");
    } catch (e) {
      if (e instanceof ValueError || e instanceof TypeError) return "unknown";
      throw e;
    }
    if (typeof rt !== "string" || !rt) return "none";
    const d = this._revokeScratch();
    try {
      this._claudeFiles(d, creds, oa);
      const env = { ...this.cliEnv, CLAUDE_CONFIG_DIR: d, HOME: d };
      const r = run(
        [
          this.bins.claude,
          "-p",
          `Reply with exactly the word ${CLAUDE_PROBE_WORD} and nothing else.`,
          "--tools",
          "",
          "--no-session-persistence",
          "--disable-slash-commands",
          "--strict-mcp-config",
        ],
        { timeout: this._revokeTimeout(PROBE_TIMEOUT_S), cwd: d, env },
      );
      const out = `${r.stdout}\n${r.stderr}`;
      if (out.includes(CLAUDE_DEAD)) return "dead";
      if (r.returncode === 0 && r.stdout.toLowerCase().includes(CLAUDE_PROBE_WORD)) {
        run([this.bins.claude, "auth", "logout"], {
          timeout: this._revokeTimeout(LOGOUT_TIMEOUT_S),
          cwd: d,
          env,
        });
        return "live";
      }
      return "unknown";
    } catch (e) {
      if (isOSError(e) || isSubprocessError(e)) return "unknown";
      throw e;
    } finally {
      rmtree(d);
    }
  }

  // Revoke `first` (the agents' copy, else a saved one) with the CLI's own logout, then prove EVERY distinct login in `copies` dead.
  // Codex: copies are auth.json bytes, re-checked after revoking the live login a probe hands back. Claude: [credentials text,
  // oauthAccount] pairs; a live probe revokes its own copy. Returns {revoke: 'ended' | 'notConfirmed' | 'none', probes: n}.
  async _endAtProvider(provider, copies, first) {
    if (this._providerDeadline === undefined)
      this._providerDeadline = monotonic() + timing.END_BUDGET_S;
    const key = (c) => {
      try {
        const j = loads(provider === "codex" ? c : c[0]);
        const o = isDict(j)
          ? or(get(j, provider === "codex" ? "tokens" : "claudeAiOauth"), {})
          : null;
        return isDict(o) ? get(o, provider === "codex" ? "refresh_token" : "refreshToken") : null;
      } catch (e) {
        if (e instanceof ValueError || e instanceof TypeError) return null;
        throw e;
      }
    };
    const logins = new Map();
    for (const c of copies) {
      const k = key(c);
      if (typeof k === "string" && k && !logins.has(k)) logins.set(k, c);
    }
    if (!logins.size) return { revoke: "none", probes: 0 };
    const firstLogin = first !== null && first !== undefined ? first : logins.values().next().value;
    if (provider === "codex") this._codexLogout(firstLogin);
    else this._claudeLogout(...firstLogin);
    let probes = 0;
    for (const c of logins.values()) {
      let cur = c;
      for (let rnd = 0; rnd <= REVOKE_ROUNDS; rnd++) {
        if (monotonic() >= this._providerDeadline) return { revoke: "notConfirmed", probes };
        const res = provider === "codex" ? await this._codexProbe(cur) : this._claudeProbe(...cur);
        probes += 1;
        if (res === "dead") break;
        if (res === "unknown" || res === "none") return { revoke: "notConfirmed", probes };
        // A live answer: Codex's probe minted a NEW login (held only in memory); it is ended at once, the last round's too, with a
        // short floor past the budget so a minted login is never just dropped. Claude's probe revoked its copy itself.
        if (provider === "codex") {
          cur = res[1];
          this._codexLogout(cur, MINTED_LOGOUT_FLOOR_S);
        }
        if (rnd === REVOKE_ROUNDS) return { revoke: "notConfirmed", probes };
      }
    }
    return { revoke: "ended", probes };
  }

  // Match the login actually checked, not just its person. Core/CLIs write outside this lock while a probe is waiting.
  _proofMatches(provider, copies) {
    const key = (copy) => {
      try {
        const j = loads(provider === "codex" ? copy : copy[0]);
        const o = isDict(j)
          ? or(get(j, provider === "codex" ? "tokens" : "claudeAiOauth"), {})
          : null;
        if (!isDict(o)) return null;
        const rt = get(o, provider === "codex" ? "refresh_token" : "refreshToken");
        const value = typeof rt === "string" && rt ? "refresh:" + rt : "file:" + canonical(j);
        return createHash("sha256").update(value, "utf8").digest("hex");
      } catch (e) {
        if (e instanceof ValueError || e instanceof TypeError) return null;
        throw e;
      }
    };
    const known = new Set(copies.map(key).filter((k) => k !== null));
    return (copy) => {
      const k = key(copy);
      return k !== null && known.has(k);
    };
  }

  // Current copies in the folders Sign out owns, including a login waiting to be placed. Read again after the provider wait.
  _signoutCopies(provider, accountId, same) {
    const attempts = this._read()
      .attempts.filter(
        (a) => a.provider === provider && ["waiting", "verifying"].includes(a.status),
      )
      .map((a) => this._scratch(a.attemptId, provider));
    if (provider === "codex") {
      const d = this.homes.CODEX_HOME,
        pool = this._pool();
      const paths = [
        path.join(d, "auth.json"),
        ...(isDirP(pool) ? iterdir(pool) : []),
        ...glob(d, ".auth.json.*.tmp"),
        ...glob(d, "auth.json.tmp-*"),
        ...attempts.map((sc) => path.join(sc, "auth.json")),
      ];
      const out = [];
      for (const p of paths) {
        const raw = this._readLogin(p);
        if (raw !== null && same(raw) === true) out.push(raw);
      }
      return out;
    }
    const copies = [];
    for (const d of [this._cdir(), ...attempts]) {
      const cur = this._claudeSignin(d);
      if (Array.isArray(cur) && cur[0] === accountId) copies.push([cur[2], cur[3]]);
    }
    for (const p of isDirP(this._cpool()) ? iterdir(this._cpool()) : []) {
      const raw = this._readLogin(p);
      if (raw !== null && same(raw) === true) {
        const prof = loads(raw);
        copies.push([prof.credentials, get(prof, "oauthAccount") ?? null]);
      }
    }
    const known = this._claudeCredsSame(copies.map((c) => c[0]));
    for (const p of glob(this._cdir(), "..credentials.json.*.tmp")) {
      const raw = this._readLogin(p);
      if (raw !== null && known(raw) === true) copies.push([raw.toString("utf8"), null]);
    }
    return copies;
  }

  // Every NAME in a pool folder whose CONTENT is this login, whatever wrote it: our pool file, Core's copies in the same home (rig
  // provider switch's before-switch-<stamp>.json, rig auth save's <name>.json), and a crashed _put's .<name>.<pid>.<hex>.tmp. Regular
  // files, hardlinks and links alike: unlinking a name only removes that name, so skipping one protects nothing.
  // `same(bytes)` says whether the bytes are this login: true, false (another login's: kept), null (not a login that can be told:
  // unchecked) or UNSURE (a login that can't be told apart from this one: kept). Every name in the folder is read, whatever its
  // suffix (a copy saved as "work" or "work.bak" is a copy too). A name that can't be read, or is too big to tell, is unchecked
  // whatever its suffix; one that reads as no login counts as unchecked only when it is .json or .tmp, so a readable stray file
  // elsewhere in the folder never makes a sign-out incomplete.
  // Returns [names, held, unchecked, unsure]: held keeps each matched file open (one per file), so after the unlinks the caller can
  // tell whether its bytes still exist under another name; unchecked and unsure are the NAMES (never the content) left as they were,
  // which make the sign-out incomplete, never "signed out".
  _scanPool(pool, same, pattern = null) {
    const names = [],
      held = new Map(),
      unchecked = [],
      unsure = [];
    const cands = isDirP(pool) ? (pattern ? glob(pool, pattern) : iterdir(pool)).sort(byName) : [];
    for (const q of cands) {
      const name = path.basename(q);
      const strict = Boolean(pattern) || name.endsWith(".json") || name.endsWith(".tmp");
      let fd;
      try {
        fd = fs.openSync(q, C.O_RDONLY | C.O_NONBLOCK);
      } catch (e) {
        if (!isOSError(e)) throw e;
        unchecked.push(name); // a dangling link, or a name that can't be opened: maybe a copy
        continue;
      }
      const f = new HeldFile(fd);
      let st, raw;
      try {
        st = fs.fstatSync(fd);
        if (!st.isFile()) {
          f.close(); // a FIFO, a socket, a folder: never a saved login, never waited on
          continue;
        }
        raw = f.read((1 << 20) + 1);
      } catch (e) {
        if (!isOSError(e)) throw e;
        f.close();
        unchecked.push(name); // can't be read: maybe a copy, whatever its name
        continue;
      }
      if (raw.length > 1 << 20) {
        f.close();
        unchecked.push(name); // too big to tell, whatever its name
        continue;
      }
      const verdict = same(raw);
      if (verdict === null || verdict === undefined) {
        // doesn't read as a login that can be told
        f.close();
        if (strict) unchecked.push(name);
        continue;
      }
      if (verdict === UNSURE) {
        f.close();
        unsure.push(name);
        continue;
      }
      if (!verdict) {
        f.close(); // another account's: kept
        continue;
      }
      names.push(q);
      const inode = `${st.dev}:${st.ino}`;
      if (held.has(inode)) f.close();
      else held.set(inode, f);
    }
    return [names, held, unchecked, unsure];
  }

  // How many of these held files still have a name somewhere (st_nlink > 0) after the unlinks; each is closed.
  _stillNamed(heldFiles) {
    let n = 0;
    for (const f of heldFiles) {
      try {
        if (fs.fstatSync(f.fd).nlink > 0) n += 1;
      } finally {
        f.close();
      }
    }
    return n;
  }

  // Unlink every name; then count the files whose bytes still exist under a name outside the pool (another hard name, a link's
  // target elsewhere). Returns [removed, kept].
  _unlinkAll(names, held, same = null) {
    let removed = 0;
    for (const q of names) {
      if (same !== null) {
        // Reuse the active-file fence: a replacement after the scan is not the login we proved dead.
        if (this._removeActiveIf(q, (raw) => same(raw) === true)) removed += 1;
        continue;
      }
      try {
        fs.unlinkSync(q);
        removed += 1;
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
    return [removed, this._stillNamed(held.values())];
  }

  _clearSignedOut(aid) {
    const m = this._meta();
    if (isDict(m._signedOut) && Object.hasOwn(m._signedOut, aid)) {
      delete m._signedOut[aid];
      this._put(Buffer.from(JSON.stringify(m)), path.join(this.home, "accounts.json"));
    }
  }

  // Whether the agents' sign-in is missing BECAUSE of this page's sign-out, so the page offers Use on the saved accounts (a login
  // ended elsewhere, by /logout in a terminal, is never put back by Use). True only while this page's last sign-out removed the
  // agents' sign-in and none has been the agents' since: Use and a sign-in here clear it, and _housekeep clears it at the next read
  // or action that finds any sign-in there. (Left: a sign-in made and ended elsewhere entirely between two reads of the page.)
  signedOutHere(provider) {
    const flags = get(this._meta(), "_signedOutActive");
    return isDict(flags) && Object.hasOwn(flags, provider) && !this._agentsSigninPresent(provider);
  }

  // An account signed out here that is the agents' sign-in again WITHOUT a sign-in on this page (an agent that was still
  // running renewed its login and wrote it back). Said on the page, with Sign out again.
  _cameBack(meta, aid, active) {
    const rec = isDict(get(meta, "_signedOut")) ? meta._signedOut : {};
    return active && Object.hasOwn(rec, aid)
      ? { cameBack: true, signedOutAt: get(rec[aid] || {}, "at") ?? null }
      : {};
  }

  // Whether a saved file under this id (the pool profile, the agents' sign-in) holds a DIFFERENT login than these bytes.
  _codexConflicts(accountId, raw) {
    for (const p of [
      path.join(this._pool(), `${accountId}.json`),
      path.join(this.homes.CODEX_HOME, "auth.json"),
    ]) {
      const cur = this._readRegular(p);
      if (isBytes(cur) && accountOf(cur)?.[0] === accountId && !cur.equals(raw)) return true;
    }
    return false;
  }

  // A sign-in here of a person whose workspace has a legacy _signedOut record: that record is marked migrated for this person, so
  // _housekeep never copies it onto them (they signed in again; they aren't signed out).
  _resolveLegacyRecord(raw) {
    const g = codexLogin(raw);
    if (!(g && g[0] === "chatgpt" && g[2])) return;
    const m = this._meta();
    const rec = isDict(get(m, "_signedOut")) ? m._signedOut : {};
    const old = codexId(g[1], null),
      neu = codexId(g[1], g[2]);
    if (isDict(get(rec, old)) && !get(get(rec[old], "migrated") || {}, neu)) {
      rec[old] = { ...rec[old], migrated: { ...(get(rec[old], "migrated") || {}), [neu]: true } };
      this._put(Buffer.from(JSON.stringify(m)), path.join(this.home, "accounts.json"));
    }
  }

  // The account's [workspace, person or null, its ONE anchor's bytes]: the agents' sign-in when it is this account, else its pool
  // profile. null when neither is (the match then falls back to the id, and a login with no person never matches on it).
  _codexIdent(accountId) {
    for (const p of [
      path.join(this.homes.CODEX_HOME, "auth.json"),
      path.join(this._pool(), `${accountId}.json`),
    ]) {
      let raw = null;
      try {
        raw = isFile(p) ? fs.readFileSync(p) : null;
      } catch (e) {
        if (!isOSError(e)) throw e;
      }
      const g = raw !== null ? codexLogin(raw) : null;
      if (g && g[0] === "chatgpt" && codexId(g[1], g[2]) === accountId) return [g[1], g[2], raw];
    }
    return null;
  }

  // Whether bytes are this account's login, by the one rule (codexLogin; Core's sign-out uses the same):
  //   - true: the same workspace and the same person (a refreshed copy keeps both);
  //   - false: another workspace, another person in the same workspace, or an API-key login (or a backup of one);
  //   - UNSURE: the same workspace where either side names no person: kept, unless it is byte-identical to this account's ONE anchor
  //     (the agents' sign-in when it is this account, else its pool profile), which the person named; with no anchor, never true;
  //   - null: not a login that can be told (bytes that don't parse, or JSON that is neither a ChatGPT login nor a key).
  _codexSame(accountId) {
    const ident = this._codexIdent(accountId);
    return (raw) => {
      const g = codexLogin(raw);
      if (g === null) return null;
      if (g[0] !== "chatgpt") return false;
      if (ident === null)
        return !g[2]
          ? codexId(g[1], null) === accountId
            ? UNSURE
            : false
          : codexId(g[1], g[2]) === accountId;
      const [ws, person, selected] = ident;
      if (g[1] !== ws) return false;
      if (person && g[2]) return g[2] === person;
      return raw.equals(selected) ? true : UNSURE;
    };
  }

  // Under the handoff lock, at the start of every pool action and of the page's read:
  //   - A legacy pool file saved under its workspace-only id (every Codex login had one before) is renamed to its person's id, never
  //     over an existing file, and its accounts.json entry moves with it. A _signedOut record under the old id is copied to the
  //     person's id of the agents' sign-in and of each pool file in that workspace (legacy sign-out removed every copy in the workspace).
  //   - the "signed out here" flag goes once any sign-in is the agents' again (see signedOutHere).
  //   - Claude: a crashed config write's temp copy is removed (_sweepClaudeTmp).
  _housekeep(provider = "codex") {
    this._swept = this._sweepRevoke();
    const m = this._meta();
    let changed = false;
    const accounts = path.join(this.home, "accounts.json");
    if (provider === "codex") {
      const pool = this._pool();
      for (const p of glob(pool, "codex-*.json").sort(byName)) {
        const s = stem(p);
        if (!ACCOUNT.test(s) || isSymlink(p) || !isFile(p)) continue;
        let g;
        try {
          g = codexLogin(fs.readFileSync(p));
        } catch (e) {
          if (isOSError(e)) continue;
          throw e;
        }
        if (!(g && g[0] === "chatgpt" && g[2]) || s !== codexId(g[1], null)) continue;
        const neu = path.join(pool, `${codexId(g[1], g[2])}.json`);
        try {
          fs.linkSync(p, neu); // the same file under its new name; never over an existing one
        } catch (e) {
          if (e.code !== "EEXIST") {
            if (isOSError(e)) continue;
            throw e;
          }
          // Core or a newer sign-in may already have saved this person before the first page read. Keep that profile and
          // the older bytes too, but not a second workspace-only account row whose Use would now refuse. This copy name
          // is scanned by Sign out, so both versions go when the person signs out.
          try {
            if (
              isSymlink(neu) ||
              !isFile(neu) ||
              accountOf(fs.readFileSync(neu))?.[0] !== stem(neu)
            )
              continue;
            fs.linkSync(p, path.join(pool, `.migrated-${s}-${randomHex(6)}.json`));
          } catch (e2) {
            if (isOSError(e2)) continue;
            throw e2;
          }
        }
        // Its record moves BEFORE the old name goes: a crash here leaves both names and the record on the
        // new one, which the next read finishes; never a renamed file with its attribution left behind under the old id.
        if (isDict(get(m, s))) {
          const moved = m[s];
          delete m[s];
          m[stem(neu)] = { ...moved, ...(get(m, stem(neu)) || {}) };
          this._put(Buffer.from(JSON.stringify(m)), accounts);
        }
        fs.unlinkSync(p);
      }
      const rec = isDict(get(m, "_signedOut")) ? m._signedOut : {};
      for (const p of [
        path.join(this.homes.CODEX_HOME, "auth.json"),
        ...glob(pool, "*.json").sort(byName),
      ]) {
        let g = null;
        try {
          g = isFile(p) ? codexLogin(fs.readFileSync(p)) : null;
        } catch (e) {
          if (!isOSError(e)) throw e;
        }
        if (!(g && g[0] === "chatgpt" && g[2])) continue;
        const old = codexId(g[1], null),
          neu = codexId(g[1], g[2]);
        if (
          Object.hasOwn(rec, old) &&
          !Object.hasOwn(rec, neu) &&
          !get(get(rec[old] || {}, "migrated") || {}, neu)
        ) {
          rec[neu] = { ...rec[old], from: old };
          rec[old] = {
            ...rec[old],
            migrated: { ...(get(rec[old], "migrated") || {}), [neu]: true },
          };
          changed = true;
        }
      }
    }
    if (provider === "claude") this._sweepClaudeTmp();
    const flags = isDict(get(m, "_signedOutActive")) ? m._signedOutActive : {};
    if (Object.hasOwn(flags, provider) && this._agentsSigninPresent(provider)) {
      delete flags[provider];
      changed = true;
    }
    if (changed) this._put(Buffer.from(JSON.stringify(m)), accounts);
  }

  // A config write (placing or clearing the agents' account) writes a whole copy of the config to <config>.<pid>.<6 hex>.tmp beside
  // it and renames it in; a crash between the two leaves that copy (with the account in it) behind. Removed here: only our own name
  // shape (CLAUDE_TMP), only a regular file (never a link), only once its writing process is gone and it's older than
  // CLAUDE_TMP_STALE_S. Both config folders are swept (the agents' and the config dir's), whichever mode wrote it.
  _sweepClaudeTmp() {
    const t = now();
    for (const folder of new Set([path.dirname(this._agentsClaudeConfig()), this._cdir()])) {
      let names;
      try {
        names = isDirP(folder) ? iterdir(folder).sort(byName) : [];
      } catch {
        continue;
      }
      for (const q of names) {
        const m = CLAUDE_TMP.exec(path.basename(q));
        if (!m) continue;
        try {
          const st = fs.lstatSync(q);
          if (!st.isFile() || t - st.mtimeMs / 1000 <= CLAUDE_TMP_STALE_S || pidAlive(Number(m[1])))
            continue;
          fs.unlinkSync(q);
        } catch {
          continue;
        }
      }
    }
  }

  // Whether the agents have a sign-in file there now, of any kind (a pool account, a key, one that can't be read).
  _agentsSigninPresent(provider) {
    if (provider === "codex") return lexists(path.join(this.homes.CODEX_HOME, "auth.json"));
    return lexists(path.join(this._cdir(), ".credentials.json"));
  }

  // This page's sign-out removed the agents' sign-in (see signedOutHere).
  _markSignedOutHere(meta, provider) {
    const flags = isDict(get(meta, "_signedOutActive")) ? meta._signedOutActive : {};
    flags[provider] = iso(this.clock());
    meta._signedOutActive = flags;
  }

  // A sign-in on this page, or a Use, made one the agents' again: the "signed out here" flag goes.
  _clearSignedOutHere(provider) {
    const m = this._meta();
    if (isDict(m._signedOutActive) && Object.hasOwn(m._signedOutActive, provider)) {
      delete m._signedOutActive[provider];
      this._put(Buffer.from(JSON.stringify(m)), path.join(this.home, "accounts.json"));
    }
  }

  // Core's switch writes the agents' sign-in OUTSIDE this lock. So right before the unlink it is read
  // again, by the same open file, and unlinked only if that path still names that same file and its bytes are still this login. A
  // switch in between (to another account) is never deleted. Returns true when it removed it.
  _removeActiveIf(p, same, hold = null) {
    let before;
    try {
      before = fs.lstatSync(p, { bigint: true });
    } catch (e) {
      if (isOSError(e)) return false;
      throw e;
    }
    let f;
    try {
      f = new HeldFile(fs.openSync(p, "r"));
    } catch (e) {
      if (isOSError(e)) return false;
      throw e;
    }
    let keep = false;
    try {
      const raw = f.read(1 << 20);
      if (!same(raw)) return false;
      const cur = fs.lstatSync(p, { bigint: true }); // the NAME itself (a link stays a link): unchanged since before the read, or a switch landed
      if (cur.dev !== before.dev || cur.ino !== before.ino || cur.mtimeNs !== before.mtimeNs)
        return false;
      fs.unlinkSync(p);
      // For a link only the link goes; the file it names (or another hard name of it) may hold the same login
      // OUTSIDE the pool. The open file is held, so the caller counts it kept when its bytes still have a name after the pool scan.
      if (hold !== null) {
        hold.push(f);
        keep = true;
      }
      return true;
    } catch (e) {
      if (isOSError(e)) return false;
      throw e;
    } finally {
      if (!keep) f.close();
    }
  }

  // A sign-in still open for this account (a re-authentication of it, or a login whose
  // scratch home already holds it) would be placed on the next read and, with nothing active, become the agents' again. Each one is
  // ended, its terminal closed and its scratch home (which holds the full login) removed. Under the lock; returns how many.
  _endAttemptsFor(provider, accountId, sameDir) {
    const d = this._read();
    let n = 0;
    for (const a of d.attempts) {
      if (get(a, "provider") !== provider || !["waiting", "verifying"].includes(get(a, "status")))
        continue;
      const sc = this._scratch(a.attemptId, provider);
      if (!(get(a, "target") === accountId || sameDir(sc))) continue;
      // Best effort: a tmux that doesn't answer in time never stops the sign-out half-way. The attempt is canceled and its scratch
      // (the login) removed either way, so a login still running there has nowhere to be placed from.
      try {
        this._end(get(a, "pane"));
      } catch (e) {
        if (!(isOSError(e) || isSubprocessError(e))) throw e;
      }
      Object.assign(a, {
        status: "canceled",
        updatedAt: iso(this.clock()),
        verificationUrl: null,
        userCode: null,
      });
      rmtree(sc);
      n += 1;
    }
    if (n) this._write(d);
    return n;
  }

  // The record a sign-out leaves (anything left is an incomplete sign-out): when, whether it was whole,
  // and what couldn't be removed, with the NAMES of the files left as they were (never their content), so the page can say so and an
  // operator can find them, and so the page can tell when that login comes back.
  _signedOutRecord(
    meta,
    accountId,
    provider,
    complete,
    kept,
    unchecked = [],
    unsure = [],
    end = null,
  ) {
    const rec = isDict(get(meta, "_signedOut")) ? meta._signedOut : {};
    rec[accountId] = {
      provider,
      at: iso(this.clock()),
      complete,
      kept,
      unchecked: [...unchecked].length,
      unsure: [...unsure].length,
      uncheckedNames: [...unchecked].sort(byName),
      unsureNames: [...unsure].sort(byName),
      revoke: end?.revoke ?? null,
      probes: end?.probes ?? 0,
      revokeLeftovers: this._swept ?? 0,
    };
    meta._signedOut = rec;
  }

  // A login file's bytes, read through a link; null when there is none or it can't be read. Codex writes auth.json IN PLACE
  // (truncate, then write; read from its source), so bytes that don't parse are read once more after a short pause before they count.
  _readLogin(p) {
    let raw = null;
    for (const i of [0, 1]) {
      try {
        raw = isFile(p) ? fs.readFileSync(p) : null;
      } catch (e) {
        if (isOSError(e)) return null;
        throw e;
      }
      if (raw === null) return null;
      try {
        loads(raw);
        return raw;
      } catch (e) {
        if (!(e instanceof ValueError)) throw e;
        if (i === 0) sleep(0.05);
      }
    }
    return raw;
  }

  // [accountId, label] of the account the seats use now, or null.
  _active() {
    const raw = this._readLogin(path.join(this.homes.CODEX_HOME, "auth.json"));
    return raw !== null ? accountOf(raw) : null;
  }

  // Write bytes as a complete 0600 file and one rename: the destination holds the old bytes or the new ones.
  _put(srcBytes, dst) {
    mkdirs(path.dirname(dst), 0o700);
    const tmp = path.join(
      path.dirname(dst),
      `.${path.basename(dst)}.${process.pid}.${randomHex(3)}.tmp`,
    );
    writeNewFile(tmp, srcBytes, 0o600, true);
    fs.renameSync(tmp, dst);
  }

  _meta() {
    let m;
    try {
      m = loads(fs.readFileSync(path.join(this.home, "accounts.json")));
    } catch (e) {
      if (isOSError(e) || e instanceof ValueError) m = {};
      else throw e;
    }
    return isDict(m) ? m : {};
  }

  _setMeta(aid, fields) {
    const m = this._meta();
    m[aid] = { ...(get(m, aid) || {}), ...fields };
    this._put(Buffer.from(JSON.stringify(m)), path.join(this.home, "accounts.json"));
  }

  // Copy the active account's current bytes to its own profile (adopting a login that predates the pool, and keeping the
  // newest refreshed tokens before anything else is put in place). Called under the handoff lock.
  // Returns null only when there is no auth.json at all; OTHER when one is there but names no pool account (an API-key login,
  // bytes that don't parse, a file that can't be read). That sign-in is never copied, moved or replaced from here.
  _keepActive() {
    const cur = path.join(this.homes.CODEX_HOME, "auth.json");
    if (!lexists(cur)) return null;
    let raw = null;
    try {
      raw = isFile(cur) && !isSymlink(cur) ? fs.readFileSync(cur) : null;
    } catch (e) {
      if (!isOSError(e)) throw e;
    }
    const acct = raw !== null ? accountOf(raw) : null;
    if (acct === null) return OTHER;
    if (Object.hasOwn(get(this._meta(), "_signedOut") || {}, acct[0])) return acct[0]; // signed out here and came back: never re-saved
    if (!codexLogin(raw)[2] && this._codexConflicts(acct[0], raw)) {
      // No person, and different from the saved profile: maybe a teammate's (Core's switch), maybe a refresh. Never written over
      // it; kept beside it under a name that isn't an account (Sign out scans it: unsure), so a Use that follows loses nothing.
      const pool = this._pool();
      if (
        !glob(pool, `.unsure-${acct[0]}-*.json`).some((q) => {
          const b = this._readRegular(q);
          return isBytes(b) && b.equals(raw);
        })
      )
        this._put(raw, path.join(pool, `.unsure-${acct[0]}-${randomHex(4)}.json`));
      return acct[0];
    }
    this._put(raw, path.join(this._pool(), `${acct[0]}.json`));
    if (!Object.hasOwn(this._meta(), acct[0]))
      this._setMeta(acct[0], { label: acct[1], addedAt: iso(this.clock()), addedBy: null });
    return acct[0];
  }

  // The workspace's accounts for a provider, code- and token-free: accountId, label, whether the seats use it, who added it, when.
  accounts(provider = "codex") {
    if (provider === "claude") return this._claudeAccounts();
    const active = this._active(),
      meta = this._meta(),
      out = [];
    const ids = new Set(
      glob(this._pool(), "codex-*.json")
        .filter((p) => ACCOUNT.test(stem(p)) && isFile(p) && !isSymlink(p))
        .map(stem),
    );
    if (active) ids.add(active[0]);
    for (const i of [...ids].sort(byName)) {
      const m = get(meta, i) || {};
      const isActive = Boolean(active && active[0] === i);
      out.push({
        accountId: i,
        label: get(m, "label") || (active && active[0] === i ? active[1] : null),
        active: isActive,
        addedAt: get(m, "addedAt") ?? null,
        addedBy: get(m, "addedBy") ?? null,
        ...this._cameBack(meta, i, isActive),
      });
    }
    return out;
  }

  // True when the agents' auth.json is there but isn't one of the pool's accounts (see _keepActive). Read only.
  otherActive() {
    const cur = path.join(this.homes.CODEX_HOME, "auth.json");
    if (!lexists(cur)) return false;
    try {
      return isFile(cur) && !isSymlink(cur) ? accountOf(fs.readFileSync(cur)) === null : true;
    } catch (e) {
      if (isOSError(e)) return true;
      throw e;
    }
  }

  // Removing, signing out or signing in again an account: anyone who can open this Studio may change any of the pool's accounts.
  // They are this machine's accounts, not the adder's (accounts.json addedBy stays as a record of who added it, never a permission).
  _mayChange() {}

  // Who added an account a sign-in settles: the person (or agent) whose step finished it here, so someone finishing another
  // person's sign-in with their own account is recorded as its adder; with no one acting (the operator's sweep), its starter.
  _finisher(a) {
    return this.actor !== null ? this.actor : (get(a, "by") ?? null);
  }

  // Whether this actor may see and act on a sign-in attempt: anyone who can open this Studio, whoever started it (who started it
  // is a record).
  _mine() {
    return true;
  }

  // An open sign-in still in progress: waiting with its link not yet expired, or verifying and not stuck.
  _live(a) {
    if (get(a, "status") === "verifying") return !this._stale(a);
    if (get(a, "status") !== "waiting") return false;
    const exp = FAC.ts(get(a, "expiresAt"));
    return exp === null ? true : this.clock() < exp;
  }

  // Whether a plain new start by this actor ends this open sign-in by itself: their own, or one started with no person recorded
  // (the operator's, or one from before attempts recorded who started them). Someone else's live one isn't ended silently: one open
  // sign-in per provider is a real limit, so the start says whose is open, and anyone may then finish it or replace it explicitly.
  _ownOpen(a) {
    const by = get(a, "by");
    if (typeof by === "string" && this.actor !== null && by.toLowerCase() === this.actor)
      return true;
    return typeof by !== "string";
  }

  // Acting on a sign-in someone started (pasting its code, cancelling or replacing it): anyone who can open this Studio may; the
  // account it settles is this machine's.
  _mayStop() {}

  // Choose the account the seats use. The current one's newest tokens go back to its profile first; then the chosen profile
  // is put in place as auth.json (complete file, one rename). See TIMING for when running seats take it.
  use(accountId) {
    if (typeof accountId === "string" && CLAUDE_ACCOUNT.test(accountId))
      return this._claudeUse(accountId);
    if (!(typeof accountId === "string" && ACCOUNT.test(accountId)))
      throw new Refused(400, "Unknown account.");
    const lk = this._lock();
    try {
      this._housekeep();
      const src = path.join(this._pool(), `${accountId}.json`);
      if (!isFile(src) || isSymlink(src))
        throw new Refused(404, "That account is no longer on this machine.");
      if (this._keepActive() === OTHER) throw new Refused(409, OTHER_WORDS);
      const raw = fs.readFileSync(src);
      if (accountOf(raw)?.[0] !== accountId)
        throw new Refused(
          409,
          "That account's saved sign-in doesn't match it; sign in to it again.",
        );
      this._put(raw, path.join(this.homes.CODEX_HOME, "auth.json"));
      this._clearSignedOutHere("codex");
    } finally {
      lk.release();
    }
    return { accounts: this.accounts(), note: TIMING };
  }

  // The pool scan after the first unlinks, as Sign out and Remove both run it: up to three fresh passes, so a copy written meanwhile
  // (Core's switch, outside this lock) goes too. Unchecked and unsure are NAME sets across every pass, so a file seen twice counts once.
  // Returns [removed, kept, unchecked names, unsure names].
  _scanAll(folder, same, removed = 0, kept = 0, unchecked = [], unsure = []) {
    const u = new Set(unchecked),
      s = new Set(unsure);
    for (let i = 0; i < 3; i++) {
      const [more, held, uu, ss] = this._scanPool(folder, same);
      for (const x of uu) u.add(x);
      for (const x of ss) s.add(x);
      if (!more.length) break;
      const [r, k] = this._unlinkAll(more, held, same);
      removed += r;
      kept += k;
    }
    return [removed, kept, u, s];
  }

  // Remove an account from the workspace (an explicit choice). The account the seats use now can't be removed. Like Sign out, it
  // takes every copy of that login in the pool and ends its open sign-ins, and answers what it had to leave.
  remove(accountId) {
    if (
      typeof accountId === "string" &&
      (CLAUDE_ACCOUNT.test(accountId) || ACCOUNT.test(accountId))
    )
      this._mayChange(accountId);
    if (typeof accountId === "string" && CLAUDE_ACCOUNT.test(accountId))
      return this._claudeRemove(accountId);
    if (!(typeof accountId === "string" && ACCOUNT.test(accountId)))
      throw new Refused(400, "Unknown account.");
    const lk = this._lock();
    let removed, kept, unchecked, unsure, ended;
    try {
      this._housekeep();
      if (this._active()?.[0] === accountId)
        throw new Refused(409, "Choose another account for the agents before removing this one.");
      const same = this._codexSame(accountId);
      ended = this._endAttemptsFor("codex", accountId, this._scratchIs(same));
      [removed, kept, unchecked, unsure] = this._scanAll(this._pool(), same);
      const m = this._meta();
      delete m[accountId];
      this._put(Buffer.from(JSON.stringify(m)), path.join(this.home, "accounts.json"));
    } finally {
      lk.release();
    }
    return {
      accounts: this.accounts(),
      removed: {
        provider: "codex",
        accountId,
        copies: removed,
        kept,
        unchecked: unchecked.size,
        unsure: unsure.size,
        attemptsEnded: ended,
        complete: kept === 0 && !unchecked.size && !unsure.size,
      },
    };
  }

  // For _endAttemptsFor: whether an attempt's scratch CODEX_HOME holds this login.
  _scratchIs(same) {
    return (sc) => {
      const raw = this._readRegular(path.join(sc, "auth.json"));
      return isBytes(raw) && same(raw) === true;
    };
  }

  // Sign an account out: first END it at the provider, then remove EVERY stored copy of its login.
  // Ending it: _endAtProvider revokes it with the CLI's own logout and proves every distinct copy dead. Only then is anything
  // removed (revoke 'ended'). Not proven (offline, a timeout, an answer that can't be read, still live after REVOKE_ROUNDS): NOTHING
  // is removed, nothing is ended, and the answer says so (revoke 'notConfirmed'; the agents are still signed in). anyway=true is the
  // page's second choice after that: the copies go without ending the sign-in (revoke 'removedUnconfirmed', never "signed out"). A
  // login with no refresh token has nothing online to end (revoke 'none').
  // Removing auth.json alone would leave full logins in the pool. Every stored copy is handled.
  // Unlike Remove, it serves the account the seats use. Under the one lock, in this order:
  //   1. the agents' sign-in, when it IS this account (auth.json): their login stops working now;
  //   2. every copy of that login in auth-profiles/ (ours and Core's, links and crashed .tmp files: _scanPool), and a crashed _put's
  //      .auth.json.<pid>.<hex>.tmp beside the agents' sign-in;
  //   3. its record in accounts.json, and a _signedOut record of what was done.
  // Anything left (a copy with a name outside, a file that can't be told, the account still active) makes it INCOMPLETE, said as
  // such. An auth.json that isn't a pool account (an API key) is never touched here. It can't end the sign-in at the provider, nor
  // stop an agent that is already running; the page says both.
  async signout(accountId, anyway = false) {
    this._providerDeadline = monotonic() + timing.END_BUDGET_S;
    if (
      typeof accountId === "string" &&
      (CLAUDE_ACCOUNT.test(accountId) || ACCOUNT.test(accountId))
    )
      this._mayChange(accountId);
    if (typeof accountId === "string" && CLAUDE_ACCOUNT.test(accountId))
      return this._claudeSignout(accountId, anyway);
    if (!(typeof accountId === "string" && ACCOUNT.test(accountId)))
      throw new Refused(400, "Unknown account.");
    const lk = this._lock();
    let held = new Map();
    let label,
      wasActive,
      removedActive,
      stillActive,
      removed,
      kept,
      unchecked,
      unsure,
      ended,
      complete,
      end;
    try {
      this._housekeep();
      let same = this._codexSame(accountId);
      const active = this._active();
      let meta = this._meta();
      let names;
      [names, held, unchecked, unsure] = this._scanPool(this._pool(), same);
      wasActive = Boolean(active && active[0] === accountId);
      if (!wasActive && !names.length && !Object.hasOwn(meta, accountId))
        throw new Refused(404, "That account is no longer on this machine.");
      label = get(get(meta, accountId) || {}, "label") || (wasActive ? active[1] : null);
      if (anyway) end = { revoke: "removedUnconfirmed", probes: 0 };
      else {
        const copies = this._signoutCopies("codex", accountId, same);
        const proven = this._proofMatches("codex", copies);
        end = await this._endAtProvider("codex", copies, copies.length ? copies[0] : null);
        if (
          end.revoke === "notConfirmed" ||
          this._signoutCopies("codex", accountId, same).some((c) => !proven(c))
        ) {
          end.revoke = "notConfirmed"; // the provider may have ended the older login; the current one isn't proven
          return {
            accounts: this.accounts(),
            signedOut: {
              provider: "codex",
              accountId,
              label,
              wasActive,
              removedActive: false,
              stillActive: wasActive,
              copies: 0,
              kept: 0,
              unchecked: 0,
              unsure: 0,
              attemptsEnded: 0,
              complete: false,
              revoke: "notConfirmed",
              probes: end.probes,
            },
          };
        }
        const accountSame = same;
        same = (raw) => {
          const v = accountSame(raw);
          return v === true ? (proven(raw) ? true : UNSURE) : v;
        };
      }
      ended = this._endAttemptsFor("codex", accountId, this._scratchIs(same));
      const activeHeld = [];
      const codex = this.homes.CODEX_HOME;
      removedActive = wasActive
        ? this._removeActiveIf(
            path.join(codex, "auth.json"),
            (raw) => same(raw) === true,
            activeHeld,
          )
        : false;
      const [tmpn, tmph, tmpu, tmps] = this._scanPool(codex, same, ".auth.json.*.tmp"); // one folder up
      const [cn, ch, cu, cs] = this._scanPool(codex, same, "auth.json.tmp-*"); // Core's switch temp (a crash leaves a copy)
      [removed, kept] = this._unlinkAll(
        [...names, ...tmpn, ...cn],
        new Map([...held, ...tmph, ...ch]),
        same,
      );
      [removed, kept, unchecked, unsure] = this._scanAll(
        this._pool(),
        same,
        removed,
        kept,
        [...unchecked, ...tmpu, ...cu],
        [...unsure, ...tmps, ...cs],
      );
      kept += this._stillNamed(activeHeld); // the active sign-in's file, if it lives on under a name outside the pool
      this._dropScratch(
        this._read()
          .attempts.filter((x) => ["waiting", "verifying"].includes(x.status))
          .map((x) => x.attemptId),
      );
      stillActive = this._active()?.[0] === accountId;
      complete = kept === 0 && !unchecked.size && !unsure.size && !stillActive;
      meta = this._meta();
      delete meta[accountId];
      this._signedOutRecord(meta, accountId, "codex", complete, kept, unchecked, unsure, end);
      if (removedActive) this._markSignedOutHere(meta, "codex");
      this._put(Buffer.from(JSON.stringify(meta)), path.join(this.home, "accounts.json"));
    } finally {
      for (const f of held.values()) if (!f.closed) f.close();
      lk.release();
    }
    return {
      accounts: this.accounts(),
      signedOut: {
        provider: "codex",
        accountId,
        label,
        wasActive,
        removedActive,
        stillActive,
        copies: removed,
        kept,
        unchecked: unchecked.size,
        unsure: unsure.size,
        attemptsEnded: ended,
        complete,
        revoke: end.revoke,
        probes: end.probes,
      },
    };
  }

  // ---- the Claude account pool: the same model as Codex's. The agents' sign-in is CLAUDE_CONFIG_DIR/.credentials.json and
  // its account is .claude.json's oauthAccount (the CLI's own files). Each account is CLAUDE_CONFIG_DIR/auth-profiles/<accountId>.json
  // (0600): {"credentials": the .credentials.json text, "oauthAccount": {...}}. Core's `rig auth` reads Codex profiles only; this
  // layout mirrors it so a Claude runtime there can read the same files. Metadata (label, addedBy, addedAt) is in accounts.json.
  _cdir() {
    return this.homes.CLAUDE_CONFIG_DIR;
  }
  _cpool() {
    return path.join(this._cdir(), "auth-profiles");
  }

  // Bytes of a regular file (not a link), null when there is no such file, OTHER when one is there but can't be read.
  _readRegular(p) {
    if (!lexists(p)) return null;
    try {
      return isFile(p) && !isSymlink(p) ? fs.readFileSync(p) : OTHER;
    } catch (e) {
      if (isOSError(e)) return OTHER;
      throw e;
    }
  }

  // The config file the CLI itself reads in config dir d (2.1.316, getGlobalClaudeFile): a legacy .config.json when it is a
  // file that isn't empty, or an empty writable one with no .claude.json; else .claude.json. The account and the lock follow this
  // file.
  _claudeConfig(d, cur = null) {
    const legacy = path.join(d, ".config.json");
    cur = cur || path.join(d, ".claude.json");
    try {
      const st = fs.statSync(legacy);
      if (
        isFile(legacy) &&
        !isSymlink(legacy) &&
        (st.size > 0 || (st.mode & 0o222 && !lexists(cur)))
      )
        return legacy;
    } catch {}
    return cur;
  }

  // The global config file the box's AGENTS' Claude reads, which holds their signed-in account (oauthAccount). With
  // CLAUDE_CONFIG_DIR set on them ('config-dir'), the CLI's file in that dir; without it ('default': a lead launched with no
  // CLAUDE_CONFIG_DIR), the CLI's own rule for that case: the legacy <config dir>/.config.json when it
  // counts, else <HOME>/.claude.json. Their credentials stay <config dir>/.credentials.json either way.
  _agentsClaudeConfig() {
    return this._claudeConfig(
      this._cdir(),
      this.claudeAgentsEnv === "default" ? path.join(this.homes.HOME, ".claude.json") : null,
    );
  }

  // The config file for config dir d: the agents' own (above) for their config dir, else (a login's scratch dir) d's own.
  _cfgFor(d) {
    return samePath(d, this._cdir()) ? this._agentsClaudeConfig() : this._claudeConfig(d);
  }

  // The sign-in in Claude config dir d: null (no .credentials.json), OTHER (one is there but names no account, or can't be
  // read), or [accountId, label, credentials text, oauthAccount].
  _claudeSignin(d) {
    const creds = this._readRegular(path.join(d, ".credentials.json"));
    if (creds === null) return null;
    const cfg = this._readRegular(this._cfgFor(d));
    const acct = isBytes(cfg) ? claudeAccountOf(cfg) : null;
    if (creds === OTHER || acct === null) return OTHER;
    try {
      const credsText = new TextDecoder("utf-8", { fatal: true }).decode(creds);
      const conf = loads(cfg);
      if (!Object.hasOwn(conf, "oauthAccount")) return OTHER;
      return [acct[0], acct[1], credsText, conf.oauthAccount];
    } catch (e) {
      if (e instanceof ValueError || e instanceof TypeError) return OTHER;
      throw e;
    }
  }

  // A saved Claude account: [credentials text, oauthAccount], or null when it isn't there or doesn't match its id.
  _claudeProfile(aid) {
    const raw = this._readRegular(path.join(this._cpool(), `${aid}.json`));
    if (!isBytes(raw)) return null;
    try {
      const prof = loads(raw);
      if (
        !isDict(prof) ||
        !Object.hasOwn(prof, "credentials") ||
        !Object.hasOwn(prof, "oauthAccount")
      )
        return null;
      const creds = prof.credentials,
        oa = prof.oauthAccount;
      if (typeof creds !== "string" || claudeAccountOfConfig({ oauthAccount: oa })?.[0] !== aid)
        return null;
      return [creds, oa];
    } catch (e) {
      if (e instanceof ValueError || e instanceof TypeError) return null;
      throw e;
    }
  }

  _claudeJournal() {
    return path.join(this.home, "claude-placing.json");
  }

  // Finish a Claude placement that did not complete. The agents' two files are then not a trusted pair, so nothing is copied from
  // them: the placement is rolled forward from the target's own saved profile, which nothing has touched. True when there is nothing
  // left to finish; false (journal kept) when it can't be finished now. Called under the handoff lock.
  _claudeRecover() {
    const j = this._claudeJournal();
    if (!exists(j)) return true;
    let target = null;
    try {
      const rec = loads(fs.readFileSync(j));
      target = isDict(rec) ? (get(rec, "target") ?? null) : null;
    } catch (e) {
      if (!(isOSError(e) || e instanceof ValueError)) throw e;
    }
    const prof =
      typeof target === "string" && CLAUDE_ACCOUNT.test(target)
        ? this._claudeProfile(target)
        : null;
    if (prof === null) return false;
    const done = this._claudeMakeActive(target, ...prof);
    if (done) this._claudeMarkSet(target);
    return done;
  }

  // Save the agents' current Claude sign-in (its newest refreshed tokens) to its own profile before anything else is put in
  // place, adopting one that predates the pool. null when there is none; OTHER when one is there but isn't a pool account (it
  // is never copied, moved or replaced from here). Called under the handoff lock.
  _claudeKeepActive() {
    if (!this._claudeRecover()) return PENDING;
    const cur = this._claudeSignin(this._cdir());
    if (cur === null || cur === OTHER) return cur;
    const [aid, label, creds, oa] = cur;
    if (Object.hasOwn(get(this._meta(), "_signedOut") || {}, aid)) return aid; // signed out here and came back: never re-saved
    const pending = this._claudeVerifiedAttempt(aid, this._read());
    if (pending && ["failed", "unfinished"].includes(get(pending, "activation"))) {
      // A newer login for this SAME account is saved but not installed. Do not sync the agents' old credentials back over
      // it while the owner retries Use (or adds another account). The saved login is the one that still needs placing.
      return aid;
    }
    this._put(
      Buffer.from(JSON.stringify({ credentials: creds, oauthAccount: oa })),
      path.join(this._cpool(), `${aid}.json`),
    );
    if (!Object.hasOwn(this._meta(), aid))
      this._setMeta(aid, { label, addedAt: iso(this.clock()), addedBy: null });
    return aid;
  }

  // The account an unfinished placement is putting in place, or null.
  _claudeJournalTarget() {
    let t;
    try {
      const rec = loads(fs.readFileSync(this._claudeJournal()));
      if (!isDict(rec)) return null;
      t = get(rec, "target");
    } catch (e) {
      if (isOSError(e) || e instanceof ValueError) return null;
      throw e;
    }
    return typeof t === "string" && CLAUDE_ACCOUNT.test(t) ? t : null;
  }

  // The account is now the agents' sign-in: its latest verified attempt that said failed/unfinished says set, so the page's
  // retry warning goes (whether Use or the recovery of an unfinished change put it in place). Called under the handoff lock.
  _claudeMarkSet(aid) {
    const d = this._read();
    const a = this._claudeVerifiedAttempt(aid, d);
    if (a && ["failed", "unfinished"].includes(get(a, "activation"))) {
      Object.assign(a, { activation: "set", updatedAt: iso(this.clock()) });
      this._write(d);
    }
  }

  _claudeVerifiedAttempt(aid, handoff) {
    for (let i = handoff.attempts.length - 1; i >= 0; i--) {
      const a = handoff.attempts[i];
      if (a.provider === "claude" && a.status === "verified" && get(a, "accountId") === aid)
        return a;
    }
    return null;
  }

  // The CLI's own lock on its config file: the directory "<config path>.lock" that its config save takes through its lock
  // library (2.1.316: lockfilePath `${path}.lock`, the path as written, made with mkdir), so this write never interleaves with
  // that save. Returns the lock path, or null when it stays taken for CLAUDE_LOCK_WAIT_S (10 s). (The CLI also has a newer storage
  // write path with its own lock; that one isn't established from here.)
  // A lock nobody holds any more (a save that crashed or was killed) is taken over the way the CLI's lock library does it: only
  // when its mtime is older than CLAUDE_LOCK_STALE_S (a live holder refreshes it every ~5 s), re-checked just before, and only an
  // empty directory is removed (rmdir, never a recursive delete), then made again; if another taker wins that mkdir, this keeps
  // waiting. The lock records no holder pid, so its mtime age IS the liveness signal. A fresh lock is never removed.
  _claudeConfigLock(cfg) {
    const lock = `${cfg}.lock`;
    const end = now() + timing.CLAUDE_LOCK_WAIT_S;
    for (;;) {
      try {
        fs.mkdirSync(lock);
        return lock;
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
      if (this._claudeLockStale(lock)) {
        // An empty directory only. Removed: try the mkdir again at once (another taker may win it; then this waits).
        // Not removable (not empty, gone, no permission): it is left as it is and this waits like any taken lock.
        try {
          fs.rmdirSync(lock);
          continue;
        } catch {}
      }
      if (now() >= end) return null;
      sleep(0.1);
    }
  }

  // True when the CLI's config lock is a directory whose mtime is older than CLAUDE_LOCK_STALE_S (no live holder).
  _claudeLockStale(lock) {
    const st = statOr(lock, fs.lstatSync); // gone (the next mkdir takes it) or unreadable (left alone)
    return st !== null && st.isDirectory() && now() - st.mtimeMs / 1000 > CLAUDE_LOCK_STALE_S;
  }

  // Put a Claude account in place as the agents' sign-in: its oauthAccount into .claude.json under the CLI's lock (every
  // other setting kept), then .credentials.json as a complete 0600 file in one rename. False, with nothing changed, when the
  // config is locked for 10 s or isn't JSON (it is never overwritten whole).
  // The two files are one change: a journal names the target first and is removed only after both are written, so a failure
  // between them is finished by _claudeRecover, never read as a pair.
  _claudeMakeActive(aid, creds, oa) {
    const d = this._cdir();
    mkdirs(d, 0o700);
    const cfg = this._agentsClaudeConfig();
    const lock = this._claudeConfigLock(cfg);
    if (lock === null) return false;
    const had = exists(this._claudeJournal()); // an unfinished earlier placement keeps its journal whatever happens here
    try {
      try {
        this._put(Buffer.from(JSON.stringify({ target: aid })), this._claudeJournal());
      } catch (e) {
        if (isOSError(e)) return false; // nothing was written (the finally below releases the lock)
        throw e;
      }
      const raw = this._readRegular(cfg);
      let conf;
      try {
        conf = isBytes(raw) ? loads(raw) : raw === null ? {} : null;
      } catch (e) {
        if (!(e instanceof ValueError)) throw e;
        conf = null;
      }
      if (!isDict(conf)) {
        if (!had) unlinkMissingOk(this._claudeJournal());
        return false; // nothing was written
      }
      conf.oauthAccount = oa;
      const mode = raw !== null && raw.length ? fs.statSync(cfg).mode & 0o777 : 0o600;
      const tmp = path.join(
        path.dirname(cfg),
        `${path.basename(cfg)}.${process.pid}.${randomHex(3)}.tmp`,
      );
      writeNewFile(tmp, JSON.stringify(conf, null, 2), mode, true);
      fs.renameSync(tmp, cfg);
    } finally {
      try {
        fs.rmdirSync(lock);
      } catch {}
    }
    try {
      this._put(Buffer.from(creds, "utf8"), path.join(d, ".credentials.json"));
    } catch (e) {
      if (isOSError(e)) return false; // the journal stays: the next pool action finishes this placement from the saved profile
      throw e;
    }
    unlinkMissingOk(this._claudeJournal());
    return true;
  }

  // Put a successful Claude login in the pool (under the handoff lock, only while its attempt is still open), as _place does
  // for Codex: never replaces another account; reauth must be the same account ({other: label}); it becomes the agents'
  // sign-in only when there is none yet or it IS that account. null when the login left nothing usable; else its 'activation'.
  _claudePlace(a) {
    const got = this._claudeSignin(this._scratch(a.attemptId, "claude"));
    if (got === null || got === OTHER) return null;
    const [aid, label, creds, oa] = got;
    if (get(a, "mode") === "reauth" && aid !== get(a, "target"))
      return { other: label || "another account" };
    this._housekeep("claude");
    const active = this._claudeKeepActive();
    this._put(
      Buffer.from(JSON.stringify({ credentials: creds, oauthAccount: oa })),
      path.join(this._cpool(), `${aid}.json`),
    );
    const m = or(get(this._meta(), aid), {});
    this._setMeta(aid, {
      label: label || get(m, "label") || null,
      addedAt: get(m, "addedAt") || iso(this.clock()),
      addedBy: Object.hasOwn(m, "addedBy") ? m.addedBy : this._finisher(a),
    });
    this._clearSignedOut(aid); // signed in again on this page: no longer signed out (only here)
    // activation: 'set' (the agents' sign-in is now this account, read back) | 'not_requested' (another account, or a non-pool
    // sign-in, stays the agents': a correct inactive add) | 'failed' (it was meant to be set and nothing changed: the lock stayed
    // taken, or the config isn't JSON) | 'unfinished' (an earlier or this change is half done; the next pool action finishes it).
    let activation;
    if (active === PENDING) {
      // An earlier change to the agents' sign-in is half done. Only ITS target is unfinished; any other account added now is a
      // plain add (its Use would switch to it rather than finish the earlier change).
      activation = this._claudeJournalTarget() === aid ? "unfinished" : "not_requested";
    } else if (active === null || active === aid) {
      const made = this._claudeMakeActive(aid, creds, oa);
      const cur = this._claudeSignin(this._cdir());
      if (exists(this._claudeJournal())) activation = "unfinished";
      else activation = made && Array.isArray(cur) && cur[0] === aid ? "set" : "failed";
      if (activation === "set") this._clearSignedOutHere("claude");
    } else activation = "not_requested";
    return { accountId: aid, label, active: activation === "set", activation };
  }

  _claudeAccounts() {
    const cur = this._claudeSignin(this._cdir()),
      meta = this._meta(),
      out = [];
    const active = Array.isArray(cur) && !exists(this._claudeJournal()) ? cur[0] : null;
    const ids = new Set(
      glob(this._cpool(), "claude-*.json")
        .filter((p) => CLAUDE_ACCOUNT.test(stem(p)) && isFile(p) && !isSymlink(p))
        .map(stem),
    );
    if (active) ids.add(active);
    for (const i of [...ids].sort(byName)) {
      const m = get(meta, i) || {};
      out.push({
        accountId: i,
        label: get(m, "label") || (active === i ? cur[1] : null),
        active: active === i,
        addedAt: get(m, "addedAt") ?? null,
        addedBy: get(m, "addedBy") ?? null,
        ...this._cameBack(meta, i, active === i),
      });
    }
    return out;
  }

  // True when the agents' Claude sign-in is there but isn't one of the pool's accounts. Read only.
  claudeOtherActive() {
    return this._claudeSignin(this._cdir()) === OTHER;
  }

  _claudeUse(accountId) {
    const lk = this._lock();
    try {
      this._housekeep("claude");
      const prof = this._claudeProfile(accountId);
      if (prof === null) throw new Refused(404, "That account is no longer on this machine.");
      const kept = this._claudeKeepActive();
      if (kept === OTHER) throw new Refused(409, CLAUDE_OTHER_WORDS);
      if (kept === PENDING) throw unfinished();
      if (!this._claudeMakeActive(accountId, ...prof)) {
        if (exists(this._claudeJournal())) throw unfinished();
        throw new Refused(
          409,
          "Claude's settings were busy or unreadable; nothing was changed. Try again.",
        );
      }
      this._claudeMarkSet(accountId);
      this._clearSignedOutHere("claude");
    } finally {
      lk.release();
    }
    return { accounts: this.accounts("claude"), note: TIMING };
  }

  _claudeRemove(accountId) {
    const lk = this._lock();
    let removed, kept, unchecked, unsure, ended;
    try {
      if (!this._claudeRecover()) throw unfinished();
      this._housekeep("claude");
      const cur = this._claudeSignin(this._cdir());
      if (Array.isArray(cur) && cur[0] === accountId)
        throw new Refused(409, "Choose another account for the agents before removing this one.");
      // The same scope as Codex's Remove: every copy of that login in the pool, and its open sign-ins ended.
      const same = this._claudeSame(accountId);
      ended = this._endAttemptsFor("claude", accountId, (sc) => {
        const g = this._claudeSignin(sc);
        return Array.isArray(g) && g[0] === accountId;
      });
      [removed, kept, unchecked, unsure] = this._scanAll(this._cpool(), same);
      const m = this._meta();
      delete m[accountId];
      this._put(Buffer.from(JSON.stringify(m)), path.join(this.home, "accounts.json"));
    } finally {
      lk.release();
    }
    return {
      accounts: this.accounts("claude"),
      removed: {
        provider: "claude",
        accountId,
        copies: removed,
        kept,
        unchecked: unchecked.size,
        unsure: unsure.size,
        attemptsEnded: ended,
        complete: kept === 0 && !unchecked.size && !unsure.size,
      },
    };
  }

  // signout() for Claude: first ended at Anthropic and proven (as for Codex; the probe is the CLI itself), then, in the same order:
  // the agents' .credentials.json when it IS this account (the login stops working now), then its oauthAccount in the CLI's config
  // under the CLI's lock (every other setting kept; a config that's locked or unreadable is left as it is, since the account's name
  // and email there aren't a credential), then the pool's copy, then its record.
  async _claudeSignout(accountId, anyway = false) {
    const lk = this._lock();
    let held = new Map();
    let label,
      wasActive,
      removedActive,
      stillActive,
      removed,
      kept,
      unchecked,
      unsure,
      ended,
      complete,
      end;
    let accountLeft, configUnreadable;
    try {
      if (!this._claudeRecover()) throw unfinished();
      this._housekeep("claude");
      const d = this._cdir();
      let meta = this._meta();
      let same = this._claudeSame(accountId);
      const cur = this._claudeSignin(d);
      let names;
      [names, held, unchecked, unsure] = this._scanPool(this._cpool(), same);
      wasActive = Array.isArray(cur) && cur[0] === accountId;
      if (!wasActive && !names.length && !Object.hasOwn(meta, accountId))
        throw new Refused(404, "That account is no longer on this machine.");
      label = get(get(meta, accountId) || {}, "label") || (wasActive ? cur[1] : null);
      let proven;
      if (anyway) {
        end = { revoke: "removedUnconfirmed", probes: 0 };
        proven = () => true; // waives the proof, not identity
      } else {
        const copies = this._signoutCopies("claude", accountId, same);
        proven = this._proofMatches("claude", copies);
        end = await this._endAtProvider("claude", copies, copies.length ? copies[0] : null);
        if (
          end.revoke === "notConfirmed" ||
          this._signoutCopies("claude", accountId, same).some((c) => !proven(c))
        )
          return {
            accounts: this.accounts("claude"),
            signedOut: {
              provider: "claude",
              accountId,
              label,
              wasActive,
              removedActive: false,
              stillActive: wasActive,
              copies: 0,
              kept: 0,
              unchecked: 0,
              unsure: 0,
              attemptsEnded: 0,
              complete: false,
              revoke: "notConfirmed",
              probes: end.probes,
            },
          };
        const accountSame = same;
        same = (raw) => {
          const verdict = accountSame(raw);
          if (verdict !== true) return verdict;
          const prof = loads(raw);
          return proven([prof.credentials, get(prof, "oauthAccount") ?? null]) ? true : UNSURE;
        };
      }
      ended = this._endAttemptsFor("claude", accountId, (sc) => {
        const g = this._claudeSignin(sc);
        return Array.isArray(g) && g[0] === accountId;
      });
      removedActive = false;
      accountLeft = false;
      const activeHeld = [];
      const known = wasActive ? [cur[2]] : [];
      const prof = this._claudeProfile(accountId);
      if (prof) known.push(prof[0]);
      if (wasActive) {
        // Re-read right before the unlink (the CLI refreshes .credentials.json itself): only while it's still this account.
        const again = this._claudeSignin(d);
        if (Array.isArray(again) && again[0] === accountId) {
          known.push(again[2]);
          // The account identity fence: the bytes opened for the unlink must still be THIS login (its tokens), proven or not: a
          // switch to another person between that read and this one is never deleted, with or without "remove anyway".
          const ids = this._claudeCredsSame(known);
          removedActive = this._removeActiveIf(
            path.join(d, ".credentials.json"),
            (raw) => ids(raw) === true && proven([raw, null]),
            activeHeld,
          );
          if (removedActive) accountLeft = this._claudeClearAccount(d, accountId) === false;
        }
      }
      const credsSame = this._claudeCredsSame(known);
      const safeCreds = (raw) => {
        const verdict = credsSame(raw);
        return verdict === true ? (proven([raw, null]) ? true : UNSURE) : verdict;
      };
      const [tmpn, tmph, tmpu, tmps] = this._scanPool(d, safeCreds, "..credentials.json.*.tmp"); // one folder up
      [removed, kept] = this._unlinkAll(names, held, same);
      const [r, k] = this._unlinkAll(tmpn, tmph, safeCreds);
      removed += r;
      kept += k;
      [removed, kept, unchecked, unsure] = this._scanAll(
        this._cpool(),
        same,
        removed,
        kept,
        [...unchecked, ...tmpu],
        [...unsure, ...tmps],
      ); // as Codex's
      kept += this._stillNamed(activeHeld); // as for Codex
      this._dropScratch(
        this._read()
          .attempts.filter((x) => ["waiting", "verifying"].includes(x.status))
          .map((x) => x.attemptId),
      );
      const still = this._claudeSignin(d);
      stillActive = Array.isArray(still) && still[0] === accountId;
      // The agents' config read only as a regular file: a link (or an unreadable file) means who they're signed in as can't be
      // told from here, so this Sign out can't say it's complete (their credentials and account may still be in place).
      configUnreadable = this._readRegular(this._agentsClaudeConfig()) === OTHER;
      complete =
        kept === 0 &&
        !unchecked.size &&
        !unsure.size &&
        !stillActive &&
        !accountLeft &&
        !configUnreadable;
      meta = this._meta();
      delete meta[accountId];
      this._signedOutRecord(meta, accountId, "claude", complete, kept, unchecked, unsure, end);
      if (removedActive) this._markSignedOutHere(meta, "claude");
      this._put(Buffer.from(JSON.stringify(meta)), path.join(this.home, "accounts.json"));
    } finally {
      for (const f of held.values()) if (!f.closed) f.close();
      lk.release();
    }
    return {
      accounts: this.accounts("claude"),
      signedOut: {
        provider: "claude",
        accountId,
        label,
        wasActive,
        removedActive,
        stillActive,
        copies: removed,
        kept,
        unchecked: unchecked.size,
        unsure: unsure.size,
        attemptsEnded: ended,
        complete,
        accountLeft,
        configUnreadable,
        revoke: end.revoke,
        probes: end.probes,
      },
    };
  }

  // Whether a Claude pool file's bytes are this login ({credentials, oauthAccount} naming this account); null when they don't read
  // as a saved Claude login at all.
  _claudeSame(accountId) {
    return (raw) => {
      let prof;
      try {
        prof = loads(raw);
      } catch (e) {
        if (e instanceof ValueError) return null;
        throw e;
      }
      if (
        !isDict(prof) ||
        !isDict(get(prof, "oauthAccount")) ||
        typeof get(prof, "credentials") !== "string"
      )
        return false;
      const got = claudeAccountOfConfig({ oauthAccount: prof.oauthAccount });
      return Boolean(got && got[0] === accountId);
    };
  }

  // A crashed _put of .credentials.json leaves ..credentials.json.<pid>.<hex>.tmp holding a Claude login that names no account.
  // It's this login when its refresh (or access) token is one of this account's known credentials; another token is not; bytes that
  // don't parse are unchecked.
  _claudeCredsSame(credsTexts) {
    const tokensOf = (o) =>
      [get(o, "refreshToken"), get(o, "accessToken")].filter((v) => typeof v === "string" && v);
    const toks = new Set();
    for (const t of credsTexts) {
      let o;
      try {
        const j = loads(t);
        if (!isDict(j)) continue;
        o = or(get(j, "claudeAiOauth"), {});
      } catch (e) {
        if (e instanceof ValueError || e instanceof TypeError) continue;
        throw e;
      }
      if (!isDict(o)) continue;
      for (const v of tokensOf(o)) toks.add(v);
    }
    return (raw) => {
      let o;
      try {
        const j = loads(raw);
        if (!isDict(j)) return null;
        o = or(get(j, "claudeAiOauth"), {});
      } catch (e) {
        if (e instanceof ValueError) return null;
        throw e;
      }
      if (!isDict(o)) return null;
      return tokensOf(o).some((v) => toks.has(v));
    };
  }

  // Sign out the agents' sign-in that ISN'T a pool account (an API-key login, or a Claude credential file with no named account).
  // Removes only the agents' sign-in file (Codex auth.json; Claude .credentials.json, then oauthAccount), re-read right before, and
  // only while it is still not a pool account.
  async signoutOther(provider, anyway = false) {
    this._providerDeadline = monotonic() + timing.END_BUDGET_S;
    if (!["codex", "claude"].includes(provider)) throw new Refused(400, "Unknown provider.");
    const lk = this._lock();
    let removed,
      copies = 0,
      kept = 0,
      unchecked = new Set(),
      unsure = new Set(),
      accountLeft = false,
      complete;
    const activeHeld = [];
    let end = { revoke: "none", probes: 0 }; // an API key has nothing online to end (the page says where to delete it)
    try {
      this._housekeep(provider);
      if (provider === "codex") {
        const p = path.join(this.homes.CODEX_HOME, "auth.json");
        if (!this.otherActive())
          throw new Refused(404, "The agents' Codex sign-in isn't one set up outside this page.");
        // One rule with Core's sign-out: an API-key login goes with its byte-identical copies only; a file that isn't a
        // login at all is left as it is, and nothing is removed.
        if (this.otherKind() !== "key") throw new Refused(409, NOT_A_SIGNIN_WORDS);
        const key = fs.readFileSync(p);
        const same = (raw) => (raw.equals(key) ? true : codexLogin(raw) === null ? null : false);
        removed = this._removeActiveIf(p, (raw) => raw.equals(key), activeHeld);
        if (removed) {
          const [tmpn, tmph, tmpu] = this._scanPool(
            this.homes.CODEX_HOME,
            same,
            ".auth.json.*.tmp",
          );
          let r0;
          [r0, kept] = this._unlinkAll(tmpn, tmph);
          let k;
          [copies, k, unchecked, unsure] = this._scanAll(this._pool(), same, r0, 0, tmpu);
          kept += k + this._stillNamed(activeHeld);
        }
      } else {
        const d = this._cdir();
        if (this._claudeSignin(d) !== OTHER)
          throw new Refused(404, "The agents' Claude sign-in isn't one set up outside this page.");
        // A Claude sign-in with no account named is still an online sign-in: ended at Anthropic first, as for a pool account.
        const raw = this._readLogin(path.join(d, ".credentials.json"));
        const ccopies = raw && raw.length ? [[raw.toString("utf8"), null]] : [];
        const mine = this._claudeCredsSame(ccopies.map((c) => c[0])); // The account identity fence: the sign-in this sign-out was asked for, by its tokens
        let proven;
        if (anyway) {
          end = { revoke: "removedUnconfirmed", probes: 0 };
          proven = () => true; // waives the proof, not identity
        } else {
          proven = this._proofMatches("claude", ccopies);
          end = await this._endAtProvider("claude", ccopies, ccopies.length ? ccopies[0] : null);
          const cur = this._readLogin(path.join(d, ".credentials.json"));
          if (
            end.revoke === "notConfirmed" ||
            this._claudeSignin(d) !== OTHER ||
            (cur !== null && !proven([cur, null]))
          )
            return {
              accounts: this.accounts(provider),
              signedOut: {
                provider,
                accountId: null,
                other: true,
                removedActive: false,
                copies: 0,
                kept: 0,
                unchecked: 0,
                unsure: 0,
                complete: false,
                revoke: "notConfirmed",
                probes: end.probes,
              },
            };
        }
        // Still not a pool account right before the remove (the same tokens newly named are an account now): else nothing goes,
        // and the page says the sign-in changed just now.
        removed =
          this._claudeSignin(d) === OTHER &&
          this._removeActiveIf(
            path.join(d, ".credentials.json"),
            (b) => mine(b) === true && proven([b, null]),
            activeHeld,
          );
        if (removed) {
          accountLeft = this._claudeClearAccount(d, null) === false;
          kept = this._stillNamed(activeHeld);
        }
      }
      complete = removed && kept === 0 && !unchecked.size && !unsure.size && !accountLeft;
      if (removed) {
        const meta = this._meta();
        this._signedOutRecord(
          meta,
          `other-${provider}`,
          provider,
          complete,
          kept,
          unchecked,
          unsure,
          end,
        );
        this._markSignedOutHere(meta, provider);
        this._put(Buffer.from(JSON.stringify(meta)), path.join(this.home, "accounts.json"));
      }
    } finally {
      lk.release();
    }
    return {
      accounts: this.accounts(provider),
      signedOut: {
        provider,
        accountId: null,
        other: true,
        removedActive: removed,
        copies,
        kept,
        unchecked: unchecked.size,
        unsure: unsure.size,
        complete,
        accountLeft,
        revoke: end.revoke,
        probes: end.probes,
      },
    };
  }

  // What the agents' Codex sign-in is when it isn't a pool account: 'key' (an API-key login: Sign out is offered), 'unreadable'
  // (not a login, or a file that can't be read: kept, and Sign out isn't offered), or null (none there, or a pool account).
  otherKind() {
    if (!this.otherActive()) return null;
    const cur = path.join(this.homes.CODEX_HOME, "auth.json");
    let raw = null;
    try {
      raw = isFile(cur) ? fs.readFileSync(cur) : null; // a link is read through: Sign out removes only the link (the target is counted separately)
    } catch (e) {
      if (!isOSError(e)) throw e;
    }
    const g = raw !== null ? codexLogin(raw) : null;
    return g && g.length === 1 && g[0] === "key" ? "key" : "unreadable";
  }

  // The page's read: _housekeep for both providers, under the lock.
  tidy() {
    const lk = this._lock();
    try {
      this._housekeep("codex");
      this._housekeep("claude");
    } finally {
      lk.release();
    }
  }

  // Drop oauthAccount from the CLI's config under the CLI's lock, every other setting kept, and only while it still names that
  // account (accountId null: the 'other' sign-out, whatever it names). True when it was dropped; null when there was nothing of it
  // to drop (no config file, no oauthAccount, or another account named by now: never cleared from here); false when it may still be
  // there and couldn't be dropped: the config stayed locked for CLAUDE_LOCK_WAIT_S, isn't a regular file (a link, e.g. a config
  // symlinked elsewhere: read only through a regular file, so it's left as it is), can't be read, or isn't a JSON object. Sign out
  // counts false as not complete (the credentials are gone, but the account name is still in the config the agents read).
  _claudeClearAccount(d, accountId) {
    const cfg = this._cfgFor(d);
    const lock = this._claudeConfigLock(cfg);
    if (lock === null) return false;
    try {
      const raw = this._readRegular(cfg);
      if (raw === null) return null;
      let conf;
      try {
        conf = isBytes(raw) ? loads(raw) : null;
      } catch (e) {
        if (!(e instanceof ValueError)) throw e;
        conf = null;
      }
      if (!isDict(conf)) return false;
      if (!Object.hasOwn(conf, "oauthAccount")) return null;
      const names = claudeAccountOfConfig({ oauthAccount: conf.oauthAccount })?.[0] ?? null;
      if (accountId !== null && names !== accountId) return null; // another account by now: never cleared from here
      delete conf.oauthAccount;
      const tmp = path.join(
        path.dirname(cfg),
        `${path.basename(cfg)}.${process.pid}.${randomHex(3)}.tmp`,
      );
      writeNewFile(tmp, JSON.stringify(conf, null, 2), fs.statSync(cfg).mode & 0o777, true);
      fs.renameSync(tmp, cfg);
      return true;
    } finally {
      try {
        fs.rmdirSync(lock);
      } catch {}
    }
  }

  // Remove the scratch homes of attempts that are no longer open (their logins have ended or been replaced).
  _dropScratch(keep = []) {
    const keepSet = new Set(keep);
    for (const root of [
      path.join(this.home, "codex-login"),
      path.join(this.home, "claude-login"),
    ]) {
      if (!isDirP(root)) continue;
      for (const p of iterdir(root)) if (!keepSet.has(path.basename(p))) rmtree(p);
    }
  }

  // The CLI's own login status, in the bound homes: [signedIn, account or null]; [null, null] when it can't be read. Codex's
  // status names no account. Its words are read from both streams: "not logged in" is false, "logged in" with exit 0 is true,
  // and anything else is unknown (an unrecognized response must not be inferred from a fixture).
  _status(provider, claudeDir = null) {
    try {
      if (provider === "claude") {
        const env = claudeDir
          ? { ...this.cliEnv, CLAUDE_CONFIG_DIR: String(claudeDir) }
          : this.cliEnv; // a login's own scratch
        const r = run([this.bins.claude, "auth", "status", "--json"], { timeout: 15, env });
        const s = loads(r.stdout);
        if (!isDict(s) || typeof get(s, "loggedIn") !== "boolean") return [null, null];
        return [s.loggedIn, typeof get(s, "email") === "string" ? s.email : null];
      }
      // The agents' CODEX_HOME not made yet (a Claude-lead box where nobody has signed in to Codex): nothing can be signed in there,
      // and the CLI errors on a missing home. A Codex sign-in creates it on success (_place), so the card offers the sign-in.
      if (!lexists(this.homes.CODEX_HOME)) return [false, null];
      const r = run([this.bins.codex, "login", "status"], { timeout: 15, env: this.cliEnv });
      const words = `${r.stdout}\n${r.stderr}`.toLowerCase();
      if (/\bnot logged in\b/.test(words)) return [false, null];
      if (r.returncode === 0 && /\blogged in\b/.test(words)) return [true, null];
      return [null, null];
    } catch (e) {
      if (isOSError(e) || isSubprocessError(e) || e instanceof ValueError) return [null, null]; // unknown: never a verdict
      throw e;
    }
  }

  // ---- the owner's actions (each is one Studio request)
  // Start a sign-in. Supersedes this provider's open attempt (its login is ended). Returns the code-free view.
  // replaces (the owner's "Start a new sign-in" on a sign-in that is still open but not working): start only while THAT
  // attempt is still this provider's newest one, and it is waiting or has failed (a login that ended on its own is still the
  // sign-in the owner wants to replace). A Codex one first gets its own result, so an approval that was never checked is
  // settled, not thrown away. If it was approved or is finishing, or a newer one was started meanwhile, nothing is started
  // (409) and the page reads what is true now. Only that waiting attempt is retired; the box's existing sign-in is never
  // touched (a new login writes credentials only when it succeeds).
  start(provider, email = null, replaces = null, mode = "add", account = null, by = null) {
    if (!PROVIDERS.includes(provider)) throw new Refused(400, "Unknown provider.");
    // '' is a Claude e-mail the owner cleared: no intended account (on a restart it drops the one the replaced sign-in named).
    if (
      email !== null &&
      (provider !== "claude" || !(email === "" || (typeof email === "string" && EMAIL.test(email))))
    )
      throw new Refused(400, "That isn't an e-mail address.");
    if (replaces !== null && !(typeof replaces === "string" && ATTEMPT_ID.test(replaces)))
      throw new Refused(400, "Unknown sign-in attempt.");
    // Codex: "add" a new account beside the others, or "reauth" one already in the pool (it must come back as that account).
    if (!MODES.includes(mode) || (mode === "reauth") !== (account !== null))
      throw new Refused(400, "Unknown sign-in mode.");
    if (
      account !== null &&
      !(
        typeof account === "string" &&
        (provider === "codex" ? ACCOUNT : CLAUDE_ACCOUNT).test(account) &&
        this.accounts(provider).some((a) => a.accountId === account)
      )
    )
      throw new Refused(404, "That account is no longer on this machine.");
    if (by !== null && !(typeof by === "string" && EMAIL.test(by))) by = null;
    if (account !== null) this._mayChange(account); // signing an account in again changes it
    if (replaces !== null) this._mayStop(this._get(replaces));
    let canRun;
    try {
      canRun = isFile(this.bins[provider]);
      fs.accessSync(this.bins[provider], C.X_OK);
    } catch {
      canRun = false;
    }
    if (!canRun)
      throw notSetUp(
        `${provider[0].toUpperCase()}${provider.slice(1)} isn't installed where this machine's agents run it. Nothing was started.`,
      );
    if (replaces !== null) {
      const old = this._get(replaces);
      if (old === null || old.provider !== provider)
        throw new Refused(404, "That sign-in attempt no longer exists.");
      if (provider === "codex" && old.status === "waiting") this._advanceCodex(old);
      // A sign-in stuck verifying (Start again): checked once more first, so a login that did finish is settled, never thrown away.
      if (this._stale(old)) this.advance(replaces);
      if (email === null) email = get(old, "intendedAccount") ?? null; // a Claude restart keeps the account the owner named
      if (get(old, "mode") === "reauth" && account === null) {
        mode = "reauth"; // a restart keeps its target
        account = get(old, "target") ?? null;
      }
    }
    email = email || null; // cleared ('') or none: no --email, no login hint
    const prior = this._status(provider); // what the box was signed in as before this attempt
    const t = this.clock();
    const stamp = new Date(Math.floor(t) * 1000)
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d+Z$/, "Z");
    const aid = `${this.box}-${provider}-${stamp}-${randomHex(3)}`;
    const pane = `si-${aid}`.replace(/:/g, "-").replace(/\./g, "-");
    const lk = this._lock();
    try {
      const d = this._read();
      if (replaces !== null) {
        // Under the one lock: that attempt is still this provider's newest (attempts are appended in order), and it is
        // waiting or failed. Verified or verifying keeps its result; anything newer means the page was out of date.
        const last = d.attempts.filter((x) => x.provider === provider).slice(-1);
        if (
          !last.length ||
          last[0].attemptId !== replaces ||
          !(["waiting", "failed"].includes(last[0].status) || this._stale(last[0]))
        )
          throw new Refused(409, CHANGED);
        // Still waiting, but its login may have ended since the read above (the owner approved it just now): its result is
        // settled by Check, never thrown away. A pasted Claude code already taken in for it is never discarded either.
        if (
          last[0].status === "waiting" &&
          (this._exit(get(last[0], "pane"), last[0]) !== null ||
            exists(path.join(FAC.inboxDir(this.handoff), `${replaces}.json`)))
        )
          throw new Refused(409, CHANGED);
      }
      // One open sign-in per provider (Start again relies on it): a new one ends the actor's own open one, but not someone else's
      // live one by itself. That one is named, and anyone may finish it or replace it explicitly (replaces, checked above). An
      // expired link or a login stuck verifying doesn't hold anyone up.
      if (replaces === null) {
        for (const x of d.attempts) {
          if (x.provider === provider && this._live(x) && !this._ownOpen(x)) {
            const who = typeof get(x, "by") === "string" ? x.by : "Someone else";
            const e = new Refused(
              409,
              `${who} is signing in to ${provider[0].toUpperCase()}${provider.slice(1)} on this machine right now. Finish that sign-in, or start again to replace it.`,
            );
            e.kind = "other_signin_open";
            throw e;
          }
        }
      }
      for (const x of d.attempts) {
        if (x.provider === provider && ["waiting", "verifying"].includes(x.status)) {
          this._end(get(x, "pane"));
          Object.assign(x, {
            status: "superseded",
            updatedAt: iso(t),
            verificationUrl: null,
            userCode: null,
          });
        }
      }
      const login =
        provider === "claude"
          ? [this.bins.claude, "auth", "login", "--claudeai", ...(email ? ["--email", email] : [])]
          : [this.bins.codex, "login", "--device-auth"];
      const homes = { ...this.homes };
      let scratch;
      if (provider === "codex") {
        // Its own scratch CODEX_HOME (the header says why), with the agents' config.toml so the login behaves the same.
        mkdirOnce(path.join(this.home, "codex-login"), true);
        scratch = this._scratch(aid);
        mkdirOnce(scratch, false);
        const cfg = path.join(this.homes.CODEX_HOME, "config.toml");
        if (isFile(cfg)) fs.writeFileSync(path.join(scratch, "config.toml"), fs.readFileSync(cfg));
        homes.CODEX_HOME = scratch;
      } else {
        // Claude too: its own scratch CLAUDE_CONFIG_DIR, so the agents' sign-in is placed only from a login that succeeded
        // as the right account; a failed, replaced or wrong-account login changes nothing.
        mkdirOnce(path.join(this.home, "claude-login"), true);
        scratch = this._scratch(aid, "claude");
        mkdirOnce(scratch, false);
        homes.CLAUDE_CONFIG_DIR = scratch;
      }
      // The login runs under a small shell that records its exit status in the scratch folder as it ends (see _exit).
      const exitFile = path.join(scratch, ".login-exit");
      const argv = [
        "/bin/sh",
        "-c",
        LOGIN_WRAP,
        exitFile,
        ENV,
        ...Object.entries(homes).map(([k, v]) => `${k}=${v}`),
        ...login,
      ];
      // A shell first, remain-on-exit on, then the login replaces it: its exit status stays readable after it ends.
      this._tmux("new-session", "-d", "-s", pane, "-x", "220", "-y", "50", { check: true });
      this._tmux("set-option", "-w", "-t", `=${pane}:`, "remain-on-exit", "on", { check: true });
      this._tmux("respawn-pane", "-k", "-t", `=${pane}:`, ...argv, { check: true });
      const a = {
        attemptId: aid,
        instanceId: this.box,
        provider,
        requestedBy: this.requestedBy,
        status: "waiting",
        createdAt: iso(t),
        expiresAt: iso(t + LINK_TTL_S),
        pane,
        intendedAccount: email,
        flow: provider === "claude" ? "browser-code-return" : "device-auth",
        verificationUrl: null,
        userCode: null,
        codeReturn: provider === "claude" ? "inbox" : null,
        priorSignedIn: prior[0],
        priorAccount: prior[1],
        mode,
        target: account,
        by,
      };
      d.attempts.push(a);
      this._write(d);
    } finally {
      lk.release();
    }
    // Read the link (and Codex's one-time code) from the login's own screen.
    const end = now() + LINK_WAIT_S;
    while (now() < end) {
      const scr = this._screen(pane);
      const links = [...scr.matchAll(/https:\/\/\S+/g)].map((m) => m[0]);
      if (provider === "claude") {
        const url = links.find((u) => FAC.urlState(u));
        if (url) return this.view(this._update(aid, { verificationUrl: url }));
      } else {
        const url = links.find((u) => DEVICE_HOSTS.some((h) => u.startsWith(h)));
        const code = USER_CODE.exec(scr);
        if (url && code)
          return this.view(this._update(aid, { verificationUrl: url, userCode: code[0] }));
      }
      if (!this._alive(pane)) break;
      sleep(0.2);
    }
    this._end(pane);
    return this.view(
      this._settle(aid, "waiting", {
        status: "failed",
        failure: { reason: "login_process_ended" },
      })[0],
    );
  }

  // The Studio's paste: the code-return module's checks and permanent reservation, unchanged; then the controller runs at once.
  submit(attemptId, code) {
    // Under the handoff lock: the module checks the attempt is waiting and then stores the code under its
    // own inbox lock, so without this a start could supersede the attempt between those two steps and strand a received code
    // that nothing ever consumes. Now a code is stored only while its attempt is still open, and a start that supersedes
    // sees it. Lock order is always handoff, then inbox; nothing takes them the other way round.
    const first = this._get(attemptId);
    if (first !== null) this._mayStop(first);
    const lk = this._lock();
    let r;
    try {
      r = new FAC.AuthCode({ clock: this.clock, handoff: this.handoff }).submit({
        attemptId,
        code,
      });
    } finally {
      lk.release();
    }
    const attempt = this.advance(attemptId);
    // The attempt ended as the code arrived (its login stopped a moment before): the stored code is never used, so it's redacted now.
    if (!["waiting", "verifying"].includes(attempt?.status)) this._tidyInbox(attemptId);
    return { ...r, attempt };
  }

  // The owner stops a sign-in that is still waiting for them (its browser step failed, or they changed their mind): its login and
  // its terminal end, it reads canceled, and nothing about the agents' accounts changes. Only a waiting one: once a code was taken
  // (verifying) the login is settling the result, and ending it there could leave a half-placed sign-in, so that's refused.
  cancel(attemptId) {
    const FINISHING = "This sign-in is already finishing, so it can't be canceled now.";
    const first = this._get(attemptId);
    // As Start again does: a Codex login the owner already approved is settled first, so its result is never thrown away.
    if (first !== null && first.provider === "codex" && first.status === "waiting")
      this._advanceCodex(first);
    const lk = this._lock();
    try {
      const d = this._read();
      const a = d.attempts.find((x) => x.attemptId === attemptId);
      if (a === undefined) throw new Refused(404, "That sign-in isn't here any more.");
      this._mayStop(a);
      if (a.status === "canceled") return this.view(a); // the same request again: already done
      if (a.status !== "waiting") throw new Refused(409, FINISHING);
      // Still waiting, but its login ended since (approved just now), or a pasted code was already taken in: Check settles it.
      if (
        this._exit(get(a, "pane"), a) !== null ||
        exists(path.join(FAC.inboxDir(this.handoff), `${attemptId}.json`))
      )
        throw new Refused(409, FINISHING);
      this._end(get(a, "pane"));
      Object.assign(a, {
        status: "canceled",
        updatedAt: iso(this.clock()),
        verificationUrl: null,
        userCode: null,
      });
      this._write(d);
    } finally {
      lk.release();
    }
    this._dropScratch(
      this._read()
        .attempts.filter((x) => ["waiting", "verifying"].includes(x.status))
        .map((x) => x.attemptId),
    );
    return this.view(this._get(attemptId));
  }

  // Claude: the contract's order, once. Codex: settle from the CLI's status. Returns the code-free view.
  advance(attemptId) {
    const a = this._get(attemptId);
    if (a === null) throw new Refused(404, "That sign-in attempt no longer exists.");
    // Open to anyone who can open this Studio: it only settles what's true (a page may refresh someone else's sign-in's status); it
    // never takes a code.
    if (a.provider === "codex") return this._advanceCodex(a);
    if (a.status === "verifying") return this.reconcile(attemptId);
    if (a.status !== "waiting" || get(a, "codeReturn") !== "inbox") return this.view(a);
    // 1. reconcile the exact owned terminal, the attempt and its status
    if (!this._alive(get(a, "pane"))) {
      this._end(get(a, "pane"));
      return this.view(
        this._settle(attemptId, "waiting", {
          status: "failed",
          failure: { reason: "login_process_ended" },
          verificationUrl: null,
        })[0],
      );
    }
    // 2. verifying first, so a crash after this point is reconciled and never replayed. Only from waiting: if another check, an
    //    expiry or a start settled it meanwhile, this one stops here and never consumes or types.
    const [nowRec, wrote] = this._settle(attemptId, "waiting", {
      status: "verifying",
      verifyingAt: iso(this.clock()),
    });
    if (!wrote) return this.view(nowRec);
    // Steps 3 to 5 in one block: the code is out of reach of everything after it.
    let sent;
    {
      let code;
      try {
        code = FAC.consume(attemptId, { handoff: this.handoff, clock: this.clock }); // 3. the code in memory; receipt on disk
      } catch (e) {
        if (e instanceof Refused) return this.reconcile(attemptId);
        throw e;
      }
      // 4. recheck: superseded since? Then the code is never typed anywhere.
      if (this._get(attemptId)?.status !== "verifying") return this.view(this._get(attemptId));
      // 5. submit ONCE to that exact terminal
      sent =
        this._tmux("send-keys", "-t", `=${a.pane}:`, "-l", code).returncode === 0 &&
        this._tmux("send-keys", "-t", `=${a.pane}:`, "Enter").returncode === 0;
    }
    if (!sent) return this.reconcile(attemptId);
    // 6. wait for the login to finish, then judge from the CLI's own status
    const end = now() + VERIFY_WAIT_S;
    while (now() < end && this._alive(a.pane)) sleep(0.2);
    return this.reconcile(attemptId);
  }

  // Settle a verifying Claude attempt. Verified needs the LOGIN'S OWN completion (exit 0) plus the identity; the CLI's status
  // alone never verifies, because the box may already be signed in from an earlier login. Never types,
  // never replays; unknown stays verifying.
  reconcile(attemptId) {
    const a = this._get(attemptId);
    if (a === null || a.status !== "verifying") return this.view(a);
    const ex = this._exit(get(a, "pane"), a);
    if (ex === null) return this.view(a); // still running
    if (ex !== 0 && ex !== "gone") {
      this._end(get(a, "pane"));
      return this.view(
        this._settle(attemptId, "verifying", {
          status: "failed",
          failure: { reason: "code_rejected" },
          verificationUrl: null,
        })[0],
      );
    }
    // The login ran in its own scratch config dir, so the CLI's status there speaks for THIS login only.
    const scratch = this._scratch(attemptId, "claude");
    const [signedIn, account] = this._status("claude", scratch);
    if (signedIn === null || (signedIn && !account)) return this.view(a); // status unknown: stay verifying
    if (!signedIn) {
      if (ex === "gone") return this.view(a); // no exit status and nothing to see: can't tell, so it stays verifying
      this._end(get(a, "pane"));
      rmtree(scratch);
      return this.view(
        this._settle(attemptId, "verifying", {
          status: "failed",
          failure: { reason: "code_rejected" },
          verificationUrl: null,
        })[0],
      );
    }
    const want = (get(a, "intendedAccount") || "").toLowerCase();
    if (want && account.toLowerCase() !== want) {
      // The CLI signed in as someone else: nothing was saved and the agents' sign-in is unchanged.
      this._end(get(a, "pane"));
      rmtree(scratch);
      return this.view(
        this._settle(attemptId, "verifying", {
          status: "failed",
          failure: { reason: "signed_in_as_other_account" },
          account,
          verificationUrl: null,
        })[0],
      );
    }
    const lk = this._lock();
    let placed;
    try {
      const rec = this._get(attemptId);
      placed = rec && rec.status === "verifying" ? this._claudePlace(rec) : null;
    } finally {
      lk.release();
    }
    this._end(get(a, "pane"));
    if (placed && placed.other) {
      rmtree(scratch);
      return this.view(
        this._settle(attemptId, "verifying", {
          status: "failed",
          failure: { reason: "signed_in_as_other_account" },
          account: placed.other,
          ambiguous: placed.ambiguous === true,
          verificationUrl: null,
        })[0],
      );
    }
    if (!placed)
      return this.view(
        this._settle(attemptId, "verifying", {
          status: "failed",
          failure: { reason: "verification_unavailable" },
          verificationUrl: null,
        })[0],
      );
    const v = this._settle(attemptId, "verifying", {
      status: "verified",
      verifiedAt: iso(this.clock()),
      account: placed.label || account,
      accountId: placed.accountId,
      activation: placed.activation ?? null,
      verificationUrl: null,
    })[0];
    rmtree(scratch); // its copy of the new credentials is not kept
    return this.view(v);
  }

  // Settle a Codex device sign-in from the login's own result. Unknown (its status can't be read) stays verifying with its
  // terminal kept, and is settled by a later check; nothing is replayed.
  _advanceCodex(a) {
    if (!["waiting", "verifying"].includes(a.status)) return this.view(a);
    const ex = this._exit(get(a, "pane"), a);
    if (ex === null) return this.view(a); // the person hasn't approved yet
    if (ex !== 0 && ex !== "gone") {
      this._end(get(a, "pane"));
      return this.view(
        this._settle(a.attemptId, a.status, {
          status: "failed",
          failure: { reason: "login_process_ended" },
          verificationUrl: null,
          userCode: null,
        })[0],
      );
    }
    // The login ended on its own: only now does what it wrote in its scratch home replace the agents' sign-in, and only while
    // this attempt is still open, checked under the same lock as superseding an attempt.
    const lk = this._lock();
    let placed;
    try {
      const rec = this._get(a.attemptId);
      placed = rec && ["waiting", "verifying"].includes(rec.status) ? this._place(rec) : null;
    } finally {
      lk.release();
    }
    if (placed && placed.other) {
      // A re-authentication that came back as a different account: nothing was saved or replaced.
      this._end(get(a, "pane"));
      rmtree(this._scratch(a.attemptId));
      return this.view(
        this._settle(a.attemptId, a.status, {
          status: "failed",
          failure: { reason: "signed_in_as_other_account" },
          account: placed.other,
          ambiguous: placed.ambiguous === true,
          verificationUrl: null,
          userCode: null,
        })[0],
      );
    }
    const promoted = Boolean(placed);
    // Only when this login's account became the one the seats use does the CLI's status in their home speak for it.
    const signedIn =
      promoted && placed.active
        ? this._status("codex")[0]
        : promoted
          ? true
          : this._status("codex")[0];
    if (signedIn === null || (ex === "gone" && !promoted)) {
      // The login ended but this box can't confirm it yet: verifying, terminal kept, settled by a later check.
      return this.view(
        a.status === "verifying"
          ? a
          : this._settle(a.attemptId, "waiting", {
              status: "verifying",
              verifyingAt: iso(this.clock()),
              verificationUrl: null,
              userCode: null,
            })[0],
      );
    }
    this._end(get(a, "pane"));
    if (signedIn && promoted) {
      // Verified needs THIS login's own credentials in place: an earlier sign-in alone never verifies a new attempt.
      const v = this._settle(a.attemptId, a.status, {
        status: "verified",
        verifiedAt: iso(this.clock()),
        account: placed.label ?? null,
        accountId: placed.accountId ?? null,
        verificationUrl: null,
        userCode: null,
      })[0];
      rmtree(this._scratch(a.attemptId)); // its copy of the new credentials is not kept
      return this.view(v);
    }
    return this.view(
      this._settle(a.attemptId, a.status, {
        status: "failed",
        failure: { reason: "verification_unavailable" },
        verificationUrl: null,
        userCode: null,
      })[0],
    );
  }

  // Settle every open ('waiting') sign-in whose link has expired, so the page offers a fresh start instead of an old paste box.
  // A Codex one first gets its own result (it may have been approved and never checked). Anything still waiting past its
  // expiresAt has its own login ended and fails with login_process_ended (the page words that as an expired link). The record
  // stays in the history (nothing in it is deleted), no code is typed, and a code already received stays for the sweep. Codex
  // scratch homes of attempts that are no longer open are removed.
  expireOpen() {
    const t = this.clock();
    for (const a of this._read().attempts.filter((x) => x.status === "waiting")) {
      const exp = FAC.ts(get(a, "expiresAt"));
      if (exp === null || exp > t) continue;
      if (a.provider === "codex" && this._advanceCodex(a).status !== "waiting") continue;
      // Still open (a start, a check or another read may have settled it meanwhile, and then this writes nothing).
      if (
        this._settle(a.attemptId, "waiting", {
          status: "failed",
          failure: { reason: "login_process_ended" },
          verificationUrl: null,
          userCode: null,
        })[1]
      )
        this._end(get(a, "pane"));
    }
    // Codex scratch homes of attempts that are no longer open (ended, expired, refused or replaced) are removed here, on the read,
    // under the one lock: a start creates its scratch home and publishes its attempt inside that lock, so a read can never remove
    // the scratch home of an attempt it hasn't seen yet.
    const lk = this._lock();
    try {
      this._dropScratch(
        this._read()
          .attempts.filter((x) => ["waiting", "verifying"].includes(x.status))
          .map((x) => x.attemptId),
      );
    } finally {
      lk.release();
    }
    // A code never sits on disk past its use: on the page's read, an unclaimed code of a settled attempt becomes a code-free receipt
    // at once, and one left unclaimed past the module's limit too (sweep). Before, only an operator's sweep did that.
    this._tidyInbox();
  }

  // Best effort: an inbox the module won't use (wrong owner or mode, a broken lock) never takes the page's read or a sign-in's answer
  // down with it. Its own refusal still stops every write that needs it; here a bounded reason goes to stderr and the read carries on.
  _tidyInbox(only = null) {
    try {
      this._redactSettled(only);
      if (only === null) this.sweep();
    } catch (e) {
      process.stderr.write(
        `signin: the inbox couldn't be tidied (${String(e?.code ?? e?.name ?? "error").slice(0, 40)})\n`,
      );
    }
  }

  // Codes received for attempts that are no longer open (a login that ended just as the code arrived, a cancel, a replace) are never
  // picked up: each becomes a code-free receipt now. The inbox lock is taken after the handoff lock is released (lock order).
  _redactSettled(only = null) {
    const open = new Set(["waiting", "verifying"]);
    const ended = new Set(
      this._read()
        .attempts.filter((x) => !open.has(x.status) && (only === null || x.attemptId === only))
        .map((x) => x.attemptId),
    );
    if (ended.size) FAC.sweep({ handoff: this.handoff, clock: this.clock, ended });
  }

  // The code-return module's sweep (unclaimed codes older than 15 min become code-free receipts), and those attempts marked failed.
  sweep() {
    const r = FAC.sweep({ handoff: this.handoff, clock: this.clock });
    for (const x of r.expired) {
      const a = this._get(x.attemptId);
      if (a && a.status === "waiting") {
        if (
          this._settle(x.attemptId, "waiting", {
            status: "failed",
            failure: { reason: "code_not_picked_up" },
            verificationUrl: null,
          })[1]
        )
          this._end(get(a, "pane"));
      }
    }
    return { expired: r.expired.length, malformed: r.malformed.length };
  }

  // ---- what the Studio shows: code-free, credential-free, reasons from the closed list only
  // Still verifying VERIFY_STALE_S after its code was taken: the login didn't finish (lost to a restart, say).
  _stale(a) {
    if (!a || get(a, "status") !== "verifying" || !get(a, "verifyingAt")) return false;
    const at = typeof a.verifyingAt === "string" ? FAC.ts(a.verifyingAt) : null;
    return at === null ? false : this.clock() - at > VERIFY_STALE_S;
  }

  view(a) {
    if (a === null || a === undefined) return null;
    const reason = get(get(a, "failure") || {}, "reason") ?? null;
    // Anyone who can open this Studio sees an open sign-in's link and code, so anyone can finish it (this machine's accounts, not
    // one person's).
    const mine = this._mine(a);
    const open = a.status === "waiting";
    // A sign-in still verifying after VERIFY_STALE_S didn't finish (its login was lost, e.g. to a restart): the page offers Start again.
    const stale = this._stale(a);
    const interrupted = stale && !this._exists(get(a, "pane"));
    const activation = get(a, "activation");
    return {
      attemptId: a.attemptId,
      provider: a.provider,
      flow: get(a, "flow") ?? null,
      status: a.status,
      createdAt: get(a, "createdAt") ?? null,
      expiresAt: get(a, "expiresAt") ?? null,
      verifiedAt: get(a, "verifiedAt") ?? null,
      link: open && mine ? (get(a, "verificationUrl") ?? null) : null,
      userCode: open && mine ? (get(a, "userCode") ?? null) : null,
      takesPastedCode: open && mine && get(a, "codeReturn") === "inbox",
      // The page offers Cancel only when this says so, so a page newer than this provider never shows a link it can't keep.
      canCancel: open && mine,
      // who started it (the verified e-mail, or null), so a page can show each person their own sign-in steps
      by: typeof get(a, "by") === "string" ? a.by : null,
      // Codex: 'mode' add|reauth, the pool account a reauth must come back as, and once settled the account it signed in as.
      account: get(a, "account") ?? null,
      accountId: get(a, "accountId") ?? null,
      mode: get(a, "mode") ?? null,
      target: get(a, "target") ?? null,
      intendedAccount: get(a, "intendedAccount") ?? null,
      reason: REASONS.includes(reason) ? reason : reason ? "failed" : null,
      ambiguous: get(a, "ambiguous") === true,
      // Claude only, once verified: set | not_requested | failed | unfinished (null for older records and Codex).
      activation: ["set", "not_requested", "failed", "unfinished"].includes(activation)
        ? activation
        : null,
      ...(stale ? { stale: true, interrupted } : {}),
    };
  }

  list() {
    return this._read().attempts.map((a) => this.view(a));
  }

  // The providers whose agents run on a token set where OpenRig runs, on Core's word only: SIGNIN_AGENT_ENV_TOKENS lists the env var
  // NAMES Core passes to the seats (allowlisted, known, set at daemon start; never a value). Other ways a seat might get a token
  // aren't reported, so nothing is claimed for them.
  envTokens() {
    const raw = (this.env === null ? process.env : this.env).SIGNIN_AGENT_ENV_TOKENS ?? "";
    const names = new Set(raw.split(",").filter((n) => ENV_NAME.test(n)));
    return new Set(
      Object.entries(TOKEN_ENV)
        .filter(([, ns]) => [...ns].some((n) => names.has(n)))
        .map(([p]) => p),
    );
  }

  // What the box is signed in as NOW, per provider, from the CLI's own status (the page's headline; a newer failed attempt
  // is a second line). Codex's status names no account. Unknown is null, never 'not signed in'. A provider whose agents run on a
  // token from the environment is signed in that way (via: 'token'): the token wins over a stored sign-in, and there's nothing to
  // sign in to.
  current() {
    const out = {},
      attempts = this._read().attempts,
      tokens = this.envTokens();
    const byVerified = [...attempts].sort((x, y) =>
      byName(get(y, "verifiedAt") || "", get(x, "verifiedAt") || ""),
    );
    for (const p of PROVIDERS) {
      if (tokens.has(p)) {
        out[p] = { signedIn: true, via: "token", account: null, since: null };
        continue;
      }
      const [signedIn, account] =
        p === "claude" && exists(this._claudeJournal()) ? [null, null] : this._status(p); // mid-change: unknown
      const last = byVerified.find(
        (x) =>
          x.provider === p &&
          get(x, "verifiedAt") &&
          (p === "codex" ||
            (get(x, "account") || "").toLowerCase() === (account || "").toLowerCase()),
      );
      out[p] = {
        signedIn,
        account: p === "claude" ? account : null,
        since: last && signedIn ? last.verifiedAt : null,
      };
    }
    return out;
  }
}

// mkdir with 0700: an existing folder is fine only where it may already be there (the per-provider root, not an attempt's own).
function mkdirOnce(d, existOk) {
  try {
    fs.mkdirSync(d, { mode: 0o700 });
  } catch (e) {
    if (!(existOk && e.code === "EEXIST" && isDirP(d))) throw e;
  }
}

// JSON with every object's keys in sorted order, so two copies of one file compare equal however their keys were written.
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isDict(v))
    return `{${Object.keys(v)
      .sort(byName)
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

// At most `cap` bytes of an answer's body (a longer one is cut there, and reads as JSON that doesn't parse).
async function readCapped(res, cap) {
  const chunks = [];
  let n = 0;
  if (res.body) {
    const reader = res.body.getReader();
    try {
      while (n < cap) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        n += value.length;
      }
    } finally {
      reader.cancel().catch(() => {});
    }
  }
  return Buffer.concat(chunks).subarray(0, cap);
}

// One line from stdin (the pasted code, from the provider), read as it arrives, never echoed or kept.
function readStdinLine(max = 1 << 16) {
  const chunks = [];
  let n = 0;
  const buf = Buffer.alloc(4096);
  for (;;) {
    let k;
    try {
      k = fs.readSync(0, buf, 0, buf.length, null);
    } catch (e) {
      if (e.code === "EAGAIN") {
        sleep(0.01);
        continue;
      }
      if (e.code === "EOF") break;
      throw e;
    }
    if (!k) break;
    const part = Buffer.from(buf.subarray(0, k));
    const nl = part.indexOf(10);
    if (nl >= 0) {
      chunks.push(part.subarray(0, nl + 1));
      break;
    }
    chunks.push(part);
    n += k;
    if (n > max) break;
  }
  buf.fill(0);
  return Buffer.concat(chunks).toString("utf8").trim();
}

// CLI for the box's operator seat and the Studio's provider: start <claude|codex> [email] [--replaces <id>] [--mode add|reauth]
// [--account <accountId>] | submit <id> (code on stdin) | advance <id> | cancel <id> | reconcile <id> | sweep | list |
// use <accountId> | remove <accountId> | signout <accountId> [--anyway] | signout-other <claude|codex> [--anyway]. SIGNIN_BY (a
// verified e-mail) is who is acting, recorded as who added an account; SIGNIN_OWNER=0 says they aren't this machine's owner (a
// record only; anyone who can open this Studio may change every account). JSON out; a refusal is {"refused": status, "message":
// ...}, never a code or a token.
export async function main(argv, environ = process.env) {
  const cmd = argv.length ? argv[0] : "list";
  let args = argv.slice(1);
  const opts = {};
  if (cmd === "start") {
    for (const flag of ["--replaces", "--mode", "--account"]) {
      const i = args.indexOf(flag);
      if (i >= 0) {
        opts[flag.slice(2)] = i + 1 < args.length ? args[i + 1] : "";
        args = [...args.slice(0, i), ...args.slice(i + 2)];
      }
    }
  }
  const arg = (i) => (args.length > i ? args[i] : null);
  try {
    const k = bindings(environ);
    const { actor, actorOwner } = actorOf(environ);
    const b = new Box(environ.SIGNIN_HOME, environ.SIGNIN_MACHINE, {
      socket: environ.SIGNIN_TMUX_SOCKET ?? "openrig-signin",
      claude: k.SIGNIN_CLAUDE,
      codex: k.SIGNIN_CODEX,
      agentHome: k.SIGNIN_AGENT_HOME,
      codexHome: k.SIGNIN_CODEX_HOME,
      claudeConfigDir: k.SIGNIN_CLAUDE_CONFIG_DIR,
      claudeAgentsEnv: k.SIGNIN_CLAUDE_AGENTS_ENV,
      env: environ === process.env ? null : environ,
      actor,
      actorOwner,
    });
    if (cmd === "list") {
      b.expireOpen(); // the page's read settles any open sign-in whose link has expired, and tidies (_housekeep)
      b.tidy();
    }
    const anyway = args.slice(1).includes("--anyway");
    switch (cmd) {
      case "start":
        return b.start(
          arg(0),
          arg(1),
          opts.replaces ?? null,
          opts.mode || "add",
          opts.account ?? null,
          environ.SIGNIN_BY ?? null,
        );
      case "submit":
        return b.submit(arg(0), readStdinLine());
      case "advance":
        return b.advance(arg(0));
      case "cancel":
        return b.cancel(arg(0));
      case "reconcile":
        return b.reconcile(arg(0));
      case "sweep":
        return b.sweep();
      case "use":
        return b.use(arg(0) ?? "");
      case "remove":
        return b.remove(arg(0) ?? "");
      case "signout":
        return await b.signout(arg(0) ?? "", anyway);
      case "signout-other":
        return await b.signoutOther(arg(0) ?? "", anyway);
      default:
        return {
          attempts: b.list(),
          current: b.current(),
          accounts: {
            codex: b.accounts(),
            codexOther: b.otherActive(),
            codexOtherKind: b.otherKind(),
            claude: b.accounts("claude"),
            claudeOther: b.claudeOtherActive(),
            codexSignedOutHere: b.signedOutHere("codex"),
            claudeSignedOutHere: b.signedOutHere("claude"),
            signoutEnds: true, // Sign out ends the sign-in at the provider (the page's confirm says so only then)
          },
        };
    }
  } catch (e) {
    if (e instanceof Refused)
      return { refused: e.code, message: e.message, ...(e.kind ? { kind: e.kind } : {}) };
    throw e;
  }
}

const isMain = (() => {
  try {
    return fs.realpathSync(process.argv[1] ?? "") === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (isMain) {
  // One line of JSON on stdout, written before exit. Anything that isn't an answer goes to stderr as its kind and message only
  // (never an error's properties, which can carry a program's arguments), with exit status 1 and nothing on stdout.
  main(process.argv.slice(2)).then(
    (out) => {
      fs.writeSync(1, `${JSON.stringify(out)}\n`);
      process.exit(0);
    },
    (e) => {
      fs.writeSync(
        2,
        `signin-controller: ${e?.name || "Error"}${e?.code ? ` ${e.code}` : ""}: ${e?.message ?? ""}\n`,
      );
      process.exit(1);
    },
  );
}
