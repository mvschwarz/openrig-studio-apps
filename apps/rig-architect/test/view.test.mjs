// Rig Architect's page, the pure parts: the canvas's HTML (the lead, the pods, each seat's start state), the one-line change notes,
// and the drive ops (starting is never one). Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import {
  C,
  applyOp,
  canvasHtml,
  changeNote,
  clock,
  designKey,
  headcount,
  litPods,
  miniTeam,
  rigTitle,
  roleName,
  seatName,
  signIns,
  starters,
  teamLayout,
  KERNEL_WORDS,
  startsFrom,
  teamTitle,
  restartsWhich,
  withRuntime,
  watchable,
  runLine,
  stateWord,
  teamDiff,
  withRemoved,
  withCopies,
  markOf,
  architectCard,
  talkLines,
  watchNote,
  lookedWhen,
  moveLine,
  changeMarks,
  runningView,
} from "../vendor/rig-architect/view.js";
import { checkView } from "../../../vendor/charts/view-model.mjs";
import { designKey as providerDesignKey } from "../../../providers/studio-rig-architect/team.mjs";

const team = () => ({
  name: "pr-review-notes",
  summary: "Reviews pull requests.",
  pods: [
    {
      id: "orch",
      label: "Lead",
      members: [{ id: "lead", agent: "orchestrator", runtime: "claude-code" }],
    },
    {
      id: "review",
      label: "Review",
      members: [
        { id: "r1", agent: "independent-reviewer", runtime: "codex", from: "code-review" },
        { id: "notes", agent: "synthesizer", runtime: "claude-code" },
      ],
    },
  ],
  edges: [],
});

const parts = [{ agent: "independent-reviewer", job: "Analyzes code & writes findings" }];

test("the canvas: the seat called lead on top, a card per seat with its role, job, runtime and rig, pods by their labels, names escaped", () => {
  const t = team();
  t.pods[1].label = "<b>Review</b>";
  const h = canvasHtml(t, { parts });
  assert.equal((h.match(/data-seat=/g) ?? []).length, 3);
  assert.match(h, /class="gc-node lead"[^>]*data-seat="orch\.lead"/);
  assert.ok(h.includes("&lt;b&gt;Review&lt;/b&gt;") && !h.includes("<b>Review</b>"));
  assert.ok(h.includes(">Independent reviewer<") && h.includes(">r1<"), "its role and its id");
  assert.ok(h.includes("Analyzes code &amp; writes findings"), "its job");
  assert.ok(h.includes(">Codex<") && h.includes("from code-review"));
  assert.equal(canvasHtml(null), "", "no team: the page shows its first screen instead");
});

test("the layout: pods keep the team's order, the lead sits over the middle, no two cards overlap, and a team without a lead has no lines", () => {
  const t = team();
  t.pods.push({ id: "a", members: [{ id: "x", agent: "qa", runtime: "codex" }] });
  const lay = teamLayout(t);
  assert.deepEqual(
    lay.pods.map((p) => p.id),
    ["review", "a"],
    "the lead's own pod has no other seats, so it has no column",
  );
  assert.equal(lay.lead.x + C.w / 2, lay.w / 2);
  assert.equal(lay.edges.length, 2);
  const cards = [lay.lead, ...lay.pods.flatMap((p) => p.nodes)];
  for (const [i, a] of cards.entries())
    for (const b of cards.slice(i + 1))
      assert.ok(Math.abs(a.x - b.x) >= C.w || Math.abs(a.y - b.y) >= C.h, "apart");
  const flat = teamLayout({ pods: [{ id: "dev", members: [{ id: "build" }, { id: "qa" }] }] });
  assert.equal(flat.lead, null);
  assert.deepEqual(flat.edges, []);
});

test("while a team starts, each card shows its state, and the line to a pod lights once one of its seats is on its way", () => {
  const states = { "orch.lead": "ready", "review.r1": "starting", "review.notes": "failed" };
  const h = canvasHtml(team(), {
    states,
    fresh: new Set(["review.notes"]),
    selected: "review.r1",
  });
  assert.match(h, /class="gc-node lead st-ready"/);
  assert.match(h, /class="gc-node st-starting selected"/);
  assert.match(h, /class="gc-node st-failed fresh"/);
  assert.ok(
    h.includes(">Running<") && h.includes(">Starting<") && h.includes(">Didn&#39;t start<"),
  );
  assert.deepEqual([...litPods(team(), states)], ["review"]);
  assert.deepEqual([...litPods(team(), { "orch.lead": "ready" })], []);
});

test("the first screen: only the starters the library has, each drawable; the count, sign-ins and clock in words", () => {
  const library = {
    rigs: [
      { name: "code-review", team: team() },
      { name: "starter", team: {} },
    ],
  };
  assert.deepEqual(
    starters(library).map((s) => s.rig),
    ["code-review"],
  );
  assert.deepEqual(starters(null), []);
  assert.equal((miniTeam(team()).match(/class="lead"/g) ?? []).length, 1);
  assert.deepEqual(headcount(team()), { count: "3 agents", on: "2 on Claude Code, 1 on Codex" });
  assert.equal(signIns(team()), "Claude and Codex");
  assert.equal(clock(34_900), "0:34");
  assert.equal(clock(92_000), "1:32");
  assert.equal(roleName("independent-reviewer"), "Independent reviewer");
});

test("changeNote: added, removed and changed seats in one line; nothing when nothing changed", () => {
  const a = team(),
    b = team();
  b.pods[1].members.push({ id: "r2", agent: "independent-reviewer", runtime: "claude-code" });
  b.pods[1].members = b.pods[1].members.filter((m) => m.id !== "notes");
  b.pods[1].members[0].runtime = "claude-code";
  assert.equal(
    changeNote(a, b),
    "Added Independent reviewer (r2). Removed Synthesizer (notes). Changed Independent reviewer (r1).",
  );
  assert.equal(changeNote(a, team()), "");
});

test("watchable: a running team links to Observatory only when this Studio has it, and not archived", () => {
  const apps = (...x) => ({ apps: x });
  assert.equal(watchable(apps({ id: "files" }, { id: "observatory", archived: false })), true);
  assert.equal(
    watchable(apps({ id: "observatory", archived: null })),
    true,
    "an unreadable archive isn't a reason to hide it",
  );
  assert.equal(watchable(apps({ id: "observatory", archived: true })), false);
  assert.equal(watchable(apps({ id: "files" })), false);
  for (const bad of [null, {}, { apps: "x" }, { ok: false, status: 0 }])
    assert.equal(watchable(bad), false);
});

test("withRuntime: one seat moves to the other runtime, with its own note; the rest of the team is the same", () => {
  const before = team();
  const r = withRuntime(before, "review.r1", "claude-code");
  assert.equal(r.note, "Independent reviewer (r1) now runs on Claude Code.");
  assert.equal(r.team.pods[1].members[0].runtime, "claude-code");
  assert.equal(before.pods[1].members[0].runtime, "codex", "the team it was given is unchanged");
  assert.deepEqual(r.team.pods[0], before.pods[0]);
  assert.deepEqual(r.team.pods[1].members[1], before.pods[1].members[1]);
  assert.deepEqual(headcount(r.team), { count: "3 agents", on: "3 on Claude Code" });
  assert.equal(signIns(r.team), "Claude");
  // Nothing to change: the same runtime, an unknown runtime or a seat that isn't there.
  assert.equal(withRuntime(before, "review.r1", "codex"), null);
  assert.equal(withRuntime(before, "review.r1", "gpt"), null);
  assert.equal(withRuntime(before, "review.nobody", "claude-code"), null);
});

test("drive ops: show-team, use-rig, select and check; start is refused, so only the person's click starts a team", () => {
  assert.deepEqual(applyOp({ op: "show-team", team: team(), note: "Added notes." }), {
    team: team(),
    note: "Added notes.",
  });
  assert.ok(applyOp({ op: "show-team" }).refused);
  assert.ok(
    applyOp({ op: "show-team", team: { name: "x", pods: [{ id: "a" }] } }).refused,
    "a pod without its members list",
  );
  const library = { rigs: [{ name: "code-review", team: team() }] };
  // A rig picked from the library: said in Changes only (quiet), by the name a person reads, since nothing has started yet.
  assert.deepEqual(applyOp({ op: "use-rig", rig: "code-review" }, { library }), {
    team: library.rigs[0].team,
    note: "Based on Review code.",
    quiet: true,
  });
  assert.equal(
    rigTitle({ name: "starter", team: { label: "Build and check" } }),
    "Build and check",
  );
  assert.equal(rigTitle({ name: "own-rig", team: {} }), "own-rig");
  assert.equal(seatName({ id: "build", agent: "implementer", label: "Builder" }), "Builder");
  assert.equal(seatName({ id: "build", agent: "implementer" }), "Implementer");
  assert.equal(teamTitle({ name: "starter", label: "Build and check" }), "Build and check");
  assert.equal(teamTitle({ name: "starter" }), "starter");
  // A blank label is no name: the role or the team's name reads instead.
  assert.equal(seatName({ id: "build", agent: "implementer", label: "   " }), "Implementer");
  assert.equal(teamTitle({ name: "starter", label: "  " }), "starter");
  assert.match(applyOp({ op: "use-rig", rig: "nope" }, { library }).refused, /no rig called nope/);
  assert.deepEqual(applyOp({ op: "select", seat: "review.r1" }), { select: "review.r1" });
  assert.deepEqual(applyOp({ op: "check" }), { check: true });
  assert.match(applyOp({ op: "start" }).refused, /person's own click/);
  assert.match(applyOp({ op: "dance" }).refused, /Unknown op dance/);
});

test("designKey: the same seats and lines are the same design; a seat added or a runtime changed isn't", () => {
  const a = team(),
    b = team();
  b.name = "other-name";
  b.summary = "Other words.";
  b.pods[0].label = "Boss";
  assert.equal(designKey(a), designKey(b));
  b.pods[1].members[0].runtime = "claude-code";
  assert.notEqual(designKey(a), designKey(b));
});

test("the page and the provider read a design the same way: one designKey, so a started team is followed only while the page shows it", () => {
  const t = team();
  assert.equal(designKey(t), providerDesignKey(t));
  const moved = {
    ...t,
    edges: [{ from: "review.r1", to: "review.r2", kind: "collaborates_with" }],
  };
  assert.equal(designKey(moved), providerDesignKey(moved));
  assert.notEqual(designKey(moved), designKey(t), "a new line is a new design");
  const renamed = { ...t, name: "another-name", summary: "Another summary." };
  assert.equal(designKey(renamed), providerDesignKey(t), "the name and summary aren't the design");
  assert.equal(designKey(null), providerDesignKey(null));
});

test("the kernel is listed but isn't a rig to start from: use-rig refuses it and says why", () => {
  const library = {
    rigs: [
      { name: "kernel", team: team() },
      { name: "code-review", team: team() },
    ],
  };
  assert.equal(startsFrom("kernel"), false);
  assert.equal(startsFrom("code-review"), true);
  assert.deepEqual(applyOp({ op: "use-rig", rig: "kernel" }, { library }), {
    refused: KERNEL_WORDS,
  });
  assert.ok(applyOp({ op: "use-rig", rig: "code-review" }, { library }).team);
});

// The restart confirmation names the saved rig it restarts: the canvas's label may have been edited since, and the rig
// restarts by its stable name, so the label never stands in for it alone.
test("a start-again names the saved rig beside the canvas's title when they differ, and says nothing extra when they're the same", () => {
  const start = { name: "build-and-check" };
  assert.equal(
    restartsWhich({ name: "build-and-check", label: "Build and check" }, start),
    " It restarts build-and-check, the rig saved on this machine.",
  );
  assert.equal(
    restartsWhich({ name: "build-and-check", label: "Renamed by an agent" }, start),
    " It restarts build-and-check, the rig saved on this machine.",
  );
  assert.equal(
    restartsWhich({ name: "build-and-check" }, start),
    "",
    "no label: the title already is the saved name",
  );
  assert.equal(
    restartsWhich({ name: "build-and-check", label: "  " }, start),
    "",
    "a blank label reads as the name",
  );
  assert.equal(
    restartsWhich({ name: "x", label: "Y" }, null),
    "",
    "no saved start: nothing to name",
  );
});

test("a running team: each seat in Agents' words, one line for the team, and the lines to its working pods lit", () => {
  const team = {
    name: "crew",
    pods: [
      { id: "orch", members: [{ id: "lead", agent: "Lead" }] },
      { id: "dev", members: [{ id: "impl" }, { id: "qa" }, { id: "docs" }] },
      { id: "ops", members: [{ id: "sre" }] },
    ],
    states: {
      "orch.lead": "working",
      "dev.impl": "working",
      "dev.qa": "prompt",
      "dev.docs": "idle",
      "ops.sre": "offline",
    },
  };
  assert.equal(runLine(team), "5 agents: 2 working, 1 waiting at a prompt, 1 idle, 1 stopped");
  assert.equal(runLine({ pods: [{ id: "a", members: [{ id: "x" }] }] }), "1 agent");
  assert.equal(
    runLine({ ...team, states: { ...team.states, "ops.sre": "unknown" } }),
    "5 agents: 2 working, 1 waiting at a prompt, 1 idle",
    "no activity reported: in the total, not named",
  );
  assert.equal(stateWord("prompt"), "Waiting at a prompt");
  assert.equal(stateWord("ready"), "Running", "a start's words still");
  assert.equal(stateWord("unknown"), "Running", "no activity reported: Agents says Running");
  assert.deepEqual([...litPods(team, team.states)], ["dev"], "an offline pod's line stays dark");
  const html = canvasHtml(team, { states: team.states });
  assert.match(html, /class="gc-node st-prompt"[^>]*data-seat="dev\.qa"/);
  assert.match(html, />Waiting at a prompt</);
});

test("a proposal against the team now: seats added, removed and moved, drawn dashed, struck and moved in place", () => {
  const now = {
    name: "crew",
    pods: [
      { id: "orch", members: [{ id: "lead", agent: "lead" }] },
      {
        id: "dev",
        members: [
          { id: "impl", agent: "builder" },
          { id: "qa", agent: "tester" },
          { id: "docs", agent: "writer" },
        ],
      },
    ],
  };
  const next = {
    name: "crew",
    pods: [
      { id: "orch", members: [{ id: "lead", agent: "lead" }] },
      {
        id: "dev",
        members: [
          { id: "impl", agent: "builder" },
          { id: "qa", agent: "tester" },
          { id: "qa2", agent: "tester" },
        ],
      },
      { id: "help", members: [{ id: "docs", agent: "writer" }] },
    ],
  };
  const d = teamDiff(now, next);
  assert.deepEqual([...d.added], ["dev.qa2"]);
  assert.deepEqual([...d.removed], [], "docs moved, it isn't gone");
  assert.deepEqual([...d.moved], [["help.docs", "dev.docs"]]);
  const drop = teamDiff(now, {
    ...now,
    pods: [now.pods[0], { ...now.pods[1], members: now.pods[1].members.slice(0, 1) }],
  });
  assert.deepEqual([...drop.removed], ["dev.qa", "dev.docs"]);
  // The removed seats stay where they were, to be struck through.
  const drawn = withRemoved(
    now,
    { ...now, pods: [now.pods[0], { ...now.pods[1], members: now.pods[1].members.slice(0, 1) }] },
    drop,
  );
  assert.deepEqual(
    drawn.pods[1].members.map((m) => m.id),
    ["impl", "qa", "docs"],
  );
  const gonePod = withRemoved(now, { ...now, pods: [now.pods[0]] });
  assert.deepEqual(
    gonePod.pods.map((p) => [p.id, p.members.length]),
    [
      ["orch", 1],
      ["dev", 3],
    ],
    "a dropped pod comes back after the rest",
  );
  assert.equal(markOf("dev.qa2", d), "add");
  assert.equal(markOf("help.docs", d), "moved");
  assert.equal(markOf("dev.qa", drop), "gone");
  assert.equal(markOf("dev.impl", d), "");
  const html = canvasHtml(next, { diff: d, states: { "dev.qa": "working" } });
  assert.match(html, /class="gc-node ra-add" [^>]*data-seat="dev\.qa2" data-mark="add"/);
  assert.match(html, /data-seat="help\.docs" data-mark="moved"[^]*?Moves here/);
  assert.match(
    canvasHtml(drawn, { diff: drop, states: { "dev.qa": "working" } }),
    /class="gc-node st-working ra-gone"[^>]*data-seat="dev\.qa" data-mark="gone"[^]*?>Stops</,
    "a seat that stops says so over its state now",
  );
});

test("the propose op: a running team's whole next shape with one line why; refused without them", () => {
  const team = {
    name: "crew",
    pods: [{ id: "dev", members: [{ id: "qa" }, { id: "qa2", copyOf: "dev.qa" }] }],
  };
  assert.deepEqual(
    applyOp({
      op: "propose",
      rig: "crew",
      team,
      reason: { line: " Work waits on the tester. ", evidence: ["qitem-a"] },
      id: "p1",
    }),
    {
      propose: {
        rig: "crew",
        proposal: {
          team,
          reason: { line: "Work waits on the tester.", evidence: ["qitem-a"] },
          id: "p1",
        },
      },
    },
  );
  assert.match(applyOp({ op: "propose", rig: "crew", team }).refused, /one line saying why/);
  assert.match(
    applyOp({ op: "propose", team, reason: { line: "x" } }).refused,
    /names the running rig/,
  );
  assert.match(
    applyOp({ op: "propose", rig: "crew", team: { pods: "no" }, reason: { line: "x" } }).refused,
    /whole next team/,
  );
});

test("a copied seat runs on what the seat it copies runs on, unless it says otherwise", () => {
  const now = { pods: [{ id: "dev", members: [{ id: "qa", runtime: "codex" }] }] };
  const next = {
    pods: [
      {
        id: "dev",
        members: [
          { id: "qa", runtime: "codex" },
          { id: "qa2", copyOf: "dev.qa" },
          { id: "qa3", copyOf: "dev.qa", runtime: "claude-code" },
        ],
      },
    ],
  };
  assert.deepEqual(
    withCopies(next, now).pods[0].members.map((m) => m.runtime),
    ["codex", "codex", "claude-code"],
  );
});

test("the architect's card: what it does and Start before it runs; when it last looked, Talk to it and Look now once it does", () => {
  assert.equal(architectCard(null), "", "no read, no card");
  assert.equal(architectCard({ ok: false }), "");
  const absent = architectCard({ ok: true, state: "absent" });
  assert.match(absent, /once a day/);
  assert.match(absent, /Nothing changes until you accept it/);
  assert.match(absent, /this machine's Claude sign-in/);
  assert.match(absent, /data-arch="start">Start it</);
  assert.match(architectCard({ ok: true, state: "stopped" }), /data-arch="start">Start it again</);
  // Running but held for this machine's Claude sign-in: the card says so and where to sign in, as Agents does ("Needs a sign-in").
  const held = architectCard({
    ok: true,
    state: "running",
    needs: "sign-in",
    seat: "architect-lead@rig-architect",
  });
  assert.match(held, /needs this machine's Claude sign-in/);
  assert.match(held, /href="\/accounts" target="_top"/);
  assert.match(
    architectCard({ ok: true, state: "running", needs: "prompt" }),
    /waiting at a prompt in its conversation/,
  );
  assert.doesNotMatch(
    architectCard({ ok: true, state: "running", needs: null }),
    /sign-in|at a prompt/,
  );
  assert.match(
    architectCard({ ok: true, state: "absent" }, { starting: true }),
    /<h2>Architect<\/h2><p>Starting Architect…<\/p>/,
  );
  assert.match(
    absent,
    /<h2>Architect<\/h2><p>Rig Architect's own agent\./,
    "the seat's own name, as Agents shows it",
  );
  const fresh = architectCard({ ok: true, state: "running", last: null });
  assert.match(
    fresh,
    /Its first look is a day after it started; Look now asks it at once/,
    "no start time: said plainly",
  );
  const now0 = new Date(2027, 0, 7, 9, 20).getTime();
  assert.match(
    architectCard(
      { ok: true, state: "running", last: null, startedAt: new Date(now0).toISOString() },
      { now: now0 + 60_000 },
    ),
    /Its first look is tomorrow at 9:20 AM; Look now asks it at once/,
  );
  assert.match(
    architectCard({ ok: true, state: "running", seat: "architect-lead@rig-architect" }),
    /<a class="btn" href="\/agents\/architect-lead%40rig-architect" target="_top">Talk to it<\/a><button class="btn" type="button" data-arch="look">Look now</,
    "its conversation in Agents, which every Studio has",
  );
  const now = new Date(2027, 0, 7, 12, 0).getTime();
  const looked = architectCard(
    {
      ok: true,
      state: "running",
      last: {
        at: new Date(2027, 0, 7, 9, 20).toISOString(),
        line: "Looked at 3 rigs. <b>Nothing</b> to change.",
      },
    },
    { now, said: "Asked." },
  );
  assert.match(
    looked,
    /It looked today at 9:20 AM: Looked at 3 rigs\. &lt;b&gt;Nothing&lt;\/b&gt; to change\./,
    "its line is text, never markup",
  );
  assert.match(looked, /role="status">Asked\.</);
  assert.match(lookedWhen(new Date(2027, 0, 6, 18, 5).toISOString(), now), /^yesterday at /);
  assert.equal(lookedWhen(new Date(2027, 0, 3, 8, 0).toISOString(), now), "on 3 Jan");
  assert.equal(
    lookedWhen(new Date(2027, 0, 6, 18, 5).toISOString(), now),
    "yesterday at 6:05 PM",
    "the product's clock format",
  );
  assert.equal(lookedWhen("not a time", now), "");
});

test("the architect's card: a start under way elsewhere reads as starting; a failed one says why above Start it again", () => {
  assert.match(architectCard({ ok: true, state: "starting" }), /Starting Architect…/);
  const failed = architectCard({
    ok: true,
    state: "absent",
    failed: { why: "No sign-in <here>." },
  });
  assert.match(failed, /Architect didn't start: No sign-in &lt;here&gt;\./);
  assert.match(failed, /Start it again/);
  assert.doesNotMatch(architectCard({ ok: true, state: "absent" }), /didn't start/);
});

test("the architect's card: the rigs it changed this week, watched first, with what the numbers show so far", () => {
  // Local calendar times, as the card words them (its days are the person's own), so the test means the same in any time zone.
  const local = (d, h, m = 0) => new Date(2027, 0, d, h, m).toISOString();
  const now = new Date(2027, 0, 10, 12, 0).getTime();
  const card = architectCard(
    {
      ok: true,
      state: "running",
      seat: "architect-lead@rig-architect",
      last: null,
      startedAt: local(1, 9),
      watching: [
        {
          team: "crew",
          since: local(3, 9),
          effect: "Since the change, work waiting on tester went from 3 h a day to 40 min.",
        },
        { team: "shop", since: local(10, 9, 20) },
      ],
    },
    { now },
  );
  assert.match(
    card,
    /Watching crew, changed on 3 Jan\. Since the change, work waiting on tester went from 3 h a day to 40 min\./,
  );
  assert.match(
    card,
    /Watching shop, changed today at \d{1,2}:\d{2}\s?[AP]M\. Its numbers come in 3 days after the change\./,
  );
});

test("who asks whom: one line per pair of seats on the canvas, either direction summed, wider for more work; seats off the canvas left out", () => {
  const team = {
    name: "crew",
    pods: [
      {
        id: "dev",
        members: [
          { id: "lead", agent: "Lead" },
          { id: "qa", agent: "Tester" },
          { id: "qa2", agent: "Tester" },
        ],
      },
    ],
  };
  const pairs = [
    { from: "dev-lead@crew", to: "dev-qa@crew", count: 6 },
    { from: "dev-qa@crew", to: "dev-lead@crew", count: 2 },
    { from: "dev-lead@crew", to: "dev-qa2@crew", count: 1 },
    { from: "dev-lead@crew", to: "gone-seat@crew", count: 9 },
    { from: "dev-qa@crew", to: "dev-qa@crew", count: 3 },
  ];
  const html = canvasHtml(team, { talk: pairs });
  const lines = [...html.matchAll(/<path d="[^"]*" style="stroke-width:(\d)px"/g)].map((m) =>
    Number(m[1]),
  );
  assert.deepEqual(
    lines.sort(),
    [1, 4],
    "lead-qa (8 rows) and lead-qa2 (1 row); the gone seat and the self pair drawn nowhere",
  );
  assert.match(html, /<g class="ra-talk">/);
  assert.doesNotMatch(canvasHtml(team), /ra-talk/, "no pairs, no lines");
  assert.equal(talkLines(team, { pods: [], lead: null }, pairs).length, 0);
});

test("who asks whom in one pod: each pair bows out beside the cards, further for a longer span, never through a card's middle", () => {
  // One pod of three: its seats stack in one column, so a straight line between two of them runs behind the cards.
  const team = {
    name: "crew",
    pods: [
      {
        id: "dev",
        members: [
          { id: "impl", agent: "Builder" },
          { id: "qa", agent: "Tester" },
          { id: "review", agent: "Reviewer" },
        ],
      },
    ],
  };
  const lay = teamLayout(team);
  const [impl, qa, review] = lay.pods[0].nodes;
  const lines = talkLines(team, lay, [
    { from: "dev-impl@crew", to: "dev-qa@crew", count: 7 },
    { from: "dev-impl@crew", to: "dev-review@crew", count: 2 },
    { from: "dev-review@crew", to: "dev-qa@crew", count: 1 },
  ]);
  assert.equal(lines.length, 3);
  const right = impl.x + C.w;
  for (const l of lines) {
    assert.match(l.d, /^M\d+ \d+C\d+ \d+ \d+ \d+ \d+ \d+$/, "a curve");
    assert.equal(l.x1, right, "it leaves from the cards' right edge");
    assert.equal(l.x2, right);
    const out = Number(l.d.split("C")[1].split(" ")[0]);
    assert.ok(out > right, "it bows out beside the cards");
  }
  const outOf = (l) => Number(l.d.split("C")[1].split(" ")[0]);
  const ir = lines.find((l) => l.y1 === impl.y + C.h / 2 && l.y2 === review.y + C.h / 2);
  const iq = lines.find((l) => l.y1 === impl.y + C.h / 2 && l.y2 === qa.y + C.h / 2);
  assert.ok(ir && iq);
  assert.ok(
    outOf(ir) > outOf(iq),
    "builder to reviewer spans two cards, so it bows further than builder to tester",
  );
  const rq = lines.find((l) => l !== ir && l !== iq);
  assert.notEqual(outOf(rq), outOf(iq), "two one-card spans don't bow to the same place");
  // Across two pods (side by side) it stays a straight line between the cards' centres.
  const two = {
    name: "crew",
    pods: [
      { id: "dev", members: [{ id: "impl", agent: "Builder" }] },
      { id: "check", members: [{ id: "qa", agent: "Tester" }] },
    ],
  };
  const [across] = talkLines(two, teamLayout(two), [
    { from: "dev-impl@crew", to: "check-qa@crew", count: 3 },
  ]);
  assert.match(across.d, /^M\d+ \d+L\d+ \d+$/);
});

test("the architect's card: work it handed from a gone owner to its backup, said once", () => {
  const now = Date.parse("2027-01-10T15:00:00Z");
  const card = architectCard(
    {
      ok: true,
      state: "running",
      seat: "architect-lead@rig-architect",
      last: null,
      startedAt: "2027-01-01T09:00:00Z",
      moves: [
        { at: "2027-01-10T14:10:00Z", ownerWords: "qa", moved: 2, started: true },
        {
          at: "2027-01-10T14:40:00Z",
          ownerWords: "impl",
          moved: 1,
          started: false,
          why: "the backup didn't start",
        },
      ],
    },
    { now },
  );
  assert.match(
    card,
    /Today at \d{1,2}:\d{2}\s?[AP]M: qa had been offline for 10 minutes, so its 2 requests went to its backup, which started\. It keeps running until someone stops it; once that work is done it can be stopped, and it stands by again\./,
  );
  assert.match(
    card,
    /impl had been offline for 10 minutes with work waiting, but its backup couldn&#39;t start\. The work stays with impl, and Rig Architect tries again in 30 minutes\./,
  );
});

test("a backup on the canvas: greyed as standing by, and it says whose backup it is instead of a job", () => {
  const team = {
    name: "crew",
    pods: [
      { id: "dev", members: [{ id: "qa", agent: "qa", label: "Tester" }] },
      {
        id: "backup",
        standby: true,
        members: [{ id: "dev-qa", label: "Tester backup", backupFor: "dev.qa" }],
      },
    ],
  };
  const html = canvasHtml(team, { states: { "dev.qa": "offline", "backup.dev-qa": "standby" } });
  assert.match(html, /class="gc-node st-standby"[^>]*data-seat="backup\.dev-qa"/);
  assert.match(html, /Standing by/);
  assert.match(html, /Backup for Tester: it takes the work only if Tester is gone/);
  assert.equal(stateWord("standby"), "Standing by");
});

test("before Accept, a proposal says what it will be judged by, in the seat's own name", () => {
  const team = {
    name: "crew",
    pods: [{ id: "dev", members: [{ id: "review", agent: "qa", label: "Reviewer" }] }],
  };
  assert.equal(
    watchNote({ measure: "waiting", seat: "dev-review@crew" }, team),
    "If you accept, Rig Architect reads work waiting on Reviewer again 3 and 7 days later and tells you what changed.",
  );
  assert.match(
    watchNote({ measure: "blocked", seat: "dev-review@crew" }, team),
    /how long Reviewer is blocked/,
  );
  assert.match(watchNote({ measure: "handoffs" }, team), /how long handed-on work waits/);
  assert.match(
    watchNote({ measure: "waiting", seat: "dev-gone@crew" }, team),
    /work waiting on dev-gone /,
  );
  assert.equal(watchNote(null, team), "");
  assert.equal(watchNote({ measure: "speed" }, team), "");
});

test("the card: a backup that truly didn't start says so, then Core's reason", () => {
  const now = Date.parse("2027-01-10T15:00:00Z");
  const card = architectCard(
    {
      ok: true,
      state: "running",
      seat: "architect-lead@rig-architect",
      last: null,
      startedAt: "2027-01-01T09:00:00Z",
      moves: [
        {
          at: "2027-01-10T14:10:00Z",
          ownerWords: "qa",
          moved: 2,
          started: false,
          why: "Input target changed while waiting; no input written.",
        },
      ],
    },
    { now },
  );
  assert.match(
    card,
    /qa had been offline for 10 minutes with work waiting, but its backup couldn&#39;t start: Input target changed while waiting; no input written\. The work stays with qa/,
  );
});

test("an owner stopped on purpose with work waiting says why nothing moves", () => {
  const team = {
    name: "crew",
    pods: [
      { id: "dev", members: [{ id: "qa", agent: "qa", label: "Tester", stoppedWaiting: true }] },
    ],
  };
  assert.match(canvasHtml(team, { states: { "dev.qa": "offline" } }), /Waiting: Tester is stopped/);
});

test("the card's handover lines: none movable, and a failed move with the backup running", () => {
  const now = Date.parse("2027-01-10T15:00:00Z");
  assert.match(
    moveLine(
      { at: "2027-01-10T14:10:00Z", ownerWords: "qa", failed: "none", why: "its wake is held" },
      now,
    ),
    /but none of it can move to its backup: its wake is held\. The backup wasn't started/,
  );
  assert.match(
    moveLine(
      {
        at: "2027-01-10T14:10:00Z",
        ownerWords: "qa",
        failed: "move",
        why: "refused",
        running: true,
      },
      now,
    ),
    /couldn't be moved to its backup: refused\. The backup is running with nothing to do; it can be stopped\./,
  );
  assert.match(
    moveLine(
      { at: "2027-01-10T14:10:00Z", ownerWords: "qa", moved: 1, already: true, started: true },
      now,
    ),
    /qa was still offline, so its 1 new request went to its backup\./,
  );
});

test("How it's running marks the accepted changes still in place, newest four, oldest first; never a failed one, an undo or one undone", () => {
  const v = (n, at, extra = {}) => ({ n, at, proposal: `p${n}`, ok: true, ...extra });
  const versions = [
    v(1, "2026-10-01T10:00:00Z"),
    v(2, "2026-10-25T09:30:00Z"),
    v(3, "2026-11-02T09:00:00Z", { ok: false }),
    v(4, "2026-11-10T09:00:00Z", { undone: 5 }),
    { n: 5, at: "2026-11-11T09:00:00Z", undoes: 4, ok: true },
    v(6, "2026-12-01T09:00:00Z"),
    v(7, "2026-12-20T09:00:00Z"),
    v(8, "2027-01-03T09:00:00Z"),
  ];
  assert.deepEqual(changeMarks(versions), [
    { at: "2026-10-25T09:30:00.000Z", words: "Changed 25 Oct" },
    { at: "2026-12-01T09:00:00.000Z", words: "Changed 1 Dec" },
    { at: "2026-12-20T09:00:00.000Z", words: "Changed 20 Dec" },
    { at: "2027-01-03T09:00:00.000Z", words: "Changed 3 Jan" },
  ]);
  assert.deepEqual(changeMarks(null), []);
});

test("How it's running is Observatory's own view, in its words: it passes Observatory's check as it is, with or without marks", () => {
  const withMarks = checkView(
    runningView("shop", [{ n: 1, at: "2026-10-25T09:30:00Z", proposal: "p1", ok: true }]),
  );
  assert.equal(withMarks.ok, true, withMarks.why);
  assert.equal(withMarks.view.kind, "bars");
  assert.equal(withMarks.view.window, "half");
  assert.deepEqual(
    withMarks.view.series.map((s) => s.measure),
    ["share:W", "share:T"],
  );
  assert.deepEqual(withMarks.view.marks, [
    { at: "2026-10-25T09:30:00.000Z", words: "Changed 25 Oct" },
  ]);
  const none = checkView(runningView("shop", []));
  assert.equal(none.ok, true, none.why);
  assert.equal(none.view.marks, undefined);
});

test("what a proposal watches names a seat whose pod and member hold dashes", () => {
  const team = {
    name: "crew",
    pods: [{ id: "dev-ops", members: [{ id: "code-review", agent: "qa", label: "Reviewer" }] }],
  };
  assert.equal(
    watchNote({ measure: "waiting", seat: "dev-ops-code-review@crew" }, team),
    "If you accept, Rig Architect reads work waiting on Reviewer again 3 and 7 days later and tells you what changed.",
  );
});
