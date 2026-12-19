// This machine on the owner's own Tailscale network: read the state, join with their own login (or a one-time auth key), leave.
// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
//
// Tailscale is a whole-machine login, not an agent's: there's no agent home and no account pool, so it doesn't go through signin-controller.mjs's
// attempts. Every call runs the CLI named by SIGNIN_TAILSCALE (an absolute path, like SIGNIN_CLAUDE and SIGNIN_CODEX; nothing is looked up
// on PATH). Unset or relative: "not set up". Set but missing: "not installed".
//
// - status: `tailscale status --json`, in plain states. While an interactive login waits, its AuthURL is in that same answer, so the page
//   never parses the CLI's words for the link.
// - join, interactive: `tailscale login --timeout 600s` runs detached (it waits for the person's approval in their own browser and ends on
//   its own after 10 minutes); the answer is the status once its AuthURL shows.
// - join, auth key: the key arrives in the POST body only (JSON, 4 KiB cap), is written 0600 into SIGNIN_HOME, passed as `--auth-key file:<path>` (never in
//   argv, so never in a process list), and deleted before the answer, whatever happened. It's never logged, echoed or kept.
// - leave: `tailscale logout`. The device should also be removed in the owner's Tailscale admin console; the page says so.
// On Linux, changing Tailscale needs root or a one-time `sudo tailscale set --operator=<this user>`; a refusal for that reason is answered as
// needs_operator, never retried with privileges. The owner chooses whether to run the suggested command.
//
// NEVER ON A MACHINE SHARED BY MORE THAN ONE WORKSPACE. Tailscale is machine-wide: one workspace's owner could put the whole machine on
// their tailnet (and every OpenRig daemon there may listen on it after a restart, taking tailnet requests without a bearer), or log it out
// for everyone. So nothing runs unless the machine is declared single-tenant: SIGNIN_TAILSCALE_SINGLE_TENANT=1, set by whoever runs it.
//
// Why the warning matters: OpenRig's daemon, once it listens on its tailnet address, takes requests from that network without a bearer
// token (Tailscale's own access rules are the boundary). So every device on the tailnet can use this machine's agents unless an access
// rule narrows it. And the daemon picks its tailnet address when it starts, so after a join it listens there only once restarted:
// `listening` says whether it does now.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const AUTH_KEY = /^tskey-[A-Za-z0-9_-]{8,240}$/;
const AUTH_URL = /^https:\/\/login\.tailscale\.com\/a\/[A-Za-z0-9_-]{4,120}$/;
// Tailscale's own local-API refusal for privileges only (its "prefs write access denied" / "checkprefs access denied", and the --operator=
// hint it prints with them). A generic "permission denied" or "access denied" (a refused key, a file) is not a privileges refusal.
const DENIED = /(?:prefs write|checkprefs) access denied|tailscale set --operator=/i;
const NOT_RUNNING =
  /failed to connect|is tailscaled running|tailscaled.*not running|connection refused|no such file or directory.*tailscaled/i;
const LOGIN_TIMEOUT = "600s";
let loginRunning = false; // this process's detached interactive login, while it runs
let loginOk = false; // ...and whether it finished with the person's approval
let loginChild = null; // ...and the process itself, so a leave can stop it

// Whether THIS Studio put the machine on its tailnet: a marker in SIGNIN_HOME. Leave is offered and allowed only for that tailnet. A machine
// that was already on a tailnet (or joined some other way) is someone else's to change: one press in the Studio must never take it off a
// network another person manages.
// - A join started here writes a PENDING marker. It grants nothing. While the login can still finish (its own timeout, plus a margin), the
//   first status that reads connected BINDS it to that node: Tailscale's node ID and the tailnet, and when (joinedAt in the answer).
// - A bound marker counts only while the machine is that same node on that same tailnet. A different node or tailnet (a logout and rejoin
//   outside Studio), or a signed-out reading, removes it. An abandoned login's pending marker expires with the login.
const PENDING_MS = 610_000;
const joinMark = (env) =>
  env.SIGNIN_HOME && path.isAbsolute(env.SIGNIN_HOME)
    ? path.join(env.SIGNIN_HOME, ".ts-joined-here")
    : null;
const readMark = (env) => {
  const m = joinMark(env);
  try {
    if (!m || !fs.lstatSync(m).isFile()) return null;
    const v = JSON.parse(fs.readFileSync(m, "utf8"));
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
};
const writeMark = (env, v) => {
  const m = joinMark(env);
  if (!m) return;
  try {
    fs.mkdirSync(path.dirname(m), { recursive: true, mode: 0o700 });
    fs.writeFileSync(m, JSON.stringify(v), { mode: 0o600 });
  } catch {
    /* best effort: without it Leave stays off */
  }
};
const dropMark = (env) => {
  const m = joinMark(env);
  if (m)
    try {
      fs.rmSync(m, { force: true });
    } catch {
      /* gone */
    }
};
const markPending = (env, how) => writeMark(env, { pending: true, how, at: Date.now() });
/** Whether the connected node `s` (with its private node id) is the one this Studio joined; binds a live pending marker, drops a stale one. */
function managedHereFor(env, s) {
  const k = readMark(env);
  if (!k) return false;
  if (!s.node || !s.tailnet) return false; // nothing to bind to: fail closed, and leave the marker for a fuller reading
  if (k.pending === true) {
    // A browser login binds only while it runs in this server or after it finished approved (a restart fails closed); a key login is
    // bound by the status read right after it succeeded.
    const live = k.how === "key" ? Date.now() - k.at < 60_000 : loginRunning || loginOk;
    if (
      live &&
      typeof k.at === "number" &&
      Date.now() - k.at >= 0 &&
      Date.now() - k.at < PENDING_MS
    ) {
      writeMark(env, { node: s.node, tailnet: s.tailnet, at: Date.now() });
      return true;
    }
    dropMark(env);
    return false;
  }
  if (k.node === s.node && k.tailnet === s.tailnet) return true;
  dropMark(env);
  return false;
}
const URL_WAIT_MS = 15_000;

// The CLI's environment: a fixed PATH and HOME, plus the test fixture's home when one is set (as signin-controller.mjs's CLIs get it).
const cliEnv = (env) => ({
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  HOME: os.homedir(),
  ...(env.FIXTURE_HOME
    ? { FIXTURE_HOME: env.FIXTURE_HOME, FIXTURE_TS_WAIT: env.FIXTURE_TS_WAIT || "" }
    : {}),
});
const run = (bin, args, { timeout = 15_000, env = {} } = {}) =>
  new Promise((resolve) => {
    execFile(bin, args, { timeout, maxBuffer: 4 << 20, env: cliEnv(env) }, (err, stdout, stderr) =>
      resolve({
        code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
        killed: !!err?.killed,
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
      }),
    );
  });

/** The CLI to run, or the state that stops everything before it runs. Not declared single-tenant: not set up (see the header). */
export function tailscaleBin(env = process.env) {
  // The local owner must explicitly enable this machine-wide connection.
  const off = { off: true };
  const bin = env.SIGNIN_TAILSCALE || "";
  if (!bin || !path.isAbsolute(bin)) return { state: "not_set_up", ...off };
  if (env.SIGNIN_TAILSCALE_SINGLE_TENANT !== "1")
    return { state: "not_set_up", reason: "not_single_tenant", ...off };
  try {
    fs.accessSync(bin, fs.constants.X_OK);
  } catch {
    return { state: "not_installed" };
  }
  return { bin };
}

const ipv4 = (ips) =>
  (Array.isArray(ips) ? ips : []).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(String(a))) || null;
const trimDot = (s) => String(s || "").replace(/\.$/, "");
const PEER_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._'-]{0,62}$/;
const PEER_DNS =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i; // a hostname, nothing else
/** Whether the local installation restarts OpenRig after a tailnet address change. */
export const runFacts = (env = process.env) => ({
  ...(env.SIGNIN_TAILSCALE_REBIND === "1" ? { rebind: true } : {}),
});
/** The local daemon's explicit port, falling back to OpenRig's default. */
const portOf = (u) => {
  try {
    const p = Number(new URL(String(u || "")).port);
    return p >= 1 && p <= 65535 ? p : 0;
  } catch {
    return 0;
  }
};
export const daemonPort = (env = process.env) => {
  for (const u of [env.OPENRIG_URL, env.STUDIO_HOSTS_DAEMON]) {
    const p = portOf(u);
    if (p) return p;
  }
  return 7433;
};
/** Whether something answers on host:port now (a TCP connect, nothing sent). */
export const answers = (host, port, ms = 1500) =>
  new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(ms, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });

/** The plain state from `tailscale status --json` (exported for tests). Unknown backend states are said as such, never guessed. */
export function readStatus(j) {
  const b = String(j?.BackendState || "");
  if (b === "Running") {
    const self = j.Self || {},
      user = (j.User || {})[String(self.UserID)] || {};
    const peers = Object.values(j.Peer || {});
    return {
      state: "connected",
      tailnet: j.CurrentTailnet?.Name || trimDot(j.MagicDNSSuffix) || null,
      machine: self.HostName || null,
      dnsName: trimDot(self.DNSName) || null,
      ip: ipv4(self.TailscaleIPs) || ipv4(j.TailscaleIPs),
      signedInAs: user.LoginName || null,
      devicesOnline: peers.filter((p) => p && p.Online === true).length,
      node: String(self.ID || self.PublicKey || "") || null,
      // The person's other devices (for Studio's 'Add a machine'): name, MagicDNS name and online, at most 100. Never an address or a key.
      peers: peers
        .filter((p) => p && typeof p.HostName === "string" && PEER_NAME.test(p.HostName))
        .slice(0, 100)
        .map((p) => {
          const d = trimDot(p.DNSName);
          return {
            name: p.HostName,
            dnsName: PEER_DNS.test(d) ? d : null,
            online: p.Online === true,
          };
        }),
    };
  }
  if (b === "NeedsLogin" || b === "NoState")
    return {
      state: "signed_out",
      loginUrl: AUTH_URL.test(String(j?.AuthURL || "")) ? j.AuthURL : null,
    };
  if (b === "NeedsMachineAuth") return { state: "awaiting_approval" };
  if (b === "Stopped") return { state: "off" };
  if (b === "Starting") return { state: "starting" };
  return { state: "unknown" };
}

/** What a failed CLI call means, without ever returning its words (they may carry anything). */
export function failure(r) {
  const words = `${r.stderr}\n${r.stdout}`;
  if (DENIED.test(words)) {
    let user;
    try {
      user = os.userInfo().username;
    } catch {
      user = "";
    }
    return /^[a-z_][a-z0-9_.-]{0,31}$/i.test(user)
      ? { state: "needs_operator", command: `sudo tailscale set --operator=${user}` }
      : { state: "needs_operator" };
  }
  if (NOT_RUNNING.test(words)) return { state: "not_running" };
  return { state: "unavailable" };
}

export async function tailscaleStatus(env = process.env, { probe = answers } = {}) {
  const t = tailscaleBin(env);
  if (!t.bin) return t;
  const r = await run(t.bin, ["status", "--json"], { env });
  let j;
  try {
    j = JSON.parse(r.stdout);
  } catch {
    j = null;
  }
  // `status` exits 1 while signed out but still prints the JSON; only no JSON at all is a failure.
  if (!j) return failure(r, env);
  const s = readStatus(j);
  if (s.state === "signed_out" && readMark(env)?.pending !== true) dropMark(env); // logged out: a bound marker is over (a pending one may be our waiting login)
  if (s.state !== "connected") return s;
  const { node, ...out } = s;
  out.managedHere = managedHereFor(env, s);
  // Not joined here: whether OpenRig listens on it, and the port; never the tailnet's name (often an e-mail) or this machine's name,
  // address, account or devices.
  if (!out.managedHere)
    return {
      state: "connected",
      managedHere: false,
      listening: out.ip ? await probe(out.ip, daemonPort(env)) : undefined,
      port: daemonPort(env),
    };
  if (out.ip) out.listening = await probe(out.ip, daemonPort(env));
  out.port = daemonPort(env);
  // When this Studio's join completed (the marker was bound), so a page can time "starts within a minute or two" from the join itself rather
  // than from when it was opened. A marker bound before this field existed has no time: the answer then leaves it out.
  const at = readMark(env)?.at;
  if (Number.isFinite(at) && at > 0 && at <= Date.now() + 60_000)
    out.joinedAt = new Date(at).toISOString();
  return out;
}

/** Join with the owner's own Tailscale login: start it detached, then answer the status once its link shows (or what stopped it). */
export async function tailscaleJoin(
  env = process.env,
  {
    authKey = null,
    wait = URL_WAIT_MS,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    probe = answers,
  } = {},
) {
  const status = () => tailscaleStatus(env, { probe });
  const t = tailscaleBin(env);
  if (!t.bin) return t;
  if (authKey !== null) {
    if (typeof authKey !== "string" || !AUTH_KEY.test(authKey)) return { state: "bad_key" };
    // A machine already on a tailnet this Studio didn't join is left alone: a key join here would re-login it and claim it as joined here.
    const now = await status();
    if (now.state === "connected" && !now.managedHere) return now;
    const home = env.SIGNIN_HOME;
    if (!home || !path.isAbsolute(home)) return { state: "not_set_up" };
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    // The key goes only into a folder that is this user's own: a real folder (not a link), owned by this user, not group- or world-writable.
    const st = fs.lstatSync(home);
    if (
      !st.isDirectory() ||
      (typeof process.getuid === "function" && st.uid !== process.getuid()) ||
      st.mode & 0o022
    )
      return { state: "unavailable" };
    // A key file left by a join that was killed between write and removal: removed now (only ones old enough not to be another join's).
    for (const n of fs.readdirSync(home))
      if (/^\.ts-key-[0-9a-f]{16}$/.test(n)) {
        try {
          const f = path.join(home, n);
          if (Date.now() - fs.lstatSync(f).mtimeMs > 120_000) fs.rmSync(f, { force: true });
        } catch {
          /* gone already */
        }
      }
    const file = path.join(home, `.ts-key-${randomBytes(8).toString("hex")}`);
    let r;
    try {
      fs.writeFileSync(file, authKey, { mode: 0o600, flag: "wx" });
      r = await run(t.bin, ["login", "--auth-key", `file:${file}`, "--timeout", "45s"], {
        timeout: 60_000,
        env,
      });
    } finally {
      fs.rmSync(file, { force: true });
    }
    if (r.code !== 0) {
      const f = failure(r, env);
      return f.state === "unavailable" ? { state: "key_refused" } : f;
    }
    markPending(env, "key"); // the key login succeeded here: the status read just below binds it to this node
    return status();
  }
  // Interactive. A short probe first: a refusal for privileges shows at once, and no detached process is left for it.
  const before = await status();
  if (["connected", "not_running", "needs_operator", "unavailable"].includes(before.state))
    return before;
  if (before.state === "signed_out" && before.loginUrl) return before; // a login is already waiting: the same link
  // One detached login at a time: a join pressed again while ours still runs waits for its link instead of starting another.
  if (loginRunning) return { ...(await status()), slow: true };
  let child;
  try {
    child = spawn(t.bin, ["login", "--timeout", LOGIN_TIMEOUT], {
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
      env: cliEnv(env),
    });
  } catch {
    return { state: "unavailable" };
  }
  let err = "",
    exited = null;
  loginRunning = true;
  loginOk = false;
  markPending(env, "login"); // started here (the machine wasn't connected: see 'before'); binds only when a status reads it connected in time
  child.on("error", () => {
    exited = exited ?? -1;
    loginRunning = false;
  }); // a spawn failure is an answer, never a crash
  child.stderr.on("data", (d) => {
    if (err.length < 8192) err += d;
  });
  child.on("exit", (code) => {
    exited = code ?? -1;
    loginOk = code === 0;
    loginRunning = false;
    if (loginChild === child) loginChild = null;
  });
  loginChild = child;
  child.unref();
  // Stop reading but keep draining: closing the pipe while the login runs could kill it with SIGPIPE.
  const stopReading = () => {
    child.stderr.removeAllListeners("data");
    child.stderr.resume();
  };
  for (let waited = 0; waited < wait; waited += 500) {
    await sleep(500);
    if (exited !== null && exited !== 0) {
      stopReading();
      return failure({ stderr: err, stdout: "" }, env);
    }
    const s = await status();
    if (
      s.state === "connected" ||
      (s.state === "signed_out" && s.loginUrl) ||
      s.state === "awaiting_approval"
    ) {
      stopReading();
      return s;
    }
  }
  stopReading();
  return { ...(await status()), slow: true };
}

export async function tailscaleLeave(env = process.env, { probe = answers } = {}) {
  const t = tailscaleBin(env);
  if (!t.bin) return t;
  // Only the node and tailnet this Studio joined (read now): otherwise nothing runs, and the page says to change it in Tailscale itself.
  // Also a login that's still WAITING (signed out, with its link): the machine is on no tailnet yet, so a logout takes no one off a network,
  // and it's how 'Start a new sign-in' cancels a stale link or a wrong account. A machine waiting for its admin's approval is left alone.
  const now = await tailscaleStatus(env, { probe });
  const waiting = now.state === "signed_out" && !!now.loginUrl;
  if (!waiting && (now.state !== "connected" || now.managedHere !== true))
    return now.state === "connected" ? { state: "managed_elsewhere" } : now;
  if (waiting && loginChild) {
    const c = loginChild;
    loginChild = null;
    loginRunning = false;
    loginOk = false;
    try {
      process.kill(-c.pid, "SIGTERM");
    } catch {
      try {
        c.kill("SIGTERM");
      } catch {
        /* gone */
      }
    }
  } // our own waiting login: stopped, so a new Join starts a fresh one
  const r = await run(t.bin, ["logout"], { timeout: 30_000, env });
  if (r.code !== 0) return failure(r, env);
  dropMark(env);
  return tailscaleStatus(env, { probe });
}
