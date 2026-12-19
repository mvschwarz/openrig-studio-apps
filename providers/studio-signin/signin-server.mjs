// Sign-in provider for the local owner's Studio: sign its agents in to Claude and Codex from the browser.
// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
//
//   GET  /api/signin              this box's sign-in attempts, code-free (link and Codex's one-time code only while waiting)
//   POST /api/signin/start        {provider: "claude"|"codex", email?, replaces?}   start a sign-in (supersedes that provider's open
//                                 one); with replaces, only while that exact attempt is still the open, waiting one (else 409)
//                                 Claude's email: a restart without it keeps the replaced sign-in's; "" means none (no login hint)
//   POST /api/signin/code         {attemptId, code}                     Claude's pasted code: stored once, typed once
//   POST /api/signin/check        {attemptId}                           settle: Codex after the browser step; a verifying Claude
//   POST /api/signin/cancel       {attemptId}                           stop a sign-in still waiting (its login and terminal end)
//   POST /api/signin/use          {provider, accountId}                 the account set for the seats
//   POST /api/signin/remove       {provider, accountId}                 remove an account the seats aren't using
//   POST /api/signin/signout      {provider, accountId}                 sign an account out of this machine: every stored copy of its login
//   GET  /api/signin/tailscale                                          this machine on its own Tailscale (tailscale.mjs)
//   POST /api/signin/tailscale/join  {authKey?}                         join with their own login, or a one-time auth key (never kept)
//   POST /api/signin/tailscale/leave {}                                 leave (tailscale logout)
//   GET  /api/signin/dev/<github|vercel>                                the agents' GitHub / Vercel sign-in on this machine (devlogin.mjs)
//   POST /api/signin/dev/<github|vercel>/start   {}                     a device sign-in: its link (and GitHub's code) while it waits
//   POST /api/signin/dev/<github|vercel>/signout {}                     sign the agents out of it on this machine
// Codex and Claude accounts form a pool on this machine. The local owner can add accounts, reauthenticate them,
// select which account agents use, or remove saved copies. Credentials never leave this provider's controller.
// Admission uses the public provider Host check and requires STUDIO_LOCAL_OWNER=1.
// A POST must come from an allowed Origin. Bodies are JSON, capped at 4 KiB, exact keys; the code travels only in the POST body,
// is handed to the controller on stdin, and is never logged, echoed or cached (Cache-Control: no-store on every answer).
// The work is signin-controller.mjs (the controller, with the code-return module vendor/auth-code.mjs), run per request with this
// server's own Node; this server holds no state.
// The controller gets only the variables below. The CLIs' programs and homes (SIGNIN_CLAUDE, SIGNIN_CODEX, SIGNIN_AGENT_HOME,
// SIGNIN_CODEX_HOME, SIGNIN_CLAUDE_CONFIG_DIR) must be the ones the box's agents use; without all five every route answers
// 503 "isn't set up", and nothing is looked up on PATH or guessed.
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import { ownerGate, writeOrigins } from "./local-owner.mjs";
import { tailscaleStatus, tailscaleJoin, tailscaleLeave, runFacts } from "./tailscale.mjs";
import { devStatus, devStart, devSignout } from "./devlogin.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The controller, run by the same Node that runs this server: nothing else needs to be installed for Sign-ins.
export const CONTROLLER = Object.freeze({
  exec: process.execPath,
  script: path.join(HERE, "signin-controller.mjs"),
});
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : dflt;
};
const PORT = Number(arg("port", "0"));
const MAX_BODY = 4096;

const send = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

// One controller call. The code (if any) goes on stdin; argv carries only the verb and the attempt id. `program` is the
// controller to run (a test passes a stand-in); its environment is only the variables below, so nothing else reaches it.
export function controller(
  verb,
  args = [],
  stdin = "",
  env = process.env,
  by = null,
  owner = null,
  program = CONTROLLER,
) {
  return new Promise((resolve) => {
    const child = execFile(
      program.exec,
      [program.script, verb, ...args],
      {
        env: {
          PATH: env.PATH,
          HOME: env.HOME,
          SIGNIN_HOME: env.SIGNIN_HOME,
          SIGNIN_MACHINE: env.SIGNIN_MACHINE,
          SIGNIN_TMUX_SOCKET: env.SIGNIN_TMUX_SOCKET,
          SIGNIN_CLAUDE: env.SIGNIN_CLAUDE,
          SIGNIN_CODEX: env.SIGNIN_CODEX,
          SIGNIN_AGENT_HOME: env.SIGNIN_AGENT_HOME,
          SIGNIN_CODEX_HOME: env.SIGNIN_CODEX_HOME,
          SIGNIN_CLAUDE_CONFIG_DIR: env.SIGNIN_CLAUDE_CONFIG_DIR,
          FIXTURE_HOME: env.FIXTURE_HOME,
          TMUX_TMPDIR: env.TMUX_TMPDIR,
          SIGNIN_CLAUDE_AGENTS_ENV: env.SIGNIN_CLAUDE_AGENTS_ENV, // how the agents run Claude: config-dir (unset) or default (signin-controller.mjs bindings)
          SIGNIN_AGENT_ENV_TOKENS: env.SIGNIN_AGENT_ENV_TOKENS, // names only (Core's word on which token env vars reach the seats)
          ...(by ? { SIGNIN_BY: by } : {}),
          // The controller records who is acting; unset means the local owner.
          ...(owner === true
            ? { SIGNIN_OWNER: "1" }
            : owner === false
              ? { SIGNIN_OWNER: "0" }
              : {}),
        },
        timeout: 90_000,
        maxBuffer: 1 << 20,
      },
      (err, stdout) => {
        try {
          const out = JSON.parse(String(stdout).trim().split("\n").pop());
          return resolve(out);
        } catch {
          return resolve({
            unavailable: err?.killed
              ? "the sign-in took too long to answer"
              : "the sign-in couldn't run",
          });
        }
      },
    );
    child.stdin.end(stdin ? `${stdin}\n` : "");
  });
}

async function readBody(req) {
  let n = 0;
  const parts = [];
  for await (const c of req) {
    n += c.length;
    if (n > MAX_BODY) return { tooLarge: true };
    parts.push(c);
  }
  try {
    return { json: JSON.parse(Buffer.concat(parts).toString("utf8")) };
  } catch {
    return { bad: true };
  }
}
const exact = (o, keys, optional = []) =>
  o &&
  typeof o === "object" &&
  !Array.isArray(o) &&
  keys.every((k) => k in o) &&
  Object.keys(o).every((k) => keys.includes(k) || optional.includes(k));
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const DEV_READ = /^\/api\/signin\/dev\/(github|vercel)$/,
  DEV_ACT = /^\/api\/signin\/dev\/(github|vercel)\/(start|signout)$/;
// A refusal from the controller keeps its status and its plain message; anything else is a plain "couldn't".
// A refusal is the controller deciding not to act, marked so (refused: true): a page can tell it from any other error, such as a
// proxy's 502 when this server's answer was lost, after which a step may have acted. Its id-shaped kind ("not_set_up", "change_unfinished")
// travels with it, so the page can say it in its own words.
const answer = (res, out) =>
  out?.refused
    ? send(res, out.refused, {
        error: out.message,
        refused: true,
        ...(["not_set_up", "change_unfinished", "not_yours", "other_signin_open"].includes(out.kind)
          ? { kind: out.kind }
          : {}),
      })
    : out?.unavailable
      ? send(res, 503, { state: "unavailable", reason: out.unavailable })
      : send(res, 200, out);

// The server, given its owner gate (tests pass a stub; the CLI below builds the real one from the environment).
// Joining or leaving a tailnet: the owner's (see doorKey below).
export const TAILNET_OWNER =
  "Only this machine's owner can join or leave a tailnet: a tailnet is another way into the machine, around its sign-in.";
export function createSigninServer({
  env = process.env,
  owner = ownerGate(env),
  tailscale = { status: tailscaleStatus, join: tailscaleJoin, leave: tailscaleLeave },
  dev = { status: devStatus, start: devStart, signout: devSignout },
  program = CONTROLLER,
}) {
  const call = (verb, args, stdin, env, by, owner) =>
    controller(verb, args, stdin, env, by, owner, program);
  // The configured loopback origins and the local owner's Serve origins.
  const ORIGINS = writeOrigins(env.SIGNIN_ORIGINS, env);
  const OWNER = owner;
  // Any throw while answering (a CLI that can't start, a folder it can't write, the owner gate) is an answer, never a crash: one failing route
  // must not take every provider's sign-in down with the server.
  // A Tailscale call that throws (sync or async) answers "unavailable"; the CLI's words never reach the client.
  const safely = (f) =>
    Promise.resolve()
      .then(f)
      .catch(() => ({ state: "unavailable" }));
  const handle = async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (!url.pathname.startsWith("/api/signin")) return send(res, 404, { error: "unknown verb" });
    if ([...url.searchParams.keys()].length) return send(res, 400, { error: "no query here" });
    const who = await OWNER(req);
    // An optional actor label is recorded by the controller; admission is the local owner check.
    const actor = typeof who.email === "string" ? who.email : null;
    const by = actor && /^[^@\s]{1,64}@[^@\s]{1,190}$/.test(actor) ? actor.toLowerCase() : null; // signin-controller.mjs EMAIL
    const admitted = who.owner === true;
    if (!admitted)
      return send(res, 403, { error: who.why || "Sign in to this machine to sign its agents in." });
    const doorKey = who.owner === true;
    if (url.pathname === "/api/signin") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.setHeader("allow", "GET, HEAD");
        return send(res, 405, { error: "GET only" });
      }
      const out = await call("list", [], "", process.env, by, who.owner === true);
      // `current` is what the box is signed in as now (the page's headline); attempts are the history under it.
      // accounts.codex/claude: the pools; `active` is the account set for the seats; agents that start afterwards use it, a running one may sooner:
      // configuration, not proof of what a running agent uses. accounts.codexOther: that sign-in is there but isn't a pool account
      // (codexOtherKind: "key", which Sign out is offered for, or "unreadable"). <provider>SignedOutHere: the agents' sign-in is missing
      // because of this page's own sign-out (the page then offers Use on the saved accounts). Every field the page reads is passed on:
      const a = out?.accounts || {};
      return out && Array.isArray(out.attempts)
        ? send(res, 200, {
            machine: process.env.SIGNIN_MACHINE || null,
            current: out.current,
            attempts: out.attempts,
            accounts: {
              codex: a.codex || [],
              codexOther: a.codexOther === true,
              codexOtherKind:
                a.codexOtherKind === "key" || a.codexOtherKind === "unreadable"
                  ? a.codexOtherKind
                  : null,
              codexSignedOutHere: a.codexSignedOutHere === true,
              claude: a.claude || [],
              claudeOther: a.claudeOther === true,
              claudeSignedOutHere: a.claudeSignedOutHere === true,
              signoutEnds: a.signoutEnds === true,
            },
            // The local owner can change every account on this machine.
            viewer: by,
            owner: true,
            activeNote:
              "Agents that start after a change use the account set for them; a running agent may switch to it sooner.",
          })
        : answer(res, out);
    }
    if (url.pathname === "/api/signin/tailscale") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.setHeader("allow", "GET, HEAD");
        return send(res, 405, { error: "GET only" });
      }
      const st = await safely(() => tailscale.status(env));
      // A waiting login's link approves the join, so only the owner gets it.
      return send(res, 200, {
        ...st,
        ...(st && "loginUrl" in st && !doorKey ? { loginUrl: null } : {}),
        canJoin: doorKey,
        ...runFacts(env),
      });
    }
    // GitHub and Vercel on this machine (devlogin.mjs): a read, and two writes with an empty body.
    if (DEV_READ.test(url.pathname)) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.setHeader("allow", "GET, HEAD");
        return send(res, 405, { error: "GET only" });
      }
      return send(res, 200, await safely(() => dev.status(DEV_READ.exec(url.pathname)[1], env)));
    }
    if (DEV_ACT.test(url.pathname)) {
      const [, service, v] = DEV_ACT.exec(url.pathname);
      if (req.method !== "POST") {
        res.setHeader("allow", "POST");
        return send(res, 405, { error: "POST only" });
      }
      if (!ORIGINS.has(req.headers.origin || ""))
        return send(res, 403, { error: "This request didn't come from this machine's Studio." });
      if (!/^application\/json\b/i.test(req.headers["content-type"] || ""))
        return send(res, 415, { error: "JSON only" });
      const b = await readBody(req);
      if (b.tooLarge) return send(res, 413, { error: "Too large." });
      if (b.bad) return send(res, 400, { error: "Not JSON." });
      if (!exact(b.json, [])) return send(res, 400, { error: "Expected {}." });
      return send(
        res,
        200,
        await safely(() => (v === "start" ? dev.start(service, env) : dev.signout(service, env))),
      );
    }
    if (url.pathname.startsWith("/api/signin/tailscale/")) {
      const v = url.pathname.slice("/api/signin/tailscale/".length);
      if (v !== "join" && v !== "leave") return send(res, 404, { error: "unknown verb" });
      if (req.method !== "POST") {
        res.setHeader("allow", "POST");
        return send(res, 405, { error: "POST only" });
      }
      if (!doorKey) return send(res, 403, { error: TAILNET_OWNER, kind: "owner_only" });
      if (!ORIGINS.has(req.headers.origin || ""))
        return send(res, 403, { error: "This request didn't come from this machine's Studio." });
      if (!/^application\/json\b/i.test(req.headers["content-type"] || ""))
        return send(res, 415, { error: "JSON only" });
      const b = await readBody(req);
      if (b.tooLarge) return send(res, 413, { error: "Too large." });
      if (b.bad) return send(res, 400, { error: "Not JSON." });
      if (v === "leave")
        return exact(b.json, [])
          ? send(res, 200, { ...(await safely(() => tailscale.leave(env))), ...runFacts(env) })
          : send(res, 400, { error: "Expected {}." });
      if (
        !exact(b.json, [], ["authKey"]) ||
        (b.json.authKey !== undefined && typeof b.json.authKey !== "string")
      )
        return send(res, 400, { error: "Expected {authKey?}." });
      const key = b.json.authKey ?? null;
      b.json.authKey = null; // the key lives only for this call
      return send(res, 200, {
        ...(await safely(() => tailscale.join(env, { authKey: key }))),
        ...runFacts(env),
      });
    }
    const verb = url.pathname.slice("/api/signin/".length);
    const ACCT = { codex: /^codex-[0-9a-f]{12}$/, claude: /^claude-[0-9a-f]{12}$/ }; // a pool account id names its own provider
    if (!["start", "code", "check", "cancel", "use", "remove", "signout"].includes(verb))
      return send(res, 404, { error: "unknown verb" });
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return send(res, 405, { error: "POST only" });
    }
    if (!ORIGINS.has(req.headers.origin || ""))
      return send(res, 403, { error: "This request didn't come from this machine's Studio." });
    if (!/^application\/json\b/i.test(req.headers["content-type"] || ""))
      return send(res, 415, { error: "JSON only" });
    const b = await readBody(req);
    if (b.tooLarge) return send(res, 413, { error: "Too large." });
    if (b.bad) return send(res, 400, { error: "Not JSON." });
    const j = b.json,
      owner = who.owner === true;
    if (verb === "use" || verb === "remove" || verb === "signout") {
      // Sign out of a sign-in that isn't a pool account (an API key, or a Claude sign-in with no account in its config): accountId "other".
      // Sign out only: anyway (exactly true) is the page's second choice after a sign-out that couldn't end the sign-in at the provider:
      // the copies go without ending it. Nowhere else.
      const keys = verb === "signout" ? ["anyway"] : [];
      if (
        !exact(j, ["provider", "accountId"], keys) ||
        (j.anyway !== undefined && j.anyway !== true)
      )
        return send(res, 400, { error: "Expected {provider, accountId} for that provider." });
      const anyway = j.anyway === true ? ["--anyway"] : [];
      if (verb === "signout" && ["claude", "codex"].includes(j.provider) && j.accountId === "other")
        return answer(
          res,
          await call("signout-other", [j.provider, ...anyway], "", process.env, by, owner),
        );
      if (
        !["claude", "codex"].includes(j.provider) ||
        typeof j.accountId !== "string" ||
        !ACCT[j.provider].test(j.accountId)
      )
        return send(res, 400, { error: "Expected {provider, accountId} for that provider." });
      return answer(res, await call(verb, [j.accountId, ...anyway], "", process.env, by, owner));
    }
    if (verb === "start") {
      if (
        !exact(j, ["provider"], ["email", "replaces", "mode", "account"]) ||
        !["claude", "codex"].includes(j.provider) ||
        (j.email !== undefined && typeof j.email !== "string") ||
        (j.replaces !== undefined && (typeof j.replaces !== "string" || !ID.test(j.replaces))) ||
        (j.mode !== undefined && !["add", "reauth"].includes(j.mode)) ||
        (j.account !== undefined &&
          (typeof j.account !== "string" || !ACCT[j.provider]?.test(j.account)))
      )
        return send(res, 400, {
          error: "Expected {provider, email?, replaces?, mode?, account?}.",
        });
      return answer(
        res,
        await call(
          "start",
          [
            j.provider,
            ...(j.email !== undefined ? [j.email] : []),
            ...(j.replaces ? ["--replaces", j.replaces] : []),
            ...(j.mode ? ["--mode", j.mode] : []),
            ...(j.account ? ["--account", j.account] : []),
          ],
          "",
          process.env,
          by,
          owner,
        ),
      );
    }
    if (
      !exact(j, verb === "code" ? ["attemptId", "code"] : ["attemptId"]) ||
      typeof j.attemptId !== "string" ||
      !ID.test(j.attemptId)
    )
      return send(res, 400, {
        error: verb === "code" ? "Expected exactly {attemptId, code}." : "Expected {attemptId}.",
      });
    if (verb === "code") {
      if (typeof j.code !== "string" || j.code.length > 1024 || /[\r\n]/.test(j.code))
        return send(res, 400, { error: "That doesn't look like the full code." });
      const out = await call("submit", [j.attemptId], j.code, process.env, by, owner);
      j.code = null;
      return answer(res, out);
    }
    return answer(
      res,
      await call(
        verb === "cancel" ? "cancel" : "advance",
        [j.attemptId],
        "",
        process.env,
        by,
        owner,
      ),
    );
  };
  return createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent)
        send(res, 500, { state: "unavailable", error: "Something went wrong here. Try again." });
      else res.destroy();
    });
  });
}

const isMain = (() => {
  try {
    return fs.realpathSync(process.argv[1] ?? "") === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (isMain) {
  // Unset, it still starts (so the Studio around it does) and every route answers 503 "isn't set up" from the controller.
  if (!process.env.SIGNIN_HOME || !process.env.SIGNIN_MACHINE)
    console.error(
      "signin-server: SIGNIN_HOME and SIGNIN_MACHINE aren't set; every route answers 503",
    );
  const owner = ownerGate(process.env),
    server = createSigninServer({ owner });
  server.listen(PORT, "127.0.0.1", () =>
    console.log(
      `signin-server on 127.0.0.1:${server.address().port} (machine ${process.env.SIGNIN_MACHINE}; owner gate ${owner.kind})`,
    ),
  );
}
