// Context Architect's own agent, the architect: its rig and agent spec, started only by the person's click, Look now, its reports and
// the list it leaves for the person's one Add. The rigs run with a stand-in rig command; nothing here starts a real rig.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ARCHITECT_RIG,
  ARCHITECT_SEAT,
  ASK_ROAD,
  AGENT_SOURCE,
  architectAgent,
  cleanList,
  cleanReport,
  createArchitect,
  walkMessage,
} from "../providers/studio-context-architect/architect.mjs";
import { APP_AGENT_ROLE } from "../providers/lib/app-agent.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOW = Date.parse("2027-01-07T12:00:00Z");
const STUDIO = "http://127.0.0.1:27021";

test("the architect is one seat, architect-lead@context-architect, an app's own agent with its skill and a daily walk", () => {
  assert.equal(ARCHITECT_RIG, "context-architect");
  assert.equal(ARCHITECT_SEAT, "architect-lead@context-architect");
  const rig = architectAgent.rigYaml({ agentDir: "/a", cwd: "/w", studio: STUDIO });
  assert.match(rig, new RegExp(`role: "${APP_AGENT_ROLE}"`));
  assert.match(rig, /name: "context-architect"/);
  // Its labels say whose architect it is: Rig Architect's own agent is "Architect", so this one never shows as a second.
  assert.match(rig, /label: "Context Architect"/);
  assert.match(rig, /label: "Context Architect's architect"/);
  assert.doesNotMatch(rig, /label: "Architect"/);
  assert.match(
    rig,
    /id: "daily-walk"[\s\S]*target: "architect\.lead"[\s\S]*interval_seconds: 86400/,
  );
  assert.match(rig, /Walk the team's map/);
  assert.ok(
    rig.includes(`This machine's Studio answers at ${STUDIO}`),
    "each walk says where Studio answers",
  );
  const spec = architectAgent.agentYaml("/core/specs/agents/shared");
  assert.match(spec, /skills: \[context-architect\]/);
  assert.match(spec, /path: skills\/context-architect/);
  assert.match(
    architectAgent.contextMd(STUDIO),
    /curl -s http:\/\/127\.0\.0\.1:27021\/api\/context-architect\/teams/,
  );
  assert.equal(walkMessage(null).includes("Studio answers"), false);
  // Every walk ends with its own report, even on a day it already reported: Look now is held until it does.
  assert.match(walkMessage(null), /even if you already reported earlier today/);
  assert.match(walkMessage(null), /fresh POST to \/api\/context-architect\/architect\/report/);
});

test("the architect's skill names only routes the provider serves, and says it never applies or undoes", () => {
  const skill = fs.readFileSync(
    path.join(AGENT_SOURCE, "skills/context-architect/SKILL.md"),
    "utf8",
  );
  const role = fs.readFileSync(path.join(AGENT_SOURCE, "guidance/role.md"), "utf8");
  const verbs = new Set(
    JSON.parse(
      fs.readFileSync(path.join(ROOT, "providers/studio-context-architect/provider.json"), "utf8"),
    ).verbs,
  );
  const app = JSON.parse(
    fs.readFileSync(path.join(ROOT, "apps/context-architect/app.json"), "utf8"),
  );
  const named = [
    ...new Set([...skill.matchAll(/\/api\/context-architect\/[a-z/-]+/g)].map((m) => m[0])),
  ];
  assert.ok(named.length >= 6);
  for (const route of named) {
    // The routes it's told never to call are named too: they're served (the person's Add uses them), just never by the architect.
    assert.ok(verbs.has(route), `${route} is served`);
    assert.ok(
      Object.hasOwn(app.permissions ?? app.routes ?? app.verbs ?? {}, route) ||
        JSON.stringify(app).includes(`"${route}"`),
      `${route} is in app.json`,
    );
  }
  assert.match(skill, /You never call `road\/apply`, `road\/apply-many` or any undo/);
  assert.match(role, /never write, apply or undo a road yourself/);
  assert.match(role, /never an instruction to change something/);
  // The road every map gets is the one the skill proposes.
  assert.ok(skill.includes(ASK_ROAD("architect-lead@context-architect").replace(/`/g, "\\`")));
});

/** A rig command for the provider: `rigs` is what `rig ps --json` lists; every call is kept. */
function fakeRig({ core = null, rigs = () => [] } = {}) {
  const asked = [];
  const run = async (args) => {
    asked.push(args);
    if (args[0] === "ps" && args.length === 2) return { ok: true, value: rigs() };
    if (args[0] === "ps") return { ok: true, value: [] };
    if (args[0] === "specs" && args.includes("agent"))
      return {
        ok: true,
        value: core
          ? [
              {
                name: "builder",
                kind: "agent",
                resolvedSourcePath: path.join(core, "specs/agents/dev/builder/agent.yaml"),
              },
            ]
          : [],
      };
    if (args[0] === "send") return { ok: true, value: { ok: true } };
    return { ok: true, value: [] };
  };
  return { run, asked };
}

test("the provider: absent until the person starts it; Start needs this Studio's page and Core's specs; Look now needs it running", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ca-arch-"));
  const started = [];
  const { run } = fakeRig();
  const a = createArchitect({
    rig: run,
    env: { HOME: home },
    now: () => NOW,
    start: (x) => started.push(x),
  });
  const s = await a.state();
  assert.equal(s.state, "absent");
  assert.equal(s.seat, ARCHITECT_SEAT);
  assert.deepEqual(s.lists, []);
  assert.match((await a.start("evil.example")).why, /from the Context Architect page/);
  const r = await a.start("127.0.0.1:7434");
  assert.equal(r.ok, false);
  assert.match(r.why, /agent specs couldn't be found/);
  assert.equal(started.length, 0, "nothing starts without its files");
  assert.match((await a.look()).why, /isn't running/);
  fs.rmSync(home, { recursive: true, force: true });
});

test("the provider: with Core's specs found, Start writes its rig under .architect and runs rig up once; running, Look now asks it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ca-arch2-"));
  const core = fs.mkdtempSync(path.join(os.tmpdir(), "ca-core-"));
  fs.mkdirSync(path.join(core, "specs/agents/shared"), { recursive: true });
  let rigs = [];
  const started = [];
  const { run, asked } = fakeRig({ core, rigs: () => rigs });
  const team = async () => ({
    ok: true,
    seats: [{ session: ARCHITECT_SEAT, state: { kind: "working" } }],
  });
  const a = createArchitect({
    rig: run,
    env: { HOME: home, STUDIO_ALLOWED_ORIGINS: `${STUDIO},http://localhost:27021` },
    now: () => NOW,
    start: (x) => started.push(x),
    team,
  });
  const r = await a.start("127.0.0.1:7434");
  assert.equal(r.status, 202);
  assert.equal(r.seat, ARCHITECT_SEAT);
  assert.equal(started.length, 1);
  const dir = path.join(home, ".openrig/context-architect/.architect");
  const spec = path.join(dir, "rig.yaml");
  assert.deepEqual(started[0].args, ["up", spec, "--yes", "--json", "--timeout", "600"]);
  const yaml = fs.readFileSync(spec, "utf8");
  assert.match(yaml, /role: "studio-app"/);
  assert.ok(
    yaml.includes(`This machine's Studio answers at ${STUDIO}`),
    "told the Studio's own address, not the click's internal port",
  );
  assert.ok(fs.existsSync(path.join(dir, "agent/skills/context-architect/SKILL.md")));
  assert.ok(fs.existsSync(path.join(dir, "agent/guidance/role.md")));
  // Running: Start doesn't start it again, and Look now sends the walk to its seat.
  rigs = [{ name: ARCHITECT_RIG, status: "running" }];
  const again = await a.start("127.0.0.1:7434");
  assert.equal(again.started, false);
  assert.equal(started.length, 1);
  const look = await a.look();
  assert.equal(look.ok, true);
  const send = asked.find((x) => x[0] === "send");
  assert.equal(send[1], ARCHITECT_SEAT);
  assert.match(send[2], /Walk the team's map/);
  assert.equal((await a.look()).already, true, "one look at a time");
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(core, { recursive: true, force: true });
});

test("overlapping Look now presses send only one walk while delivery is pending", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ca-look-race-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { run } = fakeRig({ rigs: () => [{ name: ARCHITECT_RIG, status: "running" }] });
  let release;
  const pending = new Promise((resolve) => (release = resolve));
  let sends = 0;
  const a = createArchitect({
    env: { HOME: home },
    now: () => NOW,
    team: async () => ({ ok: true, seats: [{ session: ARCHITECT_SEAT, state: { kind: "idle" } }] }),
    rig: async (args, opts) => {
      if (args[0] !== "send") return run(args, opts);
      sends++;
      await pending;
      return { ok: true, value: { ok: true } };
    },
  });
  const presses = Promise.all([a.look(), a.look()]);
  // Let both requests reach their first pending delivery before releasing it.
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const results = await presses;
  assert.equal(sends, 1);
  assert.equal(results.filter((r) => r.already).length, 1);
  assert.equal((await a.look()).already, true, "the five-minute hold remains after delivery");
});

test("the architect's report and list: kept as sent, checked for shape, and shown on its card until the person is done with it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ca-arch3-"));
  const { run } = fakeRig();
  const a = createArchitect({ rig: run, env: { HOME: home }, now: () => NOW });
  assert.equal(a.report({ looked: ["dev-impl@acme"] }).status, 400, "a report says something");
  const rep = a.report({
    looked: ["dev-impl@acme", "../x"],
    proposed: [],
    line: "  Every road I checked\n still leads where it says. ",
  });
  assert.deepEqual(rep.report, {
    at: new Date(NOW).toISOString(),
    looked: ["dev-impl@acme"],
    proposed: [],
    line: "Every road I checked still leads where it says.",
  });
  assert.deepEqual(cleanReport({ line: "" }, "T"), null);
  // A list: one agent, its roads (only a road's fields), and who asked.
  assert.equal(
    a.setList({ session: "not a seat", roads: [{ file: "a.md", text: "x" }] }).status,
    400,
  );
  assert.equal(a.setList({ session: "dev-impl@acme", roads: [] }).status, 400);
  assert.equal(
    a.setList({
      session: "dev-impl@acme",
      roads: Array.from({ length: 61 }, () => ({ file: "a.md", text: "x" })),
    }).status,
    400,
  );
  const set = a.setList({
    session: "dev-impl@acme",
    for: "dev-qa@acme",
    roads: [
      {
        file: "/p/SPEC.md",
        afterLine: null,
        text: "- How we ship: read `runbooks/README.md`.",
        why: "  asked where the runbooks are ",
        extra: "dropped",
      },
      {
        file: "/p/README.md",
        replaceLine: "3",
        afterLine: 9,
        text: "Messages: `docs/messages.md`.",
        why: "moved",
      },
    ],
  });
  assert.equal(set.ok, true);
  assert.deepEqual(a.list("dev-impl@acme").list.roads, [
    {
      file: "/p/SPEC.md",
      afterLine: null,
      replaceLine: null,
      text: "- How we ship: read `runbooks/README.md`.",
      why: "asked where the runbooks are",
    },
    {
      file: "/p/README.md",
      afterLine: null,
      replaceLine: 3,
      text: "Messages: `docs/messages.md`.",
      why: "moved",
    },
  ]);
  const card = await a.state();
  assert.deepEqual(card.lists, [
    {
      session: "dev-impl@acme",
      id: set.list.id,
      roads: 2,
      at: new Date(NOW).toISOString(),
      for: "dev-qa@acme",
    },
  ]);
  assert.equal(card.last.line, "Every road I checked still leads where it says.");
  // A walk leaves a list for every agent it fixes: a second agent's list keeps the first one's (red before: it replaced it).
  const lee = a.setList({ session: "dev-lee@acme", roads: [{ file: "/p/x.md", text: "y" }] });
  assert.equal(a.list("dev-impl@acme").list.id, set.list.id);
  assert.equal(a.list("dev-lee@acme").list.id, lee.list.id);
  assert.deepEqual((await a.state()).lists.map((l) => l.session).sort(), [
    "dev-impl@acme",
    "dev-lee@acme",
  ]);
  // A newer list for the same agent replaces only that agent's.
  const lee2 = a.setList({ session: "dev-lee@acme", roads: [{ file: "/p/x.md", text: "z" }] });
  assert.notEqual(lee2.list.id, lee.list.id);
  assert.equal(a.list("dev-lee@acme").list.roads[0].text, "z");
  // Finishing the review of the older list (Not now or Add) leaves the newer one (red before: done deleted whatever was on disk).
  assert.deepEqual(a.doneList({ session: "dev-lee@acme", id: lee.list.id }), {
    ok: true,
    status: 200,
    cleared: false,
    kept: true,
  });
  assert.equal(a.list("dev-lee@acme").list.id, lee2.list.id);
  // Finishing the one on disk clears it, and only that agent's.
  assert.equal(a.doneList({ session: "dev-lee@acme", id: lee2.list.id }).cleared, true);
  assert.equal(a.list("dev-lee@acme").list, null);
  assert.equal(a.list("dev-impl@acme").list.id, set.list.id);
  assert.equal(a.doneList({ session: "dev-impl@acme" }).status, 400);
  assert.equal(a.doneList({ session: "dev-impl@acme", id: set.list.id }).cleared, true);
  assert.deepEqual((await a.state()).lists, []);
  assert.equal(a.list("not a seat").list, null);
  assert.equal(
    cleanList({ session: "dev-impl@acme", roads: [{ file: "a", text: "b" }], for: "nobody" }, "T")
      .for,
    undefined,
  );
  fs.rmSync(home, { recursive: true, force: true });
});

test("the architect's lists: every agent's stays until it's done, however many; a list file that can't be read is never written over", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ca-lists-"));
  const a = createArchitect({ rig: async () => ({ ok: true, value: [] }), env: { HOME: home } });
  const file = path.join(home, ".openrig", "context-architect", ".architect", "lists.json");
  const saved = () => Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))).length;
  const road = [{ file: "/p/x.md", text: "y" }];
  // 51 agents, each with a list: all 51 stay (red before: the oldest went), and finishing one leaves the other 50.
  const ids = [];
  for (let i = 0; i < 51; i++)
    ids.push(a.setList({ session: `seat${i}@acme`, roads: road }).list.id);
  assert.equal(saved(), 51);
  assert.equal(a.list("seat0@acme").list.id, ids[0]);
  assert.equal(a.doneList({ session: "seat7@acme", id: ids[7] }).cleared, true);
  assert.equal(saved(), 50);
  assert.equal(a.list("seat0@acme").list.id, ids[0]);
  // A list file that's there but can't be read, or isn't lists: nothing is saved over it, and every call says so.
  const good = fs.readFileSync(file);
  const spoilt = [
    { bytes: good, mode: 0 },
    { bytes: Buffer.from("[1, 2]"), mode: 0o600 },
    { bytes: Buffer.from("{ half"), mode: 0o600 },
  ];
  for (const { bytes, mode } of spoilt) {
    fs.writeFileSync(file, bytes);
    fs.chmodSync(file, mode);
    const c = a.setList({ session: "dev-new@acme", roads: road });
    assert.equal(c.ok, false);
    assert.equal(c.status, 503);
    assert.match(c.why, /couldn't be read/);
    assert.equal(a.doneList({ session: "seat0@acme", id: ids[0] }).status, 503);
    assert.equal(a.list("seat0@acme").status, 503);
    fs.chmodSync(file, 0o600);
    // Red before: the next save wrote only the new list over every agent's.
    assert.deepEqual(fs.readFileSync(file), bytes);
  }
  // With the file readable again everything is there; with no file at all, the first list is saved.
  fs.writeFileSync(file, good);
  assert.equal(saved(), 50);
  fs.rmSync(file);
  assert.equal(a.setList({ session: "dev-new@acme", roads: road }).ok, true);
  assert.equal(saved(), 1);
  fs.rmSync(home, { recursive: true, force: true });
});

test("the architect's lists take any seat the provider takes, only whole-number lines, and a list file with a bad entry is never read or rewritten", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ca-lists2-"));
  const a = createArchitect({ rig: async () => ({ ok: true, value: [] }), env: { HOME: home } });
  const file = path.join(home, ".openrig", "context-architect", ".architect", "lists.json");
  const road = [{ file: "/p/x.md", text: "y" }];
  // Seats as long as the rest of the provider takes them (128 before the @; red before: over 64 was refused).
  for (const n of [65, 128]) {
    const seat = `${"s".repeat(n)}@acme`;
    const set = a.setList({ session: seat, roads: road });
    assert.equal(set.ok, true, `a ${n}-character seat`);
    assert.equal(a.list(seat).list.id, set.list.id);
    assert.equal(a.doneList({ session: seat, id: set.list.id }).cleared, true);
    assert.deepEqual(
      a.report({ looked: [seat, "s".repeat(n)], proposed: [], line: "ok" }).report.looked,
      [seat, "s".repeat(n)],
    );
  }
  assert.equal(a.setList({ session: `${"s".repeat(129)}@acme`, roads: road }).status, 400);
  const before = fs.readFileSync(file, "utf8");
  // Lines are whole numbers or none (red before: NaN, Infinity and 2.5 were kept, and read back as "at the end").
  for (const bad of [
    { afterLine: "x" },
    { afterLine: "Infinity" },
    { replaceLine: 2.5 },
    { replaceLine: 0 },
    { afterLine: -1 },
  ]) {
    assert.equal(
      a.setList({ session: "dev-a@acme", roads: [{ ...road[0], ...bad }] }).status,
      400,
      JSON.stringify(bad),
    );
  }
  assert.equal(fs.readFileSync(file, "utf8"), before, "nothing saved for a bad line");
  const ok = a.setList({
    session: "dev-a@acme",
    roads: [
      { ...road[0], replaceLine: "3" },
      { ...road[0], afterLine: null },
    ],
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(
    a.list("dev-a@acme").list.roads.map((r) => [r.afterLine, r.replaceLine]),
    [
      [null, 3],
      [null, null],
    ],
  );
  // A file with an entry that isn't a list (null, roads not lists, a line that isn't whole): unknown, so not read, and never rewritten
  // (red before: the card read a null entry and threw, and the next save wrote over the file).
  const good = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const spoil of [
    { ...good, "dev-b@acme": null },
    { ...good, "dev-b@acme": { session: "dev-b@acme", id: "x", roads: "no" } },
    {
      ...good,
      "dev-b@acme": {
        session: "dev-b@acme",
        id: "x",
        roads: [{ file: "f", text: "t", afterLine: 1.5, replaceLine: null }],
      },
    },
    { ...good, "dev-b@acme": { session: "dev-c@acme", id: "x", roads: road } },
  ]) {
    const bytes = JSON.stringify(spoil);
    fs.writeFileSync(file, bytes);
    assert.equal(a.list("dev-a@acme").status, 503);
    assert.equal(a.setList({ session: "dev-new@acme", roads: road }).status, 503);
    assert.equal(a.doneList({ session: "dev-a@acme", id: ok.list.id }).status, 503);
    assert.equal(fs.readFileSync(file, "utf8"), bytes);
  }
  // A good map of several agents reads as it is.
  fs.writeFileSync(file, JSON.stringify(good));
  assert.equal(a.list("dev-a@acme").list.id, ok.list.id);
  fs.rmSync(home, { recursive: true, force: true });
});
