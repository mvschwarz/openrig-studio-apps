// This machine on the owner's own Tailscale: the states, joining (own login, or a one-time key that's never kept) and leaving. The CLI is the
// INVENTED fixture (fixtures/bin/tailscale) in a temp home; nothing reaches a real tailnet, and the "is OpenRig listening" probe is a stub.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readStatus,
  failure,
  tailscaleStatus,
  tailscaleJoin,
  tailscaleLeave,
  tailscaleBin,
  daemonPort,
} from "../tailscale.mjs";
import { createSigninServer } from "../signin-server.mjs";
import { fixtureBin } from "./fixture-bin.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "signin-ts-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
// The fixture CLI, started by this Node (tailscale.mjs runs it with a fixed PATH, where `env node` may find none).
const BIN = fixtureBin("tailscale", path.join(tmp, "bin"));
let n = 0;
function world() {
  const dir = path.join(tmp, String(++n)),
    env = {
      SIGNIN_TAILSCALE: BIN,
      SIGNIN_TAILSCALE_SINGLE_TENANT: "1",
      SIGNIN_HOME: path.join(dir, "home"),
      FIXTURE_HOME: path.join(dir, "fx"),
      FIXTURE_TS_WAIT: "5",
      OPENRIG_URL: "http://127.0.0.1:7433",
    };
  fs.mkdirSync(env.FIXTURE_HOME, { recursive: true });
  const touch = (f) => fs.writeFileSync(path.join(env.FIXTURE_HOME, f), "");
  return { env, touch, fx: (f) => path.join(env.FIXTURE_HOME, f) };
}
// The marker as a join here leaves it once bound: this node on this tailnet (the fixture's defaults), or what a test passes.
const mark = (w) => path.join(w.env.SIGNIN_HOME, ".ts-joined-here");
const joinedHereMark = (w, v = { node: "nFixture1CNTRL", tailnet: "owner@example.invalid" }) => {
  fs.mkdirSync(w.env.SIGNIN_HOME, { recursive: true, mode: 0o700 });
  fs.writeFileSync(mark(w), JSON.stringify(v), { mode: 0o600 });
};
const running = (w, extra = {}) =>
  fs.writeFileSync(w.fx("ts-state.json"), JSON.stringify({ backend: "Running", ...extra }));
const probe = async () => true,
  quick = { probe, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 100))) };

test("states: not set up (unset or relative), not installed (missing), and the plain readings of status", () => {
  assert.deepEqual(
    tailscaleBin({}),
    { state: "not_set_up", off: true },
    "a machine the person runs: it exists, just switched off",
  );
  assert.deepEqual(
    tailscaleBin({ SIGNIN_TAILSCALE: "tailscale" }),
    { state: "not_set_up", off: true },
    "never looked up on PATH",
  );
  assert.deepEqual(
    tailscaleBin({
      SIGNIN_TAILSCALE: path.join(tmp, "nope", "tailscale"),
      SIGNIN_TAILSCALE_SINGLE_TENANT: "1",
    }),
    { state: "not_installed" },
  );
  assert.deepEqual(readStatus({ BackendState: "NeedsLogin", AuthURL: "" }), {
    state: "signed_out",
    loginUrl: null,
  });
  assert.equal(
    readStatus({ BackendState: "NeedsLogin", AuthURL: "https://login.tailscale.com/a/abc123" })
      .loginUrl,
    "https://login.tailscale.com/a/abc123",
  );
  assert.equal(
    readStatus({ BackendState: "NeedsLogin", AuthURL: "https://evil.example.invalid/a/abc123" })
      .loginUrl,
    null,
    "only Tailscale's own login link",
  );
  assert.equal(readStatus({ BackendState: "Stopped" }).state, "off");
  assert.equal(readStatus({ BackendState: "NeedsMachineAuth" }).state, "awaiting_approval");
  assert.equal(readStatus({ BackendState: "Wobbly" }).state, "unknown", "never guessed");
});

test("failures are classified, never echoed: privileges (with the one command), daemon not running, anything else", () => {
  const f = failure({ stderr: "Access denied: checkprefs access denied", stdout: "" }, {});
  assert.equal(f.state, "needs_operator");
  assert.equal(f.command, `sudo tailscale set --operator=${os.userInfo().username}`);
  assert.equal(
    failure({ stderr: "Access denied: prefs write access denied", stdout: "" }, {}).state,
    "needs_operator",
  );
  // Only Tailscale's own privileges refusal: a generic denial (a refused key, a file) is not a reason to run sudo.
  for (const words of [
    "permission denied",
    "open /var/x: permission denied",
    "Access denied",
    "access denied: invalid key",
  ])
    assert.deepEqual(failure({ stderr: words, stdout: "" }, {}), { state: "unavailable" }, words);
  assert.deepEqual(
    failure({
      stderr: "failed to connect to local tailscaled; it doesn't appear to be running",
      stdout: "",
    }),
    { state: "not_running" },
  );
  assert.deepEqual(failure({ stderr: "secret-looking words tskey-auth-XYZ", stdout: "" }), {
    state: "unavailable",
  });
  assert.deepEqual(
    failure({ stderr: "the network operator changed something", stdout: "" }),
    { state: "unavailable" },
    "the bare word 'operator' isn't a privileges refusal",
  );
});

test("NEVER on a shared machine: with the CLI set but no single-tenant declaration, nothing runs and every verb says not set up", async () => {
  const w = world();
  delete w.env.SIGNIN_TAILSCALE_SINGLE_TENANT;
  const no = { state: "not_set_up", reason: "not_single_tenant", off: true };
  assert.deepEqual(tailscaleBin(w.env), no);
  for (const v of ["0", "yes", "true", ""])
    assert.deepEqual(
      tailscaleBin({ ...w.env, SIGNIN_TAILSCALE_SINGLE_TENANT: v }),
      no,
      `only "1" declares it (${v})`,
    );
  assert.deepEqual(await tailscaleStatus(w.env, { probe }), no);
  assert.deepEqual(await tailscaleJoin(w.env, quick), no);
  assert.deepEqual(
    await tailscaleJoin(w.env, { ...quick, authKey: "tskey-auth-okfixture000001" }),
    no,
  );
  assert.deepEqual(await tailscaleLeave(w.env, { probe }), no);
  assert.deepEqual(fs.readdirSync(w.env.FIXTURE_HOME), [], "the CLI never ran");
});

test("status: signed out, then connected names the tailnet, this machine, its address, who, devices online, and whether OpenRig listens", async () => {
  const w = world();
  assert.deepEqual(await tailscaleStatus(w.env, { probe }), {
    state: "signed_out",
    loginUrl: null,
  });
  fs.writeFileSync(w.fx("ts-state.json"), JSON.stringify({ backend: "Running" }));
  // Joined here (the marker a Studio join writes): the whole picture.
  joinedHereMark(w);
  assert.deepEqual(await tailscaleStatus(w.env, { probe: async () => false }), {
    state: "connected",
    tailnet: "owner@example.invalid",
    machine: "fixture-box",
    dnsName: "fixture-box.example.ts.net",
    ip: "100.101.102.103",
    signedInAs: "owner@example.invalid",
    devicesOnline: 2,
    listening: false,
    port: 7433,
    managedHere: true,
    peers: [
      { name: "laptop", dnsName: "laptop.example.ts.net", online: true },
      { name: "phone", dnsName: null, online: false },
      { name: "desktop", dnsName: null, online: true },
    ],
  });
  const raw = JSON.stringify(await tailscaleStatus(w.env, { probe: async () => false }));
  assert.ok(
    !raw.includes("100.64.9.9") && !raw.includes("nodekey:"),
    "a peer's address or key never leaves",
  );
  w.touch("ts-down");
  assert.deepEqual(await tailscaleStatus(w.env, { probe }), { state: "not_running" });
});

test("join with the owner's own login: the answer carries Tailscale's link; approval in the browser connects", async () => {
  const w = world();
  const j = await tailscaleJoin(w.env, quick);
  assert.equal(j.state, "signed_out");
  assert.equal(j.loginUrl, "https://login.tailscale.com/a/fixture0abc123");
  assert.deepEqual(
    await tailscaleJoin(w.env, quick),
    j,
    "a login already waiting: the same link, nothing new started",
  );
  w.touch("ts-approved");
  let s;
  for (
    let i = 0;
    i < 40 && (s = await tailscaleStatus(w.env, { probe })).state !== "connected";
    i++
  )
    await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.state, "connected");
  assert.equal(s.listening, true);
});

test("join with a one-time auth key: passed as a 0600 file (never argv), deleted after, never kept; a bad or refused key says so", async () => {
  const w = world();
  assert.deepEqual(await tailscaleJoin(w.env, { ...quick, authKey: "not-a-key" }), {
    state: "bad_key",
  });
  assert.deepEqual(
    await tailscaleJoin(w.env, { ...quick, authKey: "tskey-auth-wrongfixture0001" }),
    { state: "key_refused" },
  );
  const ok = await tailscaleJoin(w.env, { ...quick, authKey: "tskey-auth-okfixture000001" });
  assert.equal(ok.state, "connected");
  assert.deepEqual(JSON.parse(fs.readFileSync(w.fx("ts-key-seen.json"), "utf8")), {
    viaFile: true,
    existed: true,
    mode: "0o600",
  });
  assert.deepEqual(
    fs.readdirSync(w.env.SIGNIN_HOME).filter((f) => f.startsWith(".ts-key-")),
    [],
    "the key file is gone",
  );
  const everything =
    JSON.stringify(ok) +
    fs
      .readdirSync(w.env.FIXTURE_HOME)
      .map((f) => fs.readFileSync(w.fx(f), "utf8"))
      .join("");
  assert.ok(
    !everything.includes("tskey-auth-okfixture000001"),
    "the key appears in no answer and no file",
  );
});

test("privileges: a join or leave refused for root answers needs_operator with the command, and starts nothing", async () => {
  const w = world();
  w.touch("ts-denied");
  // The status read is allowed (read-only), so the interactive join reaches `login`, which is refused.
  const j = await tailscaleJoin(w.env, quick);
  assert.equal(j.state, "needs_operator");
  assert.match(j.command, /^sudo tailscale set --operator=\S+$/);
  assert.equal(
    (await tailscaleJoin(w.env, { ...quick, authKey: "tskey-auth-okfixture000001" })).state,
    "needs_operator",
  );
  running(w);
  joinedHereMark(w);
  assert.equal(
    (await tailscaleLeave(w.env, { probe })).state,
    "needs_operator",
    "a leave allowed here still meets the privileges refusal",
  );
});

test("one detached login at a time: a join pressed again while ours still runs starts no second login", async () => {
  const w = world();
  w.env.FIXTURE_TS_WAIT = "1.5";
  w.touch("ts-no-url");
  const a = await tailscaleJoin(w.env, { ...quick, wait: 600 }),
    b = await tailscaleJoin(w.env, { ...quick, wait: 600 });
  assert.equal(a.slow, true);
  assert.equal(b.slow, true);
  assert.equal(
    fs.readFileSync(w.fx("ts-logins"), "utf8").trim().split("\n").length,
    1,
    "one login ran",
  );
  await new Promise((r) => setTimeout(r, 2500)); // it ends on its own; the next join may start one again
  await tailscaleJoin(w.env, { ...quick, wait: 300 });
  assert.equal(fs.readFileSync(w.fx("ts-logins"), "utf8").trim().split("\n").length, 2);
  await new Promise((r) => setTimeout(r, 2000));
});

test("the key's folder is this user's own; a key file a killed join left is swept, a fresh one is not", async () => {
  const w = world();
  fs.mkdirSync(w.env.SIGNIN_HOME, { recursive: true, mode: 0o700 });
  const stale = path.join(w.env.SIGNIN_HOME, ".ts-key-00112233aabbccdd"),
    fresh = path.join(w.env.SIGNIN_HOME, ".ts-key-aabbccdd00112233");
  fs.writeFileSync(stale, "tskey-auth-left");
  fs.utimesSync(stale, new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
  fs.writeFileSync(fresh, "x");
  assert.equal(
    (await tailscaleJoin(w.env, { ...quick, authKey: "tskey-auth-okfixture000001" })).state,
    "connected",
  );
  assert.ok(!fs.existsSync(stale), "the stale key file is gone");
  assert.ok(fs.existsSync(fresh), "another join's fresh file is left");
  const open = world();
  fs.mkdirSync(open.env.SIGNIN_HOME, { recursive: true });
  fs.chmodSync(open.env.SIGNIN_HOME, 0o777);
  assert.deepEqual(
    await tailscaleJoin(open.env, { ...quick, authKey: "tskey-auth-okfixture000001" }),
    { state: "unavailable" },
    "a world-writable folder never takes the key",
  );
  assert.ok(!fs.existsSync(open.fx("ts-key-seen.json")), "the CLI never ran");
  const link = world();
  fs.mkdirSync(path.dirname(link.env.SIGNIN_HOME), { recursive: true });
  fs.symlinkSync(w.env.SIGNIN_HOME, link.env.SIGNIN_HOME);
  assert.deepEqual(
    await tailscaleJoin(link.env, { ...quick, authKey: "tskey-auth-okfixture000001" }),
    { state: "unavailable" },
    "nor a link to a folder",
  );
});

test("leave: signed out again, only for a tailnet this Studio joined; the marker goes with it", async () => {
  const w = world();
  fs.writeFileSync(w.fx("ts-state.json"), JSON.stringify({ backend: "Running" }));
  joinedHereMark(w);
  assert.deepEqual(await tailscaleLeave(w.env, { probe }), { state: "signed_out", loginUrl: null });
  assert.ok(!fs.existsSync(mark(w)), "the marker is gone");
});

test("NOT joined here (the machine was already on a tailnet): no names at all; Leave runs nothing; a key join doesn't take it over", async () => {
  const w = world();
  fs.writeFileSync(w.fx("ts-state.json"), JSON.stringify({ backend: "Running" }));
  assert.deepEqual(
    await tailscaleStatus(w.env, { probe: async () => true }),
    { state: "connected", managedHere: false, listening: true, port: 7433 },
    "never the tailnet's name (often an e-mail), nor this machine's name, address, account or devices",
  );
  assert.deepEqual(await tailscaleLeave(w.env, { probe }), { state: "managed_elsewhere" });
  assert.equal(
    JSON.parse(fs.readFileSync(w.fx("ts-state.json"), "utf8")).backend,
    "Running",
    "logout never ran",
  );
  const k = await tailscaleJoin(w.env, { ...quick, authKey: "tskey-auth-okfixture000001" });
  assert.equal(k.managedHere, false);
  assert.ok(!fs.existsSync(w.fx("ts-key-seen.json")), "no login ran with the key");
  assert.ok(!fs.existsSync(mark(w)), "nothing claims it as joined here");
});

test("a stale marker grants nothing: an abandoned login, a rejoin outside Studio as another node or tailnet, a sign-out", async () => {
  // An abandoned browser login (not running in this server, never approved), then the machine joined outside Studio.
  let w = world();
  running(w);
  joinedHereMark(w, { pending: true, how: "login", at: Date.now() });
  assert.equal((await tailscaleStatus(w.env, { probe })).managedHere, false);
  assert.ok(!fs.existsSync(mark(w)), "the pending marker is dropped");
  assert.deepEqual(await tailscaleLeave(w.env, { probe }), { state: "managed_elsewhere" });
  // A key login's pending marker that's too old to be the one that just succeeded.
  w = world();
  running(w);
  joinedHereMark(w, { pending: true, how: "key", at: Date.now() - 120_000 });
  assert.equal((await tailscaleStatus(w.env, { probe })).managedHere, false);
  // Joined here, then logged out and rejoined outside Studio: a new node, or the same node on another tailnet.
  for (const extra of [{ node: "nSomeoneElse" }, { tailnet: "team.example.invalid" }]) {
    w = world();
    running(w, extra);
    joinedHereMark(w);
    const s = await tailscaleStatus(w.env, { probe });
    assert.deepEqual(
      s,
      { state: "connected", managedHere: false, listening: true, port: 7433 },
      JSON.stringify(extra),
    );
    assert.ok(!fs.existsSync(mark(w)), "the stale marker is dropped");
    assert.deepEqual(await tailscaleLeave(w.env, { probe }), { state: "managed_elsewhere" });
    assert.equal(
      JSON.parse(fs.readFileSync(w.fx("ts-state.json"), "utf8")).backend,
      "Running",
      "logout never ran",
    );
  }
  // Signed out (a logout outside Studio): the bound marker is over, so a later outside join isn't claimed.
  w = world();
  joinedHereMark(w);
  assert.equal((await tailscaleStatus(w.env, { probe })).state, "signed_out");
  assert.ok(!fs.existsSync(mark(w)), "signed out drops it");
  running(w);
  assert.equal((await tailscaleStatus(w.env, { probe })).managedHere, false);
});

test("a join started here (interactive or a key) marks it, so Leave is offered and allowed", async () => {
  const w = world();
  w.env.FIXTURE_TS_WAIT = "1";
  await tailscaleJoin(w.env, quick);
  assert.equal(
    JSON.parse(fs.readFileSync(mark(w), "utf8")).pending,
    true,
    "an interactive join marks it pending, which grants nothing yet",
  );
  w.touch("ts-approved");
  let s;
  for (
    let i = 0;
    i < 40 && (s = await tailscaleStatus(w.env, { probe })).state !== "connected";
    i++
  )
    await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.managedHere, true);
  assert.equal(s.machine, "fixture-box");
  const bound = JSON.parse(fs.readFileSync(mark(w), "utf8")),
    t0 = bound.at;
  assert.deepEqual(
    bound,
    { node: "nFixture1CNTRL", tailnet: "owner@example.invalid", at: t0 },
    "bound to the node it joined, with when",
  );
  assert.ok(Number.isFinite(t0) && Math.abs(Date.now() - t0) < 30_000, "bound just now");
  assert.equal(
    s.joinedAt,
    new Date(t0).toISOString(),
    "the answer says when this Studio's join completed",
  );
  assert.ok(!("node" in s), "the node id stays inside the provider");
  const k = world();
  assert.equal(
    (await tailscaleJoin(k.env, { ...quick, authKey: "tskey-auth-okfixture000001" })).managedHere,
    true,
    "a key join marks too",
  );
  await new Promise((r) => setTimeout(r, 1200));
});

test("HTTP: only the local owner reads Tailscale status, approves a login, joins or leaves", async () => {
  const calls = [];
  const fake = {
    status: async () => ({ state: "signed_out", loginUrl: null }),
    join: async (_e, o) => {
      calls.push(["join", o.authKey]);
      return { state: "signed_out", loginUrl: "https://login.tailscale.com/a/x1y2z3" };
    },
    leave: async () => {
      calls.push(["leave"]);
      return { state: "signed_out", loginUrl: null };
    },
  };
  const env = { SIGNIN_ORIGINS: "https://box-a.example.invalid" };
  const up = async (owner, e = env) => {
    const s = createSigninServer({ owner, env: e, tailscale: fake });
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    return s;
  };
  const call = (s, p, { method = "GET", body, origin = "https://box-a.example.invalid" } = {}) =>
    fetch(`http://127.0.0.1:${s.address().port}${p}`, {
      method,
      headers: { origin, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(async (r) => ({
      status: r.status,
      cache: r.headers.get("cache-control"),
      body: await r.json(),
    }));
  const s = await up(async () => ({ owner: true, email: "owner@example.invalid" }));
  try {
    const g = await call(s, "/api/signin/tailscale");
    assert.equal(g.status, 200);
    assert.equal(g.cache, "no-store");
    assert.equal(g.body.state, "signed_out");
    assert.equal(
      (await call(s, "/api/signin/tailscale", { method: "POST", body: {} })).status,
      405,
    );
    assert.equal((await call(s, "/api/signin/tailscale/join")).status, 405);
    assert.equal(
      (
        await call(s, "/api/signin/tailscale/join", {
          method: "POST",
          body: {},
          origin: "https://evil.example",
        })
      ).status,
      403,
    );
    assert.equal(
      (await call(s, "/api/signin/tailscale/join", { method: "POST", body: { authKey: 5 } }))
        .status,
      400,
    );
    assert.equal(
      (await call(s, "/api/signin/tailscale/join", { method: "POST", body: { other: 1 } })).status,
      400,
    );
    assert.equal(
      (await call(s, "/api/signin/tailscale/leave", { method: "POST", body: { x: 1 } })).status,
      400,
    );
    assert.equal(
      (await call(s, "/api/signin/tailscale/nope", { method: "POST", body: {} })).status,
      404,
    );
    assert.equal(
      (await call(s, "/api/signin/tailscale/join", { method: "POST", body: {} })).body.loginUrl,
      "https://login.tailscale.com/a/x1y2z3",
    );
    const keyed = await call(s, "/api/signin/tailscale/join", {
      method: "POST",
      body: { authKey: "tskey-auth-k1" },
    });
    assert.doesNotMatch(
      JSON.stringify(keyed.body),
      /tskey-auth-k1/,
      "a key's value never comes back",
    );
    assert.equal(
      (await call(s, "/api/signin/tailscale/leave", { method: "POST", body: {} })).status,
      200,
    );
    assert.deepEqual(calls, [["join", null], ["join", "tskey-auth-k1"], ["leave"]]);
  } finally {
    s.close();
  }
  const nobody = await up(async () => ({ owner: false }));
  try {
    assert.equal((await call(nobody, "/api/signin/tailscale")).status, 403);
  } finally {
    nobody.close();
  }
  // A tailnet is another way into the machine, around its sign-in, and removing a member can't undo it: the owner's alone.
  const waiting = {
    ...fake,
    status: async () => ({ state: "signed_out", loginUrl: "https://login.tailscale.com/a/x1y2z3" }),
  };
  const o = createSigninServer({
    owner: async () => ({ owner: true, email: "owner@example.invalid" }),
    env,
    tailscale: waiting,
  });
  await new Promise((r) => o.listen(0, "127.0.0.1", r));
  try {
    const g = await call(o, "/api/signin/tailscale");
    assert.equal(
      g.body.loginUrl,
      "https://login.tailscale.com/a/x1y2z3",
      "the owner gets the link",
    );
    assert.equal(g.body.canJoin, true);
  } finally {
    o.close();
  }
  assert.equal(calls.length, 3, "nothing ran for anyone but the owner");
});

test("a Tailscale call that throws answers 'unavailable' and the Sign in server keeps serving (Claude and Codex sign-in stay up)", async () => {
  const boom = () => {
    throw new Error("spawn EACCES /secret/path");
  };
  const fake = {
    status: boom,
    join: async () => {
      throw new Error("EACCES");
    },
    leave: boom,
  };
  const env = { SIGNIN_ORIGINS: "https://box-a.example.invalid" };
  let gateThrows = false;
  const s = createSigninServer({
    owner: async () => {
      if (gateThrows) throw new Error("gate");
      return { owner: true, email: "owner@example.invalid" };
    },
    env,
    tailscale: fake,
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const call = (p, body) =>
    fetch(
      `http://127.0.0.1:${s.address().port}${p}`,
      body === undefined
        ? {}
        : {
            method: "POST",
            headers: { origin: env.SIGNIN_ORIGINS, "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    ).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    for (const [p, b] of [
      ["/api/signin/tailscale"],
      ["/api/signin/tailscale/join", {}],
      ["/api/signin/tailscale/leave", {}],
    ]) {
      const r = await call(p, b);
      assert.deepEqual(
        [r.status, r.body],
        [200, { state: "unavailable", ...(b ? {} : { canJoin: true }) }],
        p,
      );
    }
    gateThrows = true;
    const g = await call("/api/signin/tailscale");
    assert.equal(g.status, 500);
    assert.equal(g.body.state, "unavailable");
    assert.ok(!JSON.stringify(g.body).includes("gate"), "no error words");
    gateThrows = false;
    assert.equal((await call("/api/signin/tailscale")).status, 200, "still serving");
  } finally {
    s.close();
  }
});

test("leave cancels a WAITING login (signed out with its link: on no tailnet yet), so 'Start a new sign-in' works; awaiting approval and a tailnet joined elsewhere are left alone", async () => {
  // A login started here, still waiting for the person in their browser.
  const w = world();
  w.env.FIXTURE_TS_WAIT = "5";
  const j = await tailscaleJoin(w.env, quick);
  assert.equal(j.state, "signed_out");
  assert.ok(j.loginUrl);
  const left = await tailscaleLeave(w.env, { probe });
  assert.deepEqual(left, { state: "signed_out", loginUrl: null }, "logout ran: the link is gone");
  assert.ok(!fs.existsSync(mark(w)), "the pending mark is dropped");
  const again = await tailscaleJoin(w.env, quick);
  assert.ok(
    again.loginUrl && !again.slow,
    "a new Join starts a fresh login at once (ours was stopped, not left running)",
  );
  assert.equal(
    fs.readFileSync(w.fx("ts-logins"), "utf8").trim().split("\n").length,
    2,
    "two logins: the first, then the fresh one",
  );
  await tailscaleLeave(w.env, { probe });
  // Waiting for the tailnet admin's approval: nothing runs.
  const a = world();
  running(a);
  fs.writeFileSync(a.fx("ts-state.json"), JSON.stringify({ backend: "NeedsMachineAuth" }));
  assert.deepEqual(await tailscaleLeave(a.env, { probe }), { state: "awaiting_approval" });
  assert.equal(
    JSON.parse(fs.readFileSync(a.fx("ts-state.json"), "utf8")).backend,
    "NeedsMachineAuth",
    "logout never ran",
  );
  // Connected to a tailnet this Studio didn't join: refused, nothing runs. Joined here: leaves, as before.
  const o = world();
  running(o);
  assert.deepEqual(await tailscaleLeave(o.env, { probe }), { state: "managed_elsewhere" });
  assert.equal(JSON.parse(fs.readFileSync(o.fx("ts-state.json"), "utf8")).backend, "Running");
  const h = world();
  running(h);
  joinedHereMark(h);
  assert.deepEqual(await tailscaleLeave(h.env, { probe }), { state: "signed_out", loginUrl: null });
});

test("rebind only for SIGNIN_TAILSCALE_REBIND exactly 1, on every Tailscale answer", async () => {
  const fake = {
    status: async () => ({ state: "connected", managedHere: true, listening: false, port: 7433 }),
    join: async () => ({ state: "connected", managedHere: true, listening: false, port: 7433 }),
    leave: async () => ({ state: "signed_out", loginUrl: null }),
  };
  const call = (s, p, method = "GET") =>
    fetch(`http://127.0.0.1:${s.address().port}${p}`, {
      method,
      headers: {
        origin: "https://box-a.example.invalid",
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
      },
      body: method === "POST" ? "{}" : undefined,
    }).then((r) => r.json());
  for (const [extra, want] of [
    [{}, {}],
    [{ SIGNIN_TAILSCALE_REBIND: "true" }, {}],
    [{ SIGNIN_TAILSCALE_REBIND: "1" }, { rebind: true }],
  ]) {
    const env = { SIGNIN_ORIGINS: "https://box-a.example.invalid", ...extra };
    const s = createSigninServer({
      owner: async () => ({ owner: true, email: "owner@example.invalid" }),
      env,
      tailscale: fake,
    });
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    try {
      for (const [p, m] of [
        ["/api/signin/tailscale", "GET"],
        ["/api/signin/tailscale/join", "POST"],
        ["/api/signin/tailscale/leave", "POST"],
      ]) {
        const b = await call(s, p, m);
        assert.deepEqual(
          { runBy: b.runBy, rebind: b.rebind },
          { runBy: want.runBy, rebind: want.rebind },
          `${p} with ${JSON.stringify(extra)}`,
        );
      }
    } finally {
      s.close();
    }
  }
});

test("the local daemon port uses OPENRIG_URL, then STUDIO_HOSTS_DAEMON, then the default", () => {
  assert.equal(daemonPort({ OPENRIG_URL: "http://127.0.0.1:17433" }), 17433);
  assert.equal(
    daemonPort({
      OPENRIG_URL: "http://127.0.0.1:17433",
      STUDIO_HOSTS_DAEMON: "http://127.0.0.1:17434",
    }),
    17433,
  );
  assert.equal(daemonPort({ STUDIO_HOSTS_DAEMON: "http://127.0.0.1:17434" }), 17434);
  assert.equal(
    daemonPort({ OPENRIG_URL: "http://localhost", STUDIO_HOSTS_DAEMON: "not a url" }),
    7433,
  );
  assert.equal(daemonPort({}), 7433);
});

test("Tailscale status probes the explicitly configured local daemon port", async () => {
  const w = world();
  delete w.env.OPENRIG_URL;
  Object.assign(w.env, { STUDIO_HOSTS_DAEMON: "http://127.0.0.1:17434" });
  running(w);
  const probed = [];
  const at = async (ip, port) => {
    probed.push(port);
    return true;
  };
  const outside = await tailscaleStatus(w.env, { probe: at });
  assert.equal(outside.state, "connected");
  assert.equal(outside.port, 17434, "not joined here: still the box's port");
  joinedHereMark(w);
  const here = await tailscaleStatus(w.env, { probe: at });
  assert.equal(here.managedHere, true);
  assert.equal(here.port, 17434);
  assert.ok(
    probed.length >= 2 && probed.every((p) => p === 17434),
    `every probe goes to 17434, never 7433: ${probed}`,
  );
});

test("joinedAt: only for a machine joined here, from the marker's bind time; a marker bound before the field existed gives none", async () => {
  const w = world();
  running(w);
  assert.ok(!("joinedAt" in (await tailscaleStatus(w.env, { probe }))), "not joined here: no time");
  joinedHereMark(w);
  const old = await tailscaleStatus(w.env, { probe });
  assert.equal(old.managedHere, true);
  assert.ok(
    !("joinedAt" in old),
    "an older bound marker (no time): left out, the page keeps its own clock",
  );
  const at = Date.parse("2000-01-01T12:00:00.000Z");
  joinedHereMark(w, { node: "nFixture1CNTRL", tailnet: "owner@example.invalid", at });
  const s = await tailscaleStatus(w.env, { probe });
  assert.equal(s.joinedAt, "2000-01-01T12:00:00.000Z", "a reload reads the same time");
  assert.equal((await tailscaleStatus(w.env, { probe })).joinedAt, "2000-01-01T12:00:00.000Z");
  for (const bad of ["soon", -5, Date.now() + 3_600_000]) {
    joinedHereMark(w, { node: "nFixture1CNTRL", tailnet: "owner@example.invalid", at: bad });
    const r = await tailscaleStatus(w.env, { probe });
    assert.equal(r.managedHere, true);
    assert.ok(!("joinedAt" in r), `a nonsense time is left out: ${bad}`);
  }
});
