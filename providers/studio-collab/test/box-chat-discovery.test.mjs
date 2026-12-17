// box-chat's discovery() (for the UI host's About enrichment): the last full all-rigs discovery this roster already read, so the host
// needn't start a second fanout of every rig's nodes. Only what box-chat holds (no Core read of its own), only for the current settings,
// never in a browser answer, and the shared read in flight settles even when it fails. Invented rigs and seats.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createBoxChat } from "../lib/box-chat.mjs";

function fixture({ agentRigs = "all", failRigs = false, slow = 0 } = {}) {
  const rigs = [
    { id: "rig-ops", name: "ops" },
    { id: "rig-lab", name: "lab" },
    { id: "rig-broken", name: "broken" },
  ];
  const node = (rigId, rig, name) => ({
    nodeId: `${rig}-${name}`,
    rigId,
    runtime: "claude-code",
    logicalId: "team." + name,
    canonicalSessionName: `${name}@${rig}`,
    sessionStatus: "running",
    resumeType: "claude_id",
    resumeToken: `rt-${rig}-${name}`,
    activityState: { display: "idle" },
    lastActivity: "2026-01-02T03:04:05Z",
  });
  const nodes = {
    "rig-ops": [node("rig-ops", "ops", "lead"), node("rig-ops", "ops", "build")],
    "rig-lab": [node("rig-lab", "lab", "lead")],
  };
  const calls = [];
  const fetchImpl = async (url) => {
    const p = new URL(url).pathname;
    calls.push(p);
    if (slow) await new Promise((ok) => setTimeout(ok, slow));
    if (p === "/api/rigs")
      return failRigs
        ? new Response('{"error":"down"}', { status: 500 })
        : new Response(JSON.stringify(rigs), { status: 200 });
    if (p.startsWith("/api/rigs/") && p.endsWith("/nodes")) {
      const id = decodeURIComponent(p.split("/")[3]);
      return nodes[id]
        ? new Response(JSON.stringify(nodes[id]), { status: 200 })
        : new Response('{"error":"unreadable"}', { status: 500 });
    }
    throw new Error("Unexpected API " + p);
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
    rosterColdWaitMs: 500,
  });
  const roster = async () => (await api.handle({ method: "GET", headers: {} }, "roster"))[1];
  return { api, roster, calls, config };
}

test("all-rigs off: no discovery to share (single-rig reads stay as they are)", async () => {
  const f = fixture({ agentRigs: null });
  await f.roster();
  assert.equal(f.api.discovery(), null);
});

test("after a roster: each rig's raw nodes as read, the unreadable rig failed, and asking costs no Core read", async () => {
  const f = fixture();
  assert.deepEqual(f.api.discovery()?.rigs, [], "nothing read yet");
  const r = await f.roster();
  const before = f.calls.length;
  const d = f.api.discovery();
  assert.equal(f.calls.length, before, "discovery() never reads Core");
  assert.ok(d && Number.isFinite(d.at) && Date.now() - d.at < 5000);
  assert.deepEqual(
    d.rigs.map((x) => [x.rigName, x.nodes?.length ?? null, x.failed]),
    [
      ["ops", 2, false],
      ["broken", null, true],
      ["lab", 1, false],
    ],
  );
  assert.equal(d.rigs[0].nodes[0].resumeToken, "rt-ops-lead", "the raw nodes, server-side only");
  assert.doesNotMatch(
    JSON.stringify(r),
    /rt-(ops|lab)-/,
    "the browser answer never carries a resume handle",
  );
  assert.equal(d.inflight, null, "nothing in flight once the roster landed");
});

test("a settings change never serves the old discovery", async () => {
  const f = fixture();
  await f.roster();
  assert.ok(f.api.discovery()?.at);
  f.config.lead = "lead@lab";
  const d = f.api.discovery();
  assert.equal(d?.at, null);
  assert.deepEqual(d?.rigs, []);
  f.config.agentRigs = undefined;
  assert.equal(f.api.discovery(), null);
});

test("the shared read in flight is offered, and settles when it fails too (no waiter left hanging)", async () => {
  const ok = fixture({ slow: 20 });
  const p = ok.roster();
  await new Promise((r) => setTimeout(r, 5));
  const during = ok.api.discovery();
  assert.ok(during?.inflight instanceof Promise, "the roster in flight");
  await during.inflight;
  await p;
  assert.ok(ok.api.discovery()?.at, "landed");
  const bad = fixture({ failRigs: true, slow: 20 });
  const q = bad.roster().catch(() => null);
  await new Promise((r) => setTimeout(r, 5));
  const waiting = bad.api.discovery()?.inflight;
  assert.ok(waiting instanceof Promise);
  assert.equal(await waiting, undefined, "resolves, never rejects");
  await q;
  assert.equal(bad.api.discovery()?.at, null, "a failed read is never recorded");
});
