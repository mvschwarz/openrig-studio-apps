// The box's sign-in routes and the owner gate. The controller runs for real against the INVENTED fixture CLIs, in a temp
// home and its own tmux socket (killed by name at the end). No external network is used.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createSigninServer, controller } from "../signin-server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url)),
  BIN = path.join(HERE, "..", "fixtures", "bin");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "signin-srv-")),
  sock = `signin-srv-${randomBytes(4).toString("hex")}`;
Object.assign(process.env, {
  SIGNIN_HOME: path.join(tmp, "home"),
  SIGNIN_MACHINE: "box-a",
  SIGNIN_TMUX_SOCKET: sock,
  SIGNIN_CLAUDE: path.join(BIN, "claude"),
  SIGNIN_CODEX: path.join(BIN, "codex"),
  FIXTURE_HOME: path.join(tmp, "fixture"),
  SIGNIN_ORIGINS: "https://box-a.example.invalid",
  SIGNIN_AGENT_HOME: path.join(tmp, "agent"),
  SIGNIN_CODEX_HOME: path.join(tmp, "agent", ".codex"),
  SIGNIN_CLAUDE_CONFIG_DIR: path.join(tmp, "agent", ".claude"),
});
// The agents' homes exist, as on a box where both CLIs have been used (a missing CODEX_HOME reads as not signed in without running the CLI).
fs.mkdirSync(process.env.SIGNIN_CODEX_HOME, { recursive: true });
fs.mkdirSync(process.env.SIGNIN_CLAUDE_CONFIG_DIR, { recursive: true });
const BINDINGS = [
  "SIGNIN_CLAUDE",
  "SIGNIN_CODEX",
  "SIGNIN_AGENT_HOME",
  "SIGNIN_CODEX_HOME",
  "SIGNIN_CLAUDE_CONFIG_DIR",
];
delete process.env.TMUX;
after(() => {
  try {
    execFileSync("tmux", ["-L", sock, "kill-server"], { stdio: "ignore" });
  } catch {}
  fs.rmSync(path.join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid()}`, sock), {
    force: true,
  });
  fs.rmSync(tmp, { recursive: true, force: true });
});
const OWNER = async () => ({ owner: true, email: "owner@example.invalid" }),
  NOBODY = async () => ({ owner: false });
async function serve(owner = OWNER, program = undefined) {
  const s = createSigninServer({ owner, ...(program ? { program } : {}) });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${s.address().port}`;
  const call = (
    p,
    {
      method = "GET",
      body,
      origin = "https://box-a.example.invalid",
      type = "application/json",
    } = {},
  ) =>
    fetch(base + p, {
      method,
      headers: {
        ...(origin ? { origin } : {}),
        ...(body !== undefined ? { "content-type": type } : {}),
      },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }).then(async (r) => ({
      status: r.status,
      cache: r.headers.get("cache-control"),
      allow: r.headers.get("allow"),
      body: await r.json().catch(() => null),
    }));
  return { s, call };
}
const stateOf = (link) => new URL(link).searchParams.get("state");
// A test that adds accounts starts with no one's sign-in open (an earlier test may leave one; a plain Add never ends someone else's).
async function clearOpen(call) {
  for (const a of (await call("/api/signin")).body.attempts || [])
    if (a.status === "waiting" && a.canCancel)
      await call("/api/signin/cancel", { method: "POST", body: { attemptId: a.attemptId } });
}

test("the owner's whole Claude sign-in over HTTP: start, paste once, verified; the code never comes back", async () => {
  const { s, call } = await serve();
  try {
    const st = await call("/api/signin/start", { method: "POST", body: { provider: "claude" } });
    assert.equal(st.status, 200);
    assert.equal(st.cache, "no-store");
    assert.equal(st.body.takesPastedCode, true);
    const code = `AUTHCODE#${stateOf(st.body.link)}`;
    const r = await call("/api/signin/code", {
      method: "POST",
      body: { attemptId: st.body.attemptId, code },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.attempt.status, "verified");
    assert.equal(r.body.attempt.account, "owner@example.invalid");
    const again = await call("/api/signin/code", {
      method: "POST",
      body: { attemptId: st.body.attemptId, code },
    });
    assert.equal(again.status, 409, "a second submission is refused");
    const list = await call("/api/signin");
    assert.equal(list.status, 200);
    assert.equal(list.body.machine, "box-a");
    assert.deepEqual(list.body.current.claude, {
      signedIn: true,
      account: "owner@example.invalid",
      since: r.body.attempt.verifiedAt,
    });
    for (const x of [st, r, again, list])
      assert.ok(
        !JSON.stringify(x.body).includes(code.split("#")[0] + "#"),
        "no answer carries the code",
      );
  } finally {
    s.close();
  }
});

test("Codex over HTTP: a link and a one-time code; nothing is accepted back", async () => {
  const { s, call } = await serve();
  try {
    const st = await call("/api/signin/start", { method: "POST", body: { provider: "codex" } });
    assert.equal(st.body.flow, "device-auth");
    assert.match(st.body.userCode, /^[A-Z0-9]{4,8}-[A-Z0-9]{4,8}$/);
    assert.equal(st.body.takesPastedCode, false);
    assert.equal(
      (
        await call("/api/signin/code", {
          method: "POST",
          body: { attemptId: st.body.attemptId, code: "X#Y" },
        })
      ).status,
      409,
    );
    assert.equal(
      (await call("/api/signin/check", { method: "POST", body: { attemptId: st.body.attemptId } }))
        .body.status,
      "waiting",
    );
  } finally {
    s.close();
  }
});

test("CONTROL: the controller runs the CLIs in the agents' bound homes; without any one binding every route answers 503 and no CLI runs", async () => {
  const { s, call } = await serve(),
    seen = path.join(process.env.FIXTURE_HOME, "seen.jsonl");
  const rows = () =>
    fs.existsSync(seen)
      ? fs
          .readFileSync(seen, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l))
      : [];
  try {
    fs.rmSync(seen, { force: true });
    assert.equal((await call("/api/signin")).status, 200);
    const want = [
      process.env.SIGNIN_AGENT_HOME,
      process.env.SIGNIN_CODEX_HOME,
      process.env.SIGNIN_CLAUDE_CONFIG_DIR,
    ];
    assert.deepEqual(
      rows()
        .map((r) => r.what)
        .sort(),
      ["claude status", "codex status"],
    );
    for (const r of rows())
      assert.deepEqual(
        [r.HOME, r.CODEX_HOME, r.CLAUDE_CONFIG_DIR],
        want,
        `${r.what} ran in the bound homes`,
      );
    for (const k of BINDINGS) {
      const was = process.env[k];
      delete process.env[k];
      fs.rmSync(seen, { force: true });
      try {
        const list = await call("/api/signin"),
          st = await call("/api/signin/start", { method: "POST", body: { provider: "codex" } });
        for (const r of [list, st]) {
          assert.equal(r.status, 503, `${k} unset`);
          assert.match(r.body.error, new RegExp(`isn't set up on this machine: ${k}\\b`));
          assert.equal(r.body.kind, "not_set_up");
          assert.equal(r.body.refused, true, "a refusal says so");
        }
        assert.deepEqual(rows(), [], "no CLI ran");
      } finally {
        process.env[k] = was;
      }
    }
  } finally {
    s.close();
  }
});

test("CONTROL: only the owner, only from this machine's Studio, only exact JSON; reads and writes alike", async () => {
  const { s, call } = await serve(NOBODY);
  try {
    assert.equal((await call("/api/signin")).status, 403, "a non-owner can't even read the links");
    assert.equal(
      (await call("/api/signin/start", { method: "POST", body: { provider: "claude" } })).status,
      403,
    );
  } finally {
    s.close();
  }
  const o = await serve();
  try {
    assert.equal(
      (
        await o.call("/api/signin/start", {
          method: "POST",
          body: { provider: "claude" },
          origin: "https://evil.example.invalid",
        })
      ).status,
      403,
      "another origin",
    );
    assert.equal(
      (
        await o.call("/api/signin/start", {
          method: "POST",
          body: { provider: "claude" },
          origin: null,
        })
      ).status,
      403,
      "no origin",
    );
    assert.equal(
      (
        await o.call("/api/signin/start", {
          method: "POST",
          body: "provider=claude",
          type: "application/x-www-form-urlencoded",
        })
      ).status,
      415,
    );
    assert.equal(
      (
        await o.call("/api/signin/code", {
          method: "POST",
          body: { attemptId: "x", code: "a#b", extra: 1 },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await o.call("/api/signin/code", {
          method: "POST",
          body: { attemptId: "x", code: "a".repeat(5000) },
        })
      ).status,
      413,
    );
    assert.equal((await o.call("/api/signin?code=a%23b")).status, 400, "nothing in a query string");
    const g = await o.call("/api/signin/code");
    assert.equal(g.status, 405);
    assert.equal(g.allow, "POST");
    assert.equal((await o.call("/api/signin", { method: "DELETE" })).status, 405);
  } finally {
    o.s.close();
  }
});

// Start a new sign-in on an open Codex sign-in replaces exactly that attempt, over HTTP; a stale one is a
// definite refusal (409, marked refused) that starts nothing; a malformed replaces never reaches the controller.
test("Start a new sign-in over HTTP: replaces exactly the open attempt; a stale press is refused and starts nothing", async () => {
  const { s, call } = await serve();
  try {
    const a = await call("/api/signin/start", { method: "POST", body: { provider: "codex" } });
    const n = await call("/api/signin/start", {
      method: "POST",
      body: { provider: "codex", replaces: a.body.attemptId },
    });
    assert.equal(n.status, 200);
    assert.equal(n.body.status, "waiting");
    assert.notEqual(n.body.attemptId, a.body.attemptId);
    const again = await call("/api/signin/start", {
      method: "POST",
      body: { provider: "codex", replaces: a.body.attemptId },
    });
    assert.equal(again.status, 409);
    assert.equal(again.body.refused, true, "a definite refusal, not an unknown result");
    const list = await call("/api/signin");
    const mine = list.body.attempts.filter(
      (x) => x.provider === "codex" && [a.body.attemptId, n.body.attemptId].includes(x.attemptId),
    );
    assert.deepEqual(mine.map((x) => x.status).sort(), ["superseded", "waiting"]);
    assert.equal(
      list.body.attempts.filter((x) => x.provider === "codex" && x.status === "waiting").length,
      1,
      "one open sign-in",
    );
    for (const replaces of [7, "", "has space", "x".repeat(81)]) {
      const bad = await call("/api/signin/start", {
        method: "POST",
        body: { provider: "codex", replaces },
      });
      assert.equal(bad.status, 400, JSON.stringify(replaces));
    }
  } finally {
    s.close();
  }
});

// Cancel: a sign-in still waiting for its owner ends (its login and terminal) and reads canceled; the page offers it only when the
// attempt says canCancel, so an older provider without the verb never shows the link.
test("Cancel over HTTP: a waiting sign-in ends and reads canceled; twice is the same; a bad id never reaches the controller", async () => {
  const { s, call } = await serve();
  try {
    const a = await call("/api/signin/start", { method: "POST", body: { provider: "claude" } });
    assert.equal(a.body.canCancel, true, "a waiting sign-in says it can be canceled");
    const c = await call("/api/signin/cancel", {
      method: "POST",
      body: { attemptId: a.body.attemptId },
    });
    assert.equal(c.status, 200);
    assert.equal(c.body.status, "canceled");
    assert.equal(c.body.link, null);
    assert.equal(c.body.canCancel, false);
    assert.equal(
      (await call("/api/signin/cancel", { method: "POST", body: { attemptId: a.body.attemptId } }))
        .body.status,
      "canceled",
      "the same press twice",
    );
    const list = await call("/api/signin");
    assert.equal(
      list.body.attempts.find((x) => x.attemptId === a.body.attemptId).status,
      "canceled",
    );
    assert.equal(
      list.body.attempts.filter((x) => x.provider === "claude" && x.status === "waiting").length,
      0,
      "nothing left open",
    );
    const gone = await call("/api/signin/cancel", {
      method: "POST",
      body: { attemptId: "box-a-claude-20000101T000000Z-000000" },
    });
    assert.equal(gone.status, 404);
    for (const body of [
      {},
      { attemptId: 7 },
      { attemptId: "has space" },
      { attemptId: a.body.attemptId, extra: 1 },
    ]) {
      assert.equal(
        (await call("/api/signin/cancel", { method: "POST", body })).status,
        400,
        JSON.stringify(body),
      );
    }
    assert.equal((await call("/api/signin/cancel")).status, 405, "POST only");
  } finally {
    s.close();
  }
});

// A Claude restart over HTTP: a changed e-mail replaces the old one, "" clears it (no --email, no login hint), and no email field
// keeps it (older pages). A mistyped e-mail was otherwise stuck until the link expired.
test("Start a new Claude sign-in over HTTP: change the e-mail, clear it, or keep it", async () => {
  const { s, call } = await serve(),
    seen = path.join(process.env.FIXTURE_HOME, "seen.jsonl");
  const hint = () => {
    const a = fs
      .readFileSync(seen, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((r) => r.what === "claude login")
      .at(-1).argv;
    return a.includes("--email") ? a[a.indexOf("--email") + 1] : null;
  };
  const start = (body) =>
    call("/api/signin/start", { method: "POST", body: { provider: "claude", ...body } });
  try {
    const a = await start({ email: "typo@example.invalid" });
    assert.equal(hint(), "typo@example.invalid");
    const kept = await start({ replaces: a.body.attemptId });
    assert.equal(kept.status, 200);
    assert.equal(kept.body.intendedAccount, "typo@example.invalid");
    assert.equal(hint(), "typo@example.invalid", "no email field: kept");
    const changed = await start({ email: "owner@example.invalid", replaces: kept.body.attemptId });
    assert.equal(changed.body.intendedAccount, "owner@example.invalid");
    assert.equal(hint(), "owner@example.invalid", "changed");
    const cleared = await start({ email: "", replaces: changed.body.attemptId });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.intendedAccount, null);
    assert.equal(hint(), null, "cleared: no --email");
    assert.equal(
      (await start({ email: "not an address", replaces: cleared.body.attemptId })).status,
      400,
    );
  } finally {
    s.close();
  }
});

// The workspace's Codex accounts over HTTP: two people in the same trusted workspace each add an account; both stay; either can
// choose which one the agents use, re-authenticate one, or remove one the agents aren't using. Who added it is attribution only.
test("two people each add a Codex account over HTTP: both stay, attribution recorded, use/reauth/remove work", async () => {
  const fx = process.env.FIXTURE_HOME;
  fs.mkdirSync(fx, { recursive: true });
  const A = await serve(async () => ({ owner: true, email: "First@example.invalid" })),
    B = await serve(async () => ({ owner: true, email: "second@example.invalid" }));
  const approve = async (s, body) => {
    const st = await s.call("/api/signin/start", {
      method: "POST",
      body: { provider: "codex", ...body },
    });
    assert.equal(st.status, 200, JSON.stringify(st.body));
    fs.writeFileSync(path.join(fx, "codex-approved"), "");
    let r;
    for (
      let i = 0;
      i < 50 &&
      (r = await s.call("/api/signin/check", {
        method: "POST",
        body: { attemptId: st.body.attemptId },
      })).body.status === "waiting";
      i++
    )
      await new Promise((ok) => setTimeout(ok, 200));
    return r.body;
  };
  try {
    await clearOpen(A.call);
    fs.rmSync(path.join(process.env.SIGNIN_CODEX_HOME, "auth.json"), { force: true });
    fs.rmSync(path.join(process.env.SIGNIN_CODEX_HOME, "auth-profiles"), {
      recursive: true,
      force: true,
    });
    fs.writeFileSync(path.join(fx, "codex-account.txt"), "acct-http-A a@example.invalid");
    const a = await approve(A, {});
    fs.writeFileSync(path.join(fx, "codex-account.txt"), "acct-http-B b@example.invalid");
    const b = await approve(B, { mode: "add" });
    assert.equal(a.status, "verified");
    assert.equal(b.status, "verified");
    const read = (await A.call("/api/signin")).body;
    const byId = Object.fromEntries(read.accounts.codex.map((x) => [x.accountId, x]));
    assert.deepEqual(
      Object.keys(byId).sort(),
      [a.accountId, b.accountId].sort(),
      "both accounts stay",
    );
    assert.equal(byId[a.accountId].active, true);
    assert.equal(byId[b.accountId].active, false);
    assert.equal(byId[a.accountId].addedBy, "first@example.invalid");
    assert.equal(byId[b.accountId].addedBy, "second@example.invalid");
    assert.match(read.activeNote, /a running agent may switch to it sooner/);
    assert.doesNotMatch(read.activeNote, /next start\./);
    assert.equal(read.accounts.codexOther, false);
    assert.ok(
      !JSON.stringify(read).includes("acct-http-"),
      "no raw account id or token in any answer",
    );
    const used = await B.call("/api/signin/use", {
      method: "POST",
      body: { provider: "codex", accountId: b.accountId },
    });
    assert.equal(used.status, 200);
    assert.equal(
      used.body.accounts.find((x) => x.active).accountId,
      b.accountId,
      "either person can choose",
    );
    assert.equal(
      (
        await A.call("/api/signin/remove", {
          method: "POST",
          body: { provider: "codex", accountId: b.accountId },
        })
      ).status,
      409,
      "not the one in use",
    );
    fs.writeFileSync(path.join(fx, "codex-account.txt"), "acct-http-A a@example.invalid");
    assert.equal((await approve(A, { mode: "reauth", account: a.accountId })).status, "verified");
    assert.equal(
      (
        await A.call("/api/signin/remove", {
          method: "POST",
          body: { provider: "codex", accountId: a.accountId },
        })
      ).status,
      200,
    );
    assert.deepEqual(
      (await A.call("/api/signin")).body.accounts.codex.map((x) => x.accountId),
      [b.accountId],
    );
    // Sign out : the account the agents use, every stored copy gone, over HTTP; then it can't be
    // chosen again. A declared verb (provider.json), so the router serves it.
    const out = await A.call("/api/signin/signout", {
      method: "POST",
      body: { provider: "codex", accountId: b.accountId },
    });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    const so = out.body.signedOut;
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
      ["codex", b.accountId, "b@example.invalid", true, true, 1, 0, 0, true],
    );
    assert.deepEqual(out.body.accounts, []);
    assert.equal(fs.existsSync(path.join(process.env.SIGNIN_CODEX_HOME, "auth.json")), false);
    assert.deepEqual(
      fs
        .readdirSync(path.join(process.env.SIGNIN_CODEX_HOME, "auth-profiles"))
        .filter((f) => f.endsWith(".json")),
      [],
      "no profile left",
    );
    assert.equal(
      (
        await A.call("/api/signin/use", {
          method: "POST",
          body: { provider: "codex", accountId: b.accountId },
        })
      ).status,
      404,
    );
    assert.equal(
      (await A.call("/api/signin/signout", { method: "POST", body: { provider: "codex" } })).status,
      400,
    );
    // The page's read carries what the page needs to know the missing sign-in is its own Sign out.
    let acc = (await A.call("/api/signin")).body.accounts;
    assert.deepEqual(
      [acc.codexSignedOutHere, acc.claudeSignedOutHere, acc.codexOtherKind, acc.signoutEnds],
      [true, false, null, true],
      "Sign out ends the sign-in at the provider",
    );
    // A sign-in that isn't a pool account (an API key) has its own Sign out: accountId "other".
    fs.writeFileSync(
      path.join(process.env.SIGNIN_CODEX_HOME, "auth.json"),
      '{"OPENAI_API_KEY": "invented-key"}',
    );
    acc = (await A.call("/api/signin")).body.accounts;
    assert.deepEqual(
      [acc.codexOther, acc.codexOtherKind, acc.codexSignedOutHere],
      [true, "key", false],
      "a sign-in is there again: not this page's sign-out any more",
    );
    const other = await A.call("/api/signin/signout", {
      method: "POST",
      body: { provider: "codex", accountId: "other" },
    });
    assert.equal(other.status, 200, JSON.stringify(other.body));
    assert.equal(other.body.signedOut.other, true);
    assert.equal(fs.existsSync(path.join(process.env.SIGNIN_CODEX_HOME, "auth.json")), false);
    assert.ok(!JSON.stringify(other.body).includes("invented-key"), "no key in the answer");
    assert.equal((await A.call("/api/signin")).body.accounts.codexSignedOutHere, true);
    const declared = JSON.parse(
      fs.readFileSync(new URL("../provider.json", import.meta.url), "utf8"),
    ).verbs;
    assert.ok(
      declared.includes("/api/signin/signout"),
      "declared, or the SDK router answers 404 for it",
    );
    for (const body of [
      { provider: "claude", accountId: a.accountId },
      { provider: "codex", accountId: "acct-http-A" },
      { provider: "codex" },
    ])
      assert.equal((await A.call("/api/signin/use", { method: "POST", body })).status, 400);
    // 'anyway' (exactly true) is Sign out's second choice only; anywhere else, or any other value, is refused before the controller.
    for (const [verb, body] of [
      ["use", { provider: "codex", accountId: a.accountId, anyway: true }],
      ["remove", { provider: "codex", accountId: a.accountId, anyway: true }],
      ["signout", { provider: "codex", accountId: a.accountId, anyway: false }],
      ["signout", { provider: "codex", accountId: a.accountId, anyway: "yes" }],
    ])
      assert.equal(
        (await A.call(`/api/signin/${verb}`, { method: "POST", body })).status,
        400,
        `${verb} ${JSON.stringify(body)}`,
      );
    for (const body of [
      { provider: "codex", mode: "replace" },
      { provider: "codex", mode: "reauth", account: "nope" },
    ])
      assert.equal((await A.call("/api/signin/start", { method: "POST", body })).status, 400);
  } finally {
    A.s.close();
    B.s.close();
    fs.rmSync(path.join(fx, "codex-account.txt"), { force: true });
  }
});

// The workspace's Claude accounts over HTTP, the same model: two people each add one; both stay; Use and Remove take the provider and
// an id of that provider only.
test("two people each add a Claude account over HTTP: both stay, Use and Remove work, ids stay with their provider", async () => {
  // Start on a clean socket: an earlier test's stand-in sign-in session still live there would answer this one's first code.
  try {
    execFileSync("tmux", ["-L", sock, "kill-server"], { stdio: "ignore" });
  } catch {}
  const fx = process.env.FIXTURE_HOME;
  fs.mkdirSync(fx, { recursive: true });
  const A = await serve(async () => ({ owner: true, email: "first@example.invalid" })),
    B = await serve(async () => ({ owner: true, email: "second@example.invalid" }));
  const add = async (s, who) => {
    fs.writeFileSync(path.join(fx, "claude-account.txt"), who);
    const st = await s.call("/api/signin/start", { method: "POST", body: { provider: "claude" } });
    assert.equal(st.status, 200, JSON.stringify(st.body));
    const state = new URL(st.body.link).searchParams.get("state");
    const r = await s.call("/api/signin/code", {
      method: "POST",
      body: { attemptId: st.body.attemptId, code: `AUTHCODE#${state}` },
    });
    return r.body.attempt;
  };
  try {
    await clearOpen(A.call);
    fs.rmSync(path.join(process.env.SIGNIN_CLAUDE_CONFIG_DIR, ".credentials.json"), {
      force: true,
    });
    fs.rmSync(path.join(process.env.SIGNIN_CLAUDE_CONFIG_DIR, "auth-profiles"), {
      recursive: true,
      force: true,
    });
    const c = await add(A, "uuid-http-C c@example.invalid"),
      d = await add(B, "uuid-http-D d@example.invalid");
    assert.equal(c.status, "verified");
    assert.equal(d.status, "verified");
    const read = (await A.call("/api/signin")).body;
    const byId = Object.fromEntries(read.accounts.claude.map((x) => [x.accountId, x]));
    assert.deepEqual(Object.keys(byId).sort(), [c.accountId, d.accountId].sort());
    assert.equal(byId[c.accountId].active, true);
    assert.equal(byId[d.accountId].addedBy, "second@example.invalid");
    assert.equal(read.accounts.claudeOther, false);
    assert.ok(
      !JSON.stringify(read).includes("uuid-http-") && !JSON.stringify(read).includes("invented-"),
      "no raw account id or token in any answer",
    );
    const used = await B.call("/api/signin/use", {
      method: "POST",
      body: { provider: "claude", accountId: d.accountId },
    });
    assert.equal(used.status, 200);
    assert.equal(used.body.accounts.find((x) => x.active).accountId, d.accountId);
    assert.match(used.body.note, /may switch to it sooner/);
    assert.equal(
      (
        await A.call("/api/signin/remove", {
          method: "POST",
          body: { provider: "claude", accountId: d.accountId },
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await A.call("/api/signin/remove", {
          method: "POST",
          body: { provider: "claude", accountId: c.accountId },
        })
      ).status,
      200,
    );
    for (const body of [
      { provider: "codex", accountId: d.accountId },
      { provider: "claude", accountId: "codex-aaaaaaaaaaaa" },
    ])
      assert.equal((await A.call("/api/signin/use", { method: "POST", body })).status, 400);
    assert.equal(
      (
        await A.call("/api/signin/start", {
          method: "POST",
          body: { provider: "claude", mode: "reauth", account: "codex-aaaaaaaaaaaa" },
        })
      ).status,
      400,
    );
    // An unfinished change that can't be finished yet is said with its own kind, not as "nothing happened".
    const j = path.join(process.env.SIGNIN_HOME, "claude-placing.json");
    fs.writeFileSync(j, JSON.stringify({ target: "claude-000000000000" }));
    const u = await A.call("/api/signin/use", {
      method: "POST",
      body: { provider: "claude", accountId: d.accountId },
    });
    assert.equal(u.status, 409);
    assert.equal(u.body.kind, "change_unfinished");
    fs.rmSync(j, { force: true });
  } finally {
    A.s.close();
    B.s.close();
    fs.rmSync(path.join(fx, "claude-account.txt"), { force: true });
  }
});

test("CONTROL: the controller passes SIGNIN_CLAUDE_AGENTS_ENV through to the Sign in provider (without it, 'default' would silently be config-dir)", async () => {
  // An unknown value is refused by signin-controller.mjs's bindings, which only happens if the value reaches it.
  const unknown = await controller("list", [], "", {
    ...process.env,
    SIGNIN_CLAUDE_AGENTS_ENV: "banana",
  });
  assert.equal(unknown.refused, 503);
  assert.equal(unknown.kind, "not_set_up");
  assert.match(unknown.message, /SIGNIN_CLAUDE_AGENTS_ENV/);
  // 'default' with a config dir that isn't <HOME>/.claude: refused, naming both settings (either may be the wrong one).
  const mismatch = await controller("list", [], "", {
    ...process.env,
    SIGNIN_CLAUDE_AGENTS_ENV: "default",
    SIGNIN_CLAUDE_CONFIG_DIR: path.join(tmp, "elsewhere", ".claude"),
  });
  assert.equal(mismatch.refused, 503);
  assert.match(mismatch.message, /SIGNIN_CLAUDE_AGENTS_ENV/);
  assert.match(mismatch.message, /SIGNIN_CLAUDE_CONFIG_DIR/);
  // 'default' with <HOME>/.claude, and unset: both answer.
  for (const mode of ["default", undefined]) {
    const env = { ...process.env };
    if (mode) env.SIGNIN_CLAUDE_AGENTS_ENV = mode;
    else delete env.SIGNIN_CLAUDE_AGENTS_ENV;
    const out = await controller("list", [], "", env);
    assert.equal(
      out.refused,
      undefined,
      `${mode ?? "unset"}: ${JSON.stringify(out).slice(0, 200)}`,
    );
    assert.ok(out.accounts, mode ?? "unset");
  }
});

test("CONTROL: every account verb tells Sign in who is acting and whether they're the owner (SIGNIN_BY, SIGNIN_OWNER)", async () => {
  const log = path.join(tmp, "flag-stub.log"),
    stub = path.join(tmp, "flag-stub.sh");
  fs.writeFileSync(
    stub,
    `#!/bin/sh\ncat > /dev/null\nprintf '%s|%s|%s\\n' "\${SIGNIN_OWNER-unset}" "\${SIGNIN_BY-unset}" "$2" >> '${log}'\necho '{"attempts":[],"current":{},"accounts":{"codex":[],"claude":[]}}'\n`,
    { mode: 0o700 },
  );
  // The stand-in is run as the controller would be: [the controller's script, the verb, ...], so the verb is its $2.
  const program = { exec: stub, script: "signin-controller.mjs" };
  const verbs = [
    ["/api/signin", undefined],
    ["/api/signin/start", { provider: "claude" }],
    ["/api/signin/code", { attemptId: "box-a-claude-20990101T000000Z-abcdef", code: "x#y" }],
    ["/api/signin/check", { attemptId: "box-a-claude-20990101T000000Z-abcdef" }],
    ["/api/signin/cancel", { attemptId: "box-a-claude-20990101T000000Z-abcdef" }],
    ["/api/signin/use", { provider: "claude", accountId: "claude-0123456789ab" }],
    ["/api/signin/remove", { provider: "claude", accountId: "claude-0123456789ab" }],
    ["/api/signin/signout", { provider: "claude", accountId: "claude-0123456789ab" }],
    ["/api/signin/signout", { provider: "claude", accountId: "other" }],
  ];
  for (const [gate, owner, by] of [[OWNER, "1", "owner@example.invalid"]]) {
    fs.rmSync(log, { force: true });
    const { s, call } = await serve(gate, program);
    try {
      for (const [p, body] of verbs)
        await call(p, body === undefined ? {} : { method: "POST", body });
    } finally {
      s.close();
    }
    const lines = fs.readFileSync(log, "utf8").trim().split("\n");
    assert.deepEqual(
      lines.map((l) => l.split("|")[2]),
      ["list", "start", "submit", "advance", "cancel", "use", "remove", "signout", "signout-other"],
    );
    for (const l of lines) assert.equal(l.split("|").slice(0, 2).join("|"), `${owner}|${by}`, l);
  }
});

test("Sign-ins needs nothing but this Node: a python3 on PATH is never run, and the controller still answers", async () => {
  const decoy = path.join(tmp, "python-decoy"),
    mark = path.join(tmp, "python-ran");
  fs.mkdirSync(decoy, { recursive: true });
  for (const n of ["python3", "python"])
    fs.writeFileSync(path.join(decoy, n), `#!/bin/sh\ntouch '${mark}'\nexit 1\n`, { mode: 0o755 });
  const out = await controller("list", [], "", {
    ...process.env,
    PATH: `${decoy}:${process.env.PATH}`,
  });
  assert.ok(Array.isArray(out.attempts), JSON.stringify(out).slice(0, 300));
  assert.ok(out.current && out.accounts, "the whole answer");
  assert.ok(!fs.existsSync(mark), "no Python was run");
});
