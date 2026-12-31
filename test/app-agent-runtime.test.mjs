// The shared runtime an app's own agent runs on (providers/lib/app-agent.mjs), as Rig Architect and Context Architect both use it:
// its words in the app's own when it gives them, how a start that failed says why, and Look now held only until its look reports.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentWords, appAgent, appAgentRuntime, endedOf } from "../providers/lib/app-agent.mjs";

const agent = appAgent({
  app: "Acme App",
  rig: "acme-app",
  agentName: "acme-app-agent",
  description: "Acme App's agent",
  summary: "Acme App's agent.",
  skill: "acme-app",
  source: "/nowhere",
  pod: { id: "helper", label: "Helper" },
  member: { id: "lead", label: "Helper" },
  wake: { id: "daily", seconds: 86_400, message: () => "Look." },
  example: "/api/acme-app/x",
});

/** A runtime whose rig is up (or not, with up: false) and whose seat is free, with every send counted. */
function running(dir, extra = {}, up = true) {
  const sent = [];
  let clock = 1_000_000;
  const rig = async (args) => {
    if (args[0] === "ps")
      return { ok: true, value: up ? [{ name: "acme-app", status: "running" }] : [] };
    if (args[0] === "send") {
      sent.push(args);
      return { ok: true, value: {} };
    }
    return { ok: false };
  };
  const r = appAgentRuntime({
    agent,
    dir,
    sharedDir: async () => null,
    lookMessage: () => "Look now.",
    cleanReport: (body, at) => (body?.line ? { at, line: body.line } : null),
    rig,
    env: { STUDIO_ALLOWED_ORIGINS: "http://127.0.0.1:7433" },
    now: () => clock,
    team: async () => ({ ok: true, seats: [] }),
    ...extra,
  });
  return { r, sent, tick: (ms) => (clock += ms) };
}

test("an app's agent speaks in the app's words when it gives them, and in the shared ones when it doesn't", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-agent-"));
  const plain = running(dir, { env: {} }, false).r;
  assert.equal((await plain.start("evil.example")).why, agentWords("Acme App").startHere);
  assert.equal((await plain.start("127.0.0.1:7433")).why, agentWords("Acme App").noSpecs);
  const own = running(
    dir,
    { env: {}, words: { startHere: "Start the helper from Acme App." } },
    false,
  ).r;
  assert.equal((await own.start("evil.example")).why, "Start the helper from Acme App.");
  assert.equal((await own.start("127.0.0.1:7433")).why, agentWords("Acme App").noSpecs);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a start that failed says the reason rig up gave, or the app's own fallback when it gave none", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-agent-"));
  const log = path.join(dir, "start.log");
  fs.writeFileSync(log, '{"status":"failed"}\nEXIT 1\n');
  assert.deepEqual(endedOf(log), { ok: false, why: "OpenRig couldn't start this agent." });
  assert.deepEqual(endedOf(log, "OpenRig couldn't start this team."), {
    ok: false,
    why: "OpenRig couldn't start this team.",
  });
  fs.writeFileSync(log, '{"status":"partial","error":"one seat waits"}\nEXIT 1\n');
  assert.deepEqual(endedOf(log), { ok: false, partial: true, why: "one seat waits" });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Look now is held while its look hasn't reported, and asks again once it has", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-agent-"));
  const { r, sent, tick } = running(dir);
  assert.equal((await r.look()).ok, true);
  assert.equal(sent.length, 1);
  tick(60_000);
  // Not reported yet: a second click is told it's already looking, and nothing more is sent.
  assert.equal((await r.look()).already, true);
  assert.equal(sent.length, 1);
  // Reported: the next click asks again at once (before, it waited out the hold).
  tick(1_000);
  assert.equal(r.report({ line: "Every road still leads where it says." }).ok, true);
  tick(1_000);
  const again = await r.look();
  assert.equal(again.already, undefined);
  assert.equal(sent.length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a look that reports before send acknowledges is already complete", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-agent-fast-report-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let sent = 0;
  const f = running(dir, {
    rig: async (args) => {
      if (args[0] === "ps") return { ok: true, value: [{ name: "acme-app", status: "running" }] };
      if (args[0] !== "send") return { ok: false };
      sent++;
      // The recipient can finish while the sender still waits for the CLI's acknowledgement.
      f.tick(10);
      f.r.report({ line: "Look complete." });
      f.tick(10);
      return { ok: true, value: {} };
    },
  });
  assert.equal((await f.r.look()).ok, true);
  assert.equal((await f.r.look()).already, undefined);
  assert.equal(sent, 2, "a completed look must not hold the next click");
});
