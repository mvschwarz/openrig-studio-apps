// All rigs: box-chat's opt-in roster across every rig this box's Core serves. Off by default.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createBoxChat } from "../lib/box-chat.mjs";

function fixture({
  agentRigs,
  brokenRig = "broken",
  extraRigs = 0,
  hung = new Set(),
  timing = {},
} = {}) {
  let releaseHeld;
  const held = {
    promise: new Promise((ok) => {
      releaseHeld = ok;
    }),
  };
  let sendBody = null;
  const unverified = new Set();
  let unverifiedCode = "expected_identity_unavailable";
  const rigs = [
    { id: "rig-ops", name: "ops" },
    { id: "rig-lab", name: "lab" },
    { id: "rig-broken", name: brokenRig },
    ...Array.from({ length: extraRigs }, (_, i) => ({ id: "rig-x" + i, name: "x" + i })),
  ];
  let inFlight = 0;
  const flight = { max: 0 };
  const node = (rigId, rig, name, runtime = "claude-code", status = "running") => ({
    nodeId: `${rig}-${name}`,
    rigId,
    runtime,
    logicalId: "team." + name,
    podNamespace: "team",
    canonicalSessionName: `${name}@${rig}`,
    sessionStatus: status,
    resumeType: "native",
    resumeToken: `conv-${rig}-${name}`,
  });
  const nodes = {
    "rig-ops": [node("rig-ops", "ops", "lead", "codex"), node("rig-ops", "ops", "build")],
    "rig-lab": [
      node("rig-lab", "lab", "lead"),
      node("rig-lab", "lab", "stopped", "claude-code", "stopped"),
    ],
  };
  const record = (n) =>
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Hello from " + n.canonicalSessionName }],
      },
    }) + "\n";
  const codex = (n) =>
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Hello from " + n.canonicalSessionName }],
      },
    }) + "\n";
  const calls = [],
    sent = [];
  const all = () => Object.values(nodes).flat();
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url),
      p = u.pathname;
    calls.push(p);
    let body,
      status = 200;
    if (p === "/api/rigs") body = rigs;
    else if (p.startsWith("/api/rigs/") && p.endsWith("/nodes")) {
      const id = decodeURIComponent(p.split("/")[3]);
      if (hung.has(id))
        await Promise.race([
          held.promise,
          new Promise((_, no) =>
            init.signal?.addEventListener("abort", () => no(new Error("aborted"))),
          ),
        ]);
      inFlight++;
      flight.max = Math.max(flight.max, inFlight);
      await new Promise((ok) => setTimeout(ok, 5));
      inFlight--;
      if (!nodes[id]) return new Response('{"error":"unreadable"}', { status: 500 });
      body = structuredClone(nodes[id]);
    } else if (
      p.endsWith("/generation-record-expected") &&
      unverified.has(decodeURIComponent(p.split("/")[3]))
    ) {
      return new Response(
        JSON.stringify({
          error: unverifiedCode,
          message: "live codex process under %10 yielded no thread id from its logs",
        }),
        { status: 409 },
      );
    } else if (p.endsWith("/generation-record-expected")) {
      const seat = decodeURIComponent(p.split("/")[3]),
        n = all().find((x) => x.canonicalSessionName === seat),
        text = n.runtime === "codex" ? codex(n) : record(n);
      const identity = {
        nodeId: n.nodeId,
        sessionName: seat,
        runtime: n.runtime,
        nativeId: n.resumeToken,
      };
      body = {
        identityContract: 1,
        checkedIdentity: identity,
        sessionId: n.resumeToken,
        runtime: n.runtime,
        generationId: "g-" + seat,
        totalBytes: Buffer.byteLength(text),
        ...(u.searchParams.has("sinceBytes") ? { suffix: text, truncated: false } : {}),
      };
    } else if (p === "/api/transport/send") {
      sent.push(JSON.parse(init.body));
      body = sendBody ?? { ok: true, outcome: "dispatched" };
    } else throw new Error("Unexpected API " + p);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  const config = {
    lead: "lead@ops",
    customer: "person@ops",
    appAgents: {},
    ...(agentRigs ? { agentRigs } : {}),
  };
  const api = createBoxChat({
    daemon: "http://127.0.0.1:1",
    gate: async () => ({ owner: true }),
    settings: () => config,
    writes: true,
    fetchImpl,
    rosterShareMs: 2500,
    ...timing,
  });
  const req = { method: "GET", headers: {} };
  const roster = async () => (await api.handle(req, "roster"))[1];
  const read = (a) =>
    api.handle({ method: "GET", headers: { "x-openrig-conversation": a.conversation } }, a.key);
  for (let i = 0; i < extraRigs; i++) nodes["rig-x" + i] = [];
  return {
    api,
    calls,
    sent,
    roster,
    read,
    nodes,
    flight,
    hung,
    release: () => releaseHeld(),
    setSendBody: (b) => {
      sendBody = b;
    },
    unverified,
    setUnverifiedCode: (c) => {
      unverifiedCode = c;
    },
  };
}

test('all-rigs off (the default): one "Your team" group, only the lead rig is read, the response shape is unchanged', async () => {
  const f = fixture(),
    r = await f.roster();
  assert.deepEqual(
    r.groups.map((g) => Object.keys(g)),
    [["group", "agents"]],
  );
  assert.deepEqual(
    r.groups[0].agents.map((a) => a.seat),
    ["lead@ops", "build@ops"],
  );
  assert.ok(!f.calls.some((p) => p.includes("rig-lab") || p.includes("rig-broken")));
});

test("all-rigs on: the lead rig first, then every other rig by name; an unreadable rig is its own group with why", async () => {
  const f = fixture({ agentRigs: "all" }),
    r = await f.roster();
  assert.deepEqual(
    r.groups.map((g) => [g.group, g.rig, g.agents.map((a) => a.seat), g.why ?? null]),
    [
      ["Your team", "ops", ["lead@ops", "build@ops"], null],
      ["broken", "broken", [], "This rig's agents couldn't be read."],
      ["lab", "lab", ["lead@lab", "stopped@lab"], null],
    ],
  );
  const keys = r.groups.flatMap((g) => g.agents.map((a) => a.key));
  assert.equal(
    new Set(keys).size,
    keys.length,
    "keys stay unique across rigs, even for the same short name",
  );
  assert.equal(
    r.groups[2].agents.find((a) => a.seat === "stopped@lab").available,
    false,
    "a stopped seat keeps its own state",
  );
  assert.equal(r.defaults["*"], r.groups[0].agents[0].key, "the lead stays the default");
});

test("each agent carries its pod as Core records it: a pod, null for a seat in no pod, and nothing when Core doesn't say", async () => {
  const f = fixture({ agentRigs: "all" });
  f.nodes["rig-lab"].push({
    ...f.nodes["rig-lab"][0],
    nodeId: "lab-helper",
    logicalId: "helper",
    podNamespace: null,
    canonicalSessionName: "helper@lab",
    resumeToken: "conv-lab-helper",
  });
  const old = {
    ...f.nodes["rig-lab"][0],
    nodeId: "lab-old",
    logicalId: "dev.old",
    canonicalSessionName: "old@lab",
    resumeToken: "conv-lab-old",
  };
  delete old.podNamespace;
  f.nodes["rig-lab"].push(old);
  const agents = (await f.roster()).groups.flatMap((g) => g.agents);
  const pod = (seat) => {
    const a = agents.find((x) => x.seat === seat);
    return Object.prototype.hasOwnProperty.call(a, "pod") ? a.pod : "absent";
  };
  assert.deepEqual(
    [pod("lead@ops"), pod("lead@lab"), pod("helper@lab"), pod("old@lab")],
    ["team", "team", null, "absent"],
  );
});

test("all-rigs on: a seat in another rig is read and sent to by its exact key, never the same short name in the lead rig", async () => {
  const f = fixture({ agentRigs: "all" }),
    r = await f.roster(),
    labLead = r.groups[2].agents.find((a) => a.seat === "lead@lab");
  const [code, out] = await f.read(labLead);
  assert.equal(code, 200);
  assert.equal(out.session, "lead@lab");
  assert.equal(out.messages.at(-1).text, "Hello from lead@lab");
  const [sentCode] = await f.api.handle({ method: "POST", headers: {} }, labLead.key, {
    text: "hi",
    request_id: "request-0001",
    conversation: labLead.conversation,
  });
  assert.equal(sentCode, 200);
  assert.equal(f.sent.at(-1).session, "lead@lab");
});

// Core-call counts in all-rigs mode.
const rosterCalls = (f) => f.calls.filter((p) => p === "/api/rigs" || p.endsWith("/nodes"));
const pastWindow = () => new Promise((ok) => setTimeout(ok, 2600));
test("all-rigs on: a lead-rig conversation outside the share window reads /api/rigs and the lead rig only", async () => {
  const f = fixture({ agentRigs: "all" }),
    lead = (await f.roster()).groups[0].agents[0];
  await pastWindow();
  f.calls.length = 0;
  assert.equal((await f.read(lead))[0], 200);
  assert.deepEqual(rosterCalls(f), ["/api/rigs", "/api/rigs/rig-ops/nodes"]);
});
test("all-rigs on: a burst of other-rig conversations inside the window shares ONE roster; after it, one fresh roster", async () => {
  const f = fixture({ agentRigs: "all" }),
    r = await f.roster(),
    lab = r.groups[2].agents[0];
  await pastWindow();
  f.calls.length = 0;
  const reads = await Promise.all([f.read(lab), f.read(lab), f.read(lab), f.read(lab)]);
  assert.deepEqual(
    reads.map((x) => x[0]),
    [200, 200, 200, 200],
  );
  assert.deepEqual(rosterCalls(f).sort(), [
    "/api/rigs",
    "/api/rigs/rig-broken/nodes",
    "/api/rigs/rig-lab/nodes",
    "/api/rigs/rig-ops/nodes",
  ]);
  await f.read(lab);
  assert.equal(rosterCalls(f).length, 4, "reused within the window");
  await pastWindow();
  await f.read(lab);
  assert.equal(rosterCalls(f).length, 8, "read fresh after it");
});
test("all-rigs on: a lead-rig conversation takes its own 2-call path while a full roster is still in flight", async () => {
  const f = fixture({ agentRigs: "all", extraRigs: 12 }),
    r = await f.roster(),
    lead = r.groups[0].agents[0],
    other = r.groups[2].agents[0];
  await pastWindow();
  f.calls.length = 0;
  const full = f.read(other);
  await new Promise((ok) => setImmediate(ok));
  const [code] = await f.read(lead);
  assert.equal(code, 200);
  assert.equal(
    f.calls.filter((p) => p === "/api/rigs").length,
    2,
    "its own /api/rigs, not the in-flight full roster",
  );
  assert.equal((await full)[0], 200);
});
test("all-rigs on: background rig reads run at most three at once", async () => {
  const f = fixture({ agentRigs: "all", extraRigs: 12 }),
    r = await f.roster();
  assert.equal(r.groups.length, 15);
  assert.ok(f.flight.max <= 3, `max in flight ${f.flight.max}`);
  assert.ok(f.flight.max >= 2);
});
test("all-rigs off: back-to-back conversation reads share one roster (readReuseMs); with it off every read is fresh, as before", async () => {
  const f = fixture(),
    a = (await f.roster()).groups[0].agents[0];
  f.calls.length = 0;
  await f.read(a);
  await f.read(a);
  assert.deepEqual(
    rosterCalls(f),
    ["/api/rigs", "/api/rigs/rig-ops/nodes"],
    "the second read reuses the first one's roster; its record check still runs",
  );
});
test("all-rigs on: the identity re-check before a send is fresh, even inside the window, and reads only the lead rig and the agent's own rig", async () => {
  const f = fixture({ agentRigs: "all" }),
    labLead = (await f.roster()).groups[2].agents.find((a) => a.seat === "lead@lab");
  f.calls.length = 0;
  const [code] = await f.api.handle(
    { method: "POST", headers: {} },
    labLead.key,
    { text: "hi", request_id: "request-0002", conversation: labLead.conversation },
    { beforeSend: async () => null },
  );
  assert.equal(code, 200);
  assert.equal(f.sent.at(-1).session, "lead@lab");
  assert.deepEqual(
    rosterCalls(f),
    ["/api/rigs", "/api/rigs/rig-ops/nodes", "/api/rigs/rig-lab/nodes"],
    "only the re-check reads; the leading roster is the shared one",
  );
});

test("all-rigs on: an unknown key while a rig is unreadable is unknown (503), not gone; with every rig readable it is 404", async () => {
  const f = fixture({ agentRigs: "all" });
  assert.equal((await f.read({ key: "agent-missing", conversation: "x" }))[0], 503);
  const ok = fixture({ agentRigs: "all", brokenRig: "broken" });
  delete ok.nodes["rig-broken"];
  ok.nodes["rig-broken"] = [];
  assert.equal((await ok.read({ key: "agent-missing", conversation: "x" }))[0], 404);
});

test("all-rigs: an unreadable lead rig marks only its own group unknown and never borrows a default", async () => {
  const f = fixture({ agentRigs: "all" });
  delete f.nodes["rig-ops"];
  const r = await f.roster();
  assert.equal(r.groups[0].rig, "ops");
  assert.equal(r.groups[0].agents.length, 0);
  assert.match(r.groups[0].why, /couldn't be read/);
  assert(r.groups.find((g) => g.rig === "lab").agents.some((a) => a.seat === "lead@lab"));
  assert.equal(r.defaults["*"], undefined);
  assert.match(r.unavailableDefaults["*"], /isn't available/);
  const other = r.groups.find((g) => g.rig === "lab").agents[0];
  assert.equal((await f.read(other))[0], 200);
  const single = fixture();
  delete single.nodes["rig-ops"];
  assert.equal((await single.api.handle({ method: "GET", headers: {} }, "roster"))[0], 503);
});
test("all-rigs: ordinary Chat rechecks the selected rig before transport even within the shared window", async () => {
  const f = fixture({ agentRigs: "all" }),
    r = await f.roster(),
    a = r.groups.find((g) => g.rig === "lab").agents.find((a) => a.seat === "lead@lab");
  f.nodes["rig-lab"][0].resumeToken = "changed-native";
  f.calls.length = 0;
  const [code, out] = await f.api.handle({ method: "POST", headers: {} }, a.key, {
    text: "Invented guarded send",
    request_id: "request-stale-0001",
    conversation: a.conversation,
  });
  assert.equal(code, 409);
  assert.match(out.reason, /Nothing was sent/);
  assert.equal(f.sent.length, 0);
  assert.deepEqual(rosterCalls(f), [
    "/api/rigs",
    "/api/rigs/rig-ops/nodes",
    "/api/rigs/rig-lab/nodes",
  ]);
});

test("single-rig ordinary Chat keeps its already-fresh leading lookup without an extra roster read", async () => {
  const f = fixture(),
    a = (await f.roster()).groups[0].agents[0];
  f.calls.length = 0;
  assert.equal(
    (
      await f.api.handle({ method: "POST", headers: {} }, a.key, {
        text: "Invented default send",
        request_id: "request-default-0001",
        conversation: a.conversation,
      })
    )[0],
    200,
  );
  assert.equal(f.sent.at(-1).session, "lead@ops");
  assert.deepEqual(rosterCalls(f), ["/api/rigs", "/api/rigs/rig-ops/nodes"]);
});

// Slow rigs fill in instead of staying unreadable; the lead's tiles are never starved; a send is
// never blocked by a rig read; unknown is never absent.
test("all-rigs on: a cold slow rig is a why-group (still being read), never absent, and fills in on the next roster", async () => {
  const hung = new Set(Array.from({ length: 12 }, (_, i) => "rig-x" + i));
  const f = fixture({
    agentRigs: "all",
    extraRigs: 12,
    hung,
    timing: { rosterColdWaitMs: 200, rosterShareMs: 50 },
  });
  const start = Date.now(),
    r = await f.roster(),
    took = Date.now() - start;
  assert.ok(took < 1000, `a cold roster waits rosterColdWaitMs, took ${took} ms`);
  assert.equal(r.groups.length, 15, "every rig is present");
  const x = r.groups.filter((g) => g.rig.startsWith("x"));
  assert.ok(
    x.every((g) => g.agents.length === 0 && g.why === "This rig's agents are still being read."),
  );
  assert.deepEqual(
    r.groups
      .filter((g) => ["ops", "lab"].includes(g.rig))
      .map((g) => [g.rig, g.agents.length, g.why ?? null]),
    [
      ["ops", 2, null],
      ["lab", 2, null],
    ],
  );
  assert.equal(
    (await f.read({ key: "agent-missing", conversation: "x" }))[0],
    503,
    "unknown, not gone",
  );
  hung.clear();
  f.release();
  await new Promise((ok) => setTimeout(ok, 120));
  const later = await f.roster();
  assert.ok(
    later.groups.filter((g) => g.rig.startsWith("x")).every((g) => !g.why),
    "the late reads filled their rigs in",
  );
});
test("all-rigs on: a rig that turns slow keeps its last good agents (stale), not Unknown", async () => {
  const f = fixture({ agentRigs: "all", timing: { rosterWarmWaitMs: 100, rosterShareMs: 50 } });
  await f.roster();
  f.hung.add("rig-lab");
  await new Promise((ok) => setTimeout(ok, 60));
  const r = await f.roster(),
    lab = r.groups.find((g) => g.rig === "lab");
  assert.equal(lab.why, undefined);
  assert.equal(lab.stale, true);
  assert(Number.isFinite(Date.parse(lab.readAt)));
  assert(!Object.hasOwn(r.groups[0], "readAt"));
  assert.deepEqual(
    lab.agents.map((a) => a.seat),
    ["lead@lab", "stopped@lab"],
  );
  f.hung.clear();
  f.release();
});
test("all-rigs on: slow background rigs never starve a lead-rig conversation", async () => {
  const hung = new Set(Array.from({ length: 12 }, (_, i) => "rig-x" + i));
  const f = fixture({
    agentRigs: "all",
    extraRigs: 12,
    hung,
    timing: { rosterColdWaitMs: 100, rosterShareMs: 50 },
  });
  const lead = (await f.roster()).groups[0].agents[0];
  await new Promise((ok) => setTimeout(ok, 60));
  const start = Date.now(),
    [code] = await f.read(lead),
    took = Date.now() - start;
  assert.equal(code, 200);
  assert.ok(took < 300, `lead read took ${took} ms with 12 rigs hung`);
  hung.clear();
  f.release();
});
test("all-rigs on: a send to a seat whose rig is still being read is confirmed by a fresh scoped lookup, never blocked", async () => {
  const known = await fixture({ agentRigs: "all" }).roster(),
    labLead = known.groups.find((g) => g.rig === "lab").agents.find((a) => a.seat === "lead@lab");
  const f = fixture({
    agentRigs: "all",
    hung: new Set(["rig-lab"]),
    timing: { rosterColdWaitMs: 80 },
  });
  assert.equal(
    (await f.roster()).groups.find((g) => g.rig === "lab").why,
    "This rig's agents are still being read.",
  );
  f.hung.clear(); // the background read stays held; a fresh scoped read answers
  const [code] = await f.api.handle(
    { method: "POST", headers: {} },
    labLead.key,
    { text: "hi", request_id: "request-scoped-0001", conversation: labLead.conversation },
    { rosterLookup: { key: labLead.key, seat: "lead@lab" } },
  );
  assert.equal(code, 200);
  assert.equal(f.sent.at(-1).session, "lead@lab");
  f.release();
});

test("all-rigs: explicit host recovery bypasses a shared roster and discovers only the lead and selected rig", async () => {
  const f = fixture({ agentRigs: "all", extraRigs: 22 }),
    r = await f.roster(),
    a = r.groups.find((g) => g.rig === "lab").agents[0];
  f.nodes["rig-lab"][0].nodeId = "replacement-node";
  f.nodes["rig-lab"][0].resumeToken = "replacement-native";
  f.calls.length = 0;
  const [code, b] = await f.api.handle({ method: "GET", headers: {} }, "roster", undefined, {
    rosterLookup: { key: a.key, seat: a.seat },
  });
  assert.equal(code, 200);
  assert.notEqual(b.groups.find((g) => g.rig === "lab").agents[0].key, a.key);
  assert.deepEqual(rosterCalls(f), [
    "/api/rigs",
    "/api/rigs/rig-ops/nodes",
    "/api/rigs/rig-lab/nodes",
  ]);
  const full = await f.roster();
  assert.equal(full.groups.length, 25, "scoped lookup does not overwrite the shared full roster");
  assert.equal(
    full.groups.find((g) => g.rig === "lab").agents[0].key,
    b.groups.find((g) => g.rig === "lab").agents[0].key,
    "the shared snapshot no longer contains the stale binding",
  );
});
test("all-rigs discovery projects recorded activity without extra node reads; single-rig shape stays unchanged", async () => {
  const f = fixture({ agentRigs: "all" });
  f.nodes["rig-lab"][0].activityState = { display: "working" };
  f.nodes["rig-lab"][0].lastActivityAt = "2026-11-18T21:00:00Z";
  const r = await f.roster(),
    a = r.groups.find((g) => g.rig === "lab").agents[0];
  assert.deepEqual(a.activity, { state: "working", at: "2026-11-18T21:00:00Z" });
  const single = fixture(),
    s = await single.roster();
  assert(!Object.hasOwn(s.groups[0].agents[0], "activity"));
});

test("named seat send and read bypass a pending full discovery and never read unrelated rigs", async () => {
  const a = (await fixture({ agentRigs: "all" }).roster()).groups.find((g) => g.rig === "lab")
    .agents[0];
  const f = fixture({
    agentRigs: "all",
    hung: new Set(["rig-broken"]),
    timing: { rosterColdWaitMs: 5000 },
  });
  const full = f.roster();
  await new Promise((ok) => setTimeout(ok, 30));
  f.calls.length = 0;
  try {
    const started = Date.now();
    const [code] = await f.api.handle(
      { method: "POST", headers: {} },
      a.key,
      {
        text: "Invented scoped send",
        request_id: "request-pending-send",
        conversation: a.conversation,
      },
      { rosterLookup: { key: a.key, seat: a.seat } },
    );
    assert.equal(code, 200);
    assert(Date.now() - started < 500, "send cannot wait on full discovery");
    assert.equal(f.sent.length, 1);
    assert.equal(
      (
        await f.api.handle(
          { method: "GET", headers: { "x-openrig-conversation": a.conversation } },
          a.key,
          undefined,
          { rosterLookup: { key: a.key, seat: a.seat } },
        )
      )[0],
      200,
    );
    assert(
      f.calls.filter((p) => p.endsWith("/nodes")).every((p) => /rig-(ops|lab)\/nodes$/.test(p)),
    );
  } finally {
    f.hung.clear();
    f.release();
    await full;
  }
});

// Under load, a wall read named per tile reuses the newest completed snapshot while the shared one is expired or pending, instead of
// a scoped lookup per tile. Its own generation-record check still confirms identity; sends stay fresh; an absent key is looked up scoped.
test("named READS reuse the last completed snapshot (no /nodes) when it is expired or pending; sends stay fresh and scoped", async () => {
  const f = fixture({ agentRigs: "all", timing: { rosterColdWaitMs: 5000 } }),
    r = await f.roster(),
    lab = r.groups.find((g) => g.rig === "lab").agents.find((a) => a.seat === "lead@lab");
  const named = (a) => ({ rosterLookup: { key: a.key, seat: a.seat } }),
    nodesCalls = () => f.calls.filter((p) => p.endsWith("/nodes")).length;
  const read = (a) =>
    f.api.handle(
      { method: "GET", headers: { "x-openrig-conversation": a.conversation } },
      a.key,
      undefined,
      named(a),
    );
  await pastWindow();
  f.calls.length = 0;
  assert.equal((await read(lab))[0], 200);
  assert.equal((await read(lab))[0], 200);
  assert.equal(nodesCalls(), 0, "expired: two reads, no /nodes reads (the record check still ran)");
  assert.ok(
    f.calls.some((p) => p.endsWith("/generation-record-expected")),
    "identity confirmed by its own record read",
  );
  f.hung.add("rig-broken");
  const full = f.roster();
  await new Promise((ok) => setTimeout(ok, 30));
  f.calls.length = 0;
  try {
    const started = Date.now();
    assert.equal((await read(lab))[0], 200);
    assert.ok(Date.now() - started < 500, "never waits on the pending discovery");
    assert.equal(nodesCalls(), 0, "pending: reused, no /nodes");
    f.calls.length = 0;
    const [code] = await f.api.handle(
      { method: "POST", headers: {} },
      lab.key,
      {
        text: "Invented fresh send",
        request_id: "request-reuse-send-1",
        conversation: lab.conversation,
      },
      named(lab),
    );
    assert.equal(code, 200);
    assert.ok(nodesCalls() >= 1, "a send is checked fresh, never from the reused snapshot");
    assert.ok(
      f.calls.filter((p) => p.endsWith("/nodes")).every((p) => /rig-(ops|lab)\/nodes$/.test(p)),
      "scoped to the lead and its own rig",
    );
  } finally {
    f.hung.clear();
    f.release();
    await full;
  }
});

test("a reused snapshot that lacks the key, or shows it not running, gets one fresh scoped lookup before any refusal", async () => {
  const f = fixture({ agentRigs: "all" });
  await f.roster();
  f.nodes["rig-lab"].push({
    nodeId: "lab-new",
    rigId: "rig-lab",
    runtime: "claude-code",
    logicalId: "team.new",
    canonicalSessionName: "new@lab",
    sessionStatus: "running",
    resumeType: "native",
    resumeToken: "conv-lab-new",
  });
  f.nodes["rig-lab"][1].sessionStatus = "running"; // 'stopped@lab' started after the snapshot
  await pastWindow(); // the snapshot is expired, so a named read reuses it
  for (const seat of ["new@lab", "stopped@lab"]) {
    const probe = fixture({ agentRigs: "all" });
    probe.nodes["rig-lab"] = f.nodes["rig-lab"]; // the same nodes give the same keys (hash of nodeId)
    const a = (await probe.roster()).groups
      .find((g) => g.rig === "lab")
      .agents.find((x) => x.seat === seat);
    f.calls.length = 0;
    const [code] = await f.api.handle(
      { method: "GET", headers: { "x-openrig-conversation": a.conversation } },
      a.key,
      undefined,
      { rosterLookup: { key: a.key, seat } },
    );
    assert.equal(code, 200, seat);
    assert.ok(
      f.calls.some((p) => p === "/api/rigs/rig-lab/nodes"),
      `${seat}: looked up fresh, scoped`,
    );
  }
});

test('all-rigs: after the first sweep, a never-read rig shows "still being read" at once and never makes a roster wait cold', async () => {
  const f = fixture({
    agentRigs: "all",
    extraRigs: 1,
    hung: new Set(["rig-x0"]),
    timing: { rosterColdWaitMs: 300, rosterWarmWaitMs: 50, rosterShareMs: 20 },
  });
  let start = Date.now();
  await f.roster();
  assert.ok(Date.now() - start >= 250, "the first sweep may wait cold");
  await new Promise((ok) => setTimeout(ok, 30));
  start = Date.now();
  const r = await f.roster(),
    took = Date.now() - start;
  assert.ok(took < 200, `a later roster is not held by the never-read rig (${took} ms)`);
  assert.equal(r.groups.find((g) => g.rig === "x0").why, "This rig's agents are still being read.");
  f.hung.clear();
  f.release();
});
test('all-rigs: a rig whose last read failed says "couldn\'t be read" while its retry is still running', async () => {
  const f = fixture({ agentRigs: "all", timing: { rosterWarmWaitMs: 50, rosterShareMs: 20 } });
  assert.equal(
    (await f.roster()).groups.find((g) => g.rig === "broken").why,
    "This rig's agents couldn't be read.",
  );
  f.hung.add("rig-broken");
  await new Promise((ok) => setTimeout(ok, 30));
  assert.equal(
    (await f.roster()).groups.find((g) => g.rig === "broken").why,
    "This rig's agents couldn't be read.",
    'not "still being read" during the retry',
  );
  f.hung.clear();
  f.release();
});
test("all-rigs: Terminal never reuses an older snapshot; it takes a fresh scoped lookup", async () => {
  const f = fixture({ agentRigs: "all", timing: { rosterShareMs: 20 } }),
    lab = (await f.roster()).groups
      .find((g) => g.rig === "lab")
      .agents.find((a) => a.seat === "lead@lab");
  await new Promise((ok) => setTimeout(ok, 30));
  f.calls.length = 0;
  await f.api.handle({ method: "GET", headers: {} }, lab.key + "/curtain", undefined, {
    rosterLookup: { key: lab.key, seat: "lead@lab" },
  });
  assert.ok(f.calls.includes("/api/rigs/rig-lab/nodes"), "its own rig is read fresh");
});
test("all-rigs: a send to a seat that is gone while its rig is stale is refused (409) and nothing is sent", async () => {
  const f = fixture({ agentRigs: "all", timing: { rosterWarmWaitMs: 50, rosterShareMs: 20 } }),
    lab = (await f.roster()).groups
      .find((g) => g.rig === "lab")
      .agents.find((a) => a.seat === "lead@lab");
  f.hung.add("rig-lab");
  await new Promise((ok) => setTimeout(ok, 30));
  assert.equal((await f.roster()).groups.find((g) => g.rig === "lab").stale, true);
  f.nodes["rig-lab"] = f.nodes["rig-lab"].filter((n) => n.canonicalSessionName !== "lead@lab");
  f.hung.clear();
  const sentBefore = f.sent.length;
  const [code] = await f.api.handle(
    { method: "POST", headers: {} },
    lab.key,
    { text: "hi", request_id: "request-gone-0001", conversation: lab.conversation },
    { rosterLookup: { key: lab.key, seat: "lead@lab" } },
  );
  assert.equal(code, 409);
  assert.equal(f.sent.length, sentBefore);
  f.release();
});

// Core's 'retained' is held, not delivered. Never 'accepted'; say why; keep the text.
test("a send Core holds (outcome retained) is not delivered: 409 held, plain reason, text kept; any reason code maps", async () => {
  for (const [code, words] of [
    ["draft_input_unknown", "couldn't confirm its input is free"],
    ["draft_input_busy", "terminal input is busy, so this is waiting"],
    ["draft_input_changed", "half-typed message in its terminal, so this is waiting"],
    ["draft_held_behind_earlier", "An earlier message to it is still waiting"],
    ["unrecognized_reason", "couldn't confirm its input is free"],
    ["target_needs_input", "waiting on a question"],
    [undefined, "couldn't confirm its input is free"],
  ]) {
    const f = fixture({ agentRigs: "all" }),
      lab = (await f.roster()).groups
        .find((g) => g.rig === "lab")
        .agents.find((a) => a.seat === "lead@lab");
    f.setSendBody({
      ok: true,
      sent: false,
      verified: false,
      outcome: "retained",
      ...(code ? { reason: code } : {}),
    });
    const [status, out] = await f.api.handle({ method: "POST", headers: {} }, lab.key, {
      text: "hi",
      request_id: "request-held-0001",
      conversation: lab.conversation,
    });
    assert.equal(status, 409);
    assert.equal(out.result, "held");
    assert.equal(out.code, code === "unrecognized_reason" ? null : code ?? null);
    assert.equal(out.code, out.sendResponse.reasonCode, "one catalog for both response shapes");
    assert.match(out.reason, new RegExp(words));
    assert.match(out.reason, /Nothing was typed/);
    // A draft: Core types it once the input clears (no "send again", which would deliver it twice). Anything else: send again.
    if (code?.startsWith("draft_")) {
      assert.equal(out.waits, true);
      assert.match(out.reason, /it goes (once|after)/);
    } else {
      assert.equal(out.waits, false);
      assert.match(out.reason, /your text is kept/);
    }
  }
  // The held message's id comes back for the Studio to act on (Core's outboxIds), never anything else it might hold.
  {
    const f = fixture({ agentRigs: "all" }),
      lab = (await f.roster()).groups
        .find((g) => g.rig === "lab")
        .agents.find((a) => a.seat === "lead@lab");
    for (const [outboxIds, heldId] of [
      [["guard-send-0b1c2d3e"], "guard-send-0b1c2d3e"],
      [['has spaces; or quotes"'], null],
      [undefined, null],
    ]) {
      f.setSendBody({
        ok: true,
        sent: false,
        outcome: "retained",
        reason: "draft_held_behind_earlier",
        ...(outboxIds ? { outboxIds } : {}),
      });
      const [, out] = await f.api.handle({ method: "POST", headers: {} }, lab.key, {
        text: "hi",
        request_id: "request-held-0002",
        conversation: lab.conversation,
      });
      assert.equal(out.heldId, heldId);
      assert.match(out.reason, /An earlier message to it is still waiting, so this one waits too/);
    }
  }
  const f = fixture(),
    a = (await f.roster()).groups[0].agents[0];
  f.setSendBody({ ok: true, outcome: "rendered-unconfirmed" });
  assert.equal(
    (
      await f.api.handle({ method: "POST", headers: {} }, a.key, {
        text: "hi",
        request_id: "request-render-0001",
        conversation: a.conversation,
      })
    )[1].result,
    "accepted",
    "a rendered send stays accepted",
  );
});

// Core's 409 record_identity_unverified reads as 'identity not confirmed yet', not slowness or a change.
test("a seat whose conversation Core can't confirm reads as that, in plain words; other 409s keep the changed/confirm wording", async () => {
  // A real Core's answer on this route: 409 {error:'expected_identity_unavailable'}; the plain route's code reads the same.
  for (const c of ["expected_identity_unavailable", "record_identity_unverified"]) {
    const f = fixture({ agentRigs: "all" }),
      lead = (await f.roster()).groups[0].agents[0];
    f.unverified.add("lead@ops");
    f.setUnverifiedCode(c);
    const [code, out] = await f.read(lead);
    assert.equal(code, 409);
    assert.match(out.reason, /can't confirm this agent's conversation right now/);
    assert.equal(out.terminal, true);
    assert.match(out.reason, /You can still send it a message/);
    assert.doesNotMatch(out.reason, /reach/);
    assert.match(out.reason, /its Terminal shows what it's doing/);
  }
});
