// The Terminal app's agents view (core-panes.js), the pure parts: the rigs it offers, where each pane goes in Core's plan, names, why a pane can't take typing, the address,
// and the drive ops (typing is never one). Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import {
  W,
  rigsOf,
  rectsOf,
  panesOf,
  nameOf,
  pageOf,
  typeWhy,
  routeOf,
  hashOf,
  changedSeats,
  applyOp,
  hashMove,
  paneNext,
} from "../vendor/terminal/panes-layout.js";

const pane = (seat) => ({
  type: "pane",
  seat,
  label: seat.split("@")[0],
  runtime: "claude-code",
  readOnly: false,
  remote: false,
});
// Core's 2x2 plan for three seats: two rows, the second with a blank.
const PAGE = {
  root: {
    type: "split",
    direction: "down",
    ratio: 0.5,
    first: {
      type: "split",
      direction: "right",
      ratio: 0.5,
      first: pane("team-lead@team"),
      second: pane("team-r1@team"),
    },
    second: {
      type: "split",
      direction: "right",
      ratio: 0.5,
      first: pane("team-qa@team"),
      second: { type: "blank" },
    },
  },
  columns: 2,
  rows: 2,
};
const AGENTS = [
  {
    id: "team-lead@team",
    name: "Advisor",
    rig: "team",
    state: "running",
    about: { thisMachine: true },
  },
  {
    id: "team-r1@team",
    name: "team-r1",
    rig: "team",
    state: "exited",
    about: { thisMachine: true },
  },
  { id: "x-lead@alpha", name: "x-lead", rig: "alpha", state: "running", about: {} },
  {
    id: "far@elsewhere",
    name: "far",
    rig: "elsewhere",
    state: "running",
    about: { thisMachine: false },
  },
  { id: "chat-1", name: "Claude 1" },
];

test("the rigs on this machine, by name, with how many agents and how many run; agents elsewhere and rigless ones aren't rigs here", () => {
  assert.deepEqual(rigsOf(AGENTS), [
    { rig: "alpha", agents: 1, running: 1 },
    { rig: "team", agents: 2, running: 1 },
  ]);
  assert.deepEqual(rigsOf(null), []);
});

test("Core's split tree becomes the panes' places, in reading order, as fractions of the page", () => {
  const r = rectsOf(PAGE.root);
  assert.deepEqual(
    r.map(({ x, y, w, h, node }) => [x, y, w, h, node.seat ?? node.type]),
    [
      [0, 0, 0.5, 0.5, "team-lead@team"],
      [0.5, 0, 0.5, 0.5, "team-r1@team"],
      [0, 0.5, 0.5, 0.5, "team-qa@team"],
      [0.5, 0.5, 0.5, 0.5, "blank"],
    ],
  );
  // Core's equal strips: 1/3, then 1/2 of the rest, are three equal columns.
  const three = rectsOf({
    type: "split",
    direction: "right",
    ratio: 1 / 3,
    first: pane("a@r"),
    second: {
      type: "split",
      direction: "right",
      ratio: 0.5,
      first: pane("b@r"),
      second: pane("c@r"),
    },
  });
  assert.deepEqual(
    three.map((x) => +x.w.toFixed(6)),
    [0.333333, 0.333333, 0.333333],
  );
  assert.deepEqual(
    panesOf(PAGE).map((n) => n.seat),
    ["team-lead@team", "team-r1@team", "team-qa@team"],
    "the phone's list: no blanks",
  );
  assert.deepEqual(
    rectsOf({ type: "split", direction: "down", ratio: 9, first: null, second: pane("a@r") }).map(
      (x) => x.h,
    ),
    [0.5],
    "an odd ratio is half; a missing leaf is nothing",
  );
});

test("a pane's name is Studio's name for the agent; the page holding a seat", () => {
  assert.equal(nameOf("team-lead@team", AGENTS), "Advisor");
  assert.equal(nameOf("team-qa@team", AGENTS), "team-qa", "not in the roster: the seat's own name");
  const two = { pages: [PAGE, { root: pane("team-x@team") }] };
  assert.equal(pageOf(two, "team-x@team"), 1);
  assert.equal(pageOf(two, "nobody@team"), 0);
});

test("why a pane can't take typing, in the Terminal tab's own terms; nothing when it can", () => {
  assert.equal(typeWhy({ type: true, typing: "on" }, pane("a@r"), "Advisor"), "");
  assert.equal(
    typeWhy({ type: false, typing: "gone" }, pane("a@r"), "Advisor"),
    W.typeOff.gone("Advisor"),
  );
  assert.equal(
    typeWhy({ type: false, typing: "unknown" }, pane("a@r"), "Advisor"),
    W.typeOff.unknown("Advisor"),
  );
  assert.equal(typeWhy({ type: false }, pane("a@r"), "Advisor"), W.typeOff.off());
  assert.equal(
    typeWhy({ type: true }, { ...pane("a@r"), readOnly: true }, "Advisor"),
    W.typeOff.readOnly("Advisor"),
  );
});

test("a rig with nothing running says so by name, never that no rig runs", () => {
  assert.match(W.rigQuiet("pr-review-notes"), /None of pr-review-notes's agents is running/);
  assert.doesNotMatch(W.rigQuiet("x"), /No rig/);
});

test('a Studio with no live terminals says so by name, not "another machine"', () => {
  assert.match(W.noLive("Advisor"), /doesn't show Advisor's terminal live here/);
});

test("an agent that isn't running says so by name, not that this Studio can't show it", () => {
  assert.match(W.notRunning("dev-build"), /^dev-build isn't running/);
  assert.doesNotMatch(W.notRunning("dev-build"), /Studio/);
});

test("a pane drawn while its agent wasn't running is drawn again once it runs", () => {
  assert.equal(paneNext({ live: false, running: true }), "restart");
  assert.equal(paneNext({ live: false, running: false }), "");
});

test("the address round-trips; a missing or odd part is empty", () => {
  assert.deepEqual(routeOf(hashOf({ rig: "team", seat: "team-lead@team", page: 1 })), {
    rig: "team",
    seat: "team-lead@team",
    page: 1,
  });
  assert.deepEqual(routeOf("#page=-3&rig="), { rig: "", seat: "", page: null });
  assert.equal(hashOf({}), "#");
});

test("an address change: another rig or seat opens there (an explicit seat decides its page), and a page-only change opens that page", () => {
  const at = { rig: "team", seat: "", page: 0 };
  // An absent page is told apart from page 1.
  assert.equal(routeOf("#rig=team").page, null);
  assert.equal(routeOf("#rig=team&page=1").page, 0);
  // The same rig, only a page: that page.
  assert.deepEqual(hashMove(routeOf("#rig=team&page=2"), at), { page: 1 });
  assert.equal(hashMove(routeOf("#rig=team&page=1"), at), null, "already there");
  assert.equal(hashMove(routeOf("#rig=team"), at), null, "no page asked: nothing moves");
  // Another rig with a page: that rig, on that page.
  assert.deepEqual(hashMove(routeOf("#rig=dev&page=3"), at), { rig: "dev", seat: "", page: 2 });
  assert.deepEqual(hashMove(routeOf("#rig=dev"), at), { rig: "dev", seat: "", page: null });
  // An explicit seat decides its page, whatever page the address names.
  assert.deepEqual(hashMove(routeOf("#rig=team&seat=team-qa@team&page=4"), at), {
    rig: "team",
    seat: "team-qa@team",
    page: null,
  });
  assert.equal(
    hashMove(routeOf("#rig=team&seat=team-qa@team&page=4"), { ...at, seat: "team-qa@team" }),
    null,
  );
  assert.equal(hashMove(routeOf("#"), at), null);
});

test("a re-plan rebuilds only the seats that came or went", () => {
  const before = { pages: [PAGE] },
    after = {
      pages: [
        {
          root: {
            type: "split",
            direction: "right",
            ratio: 0.5,
            first: pane("team-lead@team"),
            second: pane("team-new@team"),
          },
        },
      ],
    };
  assert.deepEqual(changedSeats(before, after), {
    added: ["team-new@team"],
    removed: ["team-r1@team", "team-qa@team"],
  });
  assert.deepEqual(changedSeats(null, before).removed, []);
});

test("drive ops show and focus; an unknown rig or agent is refused, and typing is never an op", () => {
  const rigs = rigsOf(AGENTS);
  assert.deepEqual(applyOp({ op: "show-rig", rig: "team" }, { rigs, agents: AGENTS }), {
    rig: "team",
  });
  assert.deepEqual(applyOp({ op: "focus", seat: "team-lead@team" }, { rigs, agents: AGENTS }), {
    rig: "team",
    seat: "team-lead@team",
    focus: true,
  });
  assert.deepEqual(applyOp({ op: "watch", seat: "team-lead@team" }, { rigs, agents: AGENTS }), {
    rig: "team",
    seat: "team-lead@team",
    focus: false,
  });
  assert.match(
    applyOp({ op: "show-rig", rig: "nope" }, { rigs, agents: AGENTS }).refused,
    /No rig called nope/,
  );
  assert.match(
    applyOp({ op: "focus", seat: "far@elsewhere" }, { rigs, agents: AGENTS }).refused,
    /No agent called/,
  );
  assert.match(
    applyOp({ op: "type", seat: "team-lead@team", text: "rm -rf /" }, { rigs, agents: AGENTS })
      .refused,
    /Only the person types/,
  );
  assert.match(applyOp(null).refused, /Not an op/);
});

test("focus and watch are accepted only for a seat that exists on that rig, so a wrong name never selects another pane", () => {
  const rigs = rigsOf(AGENTS);
  assert.deepEqual(applyOp({ op: "focus", seat: "team-lead@team" }, { rigs, agents: AGENTS }), {
    rig: "team",
    seat: "team-lead@team",
    focus: true,
  });
  assert.deepEqual(applyOp({ op: "watch", seat: "team-r1@team" }, { rigs, agents: AGENTS }), {
    rig: "team",
    seat: "team-r1@team",
    focus: false,
  });
  assert.match(
    applyOp({ op: "focus", seat: "team-ghost@team" }, { rigs, agents: AGENTS }).refused ?? "",
    /No agent called team-ghost@team/,
  );
  assert.match(
    applyOp({ op: "watch", seat: "team-ghost@team" }, { rigs, agents: AGENTS }).refused ?? "",
    /No agent called team-ghost@team/,
  );
  // Another machine's agent with the same rig name isn't a seat here.
  const far = [
    ...AGENTS,
    { id: "team-far@team", rig: "team", state: "running", about: { thisMachine: false } },
  ];
  assert.match(
    applyOp({ op: "focus", seat: "team-far@team" }, { rigs: rigsOf(far), agents: far }).refused ??
      "",
    /No agent called/,
  );
});

test("paneNext: a typing pane whose agent stopped goes back to Watch; a pane left without a terminal reconnects when its agent runs again", () => {
  assert.equal(paneNext({ typing: true, live: true, running: false }), "quit");
  assert.equal(paneNext({ typing: true, live: false, running: false }), "quit");
  assert.equal(paneNext({ typing: false, live: false, running: true }), "restart");
  assert.equal(paneNext({ typing: true, live: true, running: true }), "");
  assert.equal(paneNext({ typing: false, live: true, running: true }), "");
  assert.equal(
    paneNext({ typing: false, live: false, running: false }),
    "",
    "a stopped agent's pane just waits",
  );
  assert.equal(paneNext(), "");
});

test("the words for a stopped agent and a plain terminal seat say what happened, never 'not on this machine'", () => {
  assert.equal(
    W.quit("pm-lead"),
    "pm-lead stopped, so typing stopped. Its terminal shows here again once it starts.",
  );
  assert.match(W.plain("operator-human"), /^operator-human is a plain terminal, not an agent/);
  assert.doesNotMatch(W.plain("x"), /isn't on this machine/);
});
