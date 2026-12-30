// Context Architect: the provider's reads from a recorded OpenRig (answers in the exact shapes Core 0.8.5's `rig context seat|check|
// repair` and `rig gateway human list` print), and its answers over real HTTP with a stand-in `rig` on PATH. The point of each check:
// the page says what OpenRig said, a failed or older source is said in words, and nothing here ever changes a file.
// Invented names only. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  seat,
  team,
  check,
  repair,
  people,
  propose,
  layersOf,
  OLDER_CORE,
  OLDER_CORE_WORDS,
  TEAM_MAX,
} from "../providers/studio-context-architect/context-read.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// `rig ps --nodes --rig bakery --json --full` (the fields Observatory's team read uses).
const NODE = (logicalId, session, runtime = "claude-code", label = null) => ({
  logicalId,
  canonicalSessionName: session,
  runtime,
  label,
  lifecycleState: "running",
  activityState: { display: "idle" },
  lastActivityAt: "2026-12-30T07:00:00.000Z",
  startupCompletedAt: "2026-12-30T06:00:00.000Z",
});
const NODES = [
  NODE("ovens.lead", "ovens-lead@bakery", "claude-code", "Head baker"),
  NODE("ovens.helper", "ovens-helper@bakery", "codex"),
];

// `rig context seat <session> --json` (Core's SeatContext).
const piece = (order, layer, title, extra = {}) => ({
  order,
  channel: layer === "skill" ? "skills" : "guidance",
  kind: layer === "skill" ? "skill" : "guidance-file",
  title,
  source: {
    layer,
    path: `/home/baker/rigs/bakery/${title}`,
    describe: `${title}, from the ${layer}`,
  },
  file: `/home/baker/rigs/bakery/${title}`,
  lines: { start: 1, end: 12 },
  text: `The words of ${title}.`,
  bytes: 120,
  notes: [],
  ...extra,
});
const SEAT = (session) => ({
  seat: {
    rigId: "rig-1",
    rigName: "bakery",
    logicalId: session.startsWith("ovens-lead") ? "ovens.lead" : "ovens.helper",
    session,
    runtime: "claude-code",
    cwd: "/home/baker/rigs/bakery",
  },
  launchedAt: "2026-12-30T06:00:00.000Z",
  guidanceFile: "/home/baker/rigs/bakery/CLAUDE.md",
  pieces: [
    piece(1, "rig", "CLAUDE.md"),
    piece(2, "seat", "ROLE.md"),
    piece(3, "skill", "proofing"),
  ],
  notes: ["Two of its skills come from the person's own folder."],
  totals: { pieces: 3, bytes: 360 },
});

// `rig context check --rig bakery --all --json` (Core's { rig, seats, counts, ms }); it exits 1 when it finds a gap.
const REPAIR = {
  id: "0123456789abcdef",
  file: "/home/baker/rigs/bakery/CLAUDE.md",
  line: 7,
  before: "Read /home/baker/old/RECIPES.md first.",
  after: "Read /home/baker/rigs/bakery/RECIPES.md first.",
  diff: "--- a\n+++ b\n@@ -7 +7 @@\n-Read /home/baker/old/RECIPES.md first.\n+Read /home/baker/rigs/bakery/RECIPES.md first.\n",
  summary: "Point it at the recipes that exist.",
  effectAt: "next-start",
};
const CHECK = {
  rig: { id: "rig-1", name: "bakery" },
  seats: [
    {
      seat: { rigName: "bakery", logicalId: "ovens.lead", session: "ovens-lead@bakery" },
      checkedAt: "2026-12-30T07:10:00.000Z",
      findings: [
        {
          id: "f1",
          severity: "gap",
          kind: "path",
          message: "CLAUDE.md names /home/baker/old/RECIPES.md, which isn't there.",
          piece: { order: 1, title: "CLAUDE.md", source: "the rig" },
          ref: "/home/baker/old/RECIPES.md",
          at: { file: REPAIR.file, line: 7 },
          repair: REPAIR,
        },
        {
          id: "f2",
          severity: "note",
          kind: "skill",
          message: "proofing comes from the person's own skills.",
          piece: null,
          ref: "proofing",
          repair: { ...REPAIR, id: "not-a-repair-id" },
        },
      ],
      routing: {
        file: "/home/baker/rigs/bakery/ROUTING.yaml",
        cases: [
          {
            task: "Plan tomorrow's bake",
            expect: "proofing",
            picked: "proofing",
            pass: true,
            why: "named in its role",
          },
        ],
      },
      counts: { gaps: 1, notes: 1, repairs: 1 },
    },
  ],
  counts: { gaps: 1, notes: 1, repairs: 1 },
  ms: 180,
};

/** A stand-in for rigJson / rigText: answers by the command, and records what was asked. */
function recorded(overrides = {}) {
  const asked = [];
  const run = async (args) => {
    asked.push(args);
    const key = args.slice(0, 2).join(" ");
    if (overrides[key]) return overrides[key](args);
    if (key === "ps --nodes") return { ok: true, value: NODES };
    if (key === "context seat") return { ok: true, value: SEAT(args[2]) };
    if (key === "context check")
      return { ok: false, reason: "rig-error", detail: "rig context failed with 1", answer: CHECK };
    if (key === "context repair")
      return args[2] === "show"
        ? { ok: true, value: REPAIR }
        : {
            ok: true,
            text: `Repair ${args[3]} is waiting for ${args[5]} in Needs you (qitem-20261230071500-0123456789abcdef). Their Accept applies it.`,
          };
    if (key === "gateway human")
      return {
        ok: true,
        value: {
          ok: true,
          humans: [
            { entityId: "dana", displayName: "Dana" },
            { entityId: "bad id;", displayName: "x" },
          ],
        },
      };
    return { ok: false, reason: "rig-error", detail: `unexpected ${args.join(" ")}` };
  };
  return { run, asked };
}

test("seat: what one agent was told, in order, each piece with where it came from and its text; a bad name is refused", async () => {
  const { run, asked } = recorded();
  const r = await seat("ovens-lead@bakery", { run });
  assert.equal(r.ok, true);
  assert.deepEqual(asked[0], ["context", "seat", "ovens-lead@bakery", "--json"]);
  assert.deepEqual(
    r.pieces.map((p) => [p.order, p.source.layer, p.title]),
    [
      [1, "rig", "CLAUDE.md"],
      [2, "seat", "ROLE.md"],
      [3, "skill", "proofing"],
    ],
  );
  assert.equal(r.pieces[0].source.describe, "CLAUDE.md, from the rig");
  assert.equal(r.pieces[0].text, "The words of CLAUDE.md.");
  assert.deepEqual(r.notes, ["Two of its skills come from the person's own folder."]);
  for (const bad of ["", "ovens-lead", "a;rm@bakery", "x@y z", undefined])
    assert.equal((await seat(bad, { run })).reason, "bad-request", String(bad));
  assert.equal(asked.length, 1, "nothing reached rig for a bad name");
});

test("an OpenRig older than 0.8.5 says so in one plain sentence, from either way rig reports an unknown command", async () => {
  const viaJson = recorded({
    "context seat": () => ({
      ok: false,
      reason: "rig-error",
      detail: "rig context failed with 1",
      answer: {
        ok: false,
        error: { code: "commander.unknownCommand", message: "unknown command 'seat'" },
      },
    }),
  });
  assert.deepEqual(await seat("ovens-lead@bakery", { run: viaJson.run }), {
    ok: false,
    reason: OLDER_CORE,
    detail: OLDER_CORE_WORDS,
  });
  const viaStderr = recorded({
    "context check": () => ({
      ok: false,
      reason: "rig-error",
      detail: "rig context failed with 1",
      unknownCommand: true,
    }),
  });
  assert.equal((await check("bakery", { run: viaStderr.run })).reason, OLDER_CORE);
  // A whole team on an older OpenRig: one reason for the team, never one per agent.
  const team0 = recorded({
    "context seat": () => ({ ok: false, reason: "rig-error", detail: "x", unknownCommand: true }),
  });
  assert.deepEqual(await team("bakery", { run: team0.run }), {
    ok: false,
    reason: OLDER_CORE,
    detail: OLDER_CORE_WORDS,
  });
});

test("team: every agent with its pieces (no text) and their count by layer; one agent that can't be read says why, the rest show", async () => {
  const { run, asked } = recorded({
    "context seat": (args) =>
      args[2] === "ovens-helper@bakery"
        ? { ok: false, reason: "rig-error", detail: "rig context timed out" }
        : { ok: true, value: SEAT(args[2]) },
  });
  const r = await team("bakery", { run });
  assert.equal(r.ok, true);
  assert.deepEqual(asked[0], ["ps", "--nodes", "--rig", "bakery", "--json", "--full"]);
  const [helper, lead] = r.agents;
  assert.equal(lead.session, "ovens-lead@bakery");
  assert.equal(lead.displayName, "Head baker");
  assert.deepEqual(lead.layers, { rig: 1, seat: 1, skill: 1 });
  assert.ok(
    lead.pieces.every((p) => !("text" in p)),
    "the strip carries no text; the seat read does",
  );
  assert.deepEqual(helper.unreadable, { reason: "rig-error", detail: "rig context timed out" });
  assert.equal((await team("a;rm", { run })).reason, "bad-request");
  assert.deepEqual(layersOf([{ source: { layer: null } }]), { unknown: 1 });
});

test("team: a big team reads at most TEAM_MAX agents and says how many it left out", async () => {
  const many = Array.from({ length: TEAM_MAX + 3 }, (_, i) =>
    NODE(`pod.s${String(i).padStart(2, "0")}`, `s${String(i).padStart(2, "0")}@bakery`),
  );
  const { run, asked } = recorded({ "ps --nodes": () => ({ ok: true, value: many }) });
  const r = await team("bakery", { run });
  assert.equal(r.agents.length, TEAM_MAX);
  assert.deepEqual(r.bounded, { shown: TEAM_MAX, of: TEAM_MAX + 3 });
  assert.equal(asked.filter((a) => a[0] === "context").length, TEAM_MAX);
});

test("check: the team's gaps and notes in OpenRig's own words, from the answer rig prints when it exits 1 for a gap", async () => {
  const { run, asked } = recorded();
  const r = await check("bakery", { run });
  assert.equal(r.ok, true);
  assert.deepEqual(asked[0], ["context", "check", "--rig", "bakery", "--all", "--json"]);
  assert.deepEqual(r.counts, { gaps: 1, notes: 1, repairs: 1 });
  const [gap, note] = r.seats[0].findings;
  assert.equal(gap.severity, "gap");
  assert.equal(gap.message, "CLAUDE.md names /home/baker/old/RECIPES.md, which isn't there.");
  assert.deepEqual(gap.at, { file: REPAIR.file, line: 7 });
  assert.equal(gap.repair.id, REPAIR.id);
  assert.equal(gap.repair.diff, REPAIR.diff);
  assert.equal(gap.repair.effectAt, "next-start");
  assert.equal(note.severity, "note");
  assert.equal(
    note.repair,
    undefined,
    "a repair with an id the check couldn't have printed isn't offered",
  );
  assert.equal(r.seats[0].routing.cases[0].pass, true);
  // A run that failed without an answer is a failure, said as such.
  const down = recorded({
    "context check": () => ({ ok: false, reason: "rig-error", detail: "rig context timed out" }),
  });
  assert.deepEqual(await check("bakery", { run: down.run }), {
    ok: false,
    reason: "rig-error",
    detail: "rig context timed out",
  });
});

test("repair and propose: a repair is shown and put in Needs you for the person who decides; nothing here applies one", async () => {
  const { run, asked } = recorded();
  const shown = await repair(REPAIR.id, { run });
  assert.equal(shown.ok, true);
  assert.deepEqual(asked[0], ["context", "repair", "show", REPAIR.id, "--json"]);
  assert.equal(shown.repair.diff, REPAIR.diff);
  const p = await propose(REPAIR.id, "dana", { run });
  assert.deepEqual(asked[1], ["context", "repair", "propose", REPAIR.id, "--to", "dana"]);
  assert.deepEqual(
    [p.ok, p.qitemId, p.existing],
    [true, "qitem-20261230071500-0123456789abcdef", false],
  );
  const again = recorded({
    "context repair": () => ({
      ok: true,
      text: `Repair ${REPAIR.id} was already waiting for dana in Needs you (qitem-20261230071500-0123456789abcdef). Their Accept applies it.`,
    }),
  });
  assert.equal((await propose(REPAIR.id, "dana", { run: again.run })).existing, true);
  assert.equal((await propose("nope", "dana", { run })).reason, "bad-request");
  assert.equal((await propose(REPAIR.id, "a b", { run })).reason, "bad-request");
  assert.equal((await repair("../x", { run })).reason, "bad-request");
  assert.ok(
    asked.every((a) => !a.includes("apply") && !a.includes("undo")),
    "the app never applies or undoes a repair",
  );
  const refused = recorded({
    "context repair": () => ({
      ok: false,
      reason: "rig-error",
      detail: "rig context failed with 2",
      said: "No person dana is registered.",
    }),
  });
  assert.deepEqual(await propose(REPAIR.id, "dana", { run: refused.run }), {
    ok: false,
    reason: "rig-error",
    detail: "rig context failed with 2",
    said: "No person dana is registered.",
  });
});

test("people: OpenRig's own list, by id and name only, without an id that couldn't go on a command line", async () => {
  const { run } = recorded();
  assert.deepEqual(await people({ run }), { ok: true, people: [{ id: "dana", name: "Dana" }] });
});

// ---------------------------------------------------------------- the provider over HTTP, with a stand-in rig on PATH

const freePort = () =>
  new Promise((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });

test("the provider answers its verbs over HTTP from the rig command; writes are JSON from its own page; anything else is refused", async (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "ca-rig-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(bin, "answers.json"),
    JSON.stringify({
      nodes: NODES,
      seat: SEAT("ovens-lead@bakery"),
      check: CHECK,
      people: { ok: true, humans: [{ entityId: "dana", displayName: "Dana" }] },
    }),
  );
  fs.writeFileSync(path.join(bin, "asked.log"), "");
  // The stand-in prints what Core prints: JSON for reads, a sentence for propose, and exits 1 after a check that found a gap.
  fs.writeFileSync(
    path.join(bin, "rig"),
    `#!${process.execPath}\nconst fs=require("fs");const a=require(${JSON.stringify(path.join(bin, "answers.json"))});const v=process.argv.slice(2);` +
      `fs.appendFileSync(${JSON.stringify(path.join(bin, "asked.log"))},v.join(" ")+"\\n");const k=v.slice(0,2).join(" ");` +
      `if(k==="ps --nodes")process.stdout.write(JSON.stringify(a.nodes));else if(k==="context seat")process.stdout.write(JSON.stringify(a.seat));` +
      `else if(k==="context check"){process.stdout.write(JSON.stringify(a.check));process.exitCode=1;}else if(k==="gateway human")process.stdout.write(JSON.stringify(a.people));` +
      `else if(k==="context repair"&&v[2]==="propose")process.stdout.write("Repair "+v[3]+" is waiting for "+v[5]+" in Needs you (qitem-20261230071500-0123456789abcdef). Their Accept applies it.\\n");` +
      `else{process.stderr.write("unknown command");process.exitCode=1;}`,
    { mode: 0o755 },
  );
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [
      path.join(ROOT, "providers/studio-context-architect/context-architect-server.mjs"),
      "--port",
      String(port),
    ],
    {
      stdio: "ignore",
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
    },
  );
  t.after(() => child.kill());
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`${base}/api/context-architect/people`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const post = (verb, body, headers = {}) =>
    fetch(`${base}/api/context-architect/${verb}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const teamAnswer = await (await fetch(`${base}/api/context-architect/team?rig=bakery`)).json();
  assert.equal(teamAnswer.ok, true);
  assert.equal(teamAnswer.agents.length, 2);
  const seatAnswer = await fetch(`${base}/api/context-architect/seat?session=ovens-lead%40bakery`);
  assert.equal(seatAnswer.headers.get("cache-control"), "no-store");
  assert.equal((await seatAnswer.json()).pieces[0].text, "The words of CLAUDE.md.");
  const checked = await post("check", { rig: "bakery" });
  assert.equal(checked.status, 200, "a check that found a gap is an answer, not a failure");
  assert.equal((await checked.json()).counts.gaps, 1);
  const proposed = await (await post("propose", { repair: REPAIR.id, person: "dana" })).json();
  assert.equal(proposed.qitemId, "qitem-20261230071500-0123456789abcdef");
  assert.equal(
    (await fetch(`${base}/api/context-architect/check?rig=bakery`)).status,
    405,
    "the check runs on a POST",
  );
  assert.equal((await fetch(`${base}/api/context-architect/team?rig=a%3Brm`)).status, 400);
  assert.equal((await fetch(`${base}/api/context-architect/elsewhere`)).status, 404);
  assert.notEqual(
    (
      await post(
        "propose",
        { repair: REPAIR.id, person: "dana" },
        { origin: "https://elsewhere.example" },
      )
    ).status,
    200,
    "a page on another site can't file a card",
  );
  const nonJson = await fetch(`${base}/api/context-architect/propose`, {
    method: "POST",
    headers: { "content-type": "text/plain", origin: base },
    body: "x",
  });
  assert.notEqual(nonJson.status, 200, "a browser write must be JSON");
  const asked = fs.readFileSync(path.join(bin, "asked.log"), "utf8");
  assert.doesNotMatch(
    asked,
    /repair (apply|undo)/,
    "the provider never applies or undoes a repair",
  );
});

// ---------------------------------------------------------------- the page's words (apps/context-architect/vendor/context-architect/model.mjs)

test("the page's words: Core's channels as headings, a row's status never 'No gaps' before a check, the check said in a sentence", async () => {
  const m = await import("../apps/context-architect/vendor/context-architect/model.mjs");
  const seatRead = {
    pieces: [
      piece(3, "skill", "proofing"),
      piece(1, "rig", "CLAUDE.md"),
      piece(2, "seat", "ROLE.md"),
    ],
  };
  assert.deepEqual(
    m.groupsOf(seatRead.pieces).map((g) => [g.label, g.items.map((p) => p.order)]),
    [
      ["Instructions", [1, 2]],
      ["Skills", [3]],
    ],
  );
  assert.deepEqual(m.statusOf(null, "ovens-lead@bakery"), {
    words: "Not checked yet",
    tone: "idle",
  });
  const checked = { ok: true, ...CHECK };
  assert.deepEqual(m.statusOf(checked, "ovens-lead@bakery"), { words: "1 gap", tone: "gap" });
  assert.deepEqual(
    m.statusOf(checked, "ovens-helper@bakery"),
    { words: "Not checked yet", tone: "idle" },
    "an agent the check didn't cover isn't 'No gaps'",
  );
  assert.equal(
    m.checkSentence(checked),
    "1 thing the team is told leads nowhere; 1 has a one-line fix.",
  );
  assert.equal(
    m.checkSentence({ ok: true, seats: [], counts: { gaps: 0, notes: 0 } }),
    "Nothing the team is told leads nowhere.",
  );
  assert.equal(m.routingLine(CHECK.seats[0]), "Sample tasks: 1 of 1 reach the right skill.");
  assert.deepEqual(m.diffLines(REPAIR.diff), [
    "-Read /home/baker/old/RECIPES.md first.",
    "+Read /home/baker/rigs/bakery/RECIPES.md first.",
  ]);
  assert.match(
    m.takesEffect("Head baker", "next-start"),
    /Head baker reads it for certain at its next start/,
  );
  assert.match(m.takesEffect("Head baker", "rig-up"), /rig up --existing/);
  assert.equal(
    m.pieceWhere({ file: "/home/baker/rigs/bakery/CLAUDE.md", lines: { start: 1, end: 40 } }),
    "bakery/CLAUDE.md, lines 1–40",
  );
  assert.equal(m.agentName({ displayName: "", logicalId: "ovens.lead" }), "ovens.lead");
  assert.deepEqual(
    m
      .leadFirst([{ logicalId: "ovens.helper" }, { logicalId: "ovens.lead" }])
      .map((a) => a.logicalId),
    ["ovens.lead", "ovens.helper"],
  );
  assert.equal(m.toldHref("ovens-lead@bakery"), "/agents/ovens-lead%40bakery?tab=told");
  assert.equal(
    m.unreadableWords({ reason: OLDER_CORE, detail: OLDER_CORE_WORDS }),
    OLDER_CORE_WORDS,
  );
});

test("a gap in a file the whole team reads is said once, naming who's told it; marked on the agent's piece and on its line", async () => {
  const m = await import("../apps/context-architect/vendor/context-architect/model.mjs");
  const gap = (session, id) => ({
    id,
    severity: "gap",
    kind: "path",
    message: "CLAUDE.md names /home/baker/old/RECIPES.md, which isn't there.",
    piece: { order: 1, title: "CLAUDE.md", source: "the rig" },
    ref: "/home/baker/old/RECIPES.md",
    at: { file: REPAIR.file, line: 7 },
    repair: {
      id: REPAIR.id,
      file: REPAIR.file,
      line: 7,
      diff: REPAIR.diff,
      summary: "",
      effectAt: "rig-up",
    },
  });
  const seatOf = (session, findings) => ({
    seat: { session },
    findings,
    routing: { cases: [] },
    counts: { gaps: findings.filter((f) => f.severity === "gap").length, notes: 0, repairs: 1 },
  });
  const check = {
    ok: true,
    seats: [
      seatOf("ovens-lead@bakery", [gap("ovens-lead@bakery", "a")]),
      seatOf("ovens-helper@bakery", [gap("ovens-helper@bakery", "b")]),
      seatOf("packer@bakery", [
        {
          id: "c",
          severity: "gap",
          kind: "skill",
          message: "glazing isn't a skill here.",
          piece: null,
          ref: "glazing",
          decide: "Add the skill, or take its name out.",
        },
      ]),
    ],
    counts: { gaps: 3, notes: 0 },
  };
  const entries = m.teamFindings(check);
  assert.equal(entries.length, 2, "one repair id, one entry");
  assert.deepEqual(
    entries[0].agents.map((a) => a.session),
    ["ovens-lead@bakery", "ovens-helper@bakery"],
  );
  assert.equal(
    m.toldTo(entries[0], check, (s) => s),
    "Told to ovens-lead@bakery, ovens-helper@bakery.",
  );
  assert.equal(
    entries[1].decide,
    "Add the skill, or take its name out.",
    "a gap with no repair keeps what to decide",
  );
  const two = { ...check, seats: check.seats.slice(0, 2) };
  assert.equal(
    m.toldTo(m.teamFindings(two)[0], two, (s) => s),
    "Both agents are told this.",
  );
  assert.equal(
    m.checkSentence(check),
    "2 things the team is told lead nowhere; 1 has a one-line fix.",
  );
  const marks = m.marksFor(check, "ovens-helper@bakery");
  assert.deepEqual([...marks.keys()], [1]);
  assert.equal(
    m.lineInPiece(
      { file: REPAIR.file, lines: { start: 1, end: 40 } },
      { file: REPAIR.file, line: 7 },
    ),
    6,
  );
  assert.equal(
    m.lineInPiece(
      { file: REPAIR.file, lines: { start: 10, end: 40 } },
      { file: REPAIR.file, line: 7 },
    ),
    -1,
    "a line outside the piece isn't lit",
  );
  assert.equal(
    m.lineInPiece({ file: "/other", lines: { start: 1, end: 40 } }, { file: REPAIR.file, line: 7 }),
    -1,
  );
});

test("who decides a repair: the only person at once; several, the page asks (starting from the People pick when the Studio names one)", async () => {
  const { whoDecides } =
    await import("../apps/context-architect/vendor/context-architect/model.mjs");
  assert.deepEqual(whoDecides([{ id: "dana" }]), { pick: "dana", choose: false });
  assert.deepEqual(whoDecides([{ id: "dana" }, { id: "eli" }]), { pick: null, choose: true });
  assert.deepEqual(whoDecides([{ id: "dana" }, { id: "eli" }], "eli"), {
    pick: "eli",
    choose: true,
  });
  assert.deepEqual(
    whoDecides([{ id: "dana" }], "someone-else"),
    { pick: "dana", choose: false },
    "a pick that isn't in OpenRig's people isn't used",
  );
  assert.deepEqual(whoDecides([]), { pick: null, choose: false });
});

test("the page never applies or undoes a repair, and posts only check and propose", () => {
  const page = fs.readFileSync(
    path.join(ROOT, "apps/context-architect/vendor/context-architect/context-architect.mjs"),
    "utf8",
  );
  assert.doesNotMatch(page, /repair\/apply|repair\/undo|\/apply\b|\/undo\b/);
  assert.deepEqual(
    [...page.matchAll(/postJson\(`\$\{API\}\/([a-z-]+)`/g)].map((m) => m[1]).sort(),
    ["check", "propose"],
  );
});
