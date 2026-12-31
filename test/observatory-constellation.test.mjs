// Observatory's live view: every running team a cluster of dots, working agents lit, lines between agents passing work now (across teams
// too), no names anywhere; one team as a ring. And the shared reader's talk read: each pair once, recent open work only. Invented teams.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import {
  constellation,
  constellationSvg,
  teamRing,
  ringSvg,
  drawnTeams,
} from "../apps/observatory/vendor/observatory/constellation.mjs";
import { shapeTalk, talkNow, TALK_WINDOW_MS } from "../providers/lib/run-signals.mjs";

const m = (id, kind) => ({
  logicalId: id,
  session: `${id.replace(".", "-")}@cafe`,
  state: { kind },
});
const TEAMS = [
  {
    name: "cafe",
    running: true,
    kernel: false,
    members: [
      m("front.barista", "working"),
      m("front.cashier", "idle"),
      m("back.baker", "working"),
    ],
  },
  {
    name: "bakery",
    running: true,
    kernel: false,
    members: [{ logicalId: "ovens.lead", session: "ovens-lead@bakery", state: { kind: "prompt" } }],
  },
  { name: "kernel", running: true, kernel: true, members: [m("k.daemon", "working")] },
  { name: "closed", running: false, kernel: false, members: [m("x.y", "idle")] },
];
const PAIRS = [
  { a: "front-barista@cafe", b: "back-baker@cafe", rows: 2 },
  { a: "front-cashier@cafe", b: "ovens-lead@bakery", rows: 1 },
  { a: "front-barista@cafe", b: "someone@elsewhere", rows: 1 },
];

test("every running team but the kernel, its agents as dots, the working ones lit; lines only between agents on the map", () => {
  assert.deepEqual(
    drawnTeams(TEAMS).map((t) => t.name),
    ["cafe", "bakery"],
  );
  const c = constellation(TEAMS, PAIRS);
  assert.deepEqual([c.agents, c.teams, c.working], [4, 2, 2]);
  assert.deepEqual(
    c.clusters[0].nodes.map((n) => n.lit),
    [true, false, true],
  );
  assert.equal(c.edges.length, 2, "the pair with an agent not on the map draws nothing");
  assert.deepEqual(
    c.edges.map((e) => e.across),
    [false, true],
    "a line between teams is marked",
  );
  const svg = constellationSvg(c);
  assert.match(
    svg,
    /aria-label="4 agents in 2 teams; 2 working now; 2 pairs passing work between them"/,
  );
  assert.match(svg, /<g class="obs-cluster" data-team="cafe"/);
  assert.equal((svg.match(/class="obs-star lit"/g) ?? []).length, 2);
  assert.doesNotMatch(
    svg,
    /barista|cashier|back-baker|back\.baker|ovens/,
    "no agent's name or address on the live view (a team id is only in data-team, never drawn)",
  );
});

test("one team as a ring: its agents and the lines among them; a team not running here has none", () => {
  const g = teamRing(TEAMS, "cafe", PAIRS);
  assert.deepEqual([g.agents, g.working, g.edges.length], [3, 2, 1]);
  assert.match(ringSvg(g), /aria-label="One team: 3 agents, 2 working now"/);
  assert.match(ringSvg(g), /<circle class="obs-ring-edge"/);
  assert.equal(teamRing(TEAMS, "closed", PAIRS), null);
});

test("the talk read: each pair once whichever way the work went, recent open work only, never an agent with itself", async () => {
  const now = Date.parse("2026-11-02T10:00:00Z");
  const at = (min) => new Date(now - min * 60_000).toISOString();
  const rows = [
    {
      qitemId: "q1",
      sourceSession: "a@t",
      destinationSession: "b@t",
      state: "in-progress",
      tsUpdated: at(2),
    },
    {
      qitemId: "q2",
      sourceSession: "b@t",
      destinationSession: "a@t",
      state: "pending",
      tsUpdated: at(5),
    },
    {
      qitemId: "q3",
      sourceSession: "a@t",
      destinationSession: "c@u",
      state: "blocked",
      tsUpdated: at(1),
    },
    {
      qitemId: "q4",
      sourceSession: "a@t",
      destinationSession: "a@t",
      state: "pending",
      tsUpdated: at(1),
    },
    {
      qitemId: "q5",
      sourceSession: "c@u",
      destinationSession: "d@u",
      state: "done",
      tsUpdated: at(1),
    },
    {
      qitemId: "q6",
      sourceSession: "d@u",
      destinationSession: "e@u",
      state: "pending",
      tsUpdated: at(TALK_WINDOW_MS / 60_000 + 1),
    },
  ];
  assert.deepEqual(
    shapeTalk(rows, now).map((p) => [p.a, p.b, p.rows]),
    [
      ["a@t", "c@u", 1],
      ["a@t", "b@t", 2],
    ],
  );
  const asked = [];
  const r = await talkNow({
    now: () => now,
    run: async (args) => (asked.push(args.join(" ")), { ok: true, value: rows }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.pairs.length, 2);
  assert.match(
    asked[0],
    /^queue list --all-rigs --state pending,in-progress,blocked --updated-since \S+ --limit 500 --json$/,
  );
});
