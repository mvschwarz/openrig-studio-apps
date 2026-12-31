// Rig Architect's own agent: its rig and agent spec (its skill, its daily wake), started only by the person's click, asked to look
// now, and its reports. The rigs run with a stand-in rig command; nothing here starts a real rig.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ARCHITECT_RIG,
  ARCHITECT_SEAT,
  AGENT_SOURCE,
  DAILY_SECONDS,
  agentYaml,
  cleanReport,
  prepare,
  rigYaml,
  contextMd,
  sharedDirOf,
  studioOf,
  APP_AGENT_ROLE,
} from "../keeper.mjs";
import { createRigArchitect } from "../architect.mjs";

const NOW = Date.parse("2027-01-07T12:00:00Z");

test("Core's shared agent resources are found next to the library's agent specs", () => {
  const has = new Set(["/core/specs/agents/shared"]);
  assert.equal(
    sharedDirOf(["/elsewhere/x", "/core/specs/agents/dev/builder"], (p) => has.has(p)),
    "/core/specs/agents/shared",
  );
  assert.equal(
    sharedDirOf(["/core/specs/agents/dev/builder"], () => false),
    null,
  );
  assert.equal(sharedDirOf([]), null);
});

test("the architect's agent spec carries its role, its skill and Core's shared resources by path; its rig wakes it daily", () => {
  const a = agentYaml("/core/specs/agents/shared");
  assert.match(a, /- ref: "path:\/core\/specs\/agents\/shared"/);
  assert.match(a, /skills: \[rig-architect\]/);
  assert.match(a, /- id: rig-architect\n\s+path: skills\/rig-architect/);
  assert.match(a, /plugins: \[shared:openrig-core\]/);
  const r = rigYaml({ agentDir: "/h/.openrig/rig-architect/.architect/agent", cwd: "/h/w" });
  assert.match(r, new RegExp(`name: "${ARCHITECT_RIG}"`));
  assert.match(r, /agent_ref: "path:\/h\/.openrig\/rig-architect\/.architect\/agent"/);
  assert.match(r, /cwd: "\/h\/w"/);
  assert.match(
    r,
    /watchdogs:\n {2}- id: "daily-look"\n {4}policy: "periodic-reminder"\n {4}target: "architect.lead"/,
  );
  assert.match(r, new RegExp(`interval_seconds: ${DAILY_SECONDS}`));
  // The daily wake says where Studio answers, and to send its Origin: a resumed conversation remembers only the address it was first
  // told, which may no longer answer.
  const w = rigYaml({ agentDir: "/a", cwd: "/w", studio: "http://127.0.0.1:27021" });
  assert.match(
    w,
    /message: ".*Studio answers at http:\/\/127\.0\.0\.1:27021; send each POST with -H 'Origin: http:\/\/127\.0\.0\.1:27021'\."/,
  );
  assert.equal(
    ARCHITECT_SEAT,
    "architect-lead@rig-architect",
    "the seat Core names architect.lead in that rig",
  );
});

test("prepare writes its agent folder (role, skill, startup notes with this Studio's address) and its rig spec", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ra-keeper-"));
  const spec = prepare({
    dir,
    sharedDir: "/core/specs/agents/shared",
    studio: "http://127.0.0.1:7434",
  });
  assert.equal(spec, path.join(dir, "rig.yaml"));
  for (const f of [
    "agent/agent.yaml",
    "agent/guidance/role.md",
    "agent/skills/rig-architect/SKILL.md",
    "agent/startup/context.md",
  ])
    assert.ok(fs.existsSync(path.join(dir, f)), f);
  assert.match(
    fs.readFileSync(path.join(dir, "agent/startup/context.md"), "utf8"),
    /http:\/\/127\.0\.0\.1:7434\/api\/rig-architect\/running/,
  );
  assert.equal(
    fs.readFileSync(path.join(dir, "agent/skills/rig-architect/SKILL.md"), "utf8"),
    fs.readFileSync(path.join(AGENT_SOURCE, "skills/rig-architect/SKILL.md"), "utf8"),
    "the shipped skill, as is",
  );
  assert.ok(fs.existsSync(path.join(dir, "work")), "its own folder to work in");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the architect calls this Studio by the loopback Host it forwarded the click with, never another host", () => {
  assert.equal(studioOf("127.0.0.1:7434"), "http://127.0.0.1:7434");
  assert.equal(studioOf("localhost:9"), "http://localhost:9");
  assert.equal(studioOf("[::1]:7434"), "http://[::1]:7434");
  for (const bad of ["evil.example:7434", "127.0.0.1.evil:1", "", undefined, "127.0.0.1:7434/x"])
    assert.equal(studioOf(bad), null, String(bad));
});

test("a report keeps what the page shows: the rigs looked at, the proposals made, one line", () => {
  assert.deepEqual(
    cleanReport(
      {
        looked: ["crew", "bad name"],
        proposed: ["p1"],
        line: "  Looked at 1 rig.\n Nothing to change. ",
      },
      "T",
    ),
    {
      at: "T",
      looked: ["crew"],
      proposed: ["p1"],
      line: "Looked at 1 rig. Nothing to change.",
    },
  );
  assert.equal(cleanReport({ looked: [] }, "T"), null, "a report says something");
});

/** A rig command for the provider: `rigs` is what `rig ps --json` lists; every call is kept. */
function fakeRig(rigs = []) {
  const asked = [];
  const run = async (args) => {
    asked.push(args);
    if (args[0] === "ps" && args.length === 2) return { ok: true, value: rigs };
    if (args[0] === "ps") return { ok: true, value: [] };
    if (args[0] === "specs" && args.includes("agent"))
      return {
        ok: true,
        value: [
          {
            name: "builder",
            kind: "agent",
            resolvedSourcePath: "/core/specs/agents/dev/builder/agent.yaml",
          },
        ],
      };
    if (args[0] === "specs") return { ok: true, value: [] };
    return { ok: true, value: { ok: true } };
  };
  return { run, asked };
}

test("the provider: the architect isn't there until the person starts it; Start writes its rig and runs rig up; Look now asks it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-home-"));
  const started = [];
  const { run, asked } = fakeRig([]);
  const a = createRigArchitect({
    rig: run,
    env: { HOME: home },
    now: () => NOW,
    start: (x) => started.push(x),
  });
  assert.equal((await a.architect()).state, "absent");
  assert.match((await a.startArchitect("evil.example")).why, /from the Rig Architect page/);
  // The library has to say where Core's shared specs are; here the test's library has none on disk.
  const r = await a.startArchitect("127.0.0.1:7434");
  assert.equal(r.ok, false);
  assert.match(r.why, /agent specs couldn't be found/);
  assert.equal(started.length, 0, "nothing starts without its files");
  assert.match((await a.lookNow()).why, /isn't running/);
  void asked;
  fs.rmSync(home, { recursive: true, force: true });
});

test("the provider: with Core's specs found, Start writes the rig under .architect and runs rig up; running, it isn't started twice", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-home2-"));
  const core = fs.mkdtempSync(path.join(os.tmpdir(), "ra-core-"));
  fs.mkdirSync(path.join(core, "specs/agents/shared"), { recursive: true });
  fs.mkdirSync(path.join(core, "specs/agents/dev/builder"), { recursive: true });
  const started = [];
  let rigs = [];
  const run = async (args) => {
    if (args[0] === "ps" && args.length === 2) return { ok: true, value: rigs };
    if (args[0] === "specs" && args.includes("agent"))
      return {
        ok: true,
        value: [
          {
            name: "builder",
            kind: "agent",
            resolvedSourcePath: path.join(core, "specs/agents/dev/builder/agent.yaml"),
          },
        ],
      };
    if (args[0] === "specs") return { ok: true, value: [] };
    if (args[0] === "send") return { ok: true, value: { ok: true } };
    return { ok: true, value: [] };
  };
  const a = createRigArchitect({
    rig: run,
    env: { HOME: home, STUDIO_ALLOWED_ORIGINS: "http://127.0.0.1:27021,http://localhost:27021" },
    now: () => NOW,
    start: (x) => started.push(x),
  });
  const r = await a.startArchitect("127.0.0.1:7434");
  assert.equal(r.ok, true, r.why);
  assert.equal(r.status, 202);
  const spec = path.join(home, ".openrig/rig-architect/.architect/rig.yaml");
  assert.deepEqual(started[0].args.slice(0, 2), ["up", spec]);
  assert.match(
    fs.readFileSync(path.join(home, ".openrig/rig-architect/.architect/agent/agent.yaml"), "utf8"),
    new RegExp(`path:${path.join(core, "specs/agents/shared")}`),
  );
  // Its notes name Studio's own address (it outlives a restart), not the internal Host the click came with.
  assert.match(
    fs.readFileSync(
      path.join(home, ".openrig/rig-architect/.architect/agent/startup/context.md"),
      "utf8",
    ),
    /answers at http:\/\/127\.0\.0\.1:27021\./,
  );
  // When it started is kept: the card says its first look is a day later.
  assert.equal((await a.architect()).startedAt, new Date(NOW).toISOString());
  // Running now: Start says so and starts nothing; Look now sends it the look.
  rigs = [{ name: "rig-architect", status: "running" }];
  assert.equal((await a.startArchitect("127.0.0.1:7434")).started, false);
  assert.equal(started.length, 1);
  assert.equal((await a.lookNow()).ok, true);
  // Stopped: Start brings the same rig back.
  rigs = [{ name: "rig-architect", status: "stopped" }];
  await a.startArchitect("127.0.0.1:7434");
  assert.deepEqual(started[1].args.slice(0, 3), ["up", "rig-architect", "--existing"]);
  // A report, and the state says it.
  assert.equal(
    a.reportLook({ looked: ["crew"], proposed: [], line: "Looked at 1 rig. Nothing to change." })
      .ok,
    true,
  );
  assert.equal((await a.architect()).last.line, "Looked at 1 rig. Nothing to change.");
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(core, { recursive: true, force: true });
});

test("Your rigs leaves out the architect's own rig", async () => {
  const run = async (args) => {
    if (args[0] === "ps" && args.includes("-A")) return { ok: true, value: [] };
    if (args[0] === "ps")
      return {
        ok: true,
        value: [
          { name: "crew", status: "running", nodeCount: 1 },
          { name: "rig-architect", status: "running", nodeCount: 1 },
        ],
      };
    return { ok: true, value: [] };
  };
  const a = createRigArchitect({ rig: run, env: { HOME: "/nonexistent-home" }, now: () => NOW });
  const r = await a.running();
  assert.deepEqual(
    r.teams.map((t) => t.name),
    ["crew"],
  );
});

test("the architect is told Studio's own address, which outlives a restart, and that a POST carries its Origin", () => {
  // The click reaches the provider with Studio's internal Host for apps, which can change when Studio restarts, so an architect told that
  // one couldn't reach Studio again. Studio's own origin stays.
  const allowed = "http://127.0.0.1:27021,http://localhost:27021";
  assert.equal(studioOf("127.0.0.1:21615", allowed), "http://127.0.0.1:27021");
  assert.equal(
    studioOf("127.0.0.1:21615", "https://studio.example.com,http://localhost:27021"),
    "http://localhost:27021",
    "a loopback one",
  );
  assert.equal(
    studioOf("127.0.0.1:21615", "https://studio.example.com"),
    "http://127.0.0.1:21615",
    "none: the Host",
  );
  assert.equal(studioOf("evil.example", "https://studio.example.com"), null);
  // Without the Origin, Studio answers a POST 403 "Use this machine's own page."
  assert.match(contextMd("http://127.0.0.1:27021"), /-H 'Origin: http:\/\/127\.0\.0\.1:27021'/);
});

test("the provider: a running architect held for its sign-in says so (needs), as Agents does", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-home3-"));
  const sent = [];
  let node = {};
  const run = async (args) => {
    if (args[0] === "ps" && args.length === 2)
      return { ok: true, value: [{ name: ARCHITECT_RIG, status: "running" }] };
    if (args[0] === "ps" && args.includes("--nodes"))
      return {
        ok: true,
        value: [
          {
            logicalId: "architect.lead",
            canonicalSessionName: ARCHITECT_SEAT,
            runtime: "claude-code",
            lifecycleState: "running",
            ...node,
          },
        ],
      };
    if (args[0] === "send") {
      sent.push(args);
      return { ok: true, value: { ok: true } };
    }
    return { ok: true, value: [] };
  };
  const a = createRigArchitect({
    rig: run,
    env: { HOME: home, STUDIO_ALLOWED_ORIGINS: "http://127.0.0.1:27021" },
    now: () => NOW,
    start: () => {},
  });
  // Started with no Claude sign-in: Core says running, its seat stopped by the provider's sign-in error.
  node = {
    needsAttention: true,
    agentActivity: { reason: "provider_auth_error" },
    activityState: { display: "idle" },
  };
  assert.equal((await a.architect()).needs, "sign-in");
  assert.equal((await a.lookNow()).needs, "sign-in", "Look now says it can't look yet");
  node = { activityState: { display: "needs-input" } };
  assert.equal((await a.architect()).needs, "prompt");
  node = { activityState: { display: "idle" } };
  assert.equal((await a.architect()).needs, null);
  // Look now tells it where Studio answers, every time.
  assert.match(
    sent.at(-1)[2],
    /Studio answers at http:\/\/127\.0\.0\.1:27021; send each POST with -H 'Origin: http:\/\/127\.0\.0\.1:27021'/,
  );
  fs.rmSync(home, { recursive: true, force: true });
});

test("the architect's rig declares its seat a Studio app's own agent, so Studio counts it as none of the person's teams", () => {
  const r = rigYaml({ agentDir: "/a", cwd: "/w" });
  assert.equal(APP_AGENT_ROLE, "studio-app");
  assert.match(r, /\n {8}role: "studio-app"\n/);
});

/** A provider over a fake rig with Core's specs found, a start that only records, and a clock the test moves. */
function startable(t, { rigs = () => [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-home-start-"));
  const core = fs.mkdtempSync(path.join(os.tmpdir(), "ra-core-start-"));
  fs.mkdirSync(path.join(core, "specs/agents/shared"), { recursive: true });
  fs.mkdirSync(path.join(core, "specs/agents/dev/builder"), { recursive: true });
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(core, { recursive: true, force: true });
  });
  const started = [],
    sent = [];
  // The real clock: a start log's age is read from the file's own time.
  const clock = { now: Date.now() };
  const run = async (args) => {
    if (args[0] === "ps" && args.length === 2) return { ok: true, value: rigs() };
    if (args[0] === "specs" && args.includes("agent"))
      return {
        ok: true,
        value: [
          {
            name: "builder",
            kind: "agent",
            resolvedSourcePath: path.join(core, "specs/agents/dev/builder/agent.yaml"),
          },
        ],
      };
    if (args[0] === "send") {
      sent.push(args);
      return { ok: true, value: { ok: true } };
    }
    return { ok: true, value: [] };
  };
  const a = createRigArchitect({
    rig: run,
    env: { HOME: home },
    now: () => clock.now,
    start: (x) => {
      started.push(x);
      fs.mkdirSync(path.dirname(x.log), { recursive: true });
      fs.writeFileSync(x.log, "");
    },
  });
  const log = path.join(home, ".openrig", "rig-architect", ".architect", "start.log");
  return { a, started, sent, clock, log };
}

test("the provider: one Start at a time, two clicks at once or a second while the first's rig up runs", async (t) => {
  const { a, started, log } = startable(t);
  const [x, y] = await Promise.all([
    a.startArchitect("127.0.0.1:7434"),
    a.startArchitect("127.0.0.1:7434"),
  ]);
  assert.deepEqual([x.status, y.status].sort(), [202, 409]);
  assert.match((x.status === 409 ? x : y).why, /already starting/);
  assert.equal(started.length, 1, "one rig up");
  // Its log has no end yet: the page reads "starting", and a third Start is refused too.
  assert.ok(fs.existsSync(log));
  assert.equal((await a.architect()).state, "starting");
  const z = await a.startArchitect("127.0.0.1:7434");
  assert.equal(z.status, 409);
  assert.equal(started.length, 1);
});

test("the provider: a Start that ended without the rig up says why, and offers Start it again", async (t) => {
  const { a, log } = startable(t);
  assert.equal((await a.startArchitect("127.0.0.1:7434")).status, 202);
  fs.writeFileSync(
    log,
    '{"status":"failed","error":"The seat\'s runtime isn\'t installed here."}\nEXIT 1\n',
  );
  const st = await a.architect();
  assert.equal(st.state, "absent");
  assert.deepEqual(st.failed, { why: "The seat's runtime isn't installed here." });
  // The card says it, with Start it again.
  const { architectCard } =
    await import("../../../apps/rig-architect/vendor/rig-architect/view.js");
  const card = architectCard(st, { now: Date.now() });
  assert.match(card, /Architect didn't start: The seat&#39;s runtime isn&#39;t installed here\./);
  assert.match(card, /Start it again/);
  // Started again, the failure is gone.
  assert.equal((await a.startArchitect("127.0.0.1:7434")).status, 202);
  assert.equal((await a.architect()).failed, undefined);
});

test("the provider: a second Look now within a few minutes isn't a second look", async (t) => {
  const { a, sent, clock } = startable(t, {
    rigs: () => [{ name: ARCHITECT_RIG, rigId: "01ARCH", status: "running" }],
  });
  assert.equal((await a.lookNow()).already, undefined);
  assert.equal((await a.lookNow()).already, true);
  assert.equal(sent.length, 1);
  clock.now += 6 * 60_000;
  await a.lookNow();
  assert.equal(sent.length, 2, "a later one is asked again");
  // A look that has reported is over: the next click asks again at once, not "already looking" for the rest of the 5 minutes.
  clock.now += 60_000;
  assert.equal(
    a.reportLook({ looked: ["crew"], line: "Looked at crew. Nothing worth changing." }).ok,
    true,
  );
  clock.now += 30_000;
  assert.equal((await a.lookNow()).already, undefined);
  assert.equal(sent.length, 3, "asked again after its report");
});

test("the provider: a Start whose rig up exited badly but came up reads as stopped after a stop, never as didn't start", async (t) => {
  let up = true;
  const { a, log } = startable(t, {
    rigs: () =>
      up
        ? [{ name: ARCHITECT_RIG, rigId: "01ARCH", status: "running" }]
        : [{ name: ARCHITECT_RIG, rigId: "01ARCH", status: "stopped" }],
  });
  up = false;
  // Started from a stopped rig; its rig up ends with exit 1, yet the rig comes up (seen running), then the person stops it.
  assert.equal((await a.startArchitect("127.0.0.1:7434")).status, 202);
  fs.writeFileSync(
    log,
    '{"status":"failed","error":"OpenRig couldn\'t start this team."}\nEXIT 1\n',
  );
  up = true;
  assert.equal((await a.architect()).state, "running");
  up = false;
  const st = await a.architect();
  assert.equal(st.state, "stopped");
  assert.equal(st.failed, undefined, "it ran, so a later stop is a stop");
  // The next Start that fails without ever coming up says so again.
  assert.equal((await a.startArchitect("127.0.0.1:7434")).status, 202);
  fs.writeFileSync(log, '{"status":"failed","error":"No runtime."}\nEXIT 1\n');
  assert.deepEqual((await a.architect()).failed, { why: "No runtime." });
});
