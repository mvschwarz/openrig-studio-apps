// Rig Architect's view of how a running team's work moves: the queue's own records, shaped by the reader Observatory shares
// (providers/lib/run-signals.mjs), so the architect can say why a change helps, naming the requests it came from.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import {
  shapeQueueSignals,
  queueSignals,
  seatAddress,
  SEAT_LIMIT,
  coveredDays,
} from "../../lib/run-signals.mjs";
import { createRigArchitect } from "../architect.mjs";

const NOW = Date.parse("2027-01-07T12:00:00Z");
const HOUR = 3_600_000;
const h = (n) => new Date(NOW - n * HOUR).toISOString();
const PERSON = "maya@external";
const OPEN = new Set(["pending", "in-progress", "blocked"]);
// A week of a small team: requests pile up waiting for the tester, the builder's are claimed at once.
const rows = [
  {
    qitemId: "qitem-a",
    destinationSession: "tester@crew",
    state: "done",
    tsCreated: h(30),
    claimedAt: h(27),
    tsUpdated: h(26),
  },
  {
    qitemId: "qitem-b",
    destinationSession: "tester@crew",
    state: "done",
    tsCreated: h(20),
    claimedAt: h(16),
    tsUpdated: h(15),
  },
  {
    qitemId: "qitem-c",
    destinationSession: "tester@crew",
    state: "pending",
    tsCreated: h(5),
    tsUpdated: h(5),
  },
  {
    qitemId: "qitem-d",
    destinationSession: "builder@crew",
    state: "handed-off",
    tsCreated: h(10),
    claimedAt: h(10),
    tsUpdated: h(8),
  },
  {
    qitemId: "qitem-e",
    destinationSession: "tester@crew",
    state: "in-progress",
    tsCreated: h(8),
    claimedAt: h(6),
    tsUpdated: h(6),
    handedOffFrom: "qitem-d",
  },
  {
    qitemId: "qitem-f",
    destinationSession: "builder@crew",
    state: "blocked",
    tsCreated: h(4),
    claimedAt: h(4),
    tsUpdated: h(3),
    blockedOn: PERSON,
  },
  // Another team's row is never this team's.
  {
    qitemId: "qitem-x",
    destinationSession: "tester@other",
    state: "pending",
    tsCreated: h(50),
    tsUpdated: h(50),
  },
];
const SEATS = ["builder@crew", "tester@crew", "spare@crew"];
const read = (over = {}) => ({
  seats: SEATS,
  windowed: rows,
  open: rows.filter((r) => OPEN.has(r.state)),
  people: [PERSON],
  toPeople: [],
  ...over,
});

test("per seat: how long work waited for it, was blocked and was held, with the requests each number came from", () => {
  const s = shapeQueueSignals(read(), "crew", NOW);
  const tester = s.seats.find((x) => x.seat === "tester@crew"),
    builder = s.seats.find((x) => x.seat === "builder@crew");
  assert.equal(s.seats[0].seat, "tester@crew", "the seat work waits on most comes first");
  // a: 3 h, b: 4 h, c: 5 h so far (unclaimed, in both reads but counted once), e: 2 h. 14 h in all.
  assert.equal(tester.waiting.count, 4);
  assert.equal(tester.waiting.totalMs, 14 * HOUR);
  assert.deepEqual(
    tester.waiting.longest.map((x) => x.qitemId),
    ["qitem-c", "qitem-b", "qitem-a", "qitem-e"],
  );
  assert.equal(tester.held.count, 2, "two finished: a and b");
  assert.equal(tester.open, 2);
  assert.equal(builder.waiting.totalMs, 0, "claimed at once");
  assert.deepEqual(builder.blocked, {
    count: 1,
    totalMs: 3 * HOUR,
    longest: [{ qitemId: "qitem-f", ms: 3 * HOUR, on: PERSON }],
    inWindowMs: 3 * HOUR,
    on: [PERSON],
    onTeam: 0,
  });
  const spare = s.seats.find((x) => x.seat === "spare@crew");
  assert.equal(spare.open, 0, "a seat with no work is still one of the team's");
  assert.ok(!s.seats.some((x) => x.seat.endsWith("@other")), "never another team's");
});

test("for the team: handoff latency, open depth and what waits on a person, matched by address", () => {
  const toPeople = [
    // The builder asked the person 2 hours ago; still open.
    {
      qitemId: "qitem-ask",
      sourceSession: "builder@crew",
      destinationSession: PERSON,
      state: "pending",
      tsCreated: h(2),
    },
    // Another team's ask, and one already answered, aren't this team's wait.
    {
      qitemId: "qitem-theirs",
      sourceSession: "lead@other",
      destinationSession: PERSON,
      state: "pending",
      tsCreated: h(9),
    },
    {
      qitemId: "qitem-answered",
      sourceSession: "tester@crew",
      destinationSession: PERSON,
      state: "done",
      tsCreated: h(9),
    },
  ];
  const s = shapeQueueSignals(read({ toPeople }), "crew", NOW);
  assert.deepEqual(s.team.handoffs, {
    count: 1,
    totalMs: 2 * HOUR,
    longest: [{ qitemId: "qitem-e", ms: 2 * HOUR, from: "qitem-d" }],
  });
  assert.equal(s.team.open, 3, "c, e and f");
  assert.deepEqual(s.team.waitingOnPerson, {
    count: 2,
    totalMs: 5 * HOUR,
    longest: [
      { qitemId: "qitem-f", ms: 3 * HOUR, on: PERSON },
      { qitemId: "qitem-ask", ms: 2 * HOUR, on: PERSON },
    ],
  });
  // Free text that only looks like a person isn't one.
  const loose = shapeQueueSignals(
    read({ open: [{ ...rows[5], blockedOn: "person: waiting on Maya" }] }),
    "crew",
    NOW,
  );
  assert.equal(loose.team.waitingOnPerson.count, 0);
  // Without a reading of who the people are, it isn't measured: null, never a 0 that says nobody needs you.
  assert.equal(shapeQueueSignals(read({ people: null }), "crew", NOW).team.waitingOnPerson, null);
  assert.deepEqual(shapeQueueSignals({}, "crew", NOW), {
    seats: [],
    team: {
      open: 0,
      waitingOnPerson: null,
      handoffs: { count: 0, totalMs: 0, longest: [] },
      pairs: [],
    },
  });
});

test("open and blocked are now: a row untouched for longer than the window still counts; a wait counts from the window's start", () => {
  const old = {
    qitemId: "qitem-old",
    destinationSession: "tester@crew",
    state: "blocked",
    tsCreated: h(600),
    claimedAt: h(600),
    tsUpdated: h(500),
    blockedOn: "builder@crew",
  };
  const stale = {
    qitemId: "qitem-stale",
    destinationSession: "builder@crew",
    state: "pending",
    tsCreated: h(400),
    tsUpdated: h(400),
  };
  const s = shapeQueueSignals(
    { seats: SEATS, windowed: [], open: [old, stale], people: [] },
    "crew",
    NOW,
    NOW - 7 * 24 * HOUR,
  );
  const tester = s.seats.find((x) => x.seat === "tester@crew"),
    builder = s.seats.find((x) => x.seat === "builder@crew");
  assert.equal(s.team.open, 2);
  assert.equal(tester.blocked.count, 1);
  assert.equal(tester.blocked.totalMs, 500 * HOUR, "blocked since it last changed");
  assert.equal(tester.blocked.onTeam, 1, "blocked on a teammate, by exact address");
  // Core's usual form: blocked on a live row. A teammate's row is the teammate; a row a registered person holds waits on that person.
  const onRow = shapeQueueSignals(
    {
      seats: SEATS,
      windowed: [],
      open: [
        { ...old, blockedOn: "qitem-stale" },
        stale,
        { ...old, qitemId: "qitem-on-ask", blockedOn: "qitem-ask" },
      ],
      people: ["maya@external"],
      toPeople: [
        {
          qitemId: "qitem-ask",
          sourceSession: "builder@crew",
          destinationSession: "maya@external",
          state: "pending",
          tsCreated: h(2),
        },
      ],
    },
    "crew",
    NOW,
    NOW - 7 * 24 * HOUR,
  );
  const blockedTester = onRow.seats.find((x) => x.seat === "tester@crew");
  assert.equal(blockedTester.blocked.onTeam, 1, "blocked on a teammate's row");
  // Blocked on this team's own ask to the person: one wait on the person (the ask), not two.
  assert.equal(
    onRow.team.waitingOnPerson.count,
    1,
    "the ask and the row blocked on it are one wait",
  );
  assert.deepEqual(
    onRow.team.waitingOnPerson.longest.map((x) => [x.qitemId, x.on]),
    [["qitem-ask", "maya@external"]],
  );
  // Blocked on a row a person holds that isn't this team's ask (someone else's): that one waits on the person.
  const other = shapeQueueSignals(
    {
      seats: SEATS,
      windowed: [],
      open: [{ ...old, qitemId: "qitem-on-theirs", blockedOn: "qitem-theirs" }],
      people: ["maya@external"],
      toPeople: [
        {
          qitemId: "qitem-theirs",
          sourceSession: "lead@other",
          destinationSession: "maya@external",
          state: "pending",
          tsCreated: h(9),
        },
      ],
    },
    "crew",
    NOW,
  );
  assert.deepEqual(
    other.team.waitingOnPerson.longest.map((x) => x.qitemId),
    ["qitem-on-theirs"],
  );
  assert.equal(
    builder.waiting.totalMs,
    7 * 24 * HOUR,
    "waiting within the window, not since it was made",
  );
  assert.deepEqual(
    s.team.waitingOnPerson,
    { count: 0, totalMs: 0, longest: [] },
    "nobody registered: nobody to wait on",
  );
});

test("a row claimed before the window began didn't wait in it: no negative wait, and no handoff from before it", () => {
  const since = NOW - 7 * 24 * HOUR;
  const at = (ms) => new Date(ms).toISOString();
  // Created and claimed before the window, finished inside it (so the window's read returns it).
  const before = {
    qitemId: "qitem-before",
    destinationSession: "tester@crew",
    state: "done",
    tsCreated: at(since - 3 * 24 * HOUR),
    claimedAt: at(since - 2 * 24 * HOUR),
    tsUpdated: at(since + 24 * HOUR),
    handedOffFrom: "qitem-older",
  };
  // Created before the window, claimed inside it: it waited from the window's start.
  const across = {
    qitemId: "qitem-across",
    destinationSession: "tester@crew",
    state: "done",
    tsCreated: at(since - HOUR),
    claimedAt: at(since + 2 * HOUR),
    tsUpdated: at(since + 3 * HOUR),
  };
  const s = shapeQueueSignals(
    { seats: SEATS, windowed: [before, across], open: [], people: [] },
    "crew",
    NOW,
    since,
  );
  const tester = s.seats.find((x) => x.seat === "tester@crew");
  assert.deepEqual(tester.waiting, {
    count: 1,
    totalMs: 2 * HOUR,
    longest: [{ qitemId: "qitem-across", ms: 2 * HOUR }],
  });
  assert.equal(tester.held.count, 2, "both were held inside the window");
  assert.equal(s.team.handoffs.count, 0);
});

test("waiting on a teammate is never waiting on itself: a row blocked on its own seat, or on another row of that seat", () => {
  const rows = [
    {
      qitemId: "qitem-own-1",
      destinationSession: "tester@crew",
      state: "pending",
      tsCreated: h(2),
      tsUpdated: h(2),
    },
    // Blocked on its own seat by name, and on another row the same seat holds: neither is waiting on a teammate.
    {
      qitemId: "qitem-self",
      destinationSession: "tester@crew",
      state: "blocked",
      tsCreated: h(3),
      tsUpdated: h(1),
      blockedOn: "tester@crew",
    },
    {
      qitemId: "qitem-self-row",
      destinationSession: "tester@crew",
      state: "blocked",
      tsCreated: h(3),
      tsUpdated: h(1),
      blockedOn: "qitem-own-1",
    },
    // Blocked on the builder: a teammate.
    {
      qitemId: "qitem-mate",
      destinationSession: "tester@crew",
      state: "blocked",
      tsCreated: h(3),
      tsUpdated: h(1),
      blockedOn: "builder@crew",
    },
  ];
  const s = shapeQueueSignals({ seats: SEATS, windowed: [], open: rows, people: [] }, "crew", NOW);
  const tester = s.seats.find((x) => x.seat === "tester@crew");
  assert.equal(tester.blocked.count, 3);
  assert.equal(tester.blocked.onTeam, 1, "only the one blocked on the builder");
});

/** A machine's rig command: the team's seats, each seat's rows by --destination, the people, and each person's rows. */
function fakeRig({ people = [{ address: PERSON }], peopleDown = false, extra = {} } = {}) {
  const asked = [];
  const run = async (args) => {
    asked.push(args);
    if (args[0] === "ps")
      return {
        ok: true,
        value: [
          { logicalId: "build.er", canonicalSessionName: "builder@crew" },
          { logicalId: "test.er", canonicalSessionName: "tester@crew" },
          { logicalId: "spare.one" },
        ],
      };
    if (args[0] === "gateway")
      return peopleDown
        ? { ok: false, reason: "no-gateway", detail: "not set up" }
        : { ok: true, value: { ok: true, humans: people } };
    const dest = args[args.indexOf("--destination") + 1];
    const windowed = args.includes("--updated-since");
    if (extra[dest]) return { ok: true, value: extra[dest] };
    const mine = rows.filter((r) => r.destinationSession === dest);
    return { ok: true, value: windowed ? mine : mine.filter((r) => OPEN.has(r.state)) };
  };
  return { run, asked };
}

test("the read: one seat at a time with this machine's rig command, the window and the open rows, then the people", async () => {
  const { run, asked } = fakeRig();
  const r = await queueSignals("crew", { days: 7 }, { run, now: () => NOW });
  assert.equal(r.ok, true);
  assert.equal(r.since, new Date(NOW - 7 * 86_400_000).toISOString());
  const lists = asked.filter((a) => a[0] === "queue");
  const dests = (pred) => lists.filter(pred).map((a) => a[a.indexOf("--destination") + 1]);
  assert.deepEqual(
    dests((a) => a.includes("--updated-since")),
    ["builder@crew", "spare-one@crew", "tester@crew"],
    "each seat's window, by its own address (a seat with no session by its member id)",
  );
  assert.deepEqual(
    dests((a) => !a.includes("--updated-since")),
    ["builder@crew", "spare-one@crew", "tester@crew", PERSON],
    "each seat's open rows however old, and the person's",
  );
  assert.ok(lists.every((a) => a.includes("--all-rigs") && a.includes("--limit")));
  assert.equal(r.seats[0].seat, "tester@crew");
  assert.equal(r.team.waitingOnPerson.count, 1, "f, blocked on the person");
  assert.equal(r.capped, false);
  assert.ok(r.seats.every((s) => s.capped === false));
  assert.equal(seatAddress("crew", { logicalId: "dev.impl" }), "dev-impl@crew");
});

test("the read: a seat whose own read hits the cap says so; no people registry means not measured, with its reason", async () => {
  const full = Array.from({ length: SEAT_LIMIT }, (_, i) => ({
    qitemId: `qitem-${i}`,
    destinationSession: "builder@crew",
    state: "done",
    tsCreated: h(3),
    claimedAt: h(2),
    tsUpdated: h(1),
  }));
  const busy = await queueSignals(
    "crew",
    {},
    { run: fakeRig({ extra: { "builder@crew": full } }).run, now: () => NOW },
  );
  assert.equal(busy.seats.find((s) => s.seat === "builder@crew").capped, true);
  assert.equal(busy.seats.find((s) => s.seat === "tester@crew").capped, false);
  assert.equal(busy.capped, true);
  const noPeople = await queueSignals(
    "crew",
    {},
    { run: fakeRig({ peopleDown: true }).run, now: () => NOW },
  );
  assert.equal(noPeople.ok, true);
  assert.equal(noPeople.team.waitingOnPerson, null);
  assert.equal(noPeople.team.waitingOnPersonReason, "no-gateway");
  assert.equal(noPeople.team.open, 3, "the rest still measured");
});

test("the read: refused for a bad team or window, said when it can't be read", async () => {
  const { run } = fakeRig();
  assert.equal((await queueSignals("crew; rm", {}, { run })).reason, "bad-request");
  assert.equal((await queueSignals("crew", { days: 90 }, { run })).reason, "bad-request");
  const down = await queueSignals(
    "crew",
    {},
    { run: async () => ({ ok: false, reason: "daemon-down", detail: "no answer" }) },
  );
  assert.deepEqual(
    down,
    { ok: false, reason: "daemon-down", detail: "no answer" },
    "a reason, never an empty answer",
  );
  const seatDown = await queueSignals(
    "crew",
    {},
    {
      run: async (args) =>
        args[0] === "queue"
          ? { ok: false, reason: "timeout", detail: "slow" }
          : fakeRig().run(args),
      now: () => NOW,
    },
  );
  assert.equal(
    seatDown.reason,
    "timeout",
    "one seat unreadable is the whole answer unreadable, never a short count",
  );
  // A read that fails once on a busy machine is tried again, and the answer is whole.
  const { run: ok } = fakeRig();
  let failedOnce = false;
  const flaky = await queueSignals(
    "crew",
    {},
    {
      run: async (args) => {
        if (args[0] === "queue" && !failedOnce) {
          failedOnce = true;
          return { ok: false, reason: "rig-error", detail: "rig queue failed with 1" };
        }
        return ok(args);
      },
      now: () => NOW,
    },
  );
  assert.equal(flaky.ok, true);
  assert.equal(flaky.team.open, 3);
});

test("Rig Architect's provider answers the same through its own rig command", async () => {
  const a = createRigArchitect({
    rig: fakeRig().run,
    env: { HOME: "/nonexistent-home" },
    now: () => NOW,
  });
  const r = await a.signals("crew", 7);
  assert.equal(r.ok, true);
  assert.equal(r.team.open, 3);
});

test("a running team as the canvas draws it: its pods, each seat by member id and label, its runtime and its state now", async () => {
  const { canvasOfRunning } = await import("../architect.mjs");
  const seats = [
    {
      logicalId: "orch.lead",
      displayName: "Lead",
      runtime: "claude-code",
      state: { kind: "working" },
    },
    { logicalId: "dev.impl", displayName: "Builder", runtime: "codex", state: { kind: "idle" } },
    { logicalId: "dev.qa", displayName: null, runtime: "terminal", state: { kind: "unknown" } },
    { logicalId: "nopod", runtime: "codex" },
  ];
  const t = canvasOfRunning("crew", seats);
  assert.deepEqual(
    t.pods.map((p) => [p.id, p.members.map((m) => m.id)]),
    [
      ["orch", ["lead"]],
      ["dev", ["impl", "qa"]],
    ],
  );
  assert.deepEqual(t.pods[1].members[0], { id: "impl", agent: "Builder", runtime: "codex" });
  assert.equal(t.pods[1].members[1].runtime, undefined, "a plain terminal has no agent runtime");
  assert.equal(t.pods[1].members[1].agent, "qa", "no label: its member id");
  assert.deepEqual(t.states, { "orch.lead": "working", "dev.impl": "idle", "dev.qa": "unknown" });
  assert.equal(t.running, true);
});

test("the provider lists the teams running here and draws one of them", async () => {
  const asked = [];
  const rig = async (args) => {
    asked.push(args.join(" "));
    if (args.includes("--nodes") && args.includes("--rig"))
      return {
        ok: true,
        value: [
          {
            logicalId: "orch.lead",
            canonicalSessionName: "lead@crew",
            runtime: "claude-code",
            label: "Lead",
          },
        ],
      };
    return { ok: true, value: [] };
  };
  const a = createRigArchitect({ rig, env: { HOME: "/nonexistent-home" }, now: () => NOW });
  const one = await a.runningTeam("crew");
  assert.equal(one.ok, true);
  assert.deepEqual(one.team.pods, [
    { id: "orch", label: "orch", members: [{ id: "lead", agent: "Lead", runtime: "claude-code" }] },
  ]);
  assert.ok(asked.some((x) => x.startsWith("ps --nodes --rig crew")));
  assert.equal((await a.runningTeam("crew; rm")).reason, "bad-request");
});

test("the opening screen's one read: every team here, each drawn from the same node read, its label and its seats' states", async () => {
  const asked = [];
  const rig = async (args) => {
    asked.push(args.join(" "));
    if (args[0] === "ps" && args.includes("-A"))
      return {
        ok: true,
        value: [
          {
            rigName: "crew",
            logicalId: "orch.lead",
            runtime: "claude-code",
            label: "Lead",
            startupCompletedAt: "2027-01-07T09:00:00Z",
            activityState: { display: "working" },
          },
          {
            rigName: "crew",
            logicalId: "dev.qa",
            runtime: "codex",
            activityState: { display: "needs-input" },
          },
          { rigName: "kernel", logicalId: "advisor.lead", runtime: "claude-code" },
        ],
      };
    if (args[0] === "ps")
      return {
        ok: true,
        value: [
          { name: "crew", status: "running", nodeCount: 2, label: "Build and check" },
          { name: "kernel", status: "running", nodeCount: 1 },
          { name: "half", status: "partial", nodeCount: 2, runningCount: 1 },
          { name: "gone", status: "stopped", nodeCount: 3, runningCount: 0 },
        ],
      };
    return { ok: true, value: [] };
  };
  const a = createRigArchitect({ rig, env: { HOME: "/nonexistent-home" }, now: () => NOW });
  const r = await a.running();
  assert.equal(r.ok, true);
  assert.deepEqual(
    r.teams.map((t) => [t.name, t.running]),
    [
      ["crew", true],
      ["half", true],
      ["kernel", true],
      ["gone", false],
    ],
    "some of its seats up is running too; the person's teams before the kernel",
  );
  assert.equal(r.teams[1].runningSeats, 1);
  const crew = r.teams[0];
  assert.equal(crew.members, undefined, "drawn, not the raw seats");
  assert.equal(crew.team.label, "Build and check");
  assert.deepEqual(crew.team.states, { "orch.lead": "working", "dev.qa": "prompt" });
  assert.deepEqual(
    crew.team.pods.map((p) => [p.id, p.members.map((m) => m.id)]),
    [
      ["dev", ["qa"]],
      ["orch", ["lead"]],
    ],
  );
  assert.equal(r.teams[2].team.label, undefined, "no label: its name stands");
  assert.equal(asked.filter((x) => x.startsWith("ps")).length, 2, "two reads for every team");
});

test("the opening screen's read is shared: callers at once get one read, its answer stands for 30 s, and a failure isn't kept", async () => {
  let reads = 0,
    t = NOW,
    fail = true;
  const rig = async (args) => {
    if (args[0] !== "ps") return { ok: true, value: [] };
    if (args.includes("-A")) reads++;
    if (fail) return { ok: false, reason: "rig-error", detail: "rig ps timed out" };
    return { ok: true, value: args.includes("-A") ? [] : [{ name: "crew", status: "running" }] };
  };
  const a = createRigArchitect({ rig, env: { HOME: "/nonexistent-home" }, now: () => t });
  assert.equal((await a.running()).ok, false);
  fail = false;
  const [one, two] = await Promise.all([a.running(), a.running()]);
  assert.equal(one.ok && two.ok, true, "a failed read was read again, not kept");
  assert.equal(reads, 2, "the two callers shared one read");
  t += 29_000;
  await a.running();
  assert.equal(reads, 2, "still fresh");
  t += 2_000;
  await a.running();
  assert.equal(reads, 3, "read again after 30 s");
});

test("who asks whom: directed pairs of seats from the rows each sent the other, in the window, never a seat with itself", async () => {
  const { shapePairs, shapeQueueSignals } = await import("../../lib/run-signals.mjs");
  const t0 = Date.parse("2027-01-07T00:00:00Z");
  const row = (id, from, to, h, state = "done") => ({
    qitemId: id,
    sourceSession: from,
    destinationSession: to,
    tsCreated: new Date(t0 + h * 3_600_000).toISOString(),
    state,
  });
  const rows = [
    row("q1", "dev-lead@crew", "dev-qa@crew", 1),
    row("q2", "dev-lead@crew", "dev-qa@crew", 2),
    row("q3", "dev-qa@crew", "dev-lead@crew", 3, "pending"),
    row("q4", "dev-qa@crew", "dev-qa@crew", 4),
    row("q5", "dev-lead@crew", "dev-qa@crew", -5), // before the window
    row("q1", "dev-lead@crew", "dev-qa@crew", 1), // the same row read twice
  ];
  const pairs = shapePairs(rows, { since: t0 });
  assert.deepEqual(
    pairs.map((p) => [p.from, p.to, p.count, p.rows]),
    [
      ["dev-lead@crew", "dev-qa@crew", 2, ["q1", "q2"]],
      ["dev-qa@crew", "dev-lead@crew", 1, ["q3"]],
    ],
  );
  assert.equal(pairs[0].at, new Date(t0 + 2 * 3_600_000).toISOString());
  // Open states over a short window: who has open work with whom now.
  assert.deepEqual(
    shapePairs(rows, { since: t0, states: ["pending", "in-progress"] }).map((p) => p.rows),
    [["q3"]],
  );
  assert.deepEqual(
    shapePairs(rows, { since: t0, until: t0 + 1.5 * 3_600_000 }).map((p) => p.count),
    [1],
  );
  // The team's signals carry the pairs between its own seats.
  const s = shapeQueueSignals(
    { seats: ["dev-lead@crew", "dev-qa@crew"], windowed: rows.slice(0, 4) },
    "crew",
    t0 + 10 * 3_600_000,
    t0,
  );
  assert.deepEqual(
    s.team.pairs.map((p) => [p.from, p.to, p.count]),
    [
      ["dev-lead@crew", "dev-qa@crew", 2],
      ["dev-qa@crew", "dev-lead@crew", 1],
    ],
  );
});

test("OpenRig's own roster notice isn't work: no wait, no open row and no pair, however long it stays open (Core's own rule)", () => {
  const notice = {
    qitemId: "qitem-roster-ready-f555f09ac62e81dd446e",
    sourceSession: "daemon@kernel",
    destinationSession: "tester@crew",
    state: "pending",
    tsCreated: h(40),
    tsUpdated: h(40),
  };
  const base = shapeQueueSignals(read(), "crew", NOW);
  const withNotice = shapeQueueSignals(
    read({ windowed: [...rows, notice], open: [...rows.filter((r) => OPEN.has(r.state)), notice] }),
    "crew",
    NOW,
  );
  assert.deepEqual(withNotice, base, "the notice changes nothing");
  // A row from a seat that only looks like a notice is real work.
  const lookalike = {
    ...notice,
    qitemId: "qitem-roster-ready-not-hex",
    sourceSession: "daemon@kernel",
  };
  const counted = shapeQueueSignals(
    read({
      windowed: [...rows, lookalike],
      open: [...rows.filter((r) => OPEN.has(r.state)), lookalike],
    }),
    "crew",
    NOW,
  );
  assert.notDeepEqual(counted, base);
});

test("the days a window really covers: from the team's first sign of life when it's younger than the window, at least one day", () => {
  const DAY = 86_400_000,
    now = NOW,
    sinceMs = NOW - 7 * DAY;
  const at = (daysAgo) => new Date(now - daysAgo * DAY).toISOString();
  assert.equal(
    coveredDays({ sinceMs, now, starts: [at(2)], rows: [{ tsCreated: at(1.5) }] }),
    2,
    "a rig two days old covers two",
  );
  assert.equal(
    coveredDays({ sinceMs, now, starts: [at(1)], rows: [{ tsCreated: at(30) }] }),
    7,
    "a row older than the window: the whole window",
  );
  assert.equal(
    coveredDays({ sinceMs, now, starts: [at(0.1)], rows: [] }),
    1,
    "hours old: one day, never less",
  );
  assert.equal(coveredDays({ sinceMs, now }), 7, "nothing known: the window asked for");
  assert.equal(coveredDays({ sinceMs, now, starts: [null, "not a time"], rows: [{}] }), 7);
});

test("who has open work with whom now: shapePairs by when a row last changed, open rows only, never the roster notice", async () => {
  const { shapePairs } = await import("../../lib/run-signals.mjs");
  const at = (m) => new Date(NOW - m * 60_000).toISOString();
  const rows = [
    {
      qitemId: "a",
      sourceSession: "x@crew",
      destinationSession: "y@crew",
      state: "in-progress",
      tsCreated: at(600),
      tsUpdated: at(5),
    },
    {
      qitemId: "b",
      sourceSession: "y@crew",
      destinationSession: "x@crew",
      state: "pending",
      tsCreated: at(10),
      tsUpdated: at(10),
    },
    {
      qitemId: "c",
      sourceSession: "x@crew",
      destinationSession: "z@crew",
      state: "in-progress",
      tsCreated: at(5),
      tsUpdated: at(30),
    },
    {
      qitemId: "qitem-roster-ready-f555f09ac62e81dd446e",
      sourceSession: "daemon@kernel",
      destinationSession: "x@crew",
      state: "pending",
      tsCreated: at(1),
      tsUpdated: at(1),
    },
  ];
  const now15 = {
    since: NOW - 15 * 60_000,
    until: NOW + 1,
    states: ["pending", "in-progress"],
    by: "tsUpdated",
  };
  assert.deepEqual(
    shapePairs(rows, now15).map((p) => [p.from, p.to, p.rows]),
    [
      ["x@crew", "y@crew", ["a"]],
      ["y@crew", "x@crew", ["b"]],
    ],
  );
  // By when it was made (the default), the old row a is out and c is in.
  assert.deepEqual(
    shapePairs(rows, { since: NOW - 15 * 60_000, until: NOW + 1 })
      .map((p) => p.rows[0])
      .sort(),
    ["b", "c"],
  );
});

test("How it's running: the provider reads the team's effort through its own rig command, Observatory's overhead read, and refuses a bad span", async () => {
  const seen = [];
  const a = createRigArchitect({
    rig: async (args) => {
      seen.push(args);
      return {
        ok: true,
        value: { team: "crew", series: [], seats: [], observedAt: "2027-01-10T12:00:00Z" },
      };
    },
    env: { HOME: "/nonexistent-home" },
    now: () => NOW,
  });
  const r = await a.effort("crew", {
    since: "2026-07-01T00:00:00.000Z",
    until: "2027-01-01T00:00:00.000Z",
    buckets: "26",
  });
  assert.equal(r.ok, true);
  const args = seen.find((x) => x[0] === "telemetry");
  assert.deepEqual(args.slice(0, 4), ["telemetry", "overhead", "--rig", "crew"]);
  assert.ok(args.includes("--buckets") && args[args.indexOf("--buckets") + 1] === "26");
  assert.equal((await a.effort("crew", { since: "last week" })).reason, "bad-request");
  assert.equal((await a.effort("not a rig")).reason, "bad-request");
});

test("the earliest time of a very large team's rows, without spreading them into one call", () => {
  const sinceMs = NOW - 7 * 86_400_000;
  const rows = Array.from({ length: 300_000 }, (_, i) => ({
    tsCreated: new Date(NOW - (i % 1000) * 60_000).toISOString(),
  }));
  rows.push({ tsCreated: new Date(NOW - 2 * 86_400_000).toISOString() });
  assert.equal(coveredDays({ sinceMs, now: NOW, rows }), 2);
});
