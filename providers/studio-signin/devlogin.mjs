// GitHub and Vercel for the box's agents: a device sign-in on this machine, read back, and signed out.
// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
//
// Each service's own CLI signs in with a device login: it prints a short code and a link, the owner approves it in their own browser, and
// the CLI writes its login where the box's agents read it. Nothing comes back to the box but the CLI's own success.
// - GitHub: `gh auth login --web` (GitHub's device flow). Its link is https://github.com/login/device, with a separate code.
// - Vercel: `vercel login` (Vercel's device flow). Its one link carries the code.
//
// The programs and folders are explicit and required, like SIGNIN_CLAUDE / SIGNIN_CODEX_HOME: SIGNIN_GH and SIGNIN_VERCEL (absolute paths to the
// CLIs the agents run), SIGNIN_GH_CONFIG_DIR and SIGNIN_VERCEL_DIR (the folders the agents' CLIs read: GH_CONFIG_DIR, and Vercel's global
// config folder), and SIGNIN_AGENT_HOME (their HOME, where `gh auth setup-git` points git at gh). Nothing is looked up on PATH and no
// folder is guessed: a sign-in into a folder the agents don't read is a second, unused login. Unset or relative: "not set up". A CLI
// that isn't there: "not installed".
//
// The login runs directly against the agents' folder. Both CLIs write their login only when it succeeds, so an unapproved, expired or
// declined sign-in leaves the existing one as it was.
// GitHub's login is kept in a plain file (--insecure-storage) in that folder, as on a box without a desktop keychain, so the agents' gh
// reads the same login. It asks for the `workflow` scope beside gh's defaults (repo, read:org, gist), so agents can change workflow files.
// After it succeeds, `gh auth setup-git` makes git push use that login.
//
// A token from 1Password (GH_TOKEN, VERCEL_TOKEN) is the other way. It lives in the project's secrets, not here; the page says which one the agents use.
// One sign-in per service at a time; starting again replaces the waiting one. A waiting sign-in ends with its service's code: GitHub's lasts
// 15 minutes, Vercel's 10 (the real CLIs).
// The CLIs' words never reach the client: only the link, the code, the account name and plain states.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// LINK_WAIT_MS: how long a start waits for the CLI's link. The real vercel 57 took 0.5-20 s to print it on a good connection (its start and
// device-code call vary; 25+ runs), so 15 s failed real sign-ins. It stays under the Studio UI host's 30 s forward to this provider.
const LINK_WAIT_MS = 25_000;
// Vercel's whoami/logout with the network gone hang until killed (the real vercel 57): 8 s, so the Accounts page (it reads
// every card together) and an offline sign out stay well under the Studio's 30 s forward. Online they take 1-4 s.
const VERCEL_CALL_MS = 8_000;
const GH_CODE = /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,99}$/;

export const SERVICES = Object.freeze({
  github: {
    bin: "SIGNIN_GH",
    dir: "SIGNIN_GH_CONFIG_DIR",
    lifetime: 15 * 60_000,
    env: (dir) => ({ GH_CONFIG_DIR: dir }),
    login: () => [
      "auth",
      "login",
      "--web",
      "--hostname",
      "github.com",
      "--git-protocol",
      "https",
      "--skip-ssh-key",
      "--insecure-storage",
      "--scopes",
      "workflow",
    ],
    link: (out) =>
      /https:\/\/github\.com\/login\/device\b/.test(out) && GH_CODE.test(out)
        ? { link: "https://github.com/login/device", code: out.match(GH_CODE)[0] }
        : null,
  },
  vercel: {
    bin: "SIGNIN_VERCEL",
    dir: "SIGNIN_VERCEL_DIR",
    lifetime: 10 * 60_000,
    // No update check or telemetry: Vercel's update worker shares the CLI's output and holds it open up to 10 s, so whoami/logout took 11-12 s
    // (2 s / 0.7 s without; real vercel 57) and an offline sign out ran past the Studio's 30 s forward.
    env: () => ({ NO_UPDATE_NOTIFIER: "1", VERCEL_TELEMETRY_DISABLED: "1" }),
    login: (dir) => ["login", "--global-config", dir, "--no-color"],
    link: (out) => {
      const m = out.match(/https:\/\/vercel\.com\/oauth\/device\?user_code=[A-Za-z0-9-]{4,32}/);
      return m ? { link: m[0], code: null } : null;
    },
  },
});

// The service's CLI and folder, or the state that stops everything before it runs.
export function setup(service, env = process.env) {
  const s = SERVICES[service];
  if (!s) return { state: "unknown_service" };
  const bin = env[s.bin] || "",
    dir = env[s.dir] || "",
    home = env.SIGNIN_AGENT_HOME || "";
  if (![bin, dir, home].every((p) => p && path.isAbsolute(p))) return { state: "not_set_up" };
  try {
    fs.accessSync(bin, fs.constants.X_OK);
  } catch {
    return { state: "not_installed" };
  }
  return { s, bin, dir, home };
}
// The CLI's environment: a fixed PATH (plus the CLI's own folder, where a node-based CLI finds node), the agents' HOME, the service's folder.
const cliEnv = (c, env) => ({
  PATH: `${path.dirname(c.bin)}:/usr/bin:/bin:/usr/sbin:/sbin`,
  HOME: c.home,
  ...c.s.env(c.dir),
  ...(env.FIXTURE_HOME
    ? { FIXTURE_HOME: env.FIXTURE_HOME, FIXTURE_DEV_WAIT: env.FIXTURE_DEV_WAIT || "" }
    : {}),
});
const run = (c, args, env, timeout = 20_000) =>
  new Promise((resolve) => {
    execFile(
      c.bin,
      args,
      { timeout, maxBuffer: 1 << 20, env: cliEnv(c, env) },
      (err, stdout, stderr) =>
        resolve({
          code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
        }),
    );
  });

const live = new Map(); // service -> this process's waiting sign-in {child, link, code, startedAt, timer, ended: null | "ok" | "expired" | "declined" | "failed"}

// Whether a login is saved in the agents' folder at all, whatever the service says about it now (a check can fail while the token still works).
function present(service, c) {
  if (service === "github") {
    try {
      return /^github\.com:/m.test(fs.readFileSync(path.join(c.dir, "hosts.yml"), "utf8"));
    } catch {
      return false;
    }
  }
  try {
    const a = JSON.parse(fs.readFileSync(path.join(c.dir, "auth.json"), "utf8"));
    return typeof a?.token === "string" && a.token.length > 0;
  } catch {
    return false;
  }
}
// The saved login, read with the CLI. One that's there but can't be confirmed now (the service unreachable, an error, a token that no longer
// works) is "unconfirmed": the page says it couldn't check, and still offers Sign out, so the agents can be cut off exactly then.
async function signedIn(service, c, env) {
  const saved = present(service, c);
  if (service === "github") {
    const r = await run(c, ["auth", "status", "--hostname", "github.com", "--json", "hosts"], env);
    let j;
    try {
      j = JSON.parse(r.stdout);
    } catch {
      j = null;
    }
    const list = j?.hosts?.["github.com"] || [],
      a = list.find((x) => x && x.active) || list[0];
    const account = a && NAME.test(String(a.login || "")) ? a.login : null;
    if (a?.state === "success") return { state: "signed_in", account };
    if (a || saved) return { state: "unconfirmed", account };
    return j ? { state: "signed_out" } : { state: "unavailable" };
  }
  // Vercel: no login file means signed out, without running the CLI (a `whoami` with no login would start one).
  if (!saved) return { state: "signed_out" };
  const r = await run(
    c,
    ["whoami", "--global-config", c.dir, "--non-interactive", "--no-color"],
    env,
    VERCEL_CALL_MS,
  );
  if (r.code !== 0) return { state: "unconfirmed", account: null };
  const who = r.stdout.trim().split("\n").pop()?.trim() || "";
  return { state: "signed_in", account: NAME.test(who) ? who : null };
}

/** The service's state: not set up / not installed / waiting (link, code) / signed in (account) / signed out (how the last sign-in ended). */
export async function devStatus(service, env = process.env) {
  const c = setup(service, env);
  if (!c.s) return c;
  const w = live.get(service);
  if (w && !w.ended)
    return {
      state: "waiting",
      link: w.link,
      code: w.code,
      expiresAt: new Date(w.startedAt + c.s.lifetime).toISOString(),
    };
  const s = await signedIn(service, c, env);
  if (s.state === "signed_out" && w?.ended && w.ended !== "ok") return { ...s, ended: w.ended };
  if (s.state === "signed_in" && service === "github" && w?.gitSetup === false)
    return { ...s, gitSetup: false }; // git push isn't using it (setup-git failed)
  return s;
}

/** Start a device sign-in (replacing a waiting one); the answer is the waiting state once the link shows, or how it ended. */
export async function devStart(
  service,
  env = process.env,
  { wait = LINK_WAIT_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {},
) {
  const c = setup(service, env);
  if (!c.s) return c;
  try {
    fs.mkdirSync(c.dir, { recursive: true, mode: 0o700 });
  } catch {
    return { state: "unavailable" };
  }
  stop(service);
  let child;
  try {
    child = spawn(c.bin, c.s.login(c.dir), {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: cliEnv(c, env),
    });
  } catch {
    return { state: "unavailable" };
  }
  const w = { child, link: null, code: null, startedAt: Date.now(), ended: null, out: "" };
  live.set(service, w);
  const read = (d) => {
    if (w.out.length < 8192) w.out += d;
    if (!w.link) {
      const l = c.s.link(w.out);
      if (l) Object.assign(w, l);
    }
  };
  child.stdout.on("data", read);
  child.stderr.on("data", read);
  child.on("error", () => {
    w.ended = w.ended ?? "failed";
  }); // a spawn failure is an answer, never a crash
  // 'close', not 'exit': it comes after the CLI's output has all arrived, so how it ended is read from its last words, never a part of them.
  // If something else the CLI started keeps its output open, 'close' could wait the code's whole lifetime: 2 s after 'exit', it settles anyway.
  let settled = false;
  child.on("exit", (code) => {
    const t = setTimeout(() => settle(code), 2000);
    t.unref?.();
  });
  child.on("close", (code) => settle(code));
  const settle = async (code) => {
    if (settled) return;
    settled = true;
    clearTimeout(w.timer);
    if (w.ended) return;
    if (code === 0) {
      w.ended = "ok";
      if (service === "github")
        w.gitSetup =
          (await run(c, ["auth", "setup-git", "--hostname", "github.com"], env)).code === 0; // git push uses this login
      // The real gh 2.87 ends an unapproved code at GitHub's 15 minutes with "failed to authenticate via web browser: context deadline exceeded".
      // Vercel says nothing when its code runs out (it just exits; its page has no Deny either): a quiet exit after the link is the expiry.
    } else
      w.ended =
        /expired|timed? ?out|deadline exceeded/i.test(w.out) ||
        (service === "vercel" &&
          w.link &&
          !/\berror\b/i.test(w.out.slice(w.out.indexOf(w.link) + w.link.length)))
          ? "expired"
          : /denied|declined|rejected/i.test(w.out)
            ? "declined"
            : "failed";
  };
  child.unref();
  w.timer = setTimeout(() => {
    if (!w.ended) {
      w.ended = "expired";
      kill(child);
    }
  }, c.s.lifetime);
  w.timer.unref?.();
  for (let waited = 0; waited < wait; waited += 250) {
    if (w.link || w.ended) break;
    await sleep(250);
  }
  if (!w.link && !w.ended) {
    w.ended = "failed";
    kill(child);
  }
  return devStatus(service, env);
}

/** Sign the agents out of the service on this machine (the CLI's own logout); a waiting sign-in is stopped too. It runs whenever a login is
 *  saved, confirmed or not: the moment a check fails may be exactly when the owner wants the agents cut off. It removes the login from this
 *  machine; revoking it at GitHub or Vercel is the owner's, on that service's own page (the card says so). */
export async function devSignout(service, env = process.env) {
  const c = setup(service, env);
  if (!c.s) return c;
  stop(service);
  live.delete(service);
  // Vercel: whether a login file is there is all a sign out needs (no whoami first: offline it hangs).
  const now =
    service === "vercel"
      ? present(service, c)
        ? { state: "unconfirmed", account: null }
        : { state: "signed_out" }
      : await signedIn(service, c, env);
  if (now.state === "signed_out" || (now.state === "unavailable" && !present(service, c)))
    return { state: "signed_out" };
  const r =
    service === "github"
      ? await run(
          c,
          [
            "auth",
            "logout",
            "--hostname",
            "github.com",
            ...(now.account ? ["--user", now.account] : []),
          ],
          env,
        )
      : await run(
          c,
          ["logout", "--global-config", c.dir, "--non-interactive", "--no-color"],
          env,
          VERCEL_CALL_MS,
        );
  // Vercel's logout also revokes the token online; offline it can fail. The login on this machine still goes: its file is the agents' own.
  if (r.code !== 0 && service === "vercel" && present(service, c)) {
    try {
      fs.rmSync(path.join(c.dir, "auth.json"), { force: true });
    } catch {
      return { state: "unavailable" };
    }
  } else if (r.code !== 0) return { state: "unavailable" };
  return service === "vercel"
    ? present(service, c)
      ? { state: "unavailable" }
      : { state: "signed_out" }
    : signedIn(service, c, env);
}

// SIGTERM to the login's process group, then SIGKILL if it's still there after 5 s.
const signal = (child, sig) => {
  try {
    process.kill(-child.pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      /* gone */
    }
  }
};
const kill = (child) => {
  signal(child, "SIGTERM");
  const t = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) signal(child, "SIGKILL");
  }, 5000);
  t.unref?.();
};
function stop(service) {
  const w = live.get(service);
  if (w && !w.ended) {
    w.ended = "replaced";
    clearTimeout(w.timer);
    kill(w.child);
  }
}
