// Fixture proof for the box sign-in controller, against INVENTED claude/codex CLIs (fixtures/bin).
//
// Each test runs in its own temp home and its OWN tmux server (`tmux -L <unique>`, killed by name at the end), so nothing here
// touches an existing tmux server, a real login, or any account. The fixture CLIs never log a code: claude-stdin.log counts
// submissions by length only.
//
// A code from attempt A pasted into attempt B or onto another box is refused; a second submission to a consumed or
// expired attempt is refused; the reservation is still there afterwards as a code-free receipt.
// Where a case needs two things at once (a paste arriving while a start holds the lock, say), the second runs in a worker thread
// with its own Box, as a second request's process would.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as BS from "../signin-controller.mjs";
import * as FAC from "../vendor/auth-code.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const BIN = path.join(ROOT, "fixtures", "bin");
const CONTROLLER = path.join(ROOT, "signin-controller.mjs");
const hex = (n) => randomBytes(n).toString("hex");
const pause = FAC.sleep;
const read = (p) => fs.readFileSync(p, "utf8");
const readB = (p) => fs.readFileSync(p);
const exists = (p) => fs.existsSync(p);
const lexists = (p) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;
const mode = (p) => fs.statSync(p).mode & 0o777;
const sorted = (xs) => [...xs].sort();
const names = (d) => fs.readdirSync(d);
const globNames = (d, re) => (exists(d) ? names(d).filter((n) => re.test(n)) : []);
const sha12 = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const age = (p, seconds) => {
  const t = Date.now() / 1000 - seconds;
  fs.utimesSync(p, t, t);
};

// The error a call throws, which must be a refusal.
function refused(f) {
  try {
    f();
  } catch (e) {
    assert.ok(e instanceof FAC.Refused, `expected a refusal, got ${e?.stack || e}`);
    return e;
  }
  assert.fail("expected a refusal");
}
async function refusedAsync(f) {
  try {
    await f();
  } catch (e) {
    assert.ok(e instanceof FAC.Refused, `expected a refusal, got ${e?.stack || e}`);
    return e;
  }
  assert.fail("expected a refusal");
}
const start = (
  b,
  provider,
  { email = null, replaces = null, mode: m = "add", account = null, by = null } = {},
) => b.start(provider, email, replaces, m, account, by);

// A stand-in for auth.openai.com/oauth/token on loopback (no test ever reaches OpenAI): a refresh token the fake `codex logout`
// revoked (FIXTURE_HOME/codex-revoked.txt) answers 401 refresh_token_invalidated; any other answers 200 with a
// NEW invented one (a rotation). token-server-mode 'down' answers 503. Every request is counted in this.seen.
class TokenServer {
  constructor(fx, answer = null) {
    this.fx = fx;
    this.seen = [];
    this.server = http.createServer((req, res) => {
      const parts = [];
      req.on("data", (d) => parts.push(d));
      req.on("end", () => {
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}");
        } catch {}
        this.seen.push(body);
        if (answer) return answer(res);
        const at = (n) => path.join(fx, n);
        const m = exists(at("token-server-mode")) ? read(at("token-server-mode")).trim() : "";
        const revoked = new Set(
          exists(at("codex-revoked.txt")) ? read(at("codex-revoked.txt")).split(/\s+/) : [],
        );
        let code, out;
        if (m === "down") [code, out] = [503, { error: "unavailable" }];
        else if (revoked.has(body.refresh_token))
          [code, out] = [401, { error: { code: "refresh_token_invalidated" } }];
        else
          [code, out] = [
            200,
            { access_token: "at-rot-" + hex(3), refresh_token: "rt-rot-" + hex(3), id_token: "" },
          ];
        const b = Buffer.from(JSON.stringify(out));
        res.writeHead(code, { "content-type": "application/json", "content-length": b.length });
        res.end(b);
      });
    });
  }
  async start() {
    await new Promise((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = this.server.address().port;
    return this;
  }
  close() {
    return new Promise((r) => {
      this.server.closeAllConnections?.();
      this.server.close(() => r());
    });
  }
}

class Case {
  static async make() {
    const c = new Case();
    c.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "signin-test-"));
    c.sock = `signin-test-${hex(4)}`;
    c.fx = path.join(c.tmp, "fixture");
    // The homes the box's agents use (bound explicitly), and different ones in the inherited environment, so a test sees
    // which the CLIs actually ran with.
    c.homes = {
      agentHome: path.join(c.tmp, "agent"),
      codexHome: path.join(c.tmp, "agent", ".codex"),
      claudeConfigDir: path.join(c.tmp, "agent", ".claude"),
    };
    // The agents' CODEX_HOME exists, as on a box where Codex has been used (a missing one reads as not signed in without running
    // the CLI; MissingCodexHome covers that case).
    fs.mkdirSync(c.homes.codexHome, { recursive: true });
    fs.mkdirSync(c.fx, { recursive: true });
    c.tokens = await new TokenServer(c.fx).start();
    c.extraServers = [];
    c.env = {
      ...process.env,
      FIXTURE_HOME: c.fx,
      FIXTURE_DEVICE_TIMEOUT: "20",
      HOME: path.join(c.tmp, "decoy"),
      CODEX_HOME: path.join(c.tmp, "decoy", ".codex"),
      CLAUDE_CONFIG_DIR: path.join(c.tmp, "decoy", ".claude"),
      FIXTURE_CODEX_REFRESH: "1",
      SIGNIN_TEST_HOOKS: "1",
      SIGNIN_CODEX_TOKEN_URL: `http://127.0.0.1:${c.tokens.port}/oauth/token`,
    };
    delete c.env.TMUX;
    return c;
  }

  async tearDown() {
    await this.tokens.close();
    for (const s of this.extraServers) await s.close();
    spawnSync("tmux", ["-L", this.sock, "kill-server"], { stdio: "ignore" });
    // tmux leaves its socket file behind: this test's own, by name.
    fs.rmSync(path.join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid()}`, this.sock), {
      force: true,
    });
    try {
      spawnSync("chmod", ["-R", "u+rwX", this.tmp], { stdio: "ignore" });
    } catch {}
    fs.rmSync(this.tmp, { recursive: true, force: true });
  }

  box(name = "box-a", { socket = null, ...env } = {}) {
    return new BS.Box(path.join(this.tmp, name), name, {
      socket: socket || this.sock,
      claude: path.join(BIN, "claude"),
      codex: path.join(BIN, "codex"),
      env: { ...this.env, ...env },
      ...this.homes,
    });
  }

  boxArgs(name = "box-a", extra = {}) {
    return {
      home: path.join(this.tmp, name),
      name,
      opts: {
        socket: this.sock,
        claude: path.join(BIN, "claude"),
        codex: path.join(BIN, "codex"),
        env: { ...this.env },
        ...this.homes,
        ...extra,
      },
    };
  }

  seen() {
    const p = path.join(this.fx, "seen.jsonl");
    return exists(p)
      ? read(p)
          .split("\n")
          .filter(Boolean)
          .map((x) => JSON.parse(x))
      : [];
  }

  stateOf(view) {
    return FAC.urlState(view.link);
  }

  authBytes() {
    return readB(path.join(this.homes.codexHome, "auth.json"));
  }

  submissions() {
    const p = path.join(this.fx, "claude-stdin.log");
    return exists(p) ? read(p).split("\n").filter(Boolean).length : 0;
  }

  noCodeAnywhere(box, code) {
    const inbox = path.join(box.home, "signin-inbox");
    for (const p of [box.handoff, ...globNames(inbox, /\.json$/).map((n) => path.join(inbox, n))])
      assert.ok(!read(p).includes(code), `${path.basename(p)} must never hold the code`);
    assert.ok(!JSON.stringify(box.list()).includes(code));
  }

  // For a command-line test that got a refusal: the answer, the attempt and _exit as this process sees them, and tmux's own words
  // for the login's terminal ("no server running" and "can't find session" are different causes).
  why(out, b, a) {
    const rec = b._get(a.attemptId) || {};
    const r = spawnSync("tmux", ["-L", this.sock, "has-session", "-t", `=${rec.pane}`], {
      encoding: "utf8",
      env: this.env,
    });
    return JSON.stringify({
      answer: out,
      attempt: rec.status,
      exit: b._exit(rec.pane, rec),
      tmux: [r.status, r.stderr.trim()],
    });
  }

  receipt(box, aid) {
    const p = path.join(box.home, "signin-inbox", `${aid}.json`);
    const r = JSON.parse(read(p));
    assert.ok(!("code" in r), "a receipt is code-free");
    assert.equal(mode(p), FAC.RECEIPT_MODE);
    return r;
  }

  waitEnded(b, aid) {
    const end = Date.now() + 10000;
    while (Date.now() < end && b._alive(b._get(aid).pane)) pause(0.2);
  }

  // Every file on this test's machine that still holds needle (the login's own bytes).
  // Everything this test's machine holds (the agents' homes, this provider's home, scratch homes), except the fixture CLIs' own
  // inputs (which name the invented account they sign in as).
  everywhere(needle) {
    const out = [];
    const walk = (d) => {
      let entries;
      try {
        entries = fs.readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (p === this.fx) continue;
        if (e.isDirectory()) walk(p);
        else if (e.isFile() && readB(p).includes(needle)) out.push(path.relative(this.tmp, p));
      }
    };
    walk(this.tmp);
    return out;
  }

  // The controller's command line, as the server runs it.
  runCli(argv, env) {
    const r = spawnSync(process.execPath, [CONTROLLER, ...argv], {
      encoding: "utf8",
      env,
      timeout: 60000,
    });
    const lines = r.stdout.trim().split("\n");
    return JSON.parse(lines[lines.length - 1]);
  }

  cliEnv(home = "h") {
    return {
      PATH: process.env.PATH,
      SIGNIN_HOME: path.join(this.tmp, home),
      SIGNIN_MACHINE: "box-a",
      SIGNIN_TMUX_SOCKET: this.sock,
      FIXTURE_HOME: this.fx,
      SIGNIN_CLAUDE: path.join(BIN, "claude"),
      SIGNIN_CODEX: path.join(BIN, "codex"),
      SIGNIN_AGENT_HOME: this.homes.agentHome,
      SIGNIN_CODEX_HOME: this.homes.codexHome,
      SIGNIN_CLAUDE_CONFIG_DIR: this.homes.claudeConfigDir,
      // The tmux server this test's Box started lives under TMUX_TMPDIR when that is set (as signin-server.mjs passes it on):
      // without it the command line looks in /tmp, finds no login and refuses (it matters wherever TMUX_TMPDIR is set).
      ...(process.env.TMUX_TMPDIR ? { TMUX_TMPDIR: process.env.TMUX_TMPDIR } : {}),
    };
  }

  // The controller's command line, as the server runs it, with a decoy claude/codex on PATH that leave a mark if run.
  runMain(env = {}) {
    const decoy = path.join(this.tmp, "path-bin");
    fs.mkdirSync(decoy, { recursive: true });
    for (const n of ["claude", "codex"])
      fs.writeFileSync(
        path.join(decoy, n),
        `#!/bin/sh\ntouch "${this.tmp}/decoy-${n}-ran"\necho "Logged in"\n`,
        { mode: 0o755 },
      );
    const e = { ...this.cliEnv(), PATH: `${decoy}:${process.env.PATH}`, ...env };
    delete e.TMUX_TMPDIR;
    for (const k of Object.keys(e)) if (e[k] === null) delete e[k];
    return this.runCli(["list"], e);
  }

  // ---- the Codex pool's helpers
  // The next approval signs in as this login: acc is the WORKSPACE id; person the id_token's person (null: one derived from the
  // e-mail; '-': an id_token that names no person).
  asCodex(acc, email, person = null) {
    fs.writeFileSync(
      path.join(this.fx, "codex-account.txt"),
      `${acc} ${email}` + (person ? ` ${person}` : ""),
    );
  }

  approve(b, { mode: m = "add", account = null, by = null, check = true } = {}) {
    const v = start(b, "codex", { mode: m, account, by });
    fs.writeFileSync(path.join(this.fx, "codex-approved"), "");
    this.waitEnded(b, v.attemptId);
    return check ? b.advance(v.attemptId) : v;
  }

  ids(b) {
    return Object.fromEntries(b.accounts().map((a) => [a.accountId, a]));
  }

  pool(b) {
    return sorted(globNames(b._pool(), /\.json$/));
  }

  // Codex auth.json bytes as Codex writes them: tokens.account_id is the WORKSPACE, the id_token names the person ('-': none).
  login(ws, email, person, token = "saved") {
    const claims = {
      email,
      ...(person === "-" ? {} : { "https://api.openai.com/auth": { chatgpt_user_id: person } }),
    };
    return Buffer.from(
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          account_id: ws,
          id_token: b64({ alg: "none" }) + "." + b64(claims) + ".sig",
          invented: token,
        },
      }),
    );
  }

  // ---- the Claude pool's helpers
  asClaude(uuid, email) {
    fs.writeFileSync(path.join(this.fx, "claude-account.txt"), `${uuid} ${email}`);
  }

  approveClaude(b, { mode: m = "add", account = null, by = null, code = "AUTHCODE" } = {}) {
    const v = start(b, "claude", { mode: m, account, by });
    return b.submit(v.attemptId, `${code}#${FAC.urlState(v.link)}`).attempt;
  }

  cdir() {
    return this.homes.claudeConfigDir;
  }

  idsClaude(b) {
    return Object.fromEntries(b.accounts("claude").map((a) => [a.accountId, a]));
  }

  agents() {
    return JSON.parse(read(path.join(this.cdir(), ".claude.json"))).oauthAccount.emailAddress;
  }

  lockPath() {
    return fs.realpathSync(path.join(this.cdir(), ".claude.json")) + ".lock";
  }

  // A second request's work, in a worker thread with its own Box over the same homes (as another process would be).
  worker(boxArgs, call, args = []) {
    const code = `
      const { parentPort, workerData } = require("node:worker_threads");
      (async () => {
        const BS = await import(workerData.url);
        const { home, name, opts } = workerData.box;
        const b = new BS.Box(home, name, opts);
        try { parentPort.postMessage({ ok: b[workerData.call](...workerData.args) }); }
        catch (e) { parentPort.postMessage({ refused: e instanceof (await import(workerData.fac)).Refused ? e.code : null, error: String(e) }); }
      })();`;
    const w = new Worker(code, {
      eval: true,
      workerData: {
        url: pathToFileURL(CONTROLLER).href,
        fac: pathToFileURL(path.join(ROOT, "vendor", "auth-code.mjs")).href,
        box: boxArgs,
        call,
        args,
      },
    });
    return new Promise((resolve, reject) => {
      w.once("message", (m) => {
        resolve(m);
        w.terminate();
      });
      w.once("error", reject);
    });
  }
}

// One test with its own temp home, tmux server and token endpoint, cleaned up however it ends.
const it = (name, fn) =>
  test(name, async (t) => {
    const c = await Case.make();
    try {
      await fn(c, t);
    } finally {
      await c.tearDown();
    }
  });

describe("Claude", () => {
  it("claude signs in from a pasted code once", (c) => {
    const b = c.box();
    const v = start(b, "claude");
    assert.deepEqual(
      [v.status, v.flow, v.takesPastedCode],
      ["waiting", "browser-code-return", true],
    );
    const code = `AUTHCODE#${c.stateOf(v)}`;
    const r = b.submit(v.attemptId, code);
    assert.equal(r.result, "received");
    assert.equal(r.attempt.status, "verified");
    assert.equal(r.attempt.account, "owner@example.invalid");
    assert.equal(r.attempt.link, null, "a settled attempt no longer serves its link");
    assert.equal(c.submissions(), 1, "typed into the login exactly once");
    assert.equal(c.receipt(b, v.attemptId).state, "consumed");
    c.noCodeAnywhere(b, code);
    assert.equal(b.advance(v.attemptId).status, "verified");
    assert.equal(c.submissions(), 1, "no replay");
  });

  it("a code from attempt A is refused by attempt B and by another box", (c) => {
    const aBox = c.box("box-a"),
      other = c.box("box-b");
    const A = start(aBox, "claude"),
      codeA = `AUTHCODE#${c.stateOf(A)}`;
    const B = start(other, "claude");
    const e = refused(() => other.submit(B.attemptId, codeA));
    assert.equal(e.code, 409);
    assert.match(e.message, /different sign-in/);
    assert.ok(
      !exists(path.join(other.home, "signin-inbox", `${B.attemptId}.json`)),
      "nothing was stored on box B",
    );
    // On the same box, a new attempt supersedes A; A's code is refused by the new attempt too.
    const A2 = start(aBox, "claude");
    assert.equal(refused(() => aBox.submit(A2.attemptId, codeA)).code, 409);
    assert.equal(aBox.list().find((x) => x.attemptId === A.attemptId).status, "superseded");
    refused(() => aBox.submit(A.attemptId, codeA)); // the superseded attempt takes nothing
    assert.equal(c.submissions(), 0, "no login was ever typed into");
  });

  it("a second submission to a consumed attempt is refused and the receipt stays", (c) => {
    const b = c.box(),
      v = start(b, "claude"),
      code = `AUTHCODE#${c.stateOf(v)}`;
    b.submit(v.attemptId, code);
    assert.equal(refused(() => b.submit(v.attemptId, code)).code, 409);
    assert.equal(c.receipt(b, v.attemptId).state, "consumed");
    assert.equal(c.submissions(), 1);
  });

  it("a code that arrives as its login ends is redacted at once, never left on disk for a later sweep", (c) => {
    const b = c.box(),
      v = start(b, "claude"),
      code = `AUTHCODE#${c.stateOf(v)}`;
    // The login stops a moment before the paste lands: the attempt still reads waiting, so the module stores the code.
    b._end(b._get(v.attemptId).pane);
    const r = b.submit(v.attemptId, code);
    assert.deepEqual([r.attempt.status, r.attempt.reason], ["failed", "login_process_ended"]);
    const rec = c.receipt(b, v.attemptId);
    assert.equal(
      rec.state,
      "expired",
      "the stored code became a code-free receipt with the answer",
    );
    assert.ok(!JSON.stringify(rec).includes(code), "no code left in the file");
    assert.equal(c.submissions(), 0, "nothing was typed");
  });

  it("the page's read redacts an unclaimed code of a settled attempt at once", (c) => {
    const t = [Date.now() / 1000],
      b = c.box();
    b.clock = () => t[0];
    const v = start(b, "claude"),
      code = `AUTHCODE#${c.stateOf(v)}`;
    // Stored, then the attempt is canceled by a start that replaces it before anything consumes the code.
    new FAC.AuthCode({ clock: b.clock, handoff: b.handoff }).submit({
      attemptId: v.attemptId,
      code,
    });
    b._update(v.attemptId, { status: "canceled" });
    b.expireOpen();
    assert.equal(
      c.receipt(b, v.attemptId).state,
      "expired",
      "a settled attempt's code is redacted on the read",
    );
    assert.equal(c.submissions(), 0);
  });

  it("the page's read redacts a code left unclaimed past the limit, without an operator's sweep", (c) => {
    const t = [Date.now() / 1000],
      b = c.box();
    b.clock = () => t[0];
    const v = start(b, "claude"),
      code = `AUTHCODE#${c.stateOf(v)}`;
    new FAC.AuthCode({ clock: b.clock, handoff: b.handoff }).submit({
      attemptId: v.attemptId,
      code,
    });
    t[0] += FAC.EXPIRE_AFTER_S + 1;
    b.expireOpen();
    assert.equal(c.receipt(b, v.attemptId).state, "expired");
    assert.equal(c.submissions(), 0);
  });

  it("an inbox that isn't safe to use never takes the Sign-ins page down: the read carries on", (c) => {
    const b = c.box(),
      v = start(b, "claude");
    const inbox = FAC.inboxDir(b.handoff);
    fs.mkdirSync(inbox, { recursive: true });
    fs.chmodSync(inbox, 0o755); // not 0700: the module refuses to use it
    b._update(v.attemptId, { status: "canceled" });
    assert.doesNotThrow(() => b.expireOpen(), "the page's read still answers");
    assert.ok(
      b.list().some((x) => x.attemptId === v.attemptId),
      "and lists its sign-ins",
    );
  });

  it("an unclaimed code expires into a receipt and the attempt fails code_not_picked_up", (c) => {
    const t = [Date.now() / 1000],
      b = c.box();
    b.clock = () => t[0];
    const v = start(b, "claude"),
      code = `AUTHCODE#${c.stateOf(v)}`;
    // The code arrives but the controller never runs (a crash between the paste and advance()).
    new FAC.AuthCode({ clock: b.clock, handoff: b.handoff }).submit({
      attemptId: v.attemptId,
      code,
    });
    t[0] += FAC.EXPIRE_AFTER_S + 1;
    assert.equal(b.sweep().expired, 1);
    assert.equal(c.receipt(b, v.attemptId).state, "expired");
    const a = b.list().find((x) => x.attemptId === v.attemptId);
    assert.deepEqual([a.status, a.reason], ["failed", "code_not_picked_up"]);
    refused(() => b.submit(v.attemptId, code));
    assert.equal(c.submissions(), 0);
    c.noCodeAnywhere(b, code);
  });

  it("a wrong code fails code_rejected once and is never replayed", (c) => {
    const b = c.box(),
      v = start(b, "claude"),
      code = `WRONGCODE#${c.stateOf(v)}`;
    const r = b.submit(v.attemptId, code);
    assert.deepEqual([r.attempt.status, r.attempt.reason], ["failed", "code_rejected"]);
    b.advance(v.attemptId);
    b.reconcile(v.attemptId);
    assert.equal(c.submissions(), 1, "one submission, however often the controller runs");
  });

  it("signed in as another account is reported never logged out", (c) => {
    const b = c.box("box-a", { FIXTURE_ACCOUNT: "someone-else@example.invalid" });
    const v = start(b, "claude", { email: "owner@example.invalid" });
    const r = b.submit(v.attemptId, `AUTHCODE#${c.stateOf(v)}`).attempt;
    assert.deepEqual(
      [r.status, r.reason, r.account],
      ["failed", "signed_in_as_other_account", "someone-else@example.invalid"],
    );
    assert.deepEqual(
      b._status("claude"),
      [false, null],
      "the wrong account's login ran in its own scratch: nothing was saved or replaced",
    );
    assert.deepEqual(b.accounts("claude"), [], "and nothing was added");
  });

  it("an unknown status stays verifying and types nothing", (c) => {
    const b = c.box(),
      v = start(b, "claude");
    b._update(v.attemptId, { status: "verifying", verifyingAt: BS.iso() });
    b.bins.claude = path.join(c.tmp, "missing-cli");
    assert.equal(b.reconcile(v.attemptId).status, "verifying");
    assert.equal(b.advance(v.attemptId).status, "verifying");
    assert.equal(c.submissions(), 0);
  });

  it("a login that never shows a link fails login_process_ended", (c) => {
    const b = c.box();
    b.bins.claude = "/usr/bin/true";
    const v = start(b, "claude");
    assert.deepEqual([v.status, v.reason], ["failed", "login_process_ended"]);
  });

  it("the view never serves a raw reason", (c) => {
    const b = c.box(),
      v = start(b, "claude");
    b._update(v.attemptId, { status: "failed", failure: { reason: "Traceback: secret stuff" } });
    assert.equal(b.list().find((x) => x.attemptId === v.attemptId).reason, "failed");
  });
});

// The verdict is THIS login's own result, never the box's pre-existing sign-in.
describe("Completion", () => {
  const signedInBefore = (c, account = "owner@example.invalid") => {
    const d = c.homes.claudeConfigDir; // an existing sign-in, in the CLI's own files
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(
      path.join(d, ".claude.json"),
      JSON.stringify({
        oauthAccount: {
          accountUuid: "uuid-before",
          organizationUuid: "org-invented",
          emailAddress: account,
        },
      }),
    );
    fs.writeFileSync(
      path.join(d, ".credentials.json"),
      '{"claudeAiOauth": {"accessToken": "invented-before"}}',
    );
  };

  it("CONTROL old matching sign in never verifies a running login", (c) => {
    signedInBefore(c);
    const b = c.box(),
      v = start(b, "claude", { email: "owner@example.invalid" });
    b._update(v.attemptId, { status: "verifying", verifyingAt: BS.iso() }); // e.g. a controller that crashed after step 2
    assert.equal(
      b.reconcile(v.attemptId).status,
      "verifying",
      "the login is still running: not verified",
    );
    assert.ok(b._alive(b._get(v.attemptId).pane), "its terminal is left alone");
    assert.equal(c.submissions(), 0);
  });

  it("CONTROL old other sign in never fails a running login", (c) => {
    signedInBefore(c, "someone-else@example.invalid");
    const b = c.box(),
      v = start(b, "claude", { email: "owner@example.invalid" });
    b._update(v.attemptId, { status: "verifying", verifyingAt: BS.iso() });
    assert.equal(b.reconcile(v.attemptId).status, "verifying");
  });

  it("CONTROL a rejected code is code_rejected even when the box was already signed in", (c) => {
    signedInBefore(c);
    const b = c.box(),
      v = start(b, "claude", { email: "owner@example.invalid" });
    const r = b.submit(v.attemptId, `BADCODE#${c.stateOf(v)}`).attempt;
    assert.deepEqual([r.status, r.reason], ["failed", "code_rejected"]);
    const cur = b.current().claude;
    assert.deepEqual(
      [cur.signedIn, cur.account],
      [true, "owner@example.invalid"],
      "the earlier sign-in is still what the box uses",
    );
    assert.equal(c.submissions(), 1);
  });

  it("current is what the box is signed in as not the latest attempt", (c) => {
    signedInBefore(c, "someone-else@example.invalid");
    const b = c.box();
    const v = start(b, "claude", { email: "owner@example.invalid" });
    b.submit(v.attemptId, `BADCODE#${c.stateOf(v)}`);
    const cur = b.current();
    assert.deepEqual(
      [cur.claude.signedIn, cur.claude.account],
      [true, "someone-else@example.invalid"],
    );
    assert.equal(cur.codex.signedIn, false);
  });
});

describe("Codex", () => {
  it("codex device auth shows a link and a code and takes nothing back", (c) => {
    const b = c.box();
    const v = start(b, "codex");
    assert.deepEqual([v.status, v.flow, v.takesPastedCode], ["waiting", "device-auth", false]);
    assert.ok(v.link.startsWith("https://auth.openai.com/"));
    assert.equal(v.userCode, "WXYZ-12345");
    assert.equal(refused(() => b.submit(v.attemptId, "AUTHCODE#whatever")).code, 409);
    assert.equal(b.advance(v.attemptId).status, "waiting", "still waiting for the person");
    fs.writeFileSync(path.join(c.fx, "codex-approved"), ""); // the person approves on OpenAI's page
    c.waitEnded(b, v.attemptId);
    const r = b.advance(v.attemptId);
    assert.equal(r.status, "verified");
    // Codex's status names no account, but its token does: the pool labels the account with its e-mail claim.
    assert.deepEqual(
      [r.account, r.accountId, r.mode],
      ["one@example.invalid", BS.accountOf(c.authBytes())[0], "add"],
    );
    assert.equal(r.userCode, null);
    assert.equal(r.link, null);
  });

  it("codex device code expiry fails login_process_ended", (c) => {
    const b = c.box("box-a", { FIXTURE_DEVICE_TIMEOUT: "0.5" });
    const v = start(b, "codex");
    pause(1.5);
    assert.equal(b.advance(v.attemptId).reason, "login_process_ended");
  });
});

describe("CodexUnknown", () => {
  it("CONTROL codex unknown status after success stays verifying with its terminal", (c) => {
    const b = c.box(),
      v = start(b, "codex");
    fs.writeFileSync(path.join(c.fx, "codex-approved"), "");
    c.waitEnded(b, v.attemptId);
    const good = b.bins.codex;
    b.bins.codex = path.join(c.tmp, "missing-cli"); // the status check can't run
    const r = b.advance(v.attemptId);
    assert.equal(r.status, "verifying", "unknown is never a failure");
    assert.ok(b._exists(b._get(v.attemptId).pane), "the terminal is kept for the later check");
    b.bins.codex = good;
    assert.equal(b.advance(v.attemptId).status, "verified", "a later check settles it");
    assert.ok(!b._exists(b._get(v.attemptId).pane));
  });
});

describe("Isolation", () => {
  it("logins run only on the controllers own tmux socket", (c) => {
    const b = c.box(),
      v = start(b, "claude");
    const pane = b._get(v.attemptId).pane;
    assert.ok(b._alive(pane));
    // A stand-in for the tmux server the agent seats live on: a running server of its own, on its own socket (this test never
    // touches the machine's shared server), which must never see the login.
    const agents = `${c.sock}-agents`;
    const tmux = (...args) =>
      spawnSync("tmux", ["-L", agents, ...args], { env: c.env, stdio: "ignore" });
    try {
      assert.equal(
        tmux("new-session", "-d", "-s", "seat").status,
        0,
        "the stand-in agents' server runs",
      );
      assert.notEqual(
        tmux("has-session", "-t", `=${pane}`).status,
        0,
        "the login isn't on the agents' tmux server",
      );
      assert.equal(
        tmux("has-session", "-t", "=seat").status,
        0,
        "CONTROL: a session there is found there",
      );
    } finally {
      tmux("kill-server");
      fs.rmSync(path.join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid()}`, agents), {
        force: true,
      });
    }
  });
});

// The sign-in lands in the homes the box's agents read, run by the programs they run, or nothing runs.
describe("Bindings", () => {
  const bound = (c, rows, what) => {
    const want = {
      HOME: c.homes.agentHome,
      CODEX_HOME: c.homes.codexHome,
      CLAUDE_CONFIG_DIR: c.homes.claudeConfigDir,
    };
    const got = rows.filter((r) => r.what === what);
    assert.ok(got.length, `${what} ran`);
    for (const r of got)
      assert.deepEqual(
        Object.fromEntries(Object.keys(want).map((k) => [k, r[k]])),
        want,
        `${what} ran in the bound homes, not the inherited ones`,
      );
  };

  it("CONTROL status checks and logins run in the bound homes", (c) => {
    const b = c.box(),
      v = start(b, "claude");
    b.submit(v.attemptId, `AUTHCODE#${c.stateOf(v)}`);
    const cx = start(b, "codex");
    fs.writeFileSync(path.join(c.fx, "codex-approved"), "");
    c.waitEnded(b, cx.attemptId);
    assert.equal(b.advance(cx.attemptId).status, "verified");
    const rows = c.seen();
    bound(c, rows, "codex status");
    // Claude's status runs in the bound homes, and once in that login's own scratch to verify THIS login (nothing inherited).
    const st = rows.filter((r) => r.what === "claude status");
    const dirs = new Set([c.homes.claudeConfigDir, b._scratch(v.attemptId, "claude")]);
    assert.ok(
      st.length &&
        st.every(
          (r) =>
            r.HOME === c.homes.agentHome &&
            r.CODEX_HOME === c.homes.codexHome &&
            dirs.has(r.CLAUDE_CONFIG_DIR),
        ),
      JSON.stringify(st),
    );
    assert.ok(st.some((r) => r.CLAUDE_CONFIG_DIR === c.homes.claudeConfigDir));
    // The Codex LOGIN runs in its attempt's own scratch CODEX_HOME (its CLI deletes auth.json as it starts), with the agents' HOME;
    // the new auth.json lands in the agents' CODEX_HOME only after it succeeded (Preserve, below).
    const login = rows.filter((r) => r.what === "codex login");
    assert.ok(
      login.length &&
        login.every(
          (r) => r.HOME === c.homes.agentHome && r.CODEX_HOME === b._scratch(cx.attemptId),
        ),
      JSON.stringify(login),
    );
    assert.ok(fs.statSync(path.join(c.homes.codexHome, "auth.json")).isFile());
    // The Claude LOGIN likewise runs in its own scratch CLAUDE_CONFIG_DIR (agents' HOME and CODEX_HOME); its sign-in lands in the
    // agents' CLAUDE_CONFIG_DIR only once it succeeded as the right account.
    const cl = rows.filter((r) => r.what === "claude login");
    assert.ok(
      cl.length &&
        cl.every(
          (r) =>
            r.HOME === c.homes.agentHome &&
            r.CLAUDE_CONFIG_DIR === b._scratch(v.attemptId, "claude"),
        ),
      JSON.stringify(cl),
    );
    assert.ok(fs.statSync(path.join(c.homes.claudeConfigDir, ".credentials.json")).isFile());
  });

  it("the programs and homes must be absolute", (c) => {
    for (const k of ["claude", "codex", "agentHome", "codexHome", "claudeConfigDir"]) {
      const args = {
        claude: path.join(BIN, "claude"),
        codex: path.join(BIN, "codex"),
        ...c.homes,
        [k]: "relative",
      };
      assert.throws(
        () => new BS.Box(path.join(c.tmp, "h"), "box-a", { socket: c.sock, env: c.env, ...args }),
        FAC.ValueError,
      );
    }
  });

  it("a program that isnt installed refuses to start", (c) => {
    const b = c.box();
    b.bins.codex = path.join(c.tmp, "missing-cli");
    const e = refused(() => start(b, "codex"));
    assert.equal(e.code, 503);
    assert.deepEqual(b.list(), [], "no attempt was recorded");
    assert.equal(e.kind, "not_set_up");
  });

  it("CONTROL without every binding nothing runs and nothing is found on PATH", (c) => {
    assert.ok("current" in c.runMain(), "with all five, the list answers");
    for (const k of ["SIGNIN_HOME", "SIGNIN_MACHINE", ...Object.keys(BS.BINDINGS)]) {
      const bad = ["SIGNIN_CLAUDE", "SIGNIN_CODEX"].includes(k)
        ? "claude"
        : k !== "SIGNIN_MACHINE"
          ? ".codex"
          : "bad box";
      for (const v of [null, "", bad]) {
        const out = c.runMain({ [k]: v });
        assert.equal(out.refused, 503, `${k}=${JSON.stringify(v)} refuses`);
        assert.ok(out.message.includes(k));
        assert.ok(out.message.includes("isn't set up"));
        assert.equal(out.kind, "not_set_up");
      }
    }
    assert.deepEqual(globNames(c.tmp, /^decoy-.*-ran$/), [], "no program was looked up on PATH");
  });
});

// Codex's status words: read from both streams; "Not logged in" is never success, whatever the exit code.
describe("CodexStatus", () => {
  const status = (c, words, env = {}) => {
    if (words !== null) fs.writeFileSync(path.join(c.fx, "codex-status.txt"), words);
    return c.box("box-a", env)._status("codex");
  };

  it("CONTROL not logged in with exit 0 is not signed in", (c) => {
    assert.deepEqual(status(c, "Not logged in"), [false, null]);
  });

  it("not logged in on stderr with exit 1", (c) => {
    assert.deepEqual(status(c, null, { FIXTURE_STATUS_STREAM: "stderr" }), [false, null]);
  });

  it("logged in on stderr with exit 0", (c) => {
    assert.deepEqual(status(c, "Logged in using ChatGPT", { FIXTURE_STATUS_STREAM: "stderr" }), [
      true,
      null,
    ]);
  });

  it("logged in words with a failing exit are unknown", (c) => {
    assert.deepEqual(status(c, "Logged in using ChatGPT", { FIXTURE_STATUS_EXIT: "1" }), [
      null,
      null,
    ]);
  });

  it("words it doesnt recognise are unknown", (c) => {
    assert.deepEqual(status(c, "Something else entirely"), [null, null]);
  });

  it("claude status that isnt json is unknown", (c) => {
    const b = c.box();
    b.bins.claude = "/usr/bin/true";
    assert.deepEqual(b._status("claude"), [null, null]);
  });
});

// An expired open sign-in is settled on read so the owner can start again.
describe("Expiry", () => {
  const later = (b, s = BS.LINK_TTL_S + 1) => {
    const t = [Date.now() / 1000 + s];
    b.clock = () => t[0];
  };

  it("CONTROL an expired claude attempt is settled and a fresh start works", (c) => {
    const b = c.box(),
      v = start(b, "claude"),
      pane = b._get(v.attemptId).pane;
    const cx = start(b, "codex"),
      other = b._get(cx.attemptId).pane; // another open sign-in, not expired
    assert.ok(b._alive(pane));
    b._update(v.attemptId, { expiresAt: BS.iso(Date.now() / 1000 - 60) });
    b.expireOpen();
    assert.ok(b._alive(other), "only that attempt's own terminal ends");
    assert.equal(b._get(cx.attemptId).status, "waiting");
    const a = b.list().find((x) => x.attemptId === v.attemptId);
    assert.deepEqual([a.status, a.reason, a.link], ["failed", "login_process_ended", null]);
    assert.ok(!b._exists(pane), "its own login was ended");
    assert.equal(c.submissions(), 0, "nothing was typed");
    b.clock = () => Date.now() / 1000;
    const w = start(b, "claude");
    assert.equal(w.status, "waiting");
    assert.ok(
      b.list().some((x) => x.attemptId === v.attemptId),
      "the old attempt stays in the history",
    );
  });

  it("an unexpired attempt is left alone", (c) => {
    const b = c.box(),
      v = start(b, "claude");
    b.expireOpen();
    assert.equal(b._get(v.attemptId).status, "waiting");
    assert.ok(b._alive(b._get(v.attemptId).pane));
  });

  it("an approved but unchecked codex attempt past expiry is verified not failed", (c) => {
    const b = c.box(),
      v = start(b, "codex");
    fs.writeFileSync(path.join(c.fx, "codex-approved"), "");
    c.waitEnded(b, v.attemptId);
    later(b);
    b.expireOpen();
    assert.equal(b._get(v.attemptId).status, "verified");
  });

  it("an unapproved codex attempt past expiry fails and its login ends", (c) => {
    const b = c.box(),
      v = start(b, "codex"),
      pane = b._get(v.attemptId).pane;
    later(b);
    b.expireOpen();
    const a = b._get(v.attemptId);
    assert.deepEqual([a.status, a.failure.reason], ["failed", "login_process_ended"]);
    assert.ok(!b._exists(pane));
  });

  it("CONTROL the pages read settles it through the real command", (c) => {
    const b = c.box("h"),
      v = start(b, "claude");
    b._update(v.attemptId, { expiresAt: BS.iso(Date.now() / 1000 - 60) }); // its link expired a minute ago
    const out = c.runMain();
    const a = out.attempts.find((x) => x.attemptId === v.attemptId);
    assert.deepEqual([a.status, a.reason], ["failed", "login_process_ended"]);
  });
});

// A settled state is written only from the state that settle read: two reads at once agree, and a terminal state never goes back
// when two GETs snapshot an expired, approved Codex attempt, the second must not write verifying over verified.
describe("SettleOnce", () => {
  it("CONTROL a stale second codex settle never overwrites verified", (c) => {
    fs.writeFileSync(path.join(c.fx, "codex-status.txt"), "Logged in using ChatGPT"); // signed in before
    const b = c.box(),
      v = start(b, "codex");
    assert.ok(b._get(v.attemptId).priorSignedIn);
    fs.writeFileSync(path.join(c.fx, "codex-approved"), "");
    c.waitEnded(b, v.attemptId);
    const first = b._get(v.attemptId),
      second = b._get(v.attemptId); // two reads' snapshots, both 'waiting'
    assert.equal(b._advanceCodex(first).status, "verified"); // the first ends the login and verifies
    assert.equal(b._advanceCodex(second).status, "verified", "the second answers what is true now");
    const a = b._get(v.attemptId);
    assert.equal(a.status, "verified");
    assert.equal(a.verifyingAt ?? null, null, "never moved back to verifying");
  });

  it("two expiry reads at once agree", (c) => {
    fs.writeFileSync(path.join(c.fx, "codex-status.txt"), "Logged in using ChatGPT");
    const b = c.box(),
      v = start(b, "codex");
    fs.writeFileSync(path.join(c.fx, "codex-approved"), "");
    c.waitEnded(b, v.attemptId);
    b._update(v.attemptId, { expiresAt: BS.iso(Date.now() / 1000 - 60) });
    const snap = b._get(v.attemptId);
    b.expireOpen();
    b._advanceCodex(snap); // a late reader with the old snapshot
    b.expireOpen();
    assert.equal(b._get(v.attemptId).status, "verified");
  });

  it("a stale claude advance never consumes or types after another settle", (c) => {
    const b = c.box(),
      v = start(b, "claude");
    const stale = { ...b._get(v.attemptId) };
    b._update(v.attemptId, { expiresAt: BS.iso(Date.now() / 1000 - 60) });
    b.expireOpen(); // an expiry read settles it first
    assert.equal(b._get(v.attemptId).status, "failed");
    const out = b.advance(v.attemptId);
    assert.equal(out.status, "failed");
    assert.equal(c.submissions(), 0);
    assert.equal(
      b._settle(v.attemptId, "waiting", { status: "verifying" })[1],
      false,
      "a terminal state is never left by a stale settle",
    );
    assert.equal(stale.status, "waiting");
  });
});

// A machine using Claude: SIGNIN_CODEX_HOME names a folder nobody has made (no Codex sign-in yet). The CLI errors there, which read
// as 'couldn't check'. A missing home is simply not signed in, and the first Codex sign-in creates it.
describe("MissingCodexHome", () => {
  it("a missing codex home is not signed in and a sign in creates it", (c) => {
    const gone = path.join(c.tmp, "never-made", ".codex");
    const b = new BS.Box(path.join(c.tmp, "mh"), "mh", {
      socket: c.sock,
      claude: path.join(BIN, "claude"),
      codex: path.join(BIN, "codex"),
      env: c.env,
      ...c.homes,
      codexHome: gone,
    });
    assert.deepEqual(b._status("codex"), [false, null]);
    assert.ok(!exists(gone), "reading never makes it");
    assert.equal(b.current().codex.signedIn, false);
  });
});

// Starting a new sign-in replaces exactly the open, waiting attempt, or starts nothing.
describe("StartAgain", () => {
  it("codex a new sign in replaces exactly the open one", (c) => {
    const b = c.box(),
      a = start(b, "codex"),
      pane = b._get(a.attemptId).pane;
    const n = start(b, "codex", { replaces: a.attemptId });
    assert.equal(n.status, "waiting");
    assert.notEqual(n.attemptId, a.attemptId);
    assert.ok(n.link.startsWith("https://auth.openai.com/"));
    assert.ok(n.userCode);
    const old = b._get(a.attemptId);
    assert.deepEqual([old.status, old.userCode, old.verificationUrl], ["superseded", null, null]);
    assert.ok(!b._exists(pane), "the old login's own terminal ended");
    assert.ok(
      b.list().some((x) => x.attemptId === a.attemptId),
      "the old attempt stays in the history",
    );
  });

  it("CONTROL an approved but unchecked codex sign in is settled never thrown away", (c) => {
    const b = c.box(),
      a = start(b, "codex");
    fs.writeFileSync(path.join(c.fx, "codex-approved"), "");
    c.waitEnded(b, a.attemptId);
    const e = refused(() => start(b, "codex", { replaces: a.attemptId }));
    assert.deepEqual([e.code, e.message], [409, BS.CHANGED]);
    assert.equal(b._get(a.attemptId).status, "verified", "the approval was kept");
    assert.deepEqual(
      b
        .list()
        .filter((x) => x.provider === "codex")
        .map((x) => x.attemptId),
      [a.attemptId],
      "nothing was started",
    );
  });

  it("CONTROL a replaced or settled attempt starts nothing", (c) => {
    const b = c.box(),
      a = start(b, "codex"),
      n = start(b, "codex"); // a second press elsewhere already replaced it
    assert.equal(refused(() => start(b, "codex", { replaces: a.attemptId })).code, 409);
    assert.equal(
      refused(() => start(b, "codex", { replaces: "box-a-codex-20000101T000000Z-000000" })).code,
      404,
      'an attempt that never existed is not "changed"',
    );
    assert.equal(b._get(n.attemptId).status, "waiting", "the newer open one is untouched");
    assert.ok(b._alive(b._get(n.attemptId).pane));
    const v = b._update(n.attemptId, { status: "verifying" }); // an attempt that is finishing is never replaced
    refused(() => start(b, "codex", { replaces: v.attemptId }));
    assert.equal(
      refused(() => start(b, "claude", { replaces: n.attemptId })).code,
      404,
      "another provider's attempt is not this one",
    );
    assert.equal(b.list().length, 2);
  });

  it("a sign in that ended on its own is replaced too", (c) => {
    // The device login ended (fixture timeout) between the page's read and the press; refusing that press
    // would have left the owner with no new sign-in. A failed newest attempt is the one they meant.
    const b = c.box("box-a", { FIXTURE_DEVICE_TIMEOUT: "0.5" }),
      a = start(b, "codex");
    c.waitEnded(b, a.attemptId);
    assert.equal(b.advance(a.attemptId).status, "failed");
    const n = start(b, "codex", { replaces: a.attemptId });
    assert.equal(n.status, "waiting");
    assert.equal(b._get(a.attemptId).status, "failed", "its own result stays");
  });

  it("CONTROL an approval that lands after the first read is kept for Check", (c) => {
    // The read before the lock saw the login running; the owner approved, the login ended, and the
    // locked section still saw 'waiting'. The locked section now looks at the login itself.
    const b = c.box(),
      a = start(b, "codex");
    b._advanceCodex = (x) => b.view(x); // the earlier read: it saw the login still running
    fs.writeFileSync(path.join(c.fx, "codex-approved"), "");
    c.waitEnded(b, a.attemptId);
    assert.equal(refused(() => start(b, "codex", { replaces: a.attemptId })).code, 409);
    assert.equal(b._get(a.attemptId).status, "waiting");
    assert.ok(b._exists(b._get(a.attemptId).pane), "its result kept");
    delete b._advanceCodex;
    assert.equal(b.advance(a.attemptId).status, "verified", "Check settles it");
  });

  it("CONTROL a pasted claude code already taken in is never discarded", (c) => {
    const b = c.box(),
      a = start(b, "claude");
    new FAC.AuthCode({ clock: b.clock, handoff: b.handoff }).submit({
      attemptId: a.attemptId,
      code: `AUTHCODE#${c.stateOf(a)}`,
    });
    assert.equal(refused(() => start(b, "claude", { replaces: a.attemptId })).code, 409);
    assert.equal(b._get(a.attemptId).status, "waiting");
  });

  it("CONTROL a code arriving while a restart retires its attempt is refused never stranded", async (c) => {
    // The code was admitted after the restart's inbox check and before its supersede write (the module
    // stores codes under its own inbox lock), so it was 'received' for an attempt that was then superseded and never consumed.
    const b = c.box(),
      a = start(b, "claude"),
      code = `AUTHCODE#${c.stateOf(a)}`;
    let got = null;
    const realEnd = b._end.bind(b);
    b._end = (pane) => {
      if (!got) {
        got = c.worker(c.boxArgs(), "submit", [a.attemptId, code]);
        pause(0.5); // the paste arrives now
      }
      realEnd(pane);
    };
    const n = start(b, "claude", { replaces: a.attemptId });
    const r = await got;
    assert.equal(n.status, "waiting");
    assert.equal(b._get(a.attemptId).status, "superseded");
    assert.equal(r.refused, 409, `the late paste is refused: ${JSON.stringify(r)}`);
    assert.ok(
      !exists(path.join(FAC.inboxDir(b.handoff), `${a.attemptId}.json`)),
      "no stranded code",
    );
    assert.equal(c.submissions(), 0);
  });

  // The --email the newest Claude login was given (null: no login hint).
  const loginEmail = (c) => {
    const a = c
      .seen()
      .filter((r) => r.what === "claude login")
      .map((r) => r.argv)
      .pop();
    return a.includes("--email") ? a[a.indexOf("--email") + 1] : null;
  };

  it("claude a new sign in keeps the account the owner named", (c) => {
    const b = c.box(),
      a = start(b, "claude", { email: "owner@example.invalid" }),
      n = start(b, "claude", { replaces: a.attemptId });
    assert.deepEqual([n.status, n.intendedAccount], ["waiting", "owner@example.invalid"]);
    assert.equal(b._get(a.attemptId).status, "superseded");
    assert.equal(
      loginEmail(c),
      "owner@example.invalid",
      "the field absent: the old address is the login hint",
    );
  });

  it("claude a new sign in takes a changed or cleared e mail", (c) => {
    // A mistyped e-mail was stuck until the link expired: a restart with no e-mail reuses it, and '' was refused.
    const b = c.box(),
      a = start(b, "claude", { email: "typo@example.invalid" });
    assert.equal(loginEmail(c), "typo@example.invalid");
    const n = start(b, "claude", { email: "owner@example.invalid", replaces: a.attemptId });
    assert.deepEqual(
      [n.intendedAccount, loginEmail(c)],
      ["owner@example.invalid", "owner@example.invalid"],
      "a changed address replaces it",
    );
    const cl = start(b, "claude", { email: "", replaces: n.attemptId });
    assert.deepEqual(
      [cl.status, cl.intendedAccount, loginEmail(c)],
      ["waiting", null, null],
      "cleared: no --email, no hint",
    );
    assert.equal(
      start(b, "claude", { email: "" }).intendedAccount,
      null,
      "'' on a first start is no hint too",
    );
    assert.equal(
      refused(() => start(b, "codex", { email: "" })).code,
      400,
      "Codex takes no e-mail, not even an empty one",
    );
  });

  it("the command line takes replaces and a bad one is refused", (c) => {
    const b = c.box("h"),
      a = start(b, "codex");
    const e = c.cliEnv();
    const run = (...argv) => c.runCli(argv, e);
    const out = run("start", "codex", "--replaces", a.attemptId);
    // A loaded machine can refuse this call. Said in full, with the attempt and its terminal as
    // this process sees them, so the next one names its cause (the "login ended" check: a tmux query that failed, or the login exited).
    assert.equal(out.status, "waiting", c.why(out, b, a));
    assert.equal(b._get(a.attemptId).status, "superseded");
    assert.equal(
      run("start", "codex", "--replaces", a.attemptId).refused,
      409,
      "the same press twice starts one",
    );
    assert.equal(run("start", "codex", "--replaces", "no spaces allowed").refused, 400);
    assert.equal(run("start", "codex", "--replaces").refused, 400);
  });
});

// A Claude sign-in whose browser step failed could only be stopped from the shell: Cancel ends a sign-in that is still waiting for
// its owner (its login and its terminal), and never one whose result is already on its way.
describe("Cancel", () => {
  it("a waiting sign in is canceled its terminal ends and the card can start again", (c) => {
    for (const provider of ["claude", "codex"]) {
      const b = c.box(`box-${provider}`),
        a = start(b, provider),
        pane = b._get(a.attemptId).pane;
      assert.equal(a.canCancel, true, "a waiting sign-in says it can be canceled");
      const v = b.cancel(a.attemptId);
      assert.deepEqual(
        [v.status, v.link, v.userCode, v.canCancel],
        ["canceled", null, null, false],
      );
      const rec = b._get(a.attemptId);
      assert.deepEqual([rec.verificationUrl, rec.userCode], [null, null]);
      assert.ok(!b._exists(pane), "its login's own terminal ended");
      assert.equal(
        b.cancel(a.attemptId).status,
        "canceled",
        "the same press twice is the same answer",
      );
      const n = start(b, provider);
      assert.equal(n.status, "waiting", "a fresh start works after it");
      assert.equal(
        b._get(a.attemptId).status,
        "canceled",
        "and the canceled one stays canceled in the history",
      );
    }
    assert.equal(c.submissions(), 0);
  });

  it("CONTROL only a waiting sign in can be canceled", (c) => {
    const b = c.box(),
      a = start(b, "claude");
    b._update(a.attemptId, { status: "verifying" });
    assert.equal(b.view(b._get(a.attemptId)).canCancel, false);
    assert.equal(refused(() => b.cancel(a.attemptId)).code, 409);
    assert.equal(b._get(a.attemptId).status, "verifying", "a finishing one is left alone");
    assert.ok(b._exists(b._get(a.attemptId).pane));
    assert.equal(refused(() => b.cancel("box-a-claude-20000101T000000Z-000000")).code, 404);
  });

  it("CONTROL an approved but unchecked codex sign in is settled never thrown away", (c) => {
    const b = c.box(),
      a = start(b, "codex");
    fs.writeFileSync(path.join(c.fx, "codex-approved"), "");
    c.waitEnded(b, a.attemptId);
    assert.equal(refused(() => b.cancel(a.attemptId)).code, 409);
    assert.equal(b._get(a.attemptId).status, "verified", "the approval was kept");
  });

  it("CONTROL an approval that lands after the first read is kept for Check", (c) => {
    const b = c.box(),
      a = start(b, "codex");
    b._advanceCodex = (x) => b.view(x); // the earlier read saw the login still running
    fs.writeFileSync(path.join(c.fx, "codex-approved"), "");
    c.waitEnded(b, a.attemptId);
    assert.equal(refused(() => b.cancel(a.attemptId)).code, 409);
    assert.equal(b._get(a.attemptId).status, "waiting");
    delete b._advanceCodex;
    assert.equal(b.advance(a.attemptId).status, "verified", "Check settles it");
  });

  it("CONTROL a pasted claude code already taken in is never discarded", (c) => {
    const b = c.box(),
      a = start(b, "claude");
    new FAC.AuthCode({ clock: b.clock, handoff: b.handoff }).submit({
      attemptId: a.attemptId,
      code: `AUTHCODE#${c.stateOf(a)}`,
    });
    assert.equal(refused(() => b.cancel(a.attemptId)).code, 409);
    assert.equal(b._get(a.attemptId).status, "waiting");
  });

  it("the command line cancels", (c) => {
    const b = c.box("h"),
      a = start(b, "claude");
    const run = (...argv) => c.runCli(argv, c.cliEnv());
    const out = run("cancel", a.attemptId); // can be slow on a loaded machine: said in full (see StartAgain's command-line test)
    assert.equal(out.status, "canceled", c.why(out, b, a));
    assert.equal(run("cancel", "box-a-claude-20000101T000000Z-000000").refused, 404);
  });
});

// The real CLI deletes CODEX_HOME/auth.json as its device login starts, so two unapproved Codex starts could leave a signed-in
// machine signed out. A Codex sign-in never touches the agents' sign-in until a new one has succeeded.
describe("Preserve", () => {
  const auth = (c) => path.join(c.homes.codexHome, "auth.json");
  const signedInBefore = (c) => {
    fs.writeFileSync(auth(c), '{"tokens": {"invented": "existing"}}');
    fs.chmodSync(auth(c), 0o600);
  };

  it("CONTROL an unapproved replaced or expired codex sign in leaves the existing one", (c) => {
    signedInBefore(c);
    const b = c.box("box-a", { FIXTURE_DEVICE_TIMEOUT: "600" });
    const a = start(b, "codex");
    assert.equal(read(auth(c)), '{"tokens": {"invented": "existing"}}', "untouched while waiting");
    assert.equal(b.current().codex.signedIn, true);
    const n = start(b, "codex", { replaces: a.attemptId });
    assert.match(read(auth(c)), /existing/, "untouched by a replace");
    b._update(n.attemptId, { expiresAt: BS.iso(Date.now() / 1000 - 60) });
    b.expireOpen();
    assert.equal(b._get(n.attemptId).status, "failed");
    assert.match(read(auth(c)), /existing/, "untouched by an expiry");
    assert.equal(b.current().codex.signedIn, true);
    assert.deepEqual(
      names(path.join(b.home, "codex-login")),
      [],
      "no scratch home is kept for ended attempts",
    );
  });

  it("an approved first codex sign in is placed atomically 0600 and keeps no copy", (c) => {
    // With the pool, an approved sign-in becomes the agents' sign-in only when there is none; one that is there is kept
    // (Pool). This one is the first: complete file, one rename, 0600, no copy left behind.
    const b = c.box();
    const a = start(b, "codex");
    fs.writeFileSync(path.join(c.fx, "codex-approved"), "");
    c.waitEnded(b, a.attemptId);
    assert.equal(b.advance(a.attemptId).status, "verified");
    assert.match(read(auth(c)), /new-login/);
    assert.equal(mode(auth(c)), 0o600);
    assert.ok(!exists(b._scratch(a.attemptId)), "the scratch copy of the new credentials is gone");
    assert.deepEqual(
      names(path.dirname(auth(c))).filter((n) => n.endsWith(".tmp")),
      [],
    );
  });

  it("CONTROL a login that says it succeeded but wrote nothing never verifies on the old sign in", (c) => {
    signedInBefore(c);
    const b = c.box();
    const a = start(b, "codex");
    fs.writeFileSync(path.join(c.fx, "codex-approved"), "");
    c.waitEnded(b, a.attemptId);
    fs.unlinkSync(path.join(b._scratch(a.attemptId), "auth.json")); // as if it stored its credentials somewhere else
    const r = b.advance(a.attemptId);
    assert.deepEqual([r.status, r.reason], ["failed", "verification_unavailable"]);
    assert.match(read(auth(c)), /existing/, "the existing sign-in stays");
  });

  it("CONTROL a superseded attempts late result never overwrites the newer sign in", (c) => {
    // A's settle read A as open, paused before promoting; B superseded A, was approved and verified; A then
    // promoted its own auth.json over B's.
    const b = c.box();
    const a = start(b, "codex");
    fs.writeFileSync(path.join(c.fx, "codex-approved"), "");
    c.waitEnded(b, a.attemptId);
    fs.writeFileSync(
      path.join(b._scratch(a.attemptId), "auth.json"),
      '{"tokens": {"invented": "attempt-A"}}',
    );
    const stale = { ...b._get(a.attemptId) }; // A's settle read it here, still waiting
    const n = start(b, "codex");
    assert.equal(b._get(a.attemptId).status, "superseded");
    fs.writeFileSync(path.join(c.fx, "codex-approved"), "");
    c.waitEnded(b, n.attemptId);
    assert.equal(b.advance(n.attemptId).status, "verified");
    assert.match(read(auth(c)), /new-login/);
    assert.equal(b._advanceCodex(stale).status, "superseded"); // A's paused settle resumes
    assert.match(read(auth(c)), /new-login/, "B's sign-in stays");
    assert.doesNotMatch(read(auth(c)), /attempt-A/);
  });

  it("CONTROL a page read during a start never removes the new attempts scratch home", async (c) => {
    // A read's cleanup ran while a start had created its scratch home but not yet published its attempt.
    fs.writeFileSync(path.join(c.homes.codexHome, "config.toml"), "x = 1\n");
    const b = c.box("box-a", { FIXTURE_DEVICE_TIMEOUT: "600" });
    const real = b._tmux.bind(b);
    let t = null;
    b._tmux = (...args) => {
      if (args[0] === "new-session" && !t) {
        t = c.worker(
          c.boxArgs("box-a", { env: { ...c.env, FIXTURE_DEVICE_TIMEOUT: "600" } }),
          "expireOpen",
        );
        pause(0.5); // the page's read arrives now
      }
      return real(...args);
    };
    const a = start(b, "codex");
    const r = await t;
    assert.equal(r.error, undefined, JSON.stringify(r));
    assert.equal(a.status, "waiting");
    assert.ok(
      fs.statSync(path.join(b._scratch(a.attemptId), "config.toml")).isFile(),
      "its scratch home and config are still there",
    );
  });

  it("the agents config toml comes along so the login behaves the same", (c) => {
    fs.writeFileSync(
      path.join(c.homes.codexHome, "config.toml"),
      'cli_auth_credentials_store = "file"\n',
    );
    const b = c.box("box-a", { FIXTURE_DEVICE_TIMEOUT: "600" }),
      a = start(b, "codex");
    assert.equal(
      read(path.join(b._scratch(a.attemptId), "config.toml")),
      'cli_auth_credentials_store = "file"\n',
    );
    assert.equal(mode(b._scratch(a.attemptId)), 0o700);
  });
});

// The workspace's Codex accounts are a pool (the trusted workspace; Core's rig auth layout): adding an account keeps every other,
// re-authenticating must be the same account, choosing one keeps the current one's newest tokens, and failure changes nothing.
describe("Pool", () => {
  const codexDir = (c) => c.homes.codexHome;

  it("adding an account keeps the one the seats use and every other", (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b, { by: "first@example.invalid" });
    assert.deepEqual([A.status, A.account], ["verified", "a@example.invalid"]);
    c.asCodex("acct-B", "b@example.invalid");
    const B = c.approve(b, { by: "second@example.invalid" });
    assert.equal(B.status, "verified");
    const acc = c.ids(b);
    assert.deepEqual(sorted(Object.keys(acc)), sorted([A.accountId, B.accountId]));
    assert.notEqual(A.accountId, B.accountId);
    assert.ok(acc[A.accountId].active, "the seats keep A");
    assert.ok(!acc[B.accountId].active);
    assert.deepEqual(
      [acc[A.accountId].addedBy, acc[B.accountId].addedBy],
      ["first@example.invalid", "second@example.invalid"],
      "attribution only",
    );
    assert.equal(BS.accountOf(c.authBytes())[0], A.accountId);
    assert.deepEqual(
      c.pool(b),
      sorted([`${A.accountId}.json`, `${B.accountId}.json`]),
      "Core's rig auth layout",
    );
    for (const n of globNames(b._pool(), /\.json$/))
      assert.equal(mode(path.join(b._pool(), n)), 0o600);
  });

  it("CONTROL a failed or expired add changes no account", (c) => {
    const b = c.box("box-a", { FIXTURE_DEVICE_TIMEOUT: "600" });
    c.asCodex("acct-A", "a@example.invalid");
    c.approve(b);
    const before = [c.authBytes(), c.pool(b)];
    const v = start(b, "codex");
    b._update(v.attemptId, { expiresAt: BS.iso(Date.now() / 1000 - 60) });
    b.expireOpen();
    assert.equal(b._get(v.attemptId).status, "failed");
    assert.deepEqual([c.authBytes(), c.pool(b)], before);
  });

  it("reauthenticating must be the same account", (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    c.asCodex("acct-B", "b@example.invalid");
    let r = c.approve(b, { mode: "reauth", account: A.accountId });
    assert.deepEqual(
      [r.status, r.reason, r.account],
      ["failed", "signed_in_as_other_account", "b@example.invalid"],
    );
    assert.deepEqual(Object.keys(c.ids(b)), [A.accountId], "nothing was added");
    assert.equal(BS.accountOf(c.authBytes())[0], A.accountId);
    c.asCodex("acct-A", "a@example.invalid");
    r = c.approve(b, { mode: "reauth", account: A.accountId });
    assert.equal(r.status, "verified");
    assert.equal(
      refused(() => start(b, "codex", { mode: "reauth", account: "codex-000000000000" })).code,
      404,
    );
    refused(() => start(b, "codex", { mode: "reauth" }));
  });

  it("choosing an account keeps the current ones newest tokens and removing spares the active", (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    c.asCodex("acct-B", "b@example.invalid");
    const B = c.approve(b);
    const cur = path.join(codexDir(c), "auth.json");
    const refreshed = JSON.parse(read(cur));
    refreshed.tokens.invented = "A-refreshed";
    fs.writeFileSync(cur, JSON.stringify(refreshed)); // Codex refreshed A
    const out = b.use(B.accountId);
    assert.equal(out.note, BS.TIMING);
    assert.match(out.note, /may switch to it sooner/);
    assert.equal(BS.accountOf(c.authBytes())[0], B.accountId);
    assert.match(
      read(path.join(b._pool(), `${A.accountId}.json`)),
      /A-refreshed/,
      "A's newest tokens were kept",
    );
    assert.equal(refused(() => b.remove(B.accountId)).code, 409, "the account the seats use stays");
    b.remove(A.accountId);
    assert.deepEqual(Object.keys(c.ids(b)), [B.accountId]);
    assert.equal(refused(() => b.use(A.accountId)).code, 404);
  });

  it("CONTROL a sign in that is there but not a pool account is never replaced", (c) => {
    // An API-key login, bytes that don't parse, a file that can't be read: present is not absent. Neither an
    // add nor a Use replaces it; the new account waits in the pool, and nothing else is adopted or made up.
    const f = path.join(codexDir(c), "auth.json");
    const seeds = [
      Buffer.from(JSON.stringify({ OPENAI_API_KEY: "sk-invented-not-a-key", tokens: null })),
      Buffer.from("not json at all"),
      Buffer.from("{}"),
    ];
    seeds.forEach((seed, n) => {
      fs.rmSync(f, { force: true });
      fs.writeFileSync(f, seed);
      if (n === 2) fs.chmodSync(f, 0o000); // can't be read
      const b = c.box();
      assert.ok(b.otherActive());
      c.asCodex(`acct-N${n}`, `n${n}@example.invalid`);
      const r = c.approve(b);
      assert.deepEqual(
        [r.status, r.accountId],
        ["verified", "codex-" + sha12(`acct-N${n}:user-n${n}`)],
      ); // workspace:person
      const acc = c.ids(b);
      assert.deepEqual(Object.keys(acc), [r.accountId], "nothing else was adopted or made up");
      assert.ok(!acc[r.accountId].active);
      const e = refused(() => b.use(r.accountId));
      assert.equal(e.code, 409);
      assert.match(e.message, /It's kept as it is/);
      fs.chmodSync(f, 0o600);
      assert.deepEqual(readB(f), seed, "the existing sign-in is byte-for-byte unchanged");
      assert.ok(b.otherActive());
      for (const q of globNames(b._pool(), /\.json$/)) fs.unlinkSync(path.join(b._pool(), q));
      fs.rmSync(path.join(b.home, "accounts.json"), { force: true });
    });
  });

  it("a login that predates the pool is adopted not lost", (c) => {
    const cur = codexDir(c);
    fs.writeFileSync(
      path.join(cur, "auth.json"),
      JSON.stringify({
        tokens: {
          account_id: "acct-OLD",
          id_token: b64({}) + "." + b64({ email: "old@example.invalid" }) + ".x",
        },
      }),
    );
    const b = c.box(),
      old = BS.accountOf(readB(path.join(cur, "auth.json")))[0];
    assert.deepEqual(
      b.accounts().map((a) => [a.accountId, a.active, a.label]),
      [[old, true, "old@example.invalid"]],
    );
    c.asCodex("acct-B", "b@example.invalid");
    c.approve(b);
    assert.ok(
      fs.statSync(path.join(b._pool(), `${old}.json`)).isFile(),
      "adopted into the pool before anything else was placed",
    );
    assert.equal(BS.accountOf(readB(path.join(cur, "auth.json")))[0], old);
  });

  it("sign out removes every copy of the agents account and spares the others", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    c.asCodex("acct-B", "b@example.invalid");
    const B = c.approve(b);
    assert.ok(c.everywhere("acct-A").length, "the fixture login is on the machine before");
    const out = await b.signout(A.accountId);
    const so = out.signedOut;
    assert.deepEqual(
      [
        so.provider,
        so.accountId,
        so.label,
        so.wasActive,
        so.removedActive,
        so.copies,
        so.kept,
        so.unchecked,
        so.complete,
      ],
      ["codex", A.accountId, "a@example.invalid", true, true, 1, 0, 0, true],
    );
    assert.ok(!exists(path.join(codexDir(c), "auth.json")), "the agents' sign-in is gone");
    assert.deepEqual(c.everywhere("acct-A"), [], "no stored copy of that login remains anywhere");
    assert.ok(!(A.accountId in b._meta()));
    assert.deepEqual(
      Object.keys(c.ids(b)),
      [B.accountId],
      "the other account stays, with its copy",
    );
    assert.ok(c.everywhere("acct-B").length);
    assert.equal(
      refused(() => b.use(A.accountId)).code,
      404,
      "a signed-out account can never be made active again",
    );
    // Signing out an account the seats aren't using removes its copy too (as Remove does); a second sign-out is a 404.
    await b.signout(B.accountId);
    assert.deepEqual([c.ids(b), c.everywhere("acct-B")], [{}, []]);
    assert.equal((await refusedAsync(() => b.signout(A.accountId))).code, 404);
  });

  it("sign out and remove take every copy of that login including cores", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    c.asCodex("acct-B", "b@example.invalid");
    const B = c.approve(b);
    const pool = b._pool(),
      aBytes = readB(path.join(pool, `${A.accountId}.json`)),
      bBytes = readB(path.join(pool, `${B.accountId}.json`));
    fs.writeFileSync(path.join(pool, "before-switch-20000101T075000123Z.json"), aBytes); // Core's switch, while A was active
    fs.writeFileSync(
      path.join(pool, "work.json"),
      aBytes.toString().replace("new-login", "refreshed"),
    ); // rig auth save, a refreshed copy of A
    fs.writeFileSync(path.join(pool, "before-switch-20000101T080000456Z.json"), bBytes); // B's, kept
    fs.linkSync(path.join(pool, "work.json"), path.join(pool, "hard.json")); // a hardlinked copy: a name, so it goes
    fs.symlinkSync(path.join(pool, "work.json"), path.join(pool, "link.json")); // a link to it: goes too
    fs.writeFileSync(path.join(pool, `.${A.accountId}.json.4242.abcdef.tmp`), aBytes); // a crashed _put's full copy
    const out = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual([out.copies, out.kept, out.unchecked, out.complete], [6, 0, 0, true]);
    assert.deepEqual(
      sorted(names(pool)),
      sorted([`${B.accountId}.json`, "before-switch-20000101T080000456Z.json"]),
      "only B's copies stay",
    );
    assert.deepEqual(c.everywhere("acct-A"), [], "no stored copy of A anywhere");
    // Remove (an account the seats aren't using) takes every copy too.
    b.use(B.accountId);
    fs.writeFileSync(path.join(pool, "saved-a.json"), aBytes);
    c.asCodex("acct-A", "a@example.invalid");
    const A2 = c.approve(b); // A back, waiting in the pool (B is the agents')
    assert.ok(!c.ids(b)[A2.accountId].active);
    b.remove(A2.accountId);
    assert.deepEqual(c.everywhere("acct-A"), [], "no copy of A left after Remove");
  });

  it("a copy that lives outside the pool or cant be read makes the sign out INCOMPLETE with a record", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    const pool = b._pool(),
      aBytes = readB(path.join(pool, `${A.accountId}.json`));
    const outside = path.join(c.tmp, "elsewhere.json");
    fs.writeFileSync(outside, aBytes);
    fs.linkSync(outside, path.join(pool, "linked-in.json")); // the same file has a name outside the pool
    fs.writeFileSync(path.join(pool, "torn.json"), '{"tokens": '); // can't be told: maybe a copy
    const out = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual(
      [out.kept, out.unchecked, out.complete],
      [1, 1, false],
      'never "signed out" with a copy left',
    );
    assert.ok(exists(outside), "a file outside the pool is never removed from here");
    const rec = b._meta()._signedOut[A.accountId];
    assert.deepEqual(
      [rec.complete, rec.kept, rec.unchecked, rec.provider],
      [false, 1, 1, "codex"],
      "and a record says what was left",
    );
  });

  it("CONTROL a core switch between the read and the unlink never deletes the new active sign in", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    c.asCodex("acct-B", "b@example.invalid");
    const B = c.approve(b);
    const bBytes = readB(path.join(b._pool(), `${B.accountId}.json`));
    const realActive = b._active.bind(b);
    b._active = () => {
      const got = realActive();
      fs.writeFileSync(path.join(codexDir(c), "auth.json"), bBytes); // the switch lands just after the read
      return got;
    };
    const out = (await b.signout(A.accountId)).signedOut;
    delete b._active;
    assert.deepEqual([out.wasActive, out.removedActive], [true, false]);
    assert.deepEqual(
      readB(path.join(codexDir(c), "auth.json")),
      bBytes,
      "B's sign-in is untouched",
    );
    assert.deepEqual(c.everywhere("acct-A"), [], "and A's copies are still all gone");
  });

  it("open sign ins for that account are ended and their scratch homes removed", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    const v = c.approve(b, { mode: "reauth", account: A.accountId, check: false }); // approved, its scratch holds A's login, not checked
    const sc = b._scratch(v.attemptId);
    const out = (await b.signout(A.accountId)).signedOut;
    assert.equal(out.attemptsEnded, 1);
    assert.equal(b._get(v.attemptId).status, "canceled");
    assert.ok(!exists(sc), "its scratch home (a full login) is gone");
    b.advance(v.attemptId);
    assert.deepEqual([c.ids(b), c.everywhere("acct-A")], [{}, []], "and nothing puts A back");
  });

  it("a login a running agent writes back reads as come back and a new sign in clears it", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    const aBytes = readB(path.join(codexDir(c), "auth.json"));
    await b.signout(A.accountId);
    fs.writeFileSync(path.join(codexDir(c), "auth.json"), aBytes); // an agent that was still running renewed it
    const acc = c.ids(b)[A.accountId];
    assert.ok(acc.active);
    assert.ok(acc.cameBack);
    assert.ok(acc.signedOutAt);
    await b.signout(A.accountId);
    c.asCodex("acct-A", "a@example.invalid");
    c.approve(b);
    assert.ok(
      !("cameBack" in c.ids(b)[A.accountId]),
      'signed in again on this page: not "came back"',
    );
  });

  it("sign out of a sign in that isnt a pool account", async (c) => {
    fs.writeFileSync(path.join(codexDir(c), "auth.json"), '{"OPENAI_API_KEY": "invented-key"}');
    const b = c.box();
    assert.ok(b.otherActive());
    const out = (await b.signoutOther("codex")).signedOut;
    assert.deepEqual([out.other, out.removedActive], [true, true]);
    assert.ok(!exists(path.join(codexDir(c), "auth.json")));
    assert.equal((await refusedAsync(() => b.signoutOther("codex"))).code, 404);
  });

  it("a crashed write beside the agents sign in is a copy too", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    const aBytes = readB(path.join(codexDir(c), "auth.json"));
    fs.writeFileSync(path.join(codexDir(c), ".auth.json.4242.abcdef.tmp"), aBytes); // a crashed use / _place / _promote
    const out = (await b.signout(A.accountId)).signedOut;
    assert.ok(out.complete);
    assert.ok(!exists(path.join(codexDir(c), ".auth.json.4242.abcdef.tmp")));
    assert.deepEqual(c.everywhere("acct-A"), []);
  });

  it("a saved api key login is not a copy and never makes a sign out incomplete", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    fs.writeFileSync(
      path.join(b._pool(), "before-switch-20000101T070000000Z.json"),
      '{"OPENAI_API_KEY": "invented-key"}',
    ); // Core's backup of a key login
    const out = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual(
      [out.unchecked, out.complete],
      [0, true],
      'a readable non-login is not "a copy that couldn\'t be removed"',
    );
    assert.ok(
      exists(path.join(b._pool(), "before-switch-20000101T070000000Z.json")),
      "and it is not ours to remove",
    );
  });

  it("a symlinked sign in is removed as a name and still active is said as such", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    const codex = codexDir(c),
      aBytes = readB(path.join(codex, "auth.json"));
    const outside = path.join(c.tmp, "agents-auth.json");
    fs.writeFileSync(outside, aBytes);
    fs.unlinkSync(path.join(codex, "auth.json"));
    fs.symlinkSync(outside, path.join(codex, "auth.json")); // the agents' sign-in is a link to a file elsewhere
    let out = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual([out.removedActive, out.stillActive], [true, false], "the link (a name) goes");
    assert.ok(!lexists(path.join(codex, "auth.json")));
    assert.ok(exists(outside), "never a file outside");
    assert.deepEqual(
      [out.kept, out.complete],
      [1, false],
      "The file it named still holds A outside the pool: INCOMPLETE",
    );
    // A link whose target is INSIDE the pool: the scan removes the target, so nothing is kept.
    c.asCodex("acct-A", "a@example.invalid");
    const A3 = c.approve(b);
    fs.unlinkSync(path.join(codex, "auth.json"));
    fs.symlinkSync(path.join(b._pool(), `${A3.accountId}.json`), path.join(codex, "auth.json"));
    const out3 = (await b.signout(A3.accountId)).signedOut;
    assert.deepEqual([out3.removedActive, out3.kept, out3.complete], [true, 0, true]);
    // Still active: a refresh landing between the read and the unlink keeps it; the answer says still signed in, no copy count.
    c.asCodex("acct-A", "a@example.invalid");
    const A2 = c.approve(b);
    const real = b._removeActiveIf.bind(b);
    b._removeActiveIf = (p, same, hold = null) =>
      p === path.join(codex, "auth.json") ? false : real(p, same, hold); // only the active refresh wins; pool cleanup still runs
    out = (await b.signout(A2.accountId)).signedOut;
    delete b._removeActiveIf;
    assert.deepEqual([out.stillActive, out.complete, out.kept], [true, false, 0]);
  });

  it("a login that came back is never re saved and only a sign in here clears its record", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    c.asCodex("acct-B", "b@example.invalid");
    const B = c.approve(b);
    const aBytes = readB(path.join(codexDir(c), "auth.json"));
    await b.signout(A.accountId);
    fs.writeFileSync(path.join(codexDir(c), "auth.json"), aBytes); // a running agent renewed A
    b.use(B.accountId); // Use keeps the active account's tokens first: never for a signed-out one
    assert.ok(!c.pool(b).includes(`${A.accountId}.json`));
    assert.ok(A.accountId in b._meta()._signedOut);
    c.asCodex("acct-A", "a@example.invalid");
    c.approve(b); // signed in again on this page
    assert.ok(!(A.accountId in (b._meta()._signedOut || {})));
  });

  it("the page knows a missing sign in is its own sign out", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    c.asCodex("acct-B", "b@example.invalid");
    c.approve(b);
    assert.equal(b.signedOutHere("codex"), false);
    await b.signout(A.accountId);
    assert.equal(b.signedOutHere("codex"), true);
    assert.equal(b.signedOutHere("claude"), false);
  });

  it("CONTROL a fifo in the pool never hangs the sign out", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    spawnSync("mkfifo", [path.join(b._pool(), "odd.json")]);
    const t = Date.now();
    const out = (await b.signout(A.accountId)).signedOut;
    assert.ok(Date.now() - t < 10000);
    assert.ok(out.complete);
  });

  it("CONTROL sign out never touches a sign in that isnt a pool account", async (c) => {
    fs.writeFileSync(path.join(codexDir(c), "auth.json"), '{"OPENAI_API_KEY": "invented-key"}');
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    assert.ok(!c.ids(b)[A.accountId].active);
    const out = await b.signout(A.accountId);
    assert.deepEqual([out.signedOut.wasActive, out.signedOut.removedActive], [false, false]);
    assert.equal(
      read(path.join(codexDir(c), "auth.json")),
      '{"OPENAI_API_KEY": "invented-key"}',
      "the API-key sign-in is left as it was",
    );
    assert.deepEqual(c.everywhere("acct-A"), []);
  });

  // A login identifies one person in one workspace, including during sign-out.
  it("two people in one team workspace are two accounts and signing one out keeps the other", async (c) => {
    const b = c.box();
    c.asCodex("ws-team", "p@example.invalid", "user-P");
    const P = c.approve(b);
    c.asCodex("ws-team", "q@example.invalid", "user-Q");
    const Q = c.approve(b);
    assert.notEqual(P.accountId, Q.accountId, "a teammate's sign-in is added beside, never over");
    assert.deepEqual(sorted(Object.keys(c.ids(b))), sorted([P.accountId, Q.accountId]));
    const pool = b._pool(),
      qBytes = readB(path.join(pool, `${Q.accountId}.json`));
    fs.writeFileSync(
      path.join(pool, "before-switch-20000101T120000000Z.json"),
      c.login("ws-team", "p@example.invalid", "user-P", "refreshed"),
    ); // P refreshed: P's
    fs.writeFileSync(path.join(pool, "before-switch-20000101T120100000Z.json"), qBytes); // Q's: kept
    const out = (await b.signout(P.accountId)).signedOut;
    assert.deepEqual(
      [out.copies, out.kept, out.unchecked, out.unsure, out.complete],
      [2, 0, 0, 0, true],
    ); // pool names; the agents' sign-in is removedActive
    assert.deepEqual(
      sorted(names(pool)),
      sorted([`${Q.accountId}.json`, "before-switch-20000101T120100000Z.json"]),
      "Q's stay",
    );
    assert.deepEqual(readB(path.join(pool, `${Q.accountId}.json`)), qBytes);
  });

  it("one person in two workspaces is two accounts", async (c) => {
    const b = c.box();
    c.asCodex("ws-one", "p@example.invalid", "user-P");
    const A = c.approve(b);
    c.asCodex("ws-two", "p@example.invalid", "user-P");
    const B = c.approve(b);
    assert.notEqual(A.accountId, B.accountId);
    await b.signout(A.accountId);
    assert.deepEqual(Object.keys(c.ids(b)), [B.accountId], "the other workspace's sign-in stays");
  });

  it("a login with no person takes only its exact copies and keeps the workspaces others as unsure", async (c) => {
    const b = c.box();
    c.asCodex("ws-team", "old@example.invalid", "-");
    const O = c.approve(b);
    assert.equal(
      O.accountId,
      BS.codexId("ws-team", null),
      "no person: the workspace id, as in legacy workspace-only records",
    );
    c.asCodex("ws-team", "q@example.invalid", "user-Q");
    const Q = c.approve(b);
    const pool = b._pool(),
      oBytes = readB(path.join(pool, `${O.accountId}.json`));
    fs.writeFileSync(path.join(pool, "exact.json"), oBytes); // byte-identical: goes
    fs.writeFileSync(
      path.join(pool, "nobody.json"),
      c.login("ws-team", "old@example.invalid", "-", "refreshed"),
    ); // can't be told apart
    const out = (await b.signout(O.accountId)).signedOut;
    assert.deepEqual(
      [out.removedActive, out.copies, out.unsure, out.complete],
      [true, 2, 2, false],
      'kept, and said, never "signed out"',
    );
    assert.ok(exists(path.join(pool, "nobody.json")));
    assert.ok(exists(path.join(pool, `${Q.accountId}.json`)), "Q's sign-in is kept");
    const rec = b._meta()._signedOut[O.accountId];
    assert.deepEqual(
      rec.unsureNames,
      sorted(["nobody.json", `${Q.accountId}.json`]),
      "the names, never the content",
    );
  });

  it("reversed a same workspace login with no person is kept as unsure", async (c) => {
    const b = c.box();
    c.asCodex("ws-team", "p@example.invalid", "user-P");
    const P = c.approve(b);
    fs.writeFileSync(
      path.join(b._pool(), "old.json"),
      c.login("ws-team", "old@example.invalid", "-"),
    );
    const out = (await b.signout(P.accountId)).signedOut;
    assert.deepEqual([out.unsure, out.complete], [1, false]);
    assert.ok(exists(path.join(b._pool(), "old.json")));
  });

  it("json that is no login is unchecked and any name that holds the login goes", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    const pool = b._pool(),
      aBytes = readB(path.join(pool, `${A.accountId}.json`));
    fs.writeFileSync(path.join(pool, "settings.json"), '{"theme": "dark"}'); // neither a ChatGPT login nor a key: can't be told
    fs.writeFileSync(path.join(pool, "work.bak"), aBytes); // a copy under a name with no .json
    fs.writeFileSync(path.join(pool, "NOTES"), "not json"); // a stray file that isn't JSON at all: not counted
    const out = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual([out.unchecked, out.complete], [1, false]);
    assert.ok(!exists(path.join(pool, "work.bak")));
    assert.ok(exists(path.join(pool, "NOTES")));
    assert.ok(exists(path.join(pool, "settings.json")));
    assert.deepEqual(b._meta()._signedOut[A.accountId].uncheckedNames, ["settings.json"]);
  });

  it("the rescans count an unchecked name once", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    fs.writeFileSync(path.join(b._pool(), "torn.json"), '{"tokens": ');
    const out = (await b.signout(A.accountId)).signedOut;
    assert.equal(out.unchecked, 1, "seen by every pass, counted once");
  });

  it("a legacy workspace only pool is renamed to the persons id with its record", (c) => {
    const codex = codexDir(c),
      pool = path.join(codex, "auth-profiles");
    fs.mkdirSync(pool, { recursive: true });
    const pBytes = c.login("ws-team", "p@example.invalid", "user-P"),
      old = BS.codexId("ws-team", null),
      neu = BS.codexId("ws-team", "user-P");
    fs.writeFileSync(path.join(pool, `${old}.json`), pBytes);
    fs.writeFileSync(path.join(codex, "auth.json"), pBytes);
    const b = c.box();
    b._put(
      Buffer.from(
        JSON.stringify({
          [old]: {
            label: "p@example.invalid",
            addedBy: "first@example.invalid",
            addedAt: "2000-01-01T00:00:00Z",
          },
        }),
      ),
      path.join(b.home, "accounts.json"),
    );
    b.tidy();
    assert.deepEqual(c.pool(b), [`${neu}.json`]);
    const acc = c.ids(b);
    assert.deepEqual(
      [Object.keys(acc), acc[neu].addedBy, acc[neu].active],
      [[neu], "first@example.invalid", true],
      "its record moved with it",
    );
    c.asCodex("ws-team", "q@example.invalid", "user-Q");
    const Q = c.approve(b);
    assert.deepEqual(
      sorted(Object.keys(c.ids(b))),
      sorted([neu, Q.accountId]),
      "a teammate's later sign-in is added beside it",
    );
  });

  it("a legacy sign out record still counts for that workspaces login after the rename", (c) => {
    // Legacy records signed out by workspace (removing every person's copy there). A login of that workspace that comes back is still
    // "signed out here": never re-saved, and said as came back.
    const codex = codexDir(c);
    const old = BS.codexId("ws-team", null),
      neu = BS.codexId("ws-team", "user-P");
    const b = c.box();
    b._put(
      Buffer.from(
        JSON.stringify({
          _signedOut: { [old]: { provider: "codex", at: "2000-01-01T00:00:00Z", complete: true } },
        }),
      ),
      path.join(b.home, "accounts.json"),
    );
    fs.writeFileSync(
      path.join(codex, "auth.json"),
      c.login("ws-team", "p@example.invalid", "user-P", "renewed"),
    ); // came back
    b.tidy();
    assert.ok(c.ids(b)[neu].cameBack);
    c.asCodex("acct-B", "b@example.invalid");
    const B = c.approve(b);
    b.use(B.accountId);
    assert.ok(!c.pool(b).includes(`${neu}.json`), "never re-saved by Use");
    c.asCodex("ws-team", "p@example.invalid", "user-P");
    c.approve(b); // signed in again here
    b.tidy();
    assert.ok(
      !(neu in (b._meta()._signedOut || {})),
      "and the rename never brings the record back",
    );
  });

  const migrationWithExistingPersonProfile = async (c, sameBytes) => {
    const codex = codexDir(c),
      pool = path.join(codex, "auth-profiles");
    fs.mkdirSync(pool, { recursive: true });
    const old = BS.codexId("ws-team", null),
      neu = BS.codexId("ws-team", "user-P");
    const before = c.login("ws-team", "p@example.invalid", "user-P", "before-upgrade");
    const current = sameBytes
      ? before
      : c.login("ws-team", "p@example.invalid", "user-P", "newer-refresh");
    fs.writeFileSync(path.join(pool, `${old}.json`), before);
    fs.writeFileSync(path.join(pool, `${neu}.json`), current);
    const b = c.box();
    b._put(
      Buffer.from(
        JSON.stringify({
          [old]: { addedBy: "first@example.invalid" },
          [neu]: { label: "p@example.invalid" },
        }),
      ),
      path.join(b.home, "accounts.json"),
    );
    b.tidy();
    assert.deepEqual(
      Object.keys(c.ids(b)),
      [neu],
      "one usable person row, never a stale workspace-only row",
    );
    assert.deepEqual(
      readB(path.join(pool, `${neu}.json`)),
      current,
      "never replace the existing person profile",
    );
    assert.ok(
      names(pool).some((n) => readB(path.join(pool, n)).equals(before)),
      "the old bytes stay recoverable too",
    );
    assert.equal(c.ids(b)[neu].addedBy, "first@example.invalid", "metadata follows its person");
    b.use(neu);
    assert.deepEqual(readB(path.join(codex, "auth.json")), current);
    assert.ok((await b.signout(neu)).signedOut.complete);
    assert.deepEqual(names(pool), [], "sign-out takes the migration copy as well");
  };

  it("migration when the person profile already exists with identical bytes", (c) =>
    migrationWithExistingPersonProfile(c, true));

  it("migration when the person profile already has a newer refresh", (c) =>
    migrationWithExistingPersonProfile(c, false));

  // A login with no person, an unreadable copy and legacy records.
  it("a second person less sign in in the workspace never replaces the first", (c) => {
    const b = c.box();
    c.asCodex("ws-team", "a@example.invalid", "-");
    const A = c.approve(b);
    const codex = codexDir(c),
      aBytes = c.authBytes();
    c.asCodex("ws-team", "b@example.invalid", "-");
    const B = c.approve(b);
    assert.deepEqual(
      [B.status, B.reason, B.ambiguous],
      ["failed", "signed_in_as_other_account", true],
      "can't be told apart: not saved",
    );
    assert.deepEqual(
      [readB(path.join(b._pool(), `${A.accountId}.json`)), readB(path.join(codex, "auth.json"))],
      [aBytes, aBytes],
      "A's profile and the agents' sign-in are A's",
    );
    c.asCodex("ws-team", "a@example.invalid", "-");
    const same = c.approve(b, { mode: "reauth", account: A.accountId });
    assert.equal(same.status, "verified", "the very same login again is no conflict");
    const b2 = c.box("box-a", { FIXTURE_TOKEN: "renewed" }); // the same home; its login writes new tokens
    const R = c.approve(b2, { mode: "reauth", account: A.accountId });
    assert.deepEqual(
      [R.status, R.ambiguous],
      ["failed", true],
      "a person-less re-authentication with new bytes is refused too",
    );
    assert.deepEqual(c.authBytes(), aBytes);
  });

  it("cleanup has one anchor and a person less profile that differs is kept", async (c) => {
    const b = c.box();
    c.asCodex("ws-team", "a@example.invalid", "-");
    const A = c.approve(b);
    const codex = codexDir(c),
      pool = b._pool();
    const other = c.login("ws-team", "b@example.invalid", "-", "teammate"); // a person-less teammate, switched in by Core
    fs.writeFileSync(path.join(codex, "auth.json"), other);
    c.asCodex("acct-C", "c@example.invalid");
    const C = c.approve(b); // C waits in the pool
    b.use(C.accountId); // Use keeps the agents' bytes first: never over A's profile
    assert.ok(
      !readB(path.join(pool, `${A.accountId}.json`)).equals(other),
      "A's profile is never written over",
    );
    const unsureRe = new RegExp(`^\\.unsure-${A.accountId}-.*\\.json$`);
    assert.deepEqual(
      globNames(pool, unsureRe).map((n) => readB(path.join(pool, n))),
      [other],
      "and the teammate's login isn't lost",
    );
    const out = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual(
      [out.copies, out.unsure, out.complete],
      [1, 1, false],
      "A's own profile goes; the teammate's is kept and said",
    );
    assert.deepEqual(
      globNames(pool, /^\.unsure-.*\.json$/).map((n) => readB(path.join(pool, n))),
      [other],
    );
  });

  it("with no anchor nothing person less is taken", async (c) => {
    const b = c.box(),
      pool = b._pool();
    fs.mkdirSync(pool, { recursive: true });
    const aid = BS.codexId("ws-team", null);
    fs.writeFileSync(
      path.join(pool, "before-switch-1.json"),
      c.login("ws-team", "a@example.invalid", "-"),
    );
    fs.writeFileSync(
      path.join(pool, "before-switch-2.json"),
      c.login("ws-team", "b@example.invalid", "-"),
    );
    b._setMeta(aid, { label: "a@example.invalid" });
    const out = (await b.signout(aid)).signedOut;
    assert.deepEqual([out.copies, out.unsure, out.complete], [0, 2, false]);
    assert.equal(
      globNames(pool, /^before-switch-.*\.json$/).length,
      2,
      "only backups: none of them is known to be this account",
    );
  });

  it("an unreadable or oversize copy is unchecked whatever its name", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    const pool = b._pool(),
      aBytes = readB(path.join(pool, `${A.accountId}.json`));
    fs.writeFileSync(path.join(pool, "work.bak"), aBytes);
    fs.chmodSync(path.join(pool, "work.bak"), 0o000);
    fs.writeFileSync(path.join(pool, "big.bak"), Buffer.alloc((1 << 20) + 10, "x"));
    let out;
    try {
      out = (await b.signout(A.accountId)).signedOut;
    } finally {
      fs.chmodSync(path.join(pool, "work.bak"), 0o600);
    }
    assert.deepEqual(
      [out.unchecked, out.complete],
      [2, false],
      'never "signed out" past a copy it could not read',
    );
    assert.deepEqual(b._meta()._signedOut[A.accountId].uncheckedNames, ["big.bak", "work.bak"]);
  });

  it("a legacy record is never copied onto a person who signed in here", (c) => {
    const old = BS.codexId("ws-team", null);
    const b = c.box();
    b._put(
      Buffer.from(
        JSON.stringify({
          _signedOut: { [old]: { provider: "codex", at: "2000-01-01T00:00:00Z", complete: true } },
        }),
      ),
      path.join(b.home, "accounts.json"),
    );
    c.asCodex("ws-team", "p@example.invalid", "user-P");
    const P = c.approve(b); // signed in again on this page
    b.tidy();
    assert.ok(!(P.accountId in b._meta()._signedOut));
    assert.ok(!("cameBack" in c.ids(b)[P.accountId]));
    const refreshed = c.login("ws-team", "p@example.invalid", "user-P", "refreshed");
    fs.writeFileSync(path.join(codexDir(c), "auth.json"), refreshed); // Codex refreshed P's tokens
    c.asCodex("acct-B", "b@example.invalid");
    const B = c.approve(b);
    b.use(B.accountId);
    assert.deepEqual(
      readB(path.join(b._pool(), `${P.accountId}.json`)),
      refreshed,
      "P's refreshed tokens are kept by Use",
    );
  });

  it("signed out here only while this pages sign out is why the sign in is missing", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    c.asCodex("acct-B", "b@example.invalid");
    const B = c.approve(b);
    const bBytes = readB(path.join(b._pool(), `${B.accountId}.json`));
    assert.equal(b.signedOutHere("codex"), false);
    await b.signout(A.accountId);
    assert.equal(b.signedOutHere("codex"), true);
    fs.writeFileSync(path.join(codexDir(c), "auth.json"), bBytes); // Core's switch to B
    b.tidy();
    fs.unlinkSync(path.join(codexDir(c), "auth.json")); // then /logout in a terminal
    assert.equal(
      b.signedOutHere("codex"),
      false,
      "a sign-in ended elsewhere is never put back by Use",
    );
    c.asCodex("acct-A", "a@example.invalid");
    const A2 = c.approve(b);
    await b.signout(A2.accountId); // nothing active: A2 became the agents'
    assert.equal(b.signedOutHere("codex"), true);
    b.use(B.accountId);
    assert.equal(b.signedOutHere("codex"), false, "Use clears it");
  });

  it("signing out an api key takes its exact copies and leaves a record", async (c) => {
    const codex = codexDir(c),
      pool = path.join(codex, "auth-profiles");
    fs.mkdirSync(pool);
    const key = Buffer.from(JSON.stringify({ OPENAI_API_KEY: "invented-key" }));
    fs.writeFileSync(path.join(codex, "auth.json"), key);
    fs.writeFileSync(path.join(pool, "before-switch-1.json"), key);
    fs.writeFileSync(
      path.join(pool, "other-key.json"),
      '{"OPENAI_API_KEY": "another-invented-key"}',
    );
    const b = c.box();
    assert.equal(b.otherKind(), "key");
    const out = (await b.signoutOther("codex")).signedOut;
    assert.deepEqual([out.removedActive, out.copies, out.complete], [true, 1, true]);
    assert.deepEqual(sorted(names(pool)), ["other-key.json"], "another key is not this login");
    assert.ok(b._meta()._signedOut["other-codex"].complete);
    assert.ok(b.signedOutHere("codex"));
  });

  it("a codex sign in that isnt a login is never removed", async (c) => {
    fs.writeFileSync(path.join(codexDir(c), "auth.json"), "not json at all");
    const b = c.box();
    assert.equal(b.otherKind(), "unreadable");
    assert.equal((await refusedAsync(() => b.signoutOther("codex"))).code, 409);
    assert.equal(read(path.join(codexDir(c), "auth.json")), "not json at all");
  });

  it("a tmux that doesnt answer never stops a sign out half way", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    const v = c.approve(b, { mode: "reauth", account: A.accountId, check: false });
    b._end = () => {
      throw new BS.TimeoutExpired("tmux", 10);
    };
    const out = (await b.signout(A.accountId)).signedOut;
    delete b._end;
    assert.deepEqual([out.attemptsEnded, out.complete], [1, true]);
    assert.equal(b._get(v.attemptId).status, "canceled");
    b._end(b._get(v.attemptId).pane);
  });

  it("remove takes every copy ends its sign ins and answers what it left", (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    c.asCodex("acct-B", "b@example.invalid");
    const B = c.approve(b);
    b.use(B.accountId);
    const pool = b._pool();
    fs.writeFileSync(
      path.join(pool, "saved-a.json"),
      readB(path.join(pool, `${A.accountId}.json`)),
    );
    fs.writeFileSync(path.join(pool, "torn.json"), "{");
    const v = c.approve(b, { mode: "reauth", account: A.accountId, check: false });
    const out = b.remove(A.accountId).removed;
    assert.deepEqual(
      [out.copies, out.unchecked, out.attemptsEnded, out.complete],
      [2, 1, 1, false],
    );
    assert.equal(b._get(v.attemptId).status, "canceled");
  });
});

// Claude accounts are a pool too (the same model as Codex): the login runs in its own scratch CLAUDE_CONFIG_DIR; adding keeps
// every account; signing in again must be the same account; Use keeps the current account's newest tokens and every other
// setting; Remove spares the agents' account; a sign-in that is there but isn't a pool account is never replaced.
describe("ClaudePool", () => {
  const cfgOf = (c) => path.join(c.cdir(), ".claude.json");
  const credsOf = (c) => path.join(c.cdir(), ".credentials.json");
  const both = (c) => [readB(cfgOf(c)), readB(credsOf(c))];
  const twoAccounts = (c, b) => {
    c.asClaude("uuid-A", "a@example.invalid");
    const A = c.approveClaude(b);
    c.asClaude("uuid-B", "b@example.invalid");
    const B = c.approveClaude(b);
    return [A, B];
  };

  it("adding keeps the agents account and every other and their settings", (c) => {
    fs.mkdirSync(c.cdir(), { recursive: true });
    fs.writeFileSync(cfgOf(c), JSON.stringify({ theme: "dark", projects: { x: 1 } }));
    const b = c.box();
    c.asClaude("uuid-A", "a@example.invalid");
    const A = c.approveClaude(b, { by: "first@example.invalid" });
    assert.deepEqual([A.status, A.account], ["verified", "a@example.invalid"]);
    c.asClaude("uuid-B", "b@example.invalid");
    const B = c.approveClaude(b, { by: "second@example.invalid" });
    assert.equal(B.status, "verified");
    const acc = c.idsClaude(b);
    assert.deepEqual(sorted(Object.keys(acc)), sorted([A.accountId, B.accountId]));
    assert.ok(acc[A.accountId].active);
    assert.ok(!acc[B.accountId].active);
    assert.deepEqual(
      [acc[A.accountId].addedBy, acc[B.accountId].addedBy],
      ["first@example.invalid", "second@example.invalid"],
    );
    assert.equal(c.agents(), "a@example.invalid", "the agents' sign-in stays A");
    const conf = JSON.parse(read(cfgOf(c)));
    assert.deepEqual([conf.theme, conf.projects], ["dark", { x: 1 }], "every other setting kept");
    for (const n of globNames(b._cpool(), /\.json$/))
      assert.equal(mode(path.join(b._cpool(), n)), 0o600);
    assert.equal(mode(credsOf(c)), 0o600);
    assert.deepEqual(
      names(path.join(b.home, "claude-login")),
      [],
      "no scratch copy of a sign-in is kept",
    );
  });

  it("CONTROL a failed or wrong account sign in again changes nothing", (c) => {
    const b = c.box();
    c.asClaude("uuid-A", "a@example.invalid");
    const A = c.approveClaude(b);
    const before = [readB(credsOf(c)), sorted(names(b._cpool()))];
    let r = c.approveClaude(b, { code: "BADCODE" });
    assert.deepEqual([r.status, r.reason], ["failed", "code_rejected"]);
    c.asClaude("uuid-B", "b@example.invalid");
    r = c.approveClaude(b, { mode: "reauth", account: A.accountId });
    assert.deepEqual(
      [r.status, r.reason, r.account],
      ["failed", "signed_in_as_other_account", "b@example.invalid"],
    );
    assert.deepEqual([readB(credsOf(c)), sorted(names(b._cpool()))], before);
    c.asClaude("uuid-A", "a@example.invalid");
    assert.equal(c.approveClaude(b, { mode: "reauth", account: A.accountId }).status, "verified");
    assert.ok(!readB(credsOf(c)).equals(before[0]), "signing in again as A renews its sign-in");
  });

  it("use keeps the current accounts newest tokens and removing spares the agents account", (c) => {
    const b = c.box();
    const [A, B] = twoAccounts(c, b);
    fs.writeFileSync(credsOf(c), '{"claudeAiOauth": {"accessToken": "A-refreshed"}}'); // Claude refreshed A
    const out = b.use(B.accountId);
    assert.equal(out.note, BS.TIMING);
    assert.equal(c.agents(), "b@example.invalid");
    assert.ok(c.idsClaude(b)[B.accountId].active);
    assert.match(
      JSON.parse(read(path.join(b._cpool(), `${A.accountId}.json`))).credentials,
      /A-refreshed/,
      "A's newest tokens were kept",
    );
    assert.equal(refused(() => b.remove(B.accountId)).code, 409);
    b.use(A.accountId);
    assert.match(read(credsOf(c)), /A-refreshed/, "switching back restores them");
    b.remove(B.accountId);
    assert.deepEqual(Object.keys(c.idsClaude(b)), [A.accountId]);
    assert.equal(refused(() => b.use(B.accountId)).code, 404);
  });

  it("CONTROL a sign in that is there but not a pool account is never replaced", (c) => {
    fs.mkdirSync(c.cdir(), { recursive: true });
    fs.writeFileSync(credsOf(c), '{"invented": "a sign-in with no account in the config"}');
    const b = c.box();
    assert.ok(b.claudeOtherActive());
    c.asClaude("uuid-N", "n@example.invalid");
    const r = c.approveClaude(b);
    assert.equal(r.status, "verified");
    assert.ok(!c.idsClaude(b)[r.accountId].active);
    assert.equal(refused(() => b.use(r.accountId)).code, 409);
    assert.equal(read(credsOf(c)), '{"invented": "a sign-in with no account in the config"}');
    assert.ok(!exists(cfgOf(c)));
  });

  it("CONTROL a locked claude config changes nothing", (c) => {
    const b = c.box();
    const [, B] = twoAccounts(c, b);
    const lock = c.lockPath();
    fs.mkdirSync(lock); // a running Claude is writing its config
    const before = both(c);
    const t = Date.now();
    assert.equal(refused(() => b.use(B.accountId)).code, 409);
    assert.ok(Date.now() - t >= 9000);
    assert.deepEqual(both(c), before);
    assert.ok(fs.statSync(lock).isDirectory(), "the CLI's lock is never removed from here");
    fs.rmdirSync(lock);
  });

  it("sign out removes every copy of the agents claude account and keeps every other setting", async (c) => {
    fs.mkdirSync(c.cdir(), { recursive: true });
    fs.writeFileSync(cfgOf(c), JSON.stringify({ theme: "dark", projects: { x: 1 } }));
    const b = c.box();
    const [A, B] = twoAccounts(c, b);
    const token = JSON.parse(read(credsOf(c))).claudeAiOauth.accessToken;
    const so = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual(
      [so.provider, so.wasActive, so.label, so.removedActive, so.complete],
      ["claude", true, "a@example.invalid", true, true],
    );
    assert.ok(!exists(credsOf(c)), "the agents' sign-in is gone");
    const conf = JSON.parse(read(cfgOf(c)));
    assert.ok(!("oauthAccount" in conf));
    assert.deepEqual([conf.theme, conf.projects], ["dark", { x: 1 }], "every other setting kept");
    assert.deepEqual(c.everywhere(token), [], "no stored copy of that login remains anywhere");
    assert.deepEqual(Object.keys(c.idsClaude(b)), [B.accountId]);
    assert.equal(refused(() => b.use(A.accountId)).code, 404);
  });

  it("a crashed write of claudes credentials is a copy too and the config is cleared only while it names A", async (c) => {
    const b = c.box();
    c.asClaude("uuid-A", "a@example.invalid");
    const A = c.approveClaude(b);
    const creds = read(credsOf(c));
    fs.writeFileSync(path.join(c.cdir(), "..credentials.json.4242.abcdef.tmp"), creds); // A's: a copy
    fs.writeFileSync(
      path.join(c.cdir(), "..credentials.json.4343.abcdef.tmp"),
      '{"claudeAiOauth": {"refreshToken": "someone-else"}}',
    ); // not A's
    const out = (await b.signout(A.accountId)).signedOut;
    assert.ok(out.complete);
    assert.ok(!exists(path.join(c.cdir(), "..credentials.json.4242.abcdef.tmp")));
    assert.ok(
      exists(path.join(c.cdir(), "..credentials.json.4343.abcdef.tmp")),
      "another login's temp file is left",
    );
    // _claudeClearAccount never clears an account that isn't A.
    fs.writeFileSync(
      cfgOf(c),
      JSON.stringify({
        oauthAccount: { accountUuid: "uuid-B", emailAddress: "b@example.invalid" },
        theme: "dark",
      }),
    );
    assert.ok(!b._claudeClearAccount(c.cdir(), A.accountId));
    assert.ok("oauthAccount" in JSON.parse(read(cfgOf(c))));
  });

  it("claudes remove takes every copy and ends its sign ins as codexs does", (c) => {
    const b = c.box();
    const [A, B] = twoAccounts(c, b);
    b.use(B.accountId);
    const cpool = path.join(c.cdir(), "auth-profiles");
    fs.writeFileSync(
      path.join(cpool, "saved-a.json"),
      readB(path.join(cpool, `${A.accountId}.json`)),
    );
    const out = b.remove(A.accountId).removed;
    assert.deepEqual([out.copies, out.complete], [2, true]);
    assert.ok(!exists(path.join(cpool, "saved-a.json")));
    assert.deepEqual(Object.keys(c.idsClaude(b)), [B.accountId]);
  });

  it("claude signed out here only while this pages sign out is why the sign in is missing", async (c) => {
    const b = c.box();
    const [A, B] = twoAccounts(c, b);
    await b.signout(A.accountId);
    assert.equal(b.signedOutHere("claude"), true);
    assert.equal(b.signedOutHere("codex"), false);
    b.use(B.accountId);
    assert.equal(b.signedOutHere("claude"), false, "Use clears it");
    fs.unlinkSync(credsOf(c)); // /logout in a terminal
    assert.equal(b.signedOutHere("claude"), false);
  });

  it("a claude sign in with no account in its config can be signed out too", async (c) => {
    // A .credentials.json that came back with no oauthAccount reads as 'other', and no Sign out was offered for it.
    fs.mkdirSync(c.cdir(), { recursive: true });
    fs.writeFileSync(credsOf(c), '{"claudeAiOauth": {"accessToken": "invented-came-back"}}');
    const b = c.box();
    assert.ok(b.claudeOtherActive());
    const out = (await b.signoutOther("claude")).signedOut;
    assert.deepEqual([out.other, out.removedActive], [true, true]);
    assert.ok(!exists(credsOf(c)));
  });

  it("a stale empty config lock is taken over and use succeeds", (c) => {
    const b = c.box();
    const [, B] = twoAccounts(c, b);
    const lock = c.lockPath();
    fs.mkdirSync(lock);
    age(lock, BS.CLAUDE_LOCK_STALE_S + 600); // left by a save that crashed 10 min ago
    const t = Date.now();
    b.use(B.accountId);
    assert.ok(Date.now() - t < 5000, "a stale lock is taken over, not waited out");
    assert.equal(c.agents(), "b@example.invalid");
    assert.ok(c.idsClaude(b)[B.accountId].active);
    assert.ok(!exists(lock), "the lock taken over is released after the write");
  });

  it("CONTROL a lock its holder keeps refreshing is never removed", (c) => {
    const b = c.box();
    const [, B] = twoAccounts(c, b);
    const lock = c.lockPath();
    fs.mkdirSync(lock);
    age(lock, BS.CLAUDE_LOCK_STALE_S - 5); // would turn stale within the wait...
    // ...but a live CLI refreshes it, from a thread of its own while this one waits on the lock
    const holder = new Worker(
      `const { workerData } = require("node:worker_threads"); const fs = require("node:fs");
       setInterval(() => { try { if (fs.statSync(workerData).isDirectory()) { const t = Date.now() / 1000; fs.utimesSync(workerData, t, t); } } catch {} }, 2000);`,
      { eval: true, workerData: lock },
    );
    const before = both(c);
    let e;
    try {
      e = refused(() => b.use(B.accountId));
    } finally {
      holder.terminate();
    }
    assert.equal(e.code, 409);
    assert.ok(fs.statSync(lock).isDirectory(), "a live lock is never removed");
    fs.rmdirSync(lock);
    assert.deepEqual(both(c), before);
  });

  it("CONTROL a stale lock that is not empty is left alone and waited out", (c) => {
    const b = c.box();
    const [, B] = twoAccounts(c, b);
    const lock = c.lockPath();
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, "not-ours"), "x");
    age(lock, BS.CLAUDE_LOCK_STALE_S + 600);
    const t = Date.now();
    assert.equal(refused(() => b.use(B.accountId)).code, 409);
    assert.ok(Date.now() - t >= 9000, "waited like any taken lock (no busy loop)");
    assert.ok(exists(path.join(lock, "not-ours")), "never a recursive delete");
    fs.rmSync(lock, { recursive: true });
  });

  it("a first add is set and a second add is a correct inactive add", (c) => {
    const b = c.box();
    c.asClaude("uuid-A", "a@example.invalid");
    const A = c.approveClaude(b);
    assert.deepEqual([A.status, A.activation], ["verified", "set"]);
    c.asClaude("uuid-B", "b@example.invalid");
    const B = c.approveClaude(b);
    assert.deepEqual([B.status, B.activation], ["verified", "not_requested"]);
    assert.ok(!c.idsClaude(b)[B.accountId].active);
    assert.equal(c.agents(), "a@example.invalid");
  });

  it("a first add that cannot be set says so and use then sets it", (c) => {
    const lock = path.join(c.cdir(), ".claude.json") + ".lock";
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.mkdirSync(lock); // live (fresh): never taken over
    const b = c.box();
    c.asClaude("uuid-A", "a@example.invalid");
    const A = c.approveClaude(b);
    assert.deepEqual(
      [A.status, A.activation],
      ["verified", "failed"],
      "saved, but not shown as plain success",
    );
    assert.ok(!c.idsClaude(b)[A.accountId].active);
    assert.ok(!exists(credsOf(c)));
    assert.equal(
      b.view(b._get(A.attemptId)).activation,
      "failed",
      "the page reads it from the attempt",
    );
    fs.rmdirSync(lock);
    b.use(A.accountId);
    assert.ok(c.idsClaude(b)[A.accountId].active);
    assert.equal(c.agents(), "a@example.invalid");
    assert.equal(
      b.view(b._get(A.attemptId)).activation,
      "set",
      "Use clears the saved activation warning",
    );
  });

  it("reauth with a live lock keeps the old sign in and the saved new one until use succeeds", (c) => {
    const b = c.box();
    c.asClaude("uuid-A", "a@example.invalid");
    const A = c.approveClaude(b);
    const before = readB(credsOf(c));
    const lock = c.lockPath();
    fs.mkdirSync(lock);
    const again = c.approveClaude(b, { mode: "reauth", account: A.accountId });
    assert.deepEqual([again.status, again.activation], ["verified", "failed"]);
    assert.ok(
      c.idsClaude(b)[A.accountId].active,
      "the old sign-in is still set, not the new login",
    );
    assert.deepEqual(readB(credsOf(c)), before);
    const saved = JSON.parse(read(path.join(b._cpool(), `${A.accountId}.json`))).credentials;
    assert.ok(!Buffer.from(saved).equals(before), "the new login was saved separately");
    // A retry while the lock is still held must not overwrite the saved NEW login with the agents' OLD credentials.
    age(lock, 0);
    assert.equal(refused(() => b.use(A.accountId)).code, 409);
    assert.equal(JSON.parse(read(path.join(b._cpool(), `${A.accountId}.json`))).credentials, saved);
    assert.deepEqual(readB(credsOf(c)), before);
    fs.rmdirSync(lock);
    b.use(A.accountId);
    assert.equal(read(credsOf(c)), saved);
    assert.equal(b.view(b._get(again.attemptId)).activation, "set");
  });

  it("a first add with a stale lock is set", (c) => {
    const lock = path.join(c.cdir(), ".claude.json") + ".lock";
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.mkdirSync(lock);
    age(lock, BS.CLAUDE_LOCK_STALE_S + 600);
    const b = c.box();
    c.asClaude("uuid-A", "a@example.invalid");
    const A = c.approveClaude(b);
    assert.deepEqual([A.status, A.activation], ["verified", "set"]);
    assert.ok(c.idsClaude(b)[A.accountId].active);
  });

  const failingPut = (b, name) => {
    const realPut = b._put.bind(b);
    b._put = (src, dst) => {
      if (path.basename(dst) === name)
        throw Object.assign(new Error("injected: disk full"), { code: "ENOSPC", errno: -28 });
      return realPut(src, dst);
    };
    return () => delete b._put;
  };

  it("an unfinished first add finished by the next pool action no longer warns", (c) => {
    // Recovery (not Use) finishes the placement when another account is added; the attempt must say set,
    // or the page would keep a red "didn't finish" line (and a Use button) on the account that IS now set.
    const b = c.box();
    const restore = failingPut(b, ".credentials.json");
    c.asClaude("uuid-A", "a@example.invalid");
    const A = c.approveClaude(b);
    assert.equal(A.activation, "unfinished");
    restore();
    c.asClaude("uuid-B", "b@example.invalid");
    const B = c.approveClaude(b); // the next pool action: its keep_active recovers A
    assert.ok(c.idsClaude(b)[A.accountId].active);
    assert.equal(B.activation, "not_requested");
    assert.equal(
      b.view(b._get(A.attemptId)).activation,
      "set",
      "the recovered placement clears the warning",
    );
  });

  it("with an earlier change half done another add is a plain add", (c) => {
    const b = c.box();
    fs.mkdirSync(c.cdir(), { recursive: true });
    const ghost = "claude-" + "ab".repeat(6); // an unfinished change whose saved profile is gone: can't finish now
    b._put(Buffer.from(JSON.stringify({ target: ghost })), b._claudeJournal());
    assert.equal(b._claudeJournalTarget(), ghost);
    c.asClaude("uuid-A", "a@example.invalid");
    const A = c.approveClaude(b);
    assert.deepEqual([A.status, A.activation], ["verified", "not_requested"]);
    assert.ok(!c.idsClaude(b)[A.accountId].active);
  });

  it("a first add whose second file fails is unfinished not success", (c) => {
    const b = c.box();
    const restore = failingPut(b, ".credentials.json");
    c.asClaude("uuid-A", "a@example.invalid");
    const A = c.approveClaude(b);
    assert.deepEqual([A.status, A.activation], ["verified", "unfinished"]);
    restore();
    b.use(A.accountId); // the next pool action finishes it
    assert.ok(c.idsClaude(b)[A.accountId].active);
  });

  it("CONTROL the lock is the config path as written and a legacy config is the one used", (c) => {
    // 2.1.316's config save locks "<config path>.lock" (no realpath), and reads a legacy .config.json when it isn't empty.
    const b = c.box();
    const [, B] = twoAccounts(c, b);
    // A config dir reached through a link: the CLI names its lock on the path as given, so that is the lock taken here.
    const via = path.join(path.dirname(c.cdir()), "claude-via-link");
    fs.symlinkSync(c.cdir(), via);
    const got = b._claudeConfigLock(path.join(via, ".claude.json"));
    assert.equal(got, path.join(via, ".claude.json.lock"));
    fs.rmdirSync(got);
    fs.unlinkSync(via);
    // And a config file that is itself a link is never written through.
    const real = path.join(c.cdir(), "real-config.json");
    fs.renameSync(cfgOf(c), real);
    fs.symlinkSync(real, cfgOf(c));
    refused(() => b.use(B.accountId));
    fs.unlinkSync(cfgOf(c));
    fs.renameSync(real, cfgOf(c));
    const legacy = path.join(c.cdir(), ".config.json");
    fs.writeFileSync(
      legacy,
      JSON.stringify({
        oauthAccount: {
          accountUuid: "uuid-A",
          organizationUuid: "org-invented",
          emailAddress: "a@example.invalid",
        },
        theme: "legacy",
      }),
    );
    b.use(B.accountId);
    assert.equal(
      JSON.parse(read(legacy)).oauthAccount.emailAddress,
      "b@example.invalid",
      "the account went into the file the CLI reads",
    );
    assert.equal(JSON.parse(read(legacy)).theme, "legacy");
    assert.ok(c.idsClaude(b)[B.accountId].active);
  });

  it("CONTROL a change that fails between its two files never corrupts another saved account", (c) => {
    // The config was written as B, then .credentials.json failed (still A); the next Use saved A's tokens as B.
    const b = c.box();
    const [A, B] = twoAccounts(c, b);
    const savedB = JSON.parse(read(path.join(b._cpool(), `${B.accountId}.json`))).credentials;
    const restore = failingPut(b, ".credentials.json");
    const e = refused(() => b.use(B.accountId));
    assert.deepEqual([e.code, e.kind], [409, "change_unfinished"]);
    assert.match(e.message, /didn't finish/);
    assert.ok(exists(b._claudeJournal()));
    assert.deepEqual(
      [b.current().claude.signedIn, b.current().claude.account],
      [null, null],
      "mid-change is unknown, never B",
    );
    assert.deepEqual(
      b.accounts("claude").map((a) => a.active),
      [false, false],
      "an unfinished change shows no account as set",
    );
    restore();
    b.use(A.accountId); // finishes B from its saved profile, then switches to A
    assert.equal(
      JSON.parse(read(path.join(b._cpool(), `${B.accountId}.json`))).credentials,
      savedB,
      "B's saved sign-in is intact",
    );
    assert.ok(!exists(b._claudeJournal()));
    assert.equal(c.agents(), "a@example.invalid");
    b.use(B.accountId);
    assert.equal(read(credsOf(c)), savedB, "and B still signs in as B");
  });

  it("CONTROL a journal that cant be written changes nothing and leaves no lock", (c) => {
    const b = c.box();
    const [, B] = twoAccounts(c, b);
    const before = both(c);
    const restore = failingPut(b, "claude-placing.json");
    refused(() => b.use(B.accountId));
    restore();
    assert.ok(
      !exists(path.join(c.cdir(), ".claude.json.lock")),
      "the CLI's config lock taken here is always released",
    );
    assert.deepEqual(both(c), before);
    b.use(B.accountId);
    assert.equal(c.agents(), "b@example.invalid");
  });

  it("the legacy config is chosen exactly as the cli chooses it", (c) => {
    const d = c.cdir();
    fs.mkdirSync(d, { recursive: true });
    const legacy = path.join(d, ".config.json");
    fs.writeFileSync(legacy, "");
    fs.chmodSync(legacy, 0o400);
    const choose = (dir) => path.basename(BS.Box.prototype._claudeConfig(dir));
    assert.equal(choose(d), ".claude.json", "an empty read-only legacy file is not the config");
    fs.chmodSync(legacy, 0o600);
    assert.equal(
      choose(d),
      ".config.json",
      "an empty writable one is, while there is no .claude.json",
    );
    fs.writeFileSync(path.join(d, ".claude.json"), "{}");
    assert.equal(choose(d), ".claude.json");
    fs.writeFileSync(legacy, '{"x": 1}');
    assert.equal(choose(d), ".config.json", "a non-empty legacy file wins");
  });
});

// tmux can report a login's pane dead with no status and no signal: that must never read as a rejected code.
describe("LoginExitStatus", () => {
  const box = (tmuxOut, home) => {
    const b = Object.create(BS.Box.prototype);
    b.home = home;
    b._exists = () => true;
    b._tmux = () => ({ returncode: 0, stdout: tmuxOut, stderr: "" });
    return b;
  };
  const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "signin-exit-"));

  test("the recorded exit status wins over tmux", () => {
    const home = tmpHome();
    try {
      const b = box("1  ", home); // dead, no status, no signal
      const a = { attemptId: "att1", provider: "claude" };
      const d = b._scratch("att1", "claude");
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, ".login-exit"), "0");
      assert.equal(b._exit("p", a), 0);
      fs.writeFileSync(path.join(d, ".login-exit"), "1");
      assert.equal(b._exit("p", a), 1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("dead with neither status nor record is unknown not rejected", () => {
    const home = tmpHome();
    try {
      assert.equal(box("1  ", home)._exit("p", { attemptId: "att2", provider: "codex" }), "gone");
      assert.equal(box("1 0 ", home)._exit("p", { attemptId: "att3", provider: "codex" }), 0);
      assert.equal(box("1  9", home)._exit("p", { attemptId: "att4", provider: "codex" }), -1);
      assert.equal(box("0  ", home)._exit("p", { attemptId: "att5", provider: "codex" }), null);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

// The shell a login runs under records its exit status, and exits with it even when the record can't be written.
describe("LoginWrapper", () => {
  const runWrapped = (record, code) =>
    spawnSync("/bin/sh", ["-c", BS.LOGIN_WRAP, record, "/bin/sh", "-c", `exit ${code}`], {
      stdio: "ignore",
    }).status;

  test("records and exits with the login status", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "signin-wrap-"));
    try {
      for (const code of [0, 1, 3]) {
        assert.equal(runWrapped(path.join(d, ".login-exit"), code), code);
        assert.equal(read(path.join(d, ".login-exit")), String(code));
      }
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test("with no record possible tmux still gets the login status", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "signin-wrap-"));
    const d = path.join(base, "missing-folder"); // the record can't be written (like a full disk)
    try {
      for (const code of [0, 1]) assert.equal(runWrapped(path.join(d, ".login-exit"), code), code);
      assert.ok(!exists(d));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

// A sign-in still verifying long after its code (its login was lost, e.g. to a restart) offers Start again, and only then.
describe("StuckVerifying", () => {
  it("a stale verifying sign in says so and can be started again", (c) => {
    const b = c.box(),
      v = start(b, "claude"),
      aid = v.attemptId,
      pane = b._get(aid).pane;
    b._update(aid, { status: "verifying", verifyingAt: BS.iso() });
    assert.ok(!("stale" in b.view(b._get(aid))), "just taken: not stale");
    assert.equal(
      refused(() => start(b, "claude", { replaces: aid })).code,
      409,
      "a fresh verifying sign-in keeps its result",
    );
    b._update(aid, { verifyingAt: BS.iso(Date.now() / 1000 - BS.VERIFY_STALE_S - 5) });
    b._end(pane); // its login lost to a restart
    const w = b.view(b._get(aid));
    assert.ok(w.stale);
    assert.ok(w.interrupted);
    const n = start(b, "claude", { replaces: aid });
    assert.equal(n.status, "waiting");
    assert.notEqual(n.attemptId, aid);
    assert.ok(["superseded", "verifying", "failed"].includes(b._get(aid).status));
    assert.notEqual(b._get(aid).status, "verified");
  });
});

// Agents that run on a token set where OpenRig runs (Core passes CLAUDE_CODE_OAUTH_TOKEN to the seats) are signed in that way, on
// Core's word only (SIGNIN_AGENT_ENV_TOKENS, names only); nothing else changes.
describe("EnvToken", () => {
  it("core named token reads signed in via token", (c) => {
    const cur = c.box("box-a", { SIGNIN_AGENT_ENV_TOKENS: "CLAUDE_CODE_OAUTH_TOKEN" }).current();
    assert.deepEqual(cur.claude, { signedIn: true, via: "token", account: null, since: null });
    assert.notEqual(cur.codex.via, "token", "only the provider the name belongs to");
    assert.equal(
      c.box("box-a", { SIGNIN_AGENT_ENV_TOKENS: "ANTHROPIC_API_KEY" }).current().claude.via,
      "token",
    );
    assert.equal(
      c
        .box("box-a", { SIGNIN_AGENT_ENV_TOKENS: "OPENROUTER_API_KEY,ANTHROPIC_AUTH_TOKEN" })
        .current().claude.via,
      "token",
    );
    assert.notEqual(
      c
        .box("box-a", { SIGNIN_AGENT_ENV_TOKENS: "OPENROUTER_API_KEY,AWS_BEARER_TOKEN_BEDROCK" })
        .current().claude.via,
      "token",
      "another backend is not a Claude account",
    );
    assert.notEqual(
      c.box("box-a", { SIGNIN_AGENT_ENV_TOKENS: "OPENAI_API_KEY" }).current().codex.via,
      "token",
      "Codex: not claimed yet",
    );
  });

  it("the studios own token never answers for the agents once core speaks", (c) => {
    const toks = { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-fixture", ANTHROPIC_API_KEY: "sk-fixture" };
    const b = c.box("box-a", { SIGNIN_AGENT_ENV_TOKENS: "", ...toks }); // Core says: no token reaches the seats
    for (const n of Object.keys(toks)) assert.ok(!(n in b.cliEnv), n);
    assert.notEqual(b.current().claude.via, "token", "'' = none");
    const old = c.box("box-a", toks); // unset: an older Core, exactly as today
    for (const n of Object.keys(toks)) assert.ok(n in old.cliEnv, n);
  });

  it("no names or bad names change nothing", (c) => {
    for (const raw of [
      "",
      "SOMETHING_ELSE",
      "CLAUDE_CODE_OAUTH_TOKEN=sk-xyz",
      "claude_code_oauth_token",
      " CLAUDE_CODE_OAUTH_TOKEN",
    ]) {
      const cur = c.box("box-a", { SIGNIN_AGENT_ENV_TOKENS: raw }).current();
      assert.notEqual(cur.claude.via, "token", JSON.stringify(raw));
    }
    assert.ok(!("via" in c.box().current().claude), "unset: the CLI status, as before");
  });
});

// Sign out ends the provider's session before removing its copies. The fake CLI records what it revoked;
// the loopback TokenServer answers with an invalidated refresh token after that.
describe("RevokeCodex", () => {
  const revoked = (c) => {
    const p = path.join(c.fx, "codex-revoked.txt");
    return exists(p) ? read(p).split(/\s+/).filter(Boolean) : [];
  };
  const rt = (c) =>
    JSON.parse(read(path.join(c.homes.codexHome, "auth.json"))).tokens.refresh_token;
  const scratchLeft = (b) =>
    exists(path.join(b.home, "revoke")) ? sorted(names(path.join(b.home, "revoke"))) : [];

  it("ended the login is revoked by the clis own logout proven dead then every copy goes", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b),
      token = rt(c);
    const so = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual(
      [so.revoke, so.complete, so.removedActive, so.copies],
      ["ended", true, true, 1],
    );
    assert.ok(revoked(c).includes(token), "revoked by the CLI's own logout");
    assert.ok(so.probes >= 1);
    assert.ok(
      c.tokens.seen.every((r) => r.refresh_token === token),
      "only this login was ever checked",
    );
    assert.equal(b._meta()._signedOut[A.accountId].revoke, "ended");
    assert.deepEqual(scratchLeft(b), [], "no private copy left");
  });

  it("not confirmed offline nothing is removed or ended and it never says signed out", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    const v = c.approve(b, { mode: "reauth", account: A.accountId, check: false }); // an open sign-in for A
    const before = sorted(names(b._pool())),
      auth = readB(path.join(c.homes.codexHome, "auth.json"));
    fs.writeFileSync(path.join(c.fx, "token-server-mode"), "down");
    const so = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual(
      [so.revoke, so.complete, so.removedActive, so.stillActive, so.copies],
      ["notConfirmed", false, false, true, 0],
    );
    assert.deepEqual(
      [sorted(names(b._pool())), readB(path.join(c.homes.codexHome, "auth.json"))],
      [before, auth],
      "nothing removed",
    );
    assert.ok(
      !(A.accountId in (b._meta()._signedOut || {})),
      "no sign-out recorded: nothing was signed out",
    );
    assert.equal(b._get(v.attemptId).status, "waiting", "nothing ended either");
    assert.deepEqual(scratchLeft(b), []);
  });

  it("a logout that silently fails is bounded and not confirmed", async (c) => {
    const b = c.box("box-a", { FIXTURE_LOGOUT: "noop" });
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    const so = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual(
      [so.revoke, so.complete, so.probes],
      ["notConfirmed", false, BS.REVOKE_ROUNDS + 1],
      "stops after the bound",
    );
    assert.ok(exists(path.join(c.homes.codexHome, "auth.json")), "nothing removed");
  });

  it("every minted login is ended the last rounds too", async (c) => {
    // A logout that silently does nothing leaves the login live, so every probe mints a new one; each is ended in turn,
    // the one minted by the LAST round included, before the answer says not confirmed.
    const b = c.box("box-a", { FIXTURE_LOGOUT: "noop" });
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    const calls = [],
      real = b._codexLogout.bind(b);
    b._codexLogout = (raw, floor = 0) => {
      calls.push([JSON.parse(raw).tokens.refresh_token, floor]);
      return real(raw, floor);
    };
    const so = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual([so.revoke, so.probes], ["notConfirmed", BS.REVOKE_ROUNDS + 1]);
    assert.equal(
      calls.length,
      so.probes + 1,
      "the first logout, then one for every login a probe minted",
    );
    assert.ok(
      calls.slice(1).every(([, f]) => f === BS.MINTED_LOGOUT_FLOOR_S),
      "a minted login is ended even past the budget",
    );
    assert.ok(calls.slice(1).every(([t]) => t.startsWith("rt-rot-")));
    assert.deepEqual(scratchLeft(b), []);
  });

  it("a private copy left by a killed controller is swept under the lock and counted", async (c) => {
    // SIGNIN_HOME/revoke/<x> holds a whole login only while one action runs; one still there was left by a crash.
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    const left = path.join(b.home, "revoke", "deadbeefdeadbeef");
    fs.mkdirSync(left, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(left, "auth.json"),
      readB(path.join(c.homes.codexHome, "auth.json")),
    );
    const so = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual([so.revoke, so.complete], ["ended", true]);
    assert.deepEqual(scratchLeft(b), [], "no copy outlives a crash");
    assert.equal(b._meta()._signedOut[A.accountId].revokeLeftovers, 1, "and the record counts it");
  });

  it("remove anyway takes every copy without a revoke and records it as unconfirmed", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    fs.writeFileSync(path.join(c.fx, "token-server-mode"), "down");
    assert.equal((await b.signout(A.accountId)).signedOut.revoke, "notConfirmed");
    const n = c.tokens.seen.length,
      r = revoked(c); // (the not-confirmed attempt above did try its revoke)
    const so = (await b.signout(A.accountId, true)).signedOut;
    assert.deepEqual([so.revoke, so.removedActive, so.copies], ["removedUnconfirmed", true, 1]);
    assert.deepEqual([c.tokens.seen.length, revoked(c)], [n, r], "no new revoke and no probe");
    assert.equal(b._meta()._signedOut[A.accountId].revoke, "removedUnconfirmed");
  });

  it("a copy that refreshed on its own is proven too and the live token a probe mints is revoked at once", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    const pool = b._pool(),
      aBytes = read(path.join(pool, `${A.accountId}.json`));
    fs.writeFileSync(path.join(pool, "work.json"), aBytes.replaceAll("new-login", "refreshed")); // rig auth save of a refreshed A: its own refresh token
    const so = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual([so.revoke, so.complete], ["ended", true]);
    const minted = revoked(c).filter((t) => t.startsWith("rt-rot-"));
    assert.equal(
      minted.length,
      1,
      "the live copy's probe minted one token, and it was revoked in turn",
    );
    for (const f of [path.join(b.home, "accounts.json"), b.handoff])
      assert.ok(!read(f).includes(minted[0]), "a minted token is never written");
    assert.deepEqual(scratchLeft(b), []);
  });

  it("a login naming another issuer never sends its token anywhere", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    const f = path.join(c.homes.codexHome, "auth.json"),
      d = JSON.parse(read(f));
    d.tokens.oauth_provenance = { issuer: "https://evil.example.invalid", client_id: "x" };
    fs.writeFileSync(f, JSON.stringify(d));
    fs.writeFileSync(path.join(b._pool(), `${A.accountId}.json`), JSON.stringify(d));
    fs.rmSync(path.join(c.fx, "codex-revoked.txt"), { force: true });
    c.tokens.seen.length = 0;
    const so = (await b.signout(A.accountId)).signedOut;
    assert.equal(so.revoke, "notConfirmed");
    assert.deepEqual(c.tokens.seen, [], "no refresh request at all");
  });

  it("cores switch temp beside the sign in is a copy too", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    const codex = c.homes.codexHome;
    fs.writeFileSync(path.join(codex, "auth.json.tmp-4242"), readB(path.join(codex, "auth.json"))); // a crashed rig auth switch
    const so = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual([so.revoke, so.complete], ["ended", true]);
    assert.ok(!exists(path.join(codex, "auth.json.tmp-4242")));
  });

  it("a login with nothing online to end is removed and says so", async (c) => {
    const b = c.box("box-a", { FIXTURE_CODEX_REFRESH: "0" });
    c.asCodex("acct-A", "a@example.invalid");
    const A = c.approve(b);
    const so = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual([so.revoke, so.complete, so.probes], ["none", true, 0]);
  });

  test("only loopback can stand in for the token endpoint", () => {
    assert.equal(BS.codexTokenUrl({}), BS.CODEX_TOKEN_URL);
    for (const v of [
      "https://evil.example.invalid/oauth/token",
      "http://10.0.0.1:80/oauth/token",
      "http://127.0.0.1:9/elsewhere",
      "http://localhost:9/oauth/token",
    ])
      assert.equal(BS.codexTokenUrl({ SIGNIN_CODEX_TOKEN_URL: v }), BS.CODEX_TOKEN_URL, v);
    assert.equal(
      BS.codexTokenUrl({ SIGNIN_CODEX_TOKEN_URL: "http://127.0.0.1:4321/oauth/token" }),
      BS.CODEX_TOKEN_URL,
      "not without the test flag",
    );
    assert.equal(
      BS.codexTokenUrl({
        SIGNIN_CODEX_TOKEN_URL: "http://127.0.0.1:4321/oauth/token",
        SIGNIN_TEST_HOOKS: "1",
      }),
      "http://127.0.0.1:4321/oauth/token",
    );
  });

  it("a read during codexs in place write is read again", async (c) => {
    const b = c.box(),
      p = path.join(c.tmp, "mid.json");
    fs.writeFileSync(p, '{"tokens": '); // truncated, mid-write
    const go = new Int32Array(new SharedArrayBuffer(4));
    const writer = new Worker(
      `const { workerData } = require("node:worker_threads"); const fs = require("node:fs");
       Atomics.wait(workerData.go, 0, 0);
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
       fs.writeFileSync(workerData.p, '{"tokens": {"account_id": "x"}}');`,
      { eval: true, workerData: { go, p } },
    );
    await new Promise((r) => writer.once("online", r));
    const done = new Promise((r) => writer.once("exit", r));
    Atomics.store(go, 0, 1);
    Atomics.notify(go, 0);
    const got = b._readLogin(p);
    await done;
    assert.equal(JSON.parse(got).tokens.account_id, "x");
  });
});

describe("RevokeClaude", () => {
  const revoked = (c) => {
    const p = path.join(c.fx, "claude-revoked.txt");
    return exists(p) ? read(p).split(/\s+/).filter(Boolean) : [];
  };
  const probes = (c) => {
    const p = path.join(c.fx, "claude-probes.log");
    return exists(p)
      ? read(p)
          .split("\n")
          .filter(Boolean)
          .map((x) => JSON.parse(x))
      : [];
  };
  const credsOf = (c) => path.join(c.cdir(), ".credentials.json");

  it("ended by the clis logout proven with the cli itself harmlessly", async (c) => {
    const b = c.box();
    c.asClaude("uuid-A", "a@example.invalid");
    const A = c.approveClaude(b);
    const token = JSON.parse(read(credsOf(c))).claudeAiOauth.refreshToken;
    const so = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual([so.revoke, so.complete, so.removedActive], ["ended", true, true]);
    assert.ok(revoked(c).includes(token));
    const pr = probes(c);
    assert.ok(pr.length >= 1);
    assert.deepEqual(
      pr[0].argv,
      [
        "--tools",
        "",
        "--no-session-persistence",
        "--disable-slash-commands",
        "--strict-mcp-config",
      ],
      "no tools, no session",
    );
    assert.ok(
      pr[0].cwd.includes(path.join(b.home, "revoke")),
      "from a private copy, never a seat folder",
    );
    assert.deepEqual(names(path.join(b.home, "revoke")), [], "and the private copy is gone");
  });

  it("not confirmed when the probe answers anything but the clis own words", async (c) => {
    const b = c.box("box-a", { FIXTURE_CLAUDE_PROBE: "unknown" });
    c.asClaude("uuid-A", "a@example.invalid");
    const A = c.approveClaude(b);
    let so = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual([so.revoke, so.complete, so.removedActive], ["notConfirmed", false, false]);
    assert.ok(exists(credsOf(c)), "nothing removed; the agents are still signed in");
    so = (await b.signout(A.accountId, true)).signedOut;
    assert.deepEqual([so.revoke, so.removedActive], ["removedUnconfirmed", true]);
  });

  it("a logout that silently fails is bounded", async (c) => {
    const b = c.box("box-a", { FIXTURE_LOGOUT: "noop" });
    c.asClaude("uuid-A", "a@example.invalid");
    const A = c.approveClaude(b);
    const so = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual([so.revoke, so.probes], ["notConfirmed", BS.REVOKE_ROUNDS + 1]);
  });

  it("remove anyway waives the proof never identity a switch right before the remove is kept", async (c) => {
    // With anyway, a switch to another person between the re-read and the remove must not delete THAT person's sign-in.
    const b = c.box();
    c.asClaude("uuid-A", "a@example.invalid");
    const A = c.approveClaude(b);
    const cred = credsOf(c);
    const other = JSON.stringify({
      claudeAiOauth: { accessToken: "invented-at-B", refreshToken: "invented-rt-B" },
    });
    const real = b._removeActiveIf.bind(b);
    b._removeActiveIf = (p, same, hold = null) => {
      if (p === cred) fs.writeFileSync(cred, other); // another person's sign-in lands right before the remove
      return real(p, same, hold);
    };
    const so = (await b.signout(A.accountId, true)).signedOut;
    assert.deepEqual(
      [so.revoke, so.removedActive, so.complete],
      ["removedUnconfirmed", false, false],
    );
    assert.equal(read(cred), other, "the other person's sign-in is kept");
  });

  it("remove anyway of the other claude sign in keeps a switch right before the remove", async (c) => {
    fs.mkdirSync(c.cdir(), { recursive: true });
    const cred = credsOf(c);
    fs.writeFileSync(
      cred,
      '{"claudeAiOauth": {"accessToken": "invented-x", "refreshToken": "invented-rt-other"}}',
    );
    const other = JSON.stringify({
      claudeAiOauth: { accessToken: "invented-at-B", refreshToken: "invented-rt-B" },
    });
    const b = c.box(),
      real = b._removeActiveIf.bind(b);
    b._removeActiveIf = (p, same, hold = null) => {
      if (p === cred) fs.writeFileSync(cred, other);
      return real(p, same, hold);
    };
    const out = (await b.signoutOther("claude", true)).signedOut;
    assert.deepEqual(
      [out.revoke, out.removedActive, out.complete],
      ["removedUnconfirmed", false, false],
    );
    assert.equal(read(cred), other);
  });

  it("the other claude sign in is ended at anthropic too", async (c) => {
    fs.mkdirSync(c.cdir(), { recursive: true });
    fs.writeFileSync(
      credsOf(c),
      '{"claudeAiOauth": {"accessToken": "invented-x", "refreshToken": "invented-rt-other"}}',
    );
    const b = c.box(),
      out = (await b.signoutOther("claude")).signedOut;
    assert.deepEqual([out.revoke, out.removedActive], ["ended", true]);
    assert.ok(revoked(c).includes("invented-rt-other"));
  });
});

// Claude Code 2.1.330's login link: https://claude.ai/oauth/authorize?z-<43 base64url>, no state=. The contract
// reads its state from the 43 characters; the code is still authorizationCode#state and binds to THIS attempt.
describe("ClaudeCode2330Link", () => {
  test("the opaque link gives its state and nothing looser passes", () => {
    const st = "A".repeat(20) + "_-" + "b".repeat(21);
    assert.equal(FAC.urlState(`https://claude.ai/oauth/authorize?z-${st}`), st);
    for (const bad of [
      `https://claude.ai/oauth/authorize?z-${st}&x=1`,
      `https://claude.ai/oauth/authorize?z-${st.slice(0, -1)}`,
      `https://claude.ai/oauth/authorize?y-${st}`,
      `https://evil.example.invalid/oauth/authorize?z-${st}`,
      `http://claude.ai/oauth/authorize?z-${st}`,
      `https://claude.ai/oauth/authorize?z-${st}#f`,
      `https://claude.ai/other?z-${st}`,
      `https://claude.ai/oauth/authorize?state=${st}`,
    ])
      assert.equal(FAC.urlState(bad), null, bad);
    assert.equal(
      FAC.urlState("https://platform.claude.com/oauth/authorize?code=true&state=abc"),
      "abc",
      "the older links still pass",
    );
  });

  it("a studio sign in on the new link binds the pasted code to its attempt", (c) => {
    const b = c.box("box-a", { FIXTURE_LINK: "opaque" });
    c.asClaude("uuid-N", "n@example.invalid");
    const v = start(b, "claude");
    assert.equal(v.status, "waiting");
    assert.ok(v.link.startsWith("https://claude.ai/oauth/authorize?z-"));
    const a = b.submit(v.attemptId, `AUTHCODE#${FAC.urlState(v.link)}`).attempt;
    assert.deepEqual([a.status, a.activation], ["verified", "set"]);
    const v2 = start(b, "claude");
    refused(() => b.submit(v2.attemptId, "AUTHCODE#" + "x".repeat(43))); // another attempt's state: refused
  });
});

// A CLI/Core write outside our lock must not be mistaken for the login just proven dead.
describe("RevokeConcurrentLogin", () => {
  it("a new codex login for the same person during the probe is kept", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const a = c.approve(b);
    const p = path.join(c.homes.codexHome, "auth.json");
    const saved = path.join(b._pool(), `${a.accountId}.json`),
      before = readB(saved);
    const freshObj = JSON.parse(read(p));
    freshObj.tokens.refresh_token = "invented-fresh-login";
    const fresh = Buffer.from(JSON.stringify(freshObj));
    const end = b._endAtProvider.bind(b);
    b._endAtProvider = async (...args) => {
      const result = await end(...args);
      fs.writeFileSync(p, fresh);
      return result;
    };
    const so = (await b.signout(a.accountId)).signedOut;
    assert.deepEqual([so.revoke, so.complete], ["notConfirmed", false]);
    assert.deepEqual(readB(p), fresh);
    assert.deepEqual(readB(saved), before);
  });

  it("a new claude login for the same person during the probe is kept", async (c) => {
    const b = c.box();
    c.asClaude("uuid-A", "a@example.invalid");
    const a = c.approveClaude(b);
    const p = path.join(c.homes.claudeConfigDir, ".credentials.json");
    const saved = path.join(b._cpool(), `${a.accountId}.json`),
      before = readB(saved);
    const freshObj = JSON.parse(read(p));
    freshObj.claudeAiOauth.refreshToken = "invented-fresh-login";
    const fresh = JSON.stringify(freshObj);
    const end = b._endAtProvider.bind(b);
    b._endAtProvider = async (...args) => {
      const result = await end(...args);
      fs.writeFileSync(p, fresh);
      return result;
    };
    const so = (await b.signout(a.accountId)).signedOut;
    assert.deepEqual([so.revoke, so.complete], ["notConfirmed", false]);
    assert.equal(read(p), fresh);
    assert.deepEqual(readB(saved), before);
  });

  it("a named claude login arriving during an other signout is kept", async (c) => {
    const b = c.box(),
      d = c.homes.claudeConfigDir;
    fs.mkdirSync(d, { recursive: true });
    const p = path.join(d, ".credentials.json");
    fs.writeFileSync(p, '{"claudeAiOauth":{"refreshToken":"invented-old"}}');
    const fresh = '{"claudeAiOauth":{"refreshToken":"invented-new"}}',
      end = b._endAtProvider.bind(b);
    b._endAtProvider = async (...args) => {
      const result = await end(...args);
      fs.writeFileSync(p, fresh);
      fs.writeFileSync(
        path.join(d, ".claude.json"),
        JSON.stringify({
          oauthAccount: { accountUuid: "uuid-new", emailAddress: "new@example.invalid" },
        }),
      );
      return result;
    };
    const so = (await b.signoutOther("claude")).signedOut;
    assert.ok(!so.removedActive);
    assert.equal(read(p), fresh);
    assert.ok("oauthAccount" in JSON.parse(read(path.join(d, ".claude.json"))));
  });

  it("unconfirmed signout closes every pool file it opened", async (c) => {
    for (const provider of ["codex", "claude"]) {
      const b = c.box("box-" + provider, { FIXTURE_CLAUDE_PROBE: "unknown" });
      let a;
      if (provider === "codex") {
        c.asCodex("acct-A", "a@example.invalid");
        a = c.approve(b);
        fs.writeFileSync(path.join(c.fx, "token-server-mode"), "down");
      } else {
        c.asClaude("uuid-A", "a@example.invalid");
        a = c.approveClaude(b);
      }
      const held = [],
        scan = b._scanPool.bind(b);
      b._scanPool = (...args) => {
        const result = scan(...args);
        held.push(...result[1].values());
        return result;
      };
      const so = (await b.signout(a.accountId)).signedOut;
      assert.equal(so.revoke, "notConfirmed", provider);
      assert.ok(held.length, provider);
      try {
        assert.ok(
          held.every((f) => f.closed),
          `${provider}: no pool descriptors retained after the early return`,
        );
      } finally {
        for (const f of held) f.close();
      }
    }
  });

  it("slow logout uses the whole operation budget and removes its private copy", async (c) => {
    for (const provider of ["codex", "claude"]) {
      const b = c.box("budget-" + provider);
      let a;
      if (provider === "codex") {
        c.asCodex("acct-B", "b@example.invalid");
        a = c.approve(b);
      } else {
        c.asClaude("uuid-B", "b@example.invalid");
        a = c.approveClaude(b);
      }
      const slow = path.join(c.tmp, "slow-" + provider);
      fs.writeFileSync(slow, "#!/bin/sh\nexec sleep 5\n", { mode: 0o700 });
      b.bins[provider] = slow;
      const started = performance.now();
      const was = BS.timing.END_BUDGET_S;
      BS.timing.END_BUDGET_S = 0.15;
      let so;
      try {
        so = (await b.signout(a.accountId)).signedOut;
      } finally {
        BS.timing.END_BUDGET_S = was;
      }
      assert.ok(performance.now() - started < 3000, provider);
      assert.deepEqual(
        [so.revoke, so.removedActive, so.complete],
        ["notConfirmed", false, false],
        provider,
      );
      assert.deepEqual(
        names(path.join(b.home, "revoke")),
        [],
        "cleanup runs before the enclosing HTTP controller could kill it",
      );
    }
  });

  it("a new pool login during cleanup is kept and makes the result incomplete", async (c) => {
    const b = c.box();
    c.asCodex("acct-A", "a@example.invalid");
    const a = c.approve(b);
    const freshObj = JSON.parse(read(path.join(c.homes.codexHome, "auth.json")));
    freshObj.tokens.refresh_token = "invented-late-login";
    const raw = Buffer.from(JSON.stringify(freshObj));
    const late = path.join(b._pool(), "late.json"),
      endAttempts = b._endAttemptsFor.bind(b);
    b._endAttemptsFor = (...args) => {
      const result = endAttempts(...args);
      fs.writeFileSync(late, raw);
      return result;
    };
    const so = (await b.signout(a.accountId)).signedOut;
    assert.ok(!so.complete);
    assert.deepEqual(readB(late), raw);
  });

  it("an unreadable 401 or client error is not proof the login ended", async (c) => {
    const bodies = ["<html>Unauthorized</html>", '{"error":{"code":"invalid_client"}}'];
    for (const [i, body] of bodies.entries()) {
      // An endpoint that answers every refresh with 401 and this body.
      const server = await new TokenServer(c.fx, (res) => {
        res.writeHead(401, { "content-type": "text/plain" });
        res.end(body);
      }).start();
      c.extraServers.push(server);
      const b = c.box("http-" + i, {
        FIXTURE_LOGOUT: "noop",
        SIGNIN_CODEX_TOKEN_URL: `http://127.0.0.1:${server.port}/oauth/token`,
      });
      c.asCodex("acct-A", "a@example.invalid");
      const a = c.approve(b);
      const p = path.join(c.homes.codexHome, "auth.json"),
        before = readB(p);
      const so = (await b.signout(a.accountId)).signedOut;
      assert.deepEqual(
        [so.revoke, so.complete, so.removedActive],
        ["notConfirmed", false, false],
        body,
      );
      assert.ok(server.seen.length >= 1, "the refresh was asked");
      assert.deepEqual(readB(p), before);
    }
  });
});

// SIGNIN_CLAUDE_AGENTS_ENV: how the box's agents run Claude. 'default' = WITHOUT CLAUDE_CONFIG_DIR, so
// their account lives in <HOME>/.claude.json by the CLI's own rule and their credentials in <HOME>/.claude/.credentials.json: Sign in
// places the account there, Sign out clears it there, and their status is read without CLAUDE_CONFIG_DIR. 'config-dir' (unset) is today.
describe("AgentsEnvDefault", () => {
  const boxd = (c, m = "default") =>
    new BS.Box(path.join(c.tmp, "box-d"), "box-d", {
      socket: c.sock,
      claude: path.join(BIN, "claude"),
      codex: path.join(BIN, "codex"),
      env: c.env,
      claudeAgentsEnv: m,
      ...c.homes,
    });
  const approve = (c, b) => {
    const v = start(b, "claude");
    return b.submit(v.attemptId, `AUTHCODE#${FAC.urlState(v.link)}`).attempt;
  };
  const homeCfg = (c) => path.join(c.homes.agentHome, ".claude.json");
  const dirCfg = (c) => path.join(c.homes.claudeConfigDir, ".claude.json");
  const creds = (c) => path.join(c.homes.claudeConfigDir, ".credentials.json");
  // The CLI's config lock is on the file the agents read: in 'default', <HOME>/.claude.json.lock.
  const shortLockWait = async (f) => {
    const was = BS.timing.CLAUDE_LOCK_WAIT_S;
    BS.timing.CLAUDE_LOCK_WAIT_S = 0.5;
    try {
      return await f();
    } finally {
      BS.timing.CLAUDE_LOCK_WAIT_S = was;
    }
  };

  it("default places the account in the home root file and sign out clears it there", async (c) => {
    fs.mkdirSync(path.dirname(homeCfg(c)), { recursive: true });
    fs.writeFileSync(homeCfg(c), JSON.stringify({ theme: "dark", projects: { x: 1 } }));
    const b = boxd(c);
    c.asClaude("uuid-A", "a@example.invalid");
    const A = approve(c, b);
    assert.equal(A.status, "verified");
    let conf = JSON.parse(read(homeCfg(c)));
    assert.equal(
      conf.oauthAccount.emailAddress,
      "a@example.invalid",
      "the account is where an env-less lead reads it",
    );
    assert.deepEqual([conf.theme, conf.projects], ["dark", { x: 1 }], "every other setting kept");
    assert.ok(
      !(exists(dirCfg(c)) && "oauthAccount" in JSON.parse(read(dirCfg(c)))),
      "nothing placed in the file the lead never reads",
    );
    assert.ok(fs.statSync(creds(c)).isFile(), "the credentials are where both modes read them");
    assert.ok(
      Object.fromEntries(b.accounts("claude").map((a) => [a.accountId, a]))[A.accountId].active,
    );
    // The agents' status is read as they run it: no CLAUDE_CONFIG_DIR.
    const st = c
      .seen()
      .filter((r) => r.what === "claude status" && [null, ""].includes(r.CLAUDE_CONFIG_DIR));
    assert.ok(st.length, "a status check ran without CLAUDE_CONFIG_DIR");
    const so = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual(
      [so.wasActive, so.removedActive, so.complete],
      [true, true, true],
      JSON.stringify(so),
    );
    conf = JSON.parse(read(homeCfg(c)));
    assert.ok(
      !("oauthAccount" in conf),
      "the home-root account an env-less lead reads is cleared (it used to be left behind)",
    );
    assert.deepEqual([conf.theme, conf.projects], ["dark", { x: 1 }], "every other setting kept");
    assert.ok(!exists(creds(c)));
  });

  it("config dir unset is unchanged", async (c) => {
    const b = boxd(c, "config-dir");
    c.asClaude("uuid-A", "a@example.invalid");
    const A = approve(c, b);
    assert.equal(JSON.parse(read(dirCfg(c))).oauthAccount.emailAddress, "a@example.invalid");
    assert.ok(!exists(homeCfg(c)), "the home-root file is never written in config-dir");
    await b.signout(A.accountId);
    assert.ok(!("oauthAccount" in JSON.parse(read(dirCfg(c)))));
  });

  it("bindings take the mode and refuse anything else", (c) => {
    const base = {
      SIGNIN_HOME: path.join(c.tmp, "h"),
      SIGNIN_MACHINE: "box-a",
      SIGNIN_CLAUDE: path.join(BIN, "claude"),
      SIGNIN_CODEX: path.join(BIN, "codex"),
      SIGNIN_AGENT_HOME: c.homes.agentHome,
      SIGNIN_CODEX_HOME: c.homes.codexHome,
      SIGNIN_CLAUDE_CONFIG_DIR: c.homes.claudeConfigDir,
    };
    assert.equal(BS.bindings(base).SIGNIN_CLAUDE_AGENTS_ENV, "config-dir", "unset is today");
    assert.equal(
      BS.bindings({ ...base, SIGNIN_CLAUDE_AGENTS_ENV: "default" }).SIGNIN_CLAUDE_AGENTS_ENV,
      "default",
    );
    for (const bad of [
      { ...base, SIGNIN_CLAUDE_AGENTS_ENV: "banana" },
      {
        ...base,
        SIGNIN_CLAUDE_AGENTS_ENV: "default",
        SIGNIN_CLAUDE_CONFIG_DIR: path.join(c.tmp, "elsewhere", ".claude"),
      },
    ]) {
      const e = refused(() => BS.bindings(bad));
      assert.deepEqual([e.code, e.kind], [503, "not_set_up"]);
      assert.match(e.message, /SIGNIN_CLAUDE_AGENTS_ENV/);
    }
    // A 'default' box whose config dir isn't <HOME>/.claude: either setting may be the wrong one, so the refusal names both.
    let e = refused(() =>
      BS.bindings({
        ...base,
        SIGNIN_CLAUDE_AGENTS_ENV: "default",
        SIGNIN_CLAUDE_CONFIG_DIR: path.join(c.tmp, "elsewhere", ".claude"),
      }),
    );
    assert.match(e.message, /SIGNIN_CLAUDE_CONFIG_DIR/);
    e = refused(() => BS.bindings({ ...base, SIGNIN_CLAUDE_AGENTS_ENV: "banana" }));
    assert.doesNotMatch(
      e.message,
      /SIGNIN_CLAUDE_CONFIG_DIR/,
      "an unknown mode names only the mode",
    );
    assert.throws(() => boxd(c, "banana"), FAC.ValueError);
  });

  it("default a held home config lock places nothing and the lock is kept", (c) =>
    shortLockWait(() => {
      fs.mkdirSync(path.dirname(homeCfg(c)), { recursive: true });
      fs.writeFileSync(homeCfg(c), JSON.stringify({ theme: "dark" }));
      const lock = homeCfg(c) + ".lock";
      fs.mkdirSync(lock); // a running Claude is saving the file the lead reads
      const before = readB(homeCfg(c));
      const b = boxd(c);
      c.asClaude("uuid-A", "a@example.invalid");
      const A = approve(c, b);
      assert.deepEqual(
        [A.status, A.activation],
        ["verified", "failed"],
        "the sign-in is kept; placing it waited and gave up",
      );
      assert.deepEqual(readB(homeCfg(c)), before, "nothing written under a held lock");
      assert.ok(!exists(creds(c)), "the credentials go in only with the account");
      assert.deepEqual(
        globNames(path.dirname(homeCfg(c)), /^\.claude\.json\..*\.tmp$/),
        [],
        "no temp copy left",
      );
      assert.ok(fs.statSync(lock).isDirectory(), "the CLI's lock is never removed from here");
      fs.rmdirSync(lock);
      // CONTROL: the config dir's file is NOT the one locked in 'default': a lock there doesn't stop the placement.
      const dlock = dirCfg(c) + ".lock";
      fs.mkdirSync(path.dirname(dlock), { recursive: true });
      fs.mkdirSync(dlock);
      const b2 = boxd(c);
      c.asClaude("uuid-B", "b@example.invalid");
      approve(c, b2);
      assert.equal(JSON.parse(read(homeCfg(c))).oauthAccount.emailAddress, "b@example.invalid");
      fs.rmdirSync(dlock);
    }));

  it("sign out with the config locked is not complete and says the account stayed", async (c) => {
    const b = boxd(c);
    c.asClaude("uuid-A", "a@example.invalid");
    const A = approve(c, b);
    assert.equal(JSON.parse(read(homeCfg(c))).oauthAccount.emailAddress, "a@example.invalid");
    await shortLockWait(async () => {
      const lock = homeCfg(c) + ".lock";
      fs.mkdirSync(lock);
      const so = (await b.signout(A.accountId)).signedOut;
      assert.deepEqual(
        [so.removedActive, so.accountLeft, so.complete],
        [true, true, false],
        JSON.stringify(so),
      );
      assert.ok(!exists(creds(c)), "the credentials still go");
      assert.ok(
        "oauthAccount" in JSON.parse(read(homeCfg(c))),
        "the account name stayed, and the answer says so",
      );
      fs.rmdirSync(lock);
    });
  });

  it("sign out with a symlinked config is never called complete and changes nothing through the link", async (c) => {
    const b = boxd(c);
    c.asClaude("uuid-A", "a@example.invalid");
    const A = approve(c, b);
    const real = path.join(c.tmp, "elsewhere.json");
    fs.writeFileSync(real, readB(homeCfg(c)));
    fs.unlinkSync(homeCfg(c));
    fs.symlinkSync(real, homeCfg(c)); // a box that links ~/.claude.json somewhere else
    const so = (await b.signout(A.accountId)).signedOut;
    // Read only as a regular file, the config names no one, so who the agents are signed in as can't be told from here: their
    // credentials stay, and the answer says so instead of 'complete'.
    assert.deepEqual([so.configUnreadable, so.complete], [true, false], JSON.stringify(so));
    assert.ok(
      exists(creds(c)),
      "credentials that may still be the agents' sign-in are never removed blind",
    );
    assert.ok(fs.lstatSync(homeCfg(c)).isSymbolicLink(), "the link is never replaced");
    assert.ok(
      "oauthAccount" in JSON.parse(read(real)),
      "its target is never written through the link",
    );
  });

  it("CONTROL sign out when the config names no account is complete", async (c) => {
    const b = boxd(c);
    c.asClaude("uuid-A", "a@example.invalid");
    const A = approve(c, b);
    const conf = JSON.parse(read(homeCfg(c)));
    delete conf.oauthAccount;
    fs.writeFileSync(homeCfg(c), JSON.stringify(conf));
    const so = (await b.signout(A.accountId)).signedOut;
    assert.deepEqual(
      [so.accountLeft, so.complete],
      [false, true],
      "nothing to clear is not a failure",
    );
  });

  it("housekeeping sweeps a crashed config temp only when its writer is gone and it is old", (c, t) => {
    let dead = null;
    for (let p = 4_000_000; p < 4_000_100; p++)
      if (!BS.pidAlive(p)) {
        dead = p;
        break;
      }
    if (dead === null) return t.skip("no free process id found");
    const folder = path.dirname(homeCfg(c));
    fs.mkdirSync(folder, { recursive: true });
    const old = Date.now() / 1000 - BS.CLAUDE_TMP_STALE_S - 60;
    const tmp = (name, at = old, link = false) => {
      const q = path.join(folder, name);
      if (link) fs.symlinkSync(path.join(c.tmp, "nowhere"), q);
      else {
        fs.writeFileSync(q, '{"oauthAccount": {}}');
        fs.utimesSync(q, at, at);
      }
      return q;
    };
    const gone = tmp(`.claude.json.${dead}.abc123.tmp`);
    const goneDir = c.homes.claudeConfigDir;
    fs.mkdirSync(goneDir, { recursive: true });
    const gone2 = path.join(goneDir, `.claude.json.${dead}.0f0f0f.tmp`);
    fs.writeFileSync(gone2, "{}");
    fs.utimesSync(gone2, old, old);
    const fresh = tmp(`.claude.json.${dead}.def456.tmp`, Date.now() / 1000);
    const live = tmp(`.claude.json.${process.pid}.aaa111.tmp`);
    const other = tmp(".claude.json.backup");
    const notours = tmp(`.claude.json.tmp.${dead}.123`);
    const link = tmp(`.claude.json.${dead}.bbb222.tmp`, old, true);
    boxd(c).tidy();
    assert.ok(
      !(exists(gone) || exists(gone2)),
      "an old copy whose writer is gone is removed, in either config folder",
    );
    for (const [q, why] of [
      [fresh, "too recent"],
      [live, "its writer is running"],
      [other, "not our name"],
      [notours, "the CLI's own name shape"],
    ])
      assert.ok(exists(q), why);
    assert.ok(fs.lstatSync(link).isSymbolicLink(), "a link is never removed");
  });
});

// This machine's accounts, not one person's. Anyone who can open this Studio adds, uses, removes, signs out and signs in again any
// account, and sees, finishes, cancels or replaces a sign-in someone else started. Who added an account (accounts.json addedBy) and
// who started a sign-in (by) are records, never permissions.
describe("Collaborators", () => {
  const OWNER = "owner@example.invalid",
    BO = "bo@example.invalid";
  const as = (c, actor, owner) =>
    new BS.Box(path.join(c.tmp, "box-a"), "box-a", {
      socket: c.sock,
      claude: path.join(BIN, "claude"),
      codex: path.join(BIN, "codex"),
      env: c.env,
      actor,
      actorOwner: owner,
      ...c.homes,
    });
  const add = (c, b, uuid, email, by) => {
    c.asClaude(uuid, email);
    const v = start(b, "claude", { by });
    const a = b.submit(v.attemptId, `AUTHCODE#${FAC.urlState(v.link)}`).attempt;
    assert.equal(a.status, "verified");
    return a.accountId;
  };
  // f may still be refused for another reason (nothing to sign out, say), never because someone else owns the account.
  const neverNotYours = async (f) => {
    try {
      return await f();
    } catch (e) {
      if (!(e instanceof FAC.Refused)) throw e;
      assert.notEqual(e.kind, "not_yours", e.message);
    }
  };

  it("a collaborator adds signs in and signs out their own account and uses anyones", async (c) => {
    const owner = as(c, OWNER, true),
      bo = as(c, BO, false);
    const A = add(c, owner, "uuid-A", "a@example.invalid", OWNER);
    const B = add(c, bo, "uuid-B", "b@example.invalid", BO);
    assert.deepEqual([c.idsClaude(bo)[A].addedBy, c.idsClaude(bo)[B].addedBy], [OWNER, BO]);
    bo.use(B);
    assert.ok(c.idsClaude(bo)[B].active, "Use on their own account");
    bo.use(A);
    assert.ok(c.idsClaude(bo)[A].active, "Use on an account someone else added");
    const so = (await bo.signout(B)).signedOut;
    assert.equal(so.accountId, B);
    assert.ok(!(B in c.idsClaude(bo)));
  });

  it("a collaborator signs in again signs out and removes an account someone else added", async (c) => {
    const owner = as(c, OWNER, true),
      bo = as(c, BO, false);
    const A = add(c, owner, "uuid-A", "a@example.invalid", OWNER);
    const B = add(c, bo, "uuid-B", "b@example.invalid", BO);
    bo.use(B);
    assert.equal(c.idsClaude(bo)[A].addedBy, OWNER, "who added it stays on record");
    const r = start(bo, "claude", { mode: "reauth", account: A, by: BO });
    assert.ok(r.attemptId, "signing in again to the owner's account");
    bo.cancel(r.attemptId);
    const so = (await bo.signout(A)).signedOut;
    assert.equal(so.accountId, A);
    assert.ok(!(A in c.idsClaude(bo)));
    // And a third person changes the collaborator's.
    as(c, "cy@example.invalid", false).use(B);
    const bo2 = as(c, "cy@example.invalid", false);
    assert.equal((await bo2.signout(B)).signedOut.accountId, B);
  });

  it("an account added outside this page is anyones to change", (c) => {
    const owner = as(c, OWNER, true),
      bo = as(c, BO, false);
    const X = add(c, as(c, null, true), "uuid-X", "x@example.invalid", null); // added with no verified person (Core, the CLI, an older page)
    const Y = add(c, owner, "uuid-Y", "y@example.invalid", OWNER);
    assert.equal(c.idsClaude(bo)[X].addedBy, null);
    bo.use(Y);
    bo.remove(X);
    assert.ok(!(X in c.idsClaude(bo)));
  });

  it("anyone who can open the studio signs out the other sign in", async (c) => {
    await neverNotYours(() => as(c, BO, false).signoutOther("claude"));
  });

  it("anyone who can open the studio cancels or replaces a sign in someone else started", (c) => {
    const owner = as(c, OWNER, true),
      bo = as(c, BO, false);
    c.asClaude("uuid-A", "a@example.invalid");
    let v = start(owner, "claude", { by: OWNER });
    assert.equal(
      bo.cancel(v.attemptId).status,
      "canceled",
      "the owner's, canceled by a collaborator",
    );
    v = start(owner, "claude", { by: OWNER });
    const w = start(bo, "claude", { replaces: v.attemptId, by: BO });
    assert.equal(owner._get(v.attemptId).status, "superseded");
    assert.equal(owner._get(w.attemptId).by, BO);
  });

  it("a collaborator sees and finishes someone elses sign in", (c) => {
    const owner = as(c, OWNER, true),
      bo = as(c, BO, false);
    c.asClaude("uuid-A", "a@example.invalid");
    const v = start(owner, "claude", { by: OWNER });
    let seen = Object.fromEntries(bo.list().map((x) => [x.attemptId, x]))[v.attemptId];
    assert.equal(seen.by, OWNER, "who started it is shown");
    assert.ok(
      seen.link && seen.takesPastedCode && seen.canCancel,
      "every step, for anyone who can open this Studio",
    );
    const a = bo.submit(v.attemptId, `AUTHCODE#${FAC.urlState(v.link)}`).attempt;
    assert.equal(a.status, "verified");
    assert.ok(a.accountId in c.idsClaude(owner));
    assert.equal(
      c.idsClaude(owner)[a.accountId].addedBy,
      BO,
      "the finisher is recorded as who added it, never the starter",
    );
    // A Codex device sign-in: its link and code are shown to anyone who can open this Studio, and anyone cancels it.
    const cx = start(owner, "codex", { by: OWNER });
    seen = Object.fromEntries(bo.list().map((x) => [x.attemptId, x]))[cx.attemptId];
    assert.equal(seen.by, OWNER);
    assert.ok(seen.link);
    assert.equal(bo.cancel(cx.attemptId).status, "canceled");
  });

  it("a plain add never ends someone elses open sign in", (c) => {
    const owner = as(c, OWNER, true),
      bo = as(c, BO, false);
    c.asClaude("uuid-A", "a@example.invalid");
    const v = start(owner, "claude", { by: OWNER });
    let e = refused(() => start(bo, "claude", { by: BO }));
    assert.deepEqual([e.code, e.kind], [409, "other_signin_open"]);
    assert.ok(e.message.includes("owner@example.invalid is signing in to Claude"));
    assert.equal(owner._get(v.attemptId).status, "waiting", "the owner's sign-in goes on");
    assert.ok(start(bo, "codex", { by: BO }).attemptId, "another provider is free");
    e = refused(() => start(owner, "codex", { by: OWNER }));
    assert.ok(
      e.message.includes("bo@example.invalid is signing in to Codex"),
      "the owner's plain Add doesn't end it either",
    );
    // Their own open sign-in: a new start replaces it, as before.
    const w = start(owner, "claude", { by: OWNER });
    assert.equal(owner._get(v.attemptId).status, "superseded");
    assert.equal(owner._get(w.attemptId).status, "waiting");
    // An expired link doesn't hold anyone up.
    owner._update(w.attemptId, { expiresAt: "2000-01-01T00:00:00Z" });
    assert.ok(start(bo, "claude", { by: BO }).attemptId);
  });

  it("the owner can explicitly replace a collaborators open sign in", (c) => {
    const owner = as(c, OWNER, true),
      bo = as(c, BO, false);
    c.asClaude("uuid-B", "b@example.invalid");
    const v = start(bo, "claude", { by: BO });
    const w = start(owner, "claude", { replaces: v.attemptId, by: OWNER });
    assert.equal(owner._get(v.attemptId).status, "superseded");
    assert.equal(owner._get(w.attemptId).by, OWNER);
  });

  it("codex accounts follow the same rule", async (c) => {
    const owner = as(c, OWNER, true),
      bo = as(c, BO, false);
    const meta = { "codex-0123456789ab": { label: "o@example.invalid", addedBy: OWNER } };
    fs.mkdirSync(owner.home, { recursive: true });
    fs.writeFileSync(path.join(owner.home, "accounts.json"), JSON.stringify(meta));
    await neverNotYours(() => bo.signout("codex-0123456789ab"));
    await neverNotYours(() => bo.remove("codex-0123456789ab"));
  });

  test("who is acting from the environment", () => {
    assert.deepEqual(
      BS.actorOf({}),
      { actor: null, actorOwner: true },
      "the operator at the command line",
    );
    assert.equal(BS.actorOf({ SIGNIN_BY: OWNER, SIGNIN_OWNER: "1" }).actorOwner, true);
    assert.equal(BS.actorOf({ SIGNIN_BY: BO, SIGNIN_OWNER: "0" }).actorOwner, false);
    assert.equal(
      BS.actorOf({ SIGNIN_BY: BO }).actorOwner,
      false,
      "a person named without the flag is never the owner",
    );
    assert.equal(
      BS.actorOf({ SIGNIN_OWNER: "yes" }).actorOwner,
      false,
      "only exactly 1 is the owner",
    );
  });

  it("CONTROL with SIGNIN_OWNER unset the actor is the owner", (c) => {
    const owner = as(c, OWNER, true);
    const A = add(c, owner, "uuid-A", "a@example.invalid", "someone@example.invalid"),
      B = add(c, owner, "uuid-B", "b@example.invalid", null);
    owner.use(B);
    const legacy = new BS.Box(path.join(c.tmp, "box-a"), "box-a", {
      socket: c.sock,
      claude: path.join(BIN, "claude"),
      codex: path.join(BIN, "codex"),
      env: c.env,
      ...c.homes,
    });
    legacy.remove(A);
    assert.ok(!(A in c.idsClaude(legacy)));
  });
});
