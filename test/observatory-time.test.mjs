// Observatory over time: the chart's axes and lines, the history read's buckets from recorded queue rows, and the Time view's
// charts and words. The live view stays untouched (its ids and its page module), so it keeps working as before.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  lineChart,
  legend,
  valuesTable,
  valueTicks,
  countTicks,
  timeTicks,
  tickWords,
  valueWords,
} from "../vendor/charts/chart.mjs";
import {
  WINDOWS,
  windowFor,
  workCharts,
  effortChart,
  effortQualifications,
  unreadableWords,
  NOT_YET,
  START_UNKNOWN,
} from "../apps/observatory/vendor/observatory/time-model.mjs";
import { history, outcomes, originOf } from "../providers/lib/run-signals.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const H = 3_600_000;
const T0 = Date.parse("2026-12-28T00:00:00Z");

test("a value axis runs from 0 to a round top in round steps; a count axis never steps under 1", () => {
  assert.deepEqual(valueTicks(7).values, [0, 2, 4, 6, 8]);
  assert.deepEqual(valueTicks(0.37).values, [0, 0.1, 0.2, 0.3, 0.4]);
  assert.deepEqual(
    valueTicks(0).values,
    [0, 0.25, 0.5, 0.75, 1],
    "nothing yet: still an axis, never a division by zero",
  );
  assert.deepEqual(countTicks(2).values, [0, 1, 2]);
  assert.deepEqual(countTicks(23).values, [0, 10, 20, 30]);
  assert.deepEqual(countTicks(9).values, [0, 5, 10], "a count never steps by 2.5");
});

test("a time axis ticks on the reader's clock at a step that fits, and says the day at the first tick and at midnight", () => {
  const day = timeTicks(T0, T0 + 24 * H, 6, 0);
  assert.equal(day.step, 6 * H);
  assert.deepEqual(
    day.ticks.map((t) => new Date(t).toISOString().slice(11, 16)),
    ["00:00", "06:00", "12:00", "18:00", "00:00"],
  );
  const week = timeTicks(T0, T0 + 7 * 24 * H, 6, 0);
  assert.equal(week.step, 2 * 24 * H);
  assert.equal(
    timeTicks(T0, T0 + H, 6, 0).step,
    10 * 60_000,
    "an hour ticks every 10 minutes (six ticks)",
  );
  // An offset clock: a reader at UTC+5:30 gets ticks on their own hours, not on UTC's.
  const ist = timeTicks(T0, T0 + 24 * H, 6, -330);
  assert.equal(new Date(ist.ticks[0] + 330 * 60_000).getUTCHours() % 6, 0);
});

test("tick and value words read plainly", () => {
  const step = 6 * H;
  assert.match(tickWords(T0, step, { first: true }), /^\w{3} \d{1,2} \d{2}:\d{2}$/);
  assert.match(tickWords(T0 + 6 * H, step), /^\d{2}:\d{2}$|^\w{3} \d{1,2} 00:00$/);
  assert.equal(valueWords(null, "count"), "not measured");
  assert.equal(valueWords(0, "count"), "0", "zero is a measurement, not 'not measured'");
  assert.equal(valueWords(0.5, "hours"), "30 min");
  assert.equal(valueWords(2.26, "hours"), "2.3 h");
  assert.equal(valueWords(0.423, "percent"), "42%");
});

const chart = (points, extra = {}) => ({
  title: "Work finished",
  yLabel: "Pieces of work",
  unit: "count",
  from: T0,
  until: T0 + 4 * H,
  series: [{ label: "Finished", points }],
  ...extra,
});

test("the chart labels both axes, draws a line through measured points and breaks it at an unmeasured one", () => {
  const svg = lineChart(
    chart([
      { t: T0 + 0.5 * H, v: 1 },
      { t: T0 + 1.5 * H, v: 3 },
      { t: T0 + 2.5 * H, v: null },
      { t: T0 + 3.5 * H, v: 2, partial: true },
    ]),
    { tzOffsetMin: 0 },
  );
  assert.match(svg, /^<svg class="obs-chart"/);
  assert.match(svg, /role="img" aria-label="Work finished: Pieces of work over time"/);
  assert.match(
    svg,
    /class="obs-axis-title"[^>]*rotate\(-90\)[^>]*>Pieces of work</,
    "the value axis has its name",
  );
  assert.match(svg, />Time \(your clock\)</, "the time axis has its name");
  assert.equal(
    (svg.match(/<polyline/g) ?? []).length,
    1,
    "one run before the gap; a single point after it is a point, not a line",
  );
  assert.equal((svg.match(/<circle/g) ?? []).length, 3);
  assert.match(svg, /class="obs-pt t0 partial"/, "a bucket still filling is hollow");
  assert.match(svg, /obs-unmeasured/);
  assert.match(svg, /<title>Finished, [^<]*: not measured<\/title>/);
  assert.match(svg, /<title>Finished, [^<]*: 2 \(still filling\)<\/title>/);
});

test("the chart escapes every word it's given", () => {
  const svg = lineChart(
    chart([{ t: T0, v: 1 }], {
      title: '<b>"x"</b>',
      yLabel: "a&b",
      series: [{ label: "<i>", points: [{ t: T0, v: 1 }] }],
    }),
  );
  assert.ok(!/<b>|<i>/.test(svg));
  assert.match(svg, /a&amp;b/);
  assert.equal(legend([{ label: "a" }]), "", "one line needs no legend");
  assert.match(legend([{ label: "<a>" }, { label: "b" }]), /&lt;a&gt;/);
});

test("the values table holds the same numbers, each time once", () => {
  const html = valuesTable(
    chart([
      { t: T0 + H, v: 1 },
      { t: T0 + 2 * H, v: null },
    ]),
  );
  assert.match(html, /<summary>Values<\/summary>/);
  assert.equal((html.match(/<tr>/g) ?? []).length, 3);
  assert.match(html, /<td>not measured<\/td>/);
});

// Recorded queue rows for a team "pantry" with two agents: build and review.
const nodes = [
  { canonicalSessionName: "build@pantry", runtime: "claude-code" },
  { canonicalSessionName: "review@pantry", runtime: "claude-code" },
  { canonicalSessionName: "shell@pantry", runtime: "terminal" },
];
const at = (h) => new Date(T0 + h * H).toISOString();
const row = (id, extra) => ({
  qitemId: id,
  sourceSession: "owner@pantry",
  destinationSession: "build@pantry",
  summary: id,
  ...extra,
});
const closedRows = [
  // A task built, handed to review, then finished back with the builder: one piece of work, 3 h from its first row.
  row("task", {
    state: "handed-off",
    closureReason: "handed_off_to",
    closureTarget: "rev",
    tsCreated: at(0.2),
    tsUpdated: at(1.2),
  }),
  row("rev", {
    destinationSession: "review@pantry",
    state: "done",
    closureReason: "handed_off_to",
    closureTarget: "fix",
    tsCreated: at(1.2),
    tsUpdated: at(2.1),
  }),
  row("fix", {
    state: "done",
    closureReason: "no-follow-on",
    handedOffFrom: "rev",
    tsCreated: at(2.1),
    tsUpdated: at(3.2),
  }),
  // A solo task finished in 30 min.
  row("solo", {
    destinationSession: "review@pantry",
    state: "done",
    closureReason: "no-follow-on",
    tsCreated: at(0.5),
    tsUpdated: at(1.0),
  }),
  // Not the team's: OpenRig's own row, and another team's.
  row("wake", {
    sourceSession: "daemon@pantry",
    state: "done",
    closureReason: "no-follow-on",
    tsCreated: at(0.1),
    tsUpdated: at(0.4),
  }),
  row("other", {
    destinationSession: "lead@bakery",
    state: "done",
    closureReason: "no-follow-on",
    tsCreated: at(0.1),
    tsUpdated: at(0.4),
  }),
];
const openRows = [row("next", { state: "in-progress", tsCreated: at(2.5), tsUpdated: at(2.6) })];
const recording = (over = {}) => {
  const calls = [];
  return {
    calls,
    run: async (args) => {
      calls.push(args.join(" "));
      if (args[0] === "ps") return { ok: true, value: nodes };
      // history reads every closed state; outcomes reads done and handed-off.
      if (args.some((a) => a.startsWith("done,handed-off")))
        return over.closed ?? { ok: true, value: closedRows };
      return over.open ?? { ok: true, value: openRows };
    },
  };
};

test("history: work finished per bucket, one per task; handoffs as steps; median time to done; open work at each bucket's end", async () => {
  const rec = recording();
  const h = await history(
    "pantry",
    { since: at(0), until: at(4), buckets: 4 },
    { run: rec.run, now: T0 + 3.5 * H },
  );
  assert.equal(h.ok, true);
  assert.deepEqual(
    h.buckets.map((b) => [b.finished, b.handoffs]),
    [
      [0, 0],
      [1, 1],
      [0, 1],
      [1, 0],
    ],
    "solo finished in hour 1; the built task once, at hour 3; its two handoffs as steps",
  );
  assert.deepEqual(
    h.buckets.map((b) => b.timeToDoneHours),
    [null, 0.5, null, 3],
    "no point where nothing finished; the chained task's time runs from its first row",
  );
  assert.deepEqual(
    h.buckets.map((b) => b.open),
    [1, 1, 2, 1],
    "a row closed exactly at a bucket's end isn't open then",
  );
  assert.deepEqual(
    h.buckets.map((b) => b.partial),
    [false, false, false, true],
    "the bucket ending after now is still filling",
  );
  assert.equal(h.complete, true);
  assert.ok(
    rec.calls.some(
      (c) => c.includes("--updated-since 2026-12-28T00:00:00.000Z") && c.includes("--all-rigs"),
    ),
  );
});

test("history: a canceled or denied row was open until it closed, and is never finished work or a handoff", async () => {
  const stopped = [
    row("dropped", { state: "canceled", tsCreated: at(0.5), tsUpdated: at(3.5) }),
    row("refused", {
      destinationSession: "review@pantry",
      state: "denied",
      closureReason: "handed_off_to",
      closureTarget: "fix",
      tsCreated: at(0.5),
      tsUpdated: at(3.5),
    }),
  ];
  const rec = recording({ closed: { ok: true, value: [...closedRows, ...stopped] } });
  const h = await history(
    "pantry",
    { since: at(0), until: at(4), buckets: 4 },
    { run: rec.run, now: T0 + 3.75 * H },
  );
  assert.deepEqual(
    h.buckets.map((b) => b.open),
    [3, 3, 4, 1],
    "both stopped rows are open from their start until they closed",
  );
  assert.deepEqual(
    h.buckets.map((b) => [b.finished, b.handoffs]),
    [
      [0, 0],
      [1, 1],
      [0, 1],
      [1, 0],
    ],
    "unchanged: a stopped row is neither finished nor passed on",
  );
});

test("history refuses a bad request in words and never runs rig with it", async () => {
  const rec = recording();
  for (const [args, re] of [
    [["pantry;rm", { since: at(0) }], /name a team/],
    [["pantry", { since: "yesterday" }], /since must be/],
    [["pantry", { since: at(0), buckets: 200 }], /buckets is a whole number/],
    [["pantry", { since: at(2), until: at(1) }], /until must be after since/],
  ]) {
    const r = await history(...args, { run: rec.run, now: T0 + 4 * H });
    assert.equal(r.ok, false);
    assert.match(r.detail, re);
  }
  assert.equal(rec.calls.length, 0);
});

test("history: a failed read is a reason, never empty buckets", async () => {
  const rec = recording({ closed: { ok: false, reason: "timeout", detail: "rig took too long" } });
  const h = await history(
    "pantry",
    { since: at(0), until: at(4), buckets: 4 },
    { run: rec.run, now: T0 + 4 * H },
  );
  assert.deepEqual(h, { ok: false, reason: "timeout", detail: "rig took too long" });
});

test("outcomes still names chained work by its task after the chain helper moved (the live view's Finished)", async () => {
  const rec = recording();
  const o = await outcomes("pantry", { since: at(0) }, { run: rec.run });
  assert.deepEqual(
    o.finished.map((x) => x.task ?? x.summary),
    ["task", "solo"],
  );
});

test("the Time view's charts: work, time to done, open; effort as coordinating and doing shares, a period with no calls unmeasured", async () => {
  const rec = recording();
  const h = await history(
    "pantry",
    { since: at(0), until: at(4), buckets: 4 },
    { run: rec.run, now: T0 + 3.5 * H },
  );
  const charts = workCharts(h);
  assert.deepEqual(
    charts.map((c) => c.id),
    ["finished", "time-to-done", "open"],
  );
  assert.deepEqual(
    charts[0].series.map((s) => s.label),
    ["Finished", "Handed on"],
  );
  assert.match(charts[0].how, /still filling/);
  assert.deepEqual(workCharts({ ok: false }), []);
  const cost = (P, C) => ({ cost: { P, C, O: 0, H: 0 } });
  const ov = {
    ok: true,
    observedAt: at(4),
    series: [0, 1, 2].map((i) => ({ from: at(i), until: at(i + 1) })),
    seats: [
      { series: [cost(3, 1), cost(0, 0), cost(1, 1)] },
      { series: [cost(0, 0), cost(0, 0), cost(0, 2)] },
    ],
  };
  const e = effortChart(ov);
  assert.deepEqual(
    e.series[0].points.map((p) => p.v),
    [0.25, null, 0.75],
  );
  assert.deepEqual(
    e.series[1].points.map((p) => p.v),
    [0.75, null, 0.25],
  );
  assert.equal(effortChart({ ok: false }), null);
});

test("the spans: last day and week are fixed; since it started follows the team, never narrower than an hour", () => {
  const now = T0 + 10 * H;
  assert.deepEqual(windowFor("day", now), {
    key: "day",
    since: now - 24 * H,
    until: now,
    buckets: 24,
  });
  assert.equal(windowFor("week", now).buckets, 28);
  assert.deepEqual(windowFor("start", now, now - 10 * 60_000), {
    key: "start",
    since: now - 10 * 60_000,
    until: now - 10 * 60_000 + H,
    buckets: 24,
  });
  assert.equal(windowFor("start", now, null).since, now - 24 * H, "no known start: the last day");
});

test("what isn't charted is said in words, and a failed read says why", () => {
  assert.match(NOT_YET, /doesn't keep a history of those yet/);
  assert.equal(
    unreadableWords(null, "the team's work over time"),
    "Reading the team's work over time…",
  );
  assert.match(
    unreadableWords({ ok: false, reason: "provider-error", detail: "x" }, "where the effort went"),
    /^Where the effort went couldn't be read \(x\)\.$/,
  );
});

test("the live view is untouched: its ids, its page module, and the Time view only adds a link and a section after the tiles", () => {
  const html = fs.readFileSync(path.join(ROOT, "apps/observatory/app/observatory.html"), "utf8");
  for (const id of ["team", "started", "live", "lead", "seats", "outcomes", "overhead", "method"])
    assert.match(html, new RegExp(`id="${id}"`));
  assert.ok(
    html.indexOf('id="time-link"') > html.indexOf('id="overhead"'),
    "Over time sits below the tiles",
  );
  assert.match(
    html,
    /<section class="obs-time" id="time" aria-label="Over time" hidden><\/section>/,
  );
  const page = fs.readFileSync(
    path.join(ROOT, "apps/observatory/vendor/observatory/observatory.mjs"),
    "utf8",
  );
  assert.ok(
    !/time\.mjs|#time|obs-timeview/.test(page),
    "the live page module knows nothing of the Time view",
  );
  const time = fs.readFileSync(
    path.join(ROOT, "apps/observatory/vendor/observatory/time.mjs"),
    "utf8",
  );
  assert.ok(!/\bst\./.test(time), "the Time view keeps its own state");
  assert.match(time, /if \(!document\.hidden && open\(\)\) read\(\)/, "it reads only while open");
});

// ---- The view follows every team change, the future stays blank, the open count's limit is said, and the effort
// chart says what it leaves out.

test("history: a young team's first hour leaves the time after now blank; only the period under way is filling", async () => {
  const now = T0 + 11 * 60_000; // eleven minutes after the team started at T0
  const rows = {
    closed: {
      ok: true,
      value: [
        row("early", {
          state: "done",
          closureReason: "no-follow-on",
          tsCreated: at(0.02),
          tsUpdated: at(0.05),
        }),
      ],
    },
    open: {
      ok: true,
      value: [row("waiting", { state: "pending", tsCreated: at(0.03), tsUpdated: at(0.03) })],
    },
  };
  const h = await history(
    "pantry",
    { since: at(0), until: at(1), buckets: 24 },
    { run: recording(rows).run, now },
  );
  assert.equal(h.ok, true);
  const b = h.buckets;
  assert.equal(b.length, 24);
  // 2.5-minute periods: 0-3 are over; the one holding now (index 4: 10:00 to 12:30) is under way; 5 onward haven't begun.
  assert.deepEqual(
    b.slice(0, 5).map((x) => x.future),
    [false, false, false, false, false],
  );
  assert.ok(
    b.slice(5).every((x) => x.future === true),
    "every period after now is future",
  );
  assert.ok(
    b
      .slice(5)
      .every(
        (x) =>
          x.finished === null &&
          x.handoffs === null &&
          x.open === null &&
          x.timeToDoneHours === null,
      ),
    "and holds no numbers",
  );
  assert.deepEqual(
    b.map((x) => x.partial).filter(Boolean).length,
    1,
    "exactly one period is still filling",
  );
  assert.equal(b[4].partial, true);
  assert.equal(
    b.reduce((n, x) => n + (x.finished ?? 0), 0),
    1,
    "what finished is counted where it finished",
  );
  assert.equal(b[4].open, 1, "open now: the waiting work");
  // Exactly on a boundary: the period that starts at now hasn't begun, and the one that ended at now is complete.
  const edge = await history(
    "pantry",
    { since: at(0), until: at(1), buckets: 24 },
    { run: recording(rows).run, now: T0 + 12.5 * 60_000 },
  );
  assert.equal(edge.buckets[5].future, true);
  assert.equal(edge.buckets[4].future, false);
  assert.equal(edge.buckets[4].partial, false);
  // The charts: future points carry no value and are drawn as nothing; the table has no rows for them.
  const charts = workCharts(h);
  const open = charts.find((c) => c.id === "open");
  assert.ok(open.series[0].points.slice(5).every((p) => p.future === true && p.v === null));
  assert.match(open.how, /Time after now is left blank/);
  assert.match(open.how, /period still under way is drawn hollow/);
  const svg = lineChart(open);
  assert.equal(
    (svg.match(/<circle/g) ?? []).length,
    5,
    "a point for each period begun, none after now",
  );
  assert.doesNotMatch(svg, /obs-unmeasured/, "the future isn't marked 'not measured' either");
  const table = valuesTable(open);
  assert.equal(
    (table.match(/<tr>/g) ?? []).length,
    1 + 5,
    "a row per period begun (plus the head)",
  );
});

test("open work says what a row's present state can't show: work closed and reopened reads as open while it was closed", () => {
  const h = {
    ok: true,
    since: at(0),
    until: at(2),
    buckets: [
      { from: at(0), until: at(1), finished: 0, handoffs: 0, open: 1, timeToDoneHours: null },
      { from: at(1), until: at(2), finished: 0, handoffs: 0, open: 1, timeToDoneHours: null },
    ],
  };
  const open = workCharts(h).find((c) => c.id === "open");
  assert.match(open.how, /as each piece of work's creation and its latest close show it/);
  assert.match(open.how, /closed and later reopened counts as open across the time it was closed/);
  assert.doesNotMatch(
    open.how,
    /not yet closed at the end of each period:/,
    "no longer claims exact past open work",
  );
});

test("the effort chart says what its shares leave out: missing agents and why, unread transcripts, rough readings, costless calls", () => {
  const cost = (P, C, calls = 1) => ({ calls, cost: { P, C, O: 0, H: 0 } });
  const ov = {
    ok: true,
    observedAt: at(3),
    series: [0, 1, 2].map((i) => ({ from: at(i), until: at(i + 1) })),
    seats: [
      { status: "measured", series: [cost(4, 0), cost(0, 0, 0), cost(2, 2)] },
      { status: "unknown", reason: "transcript_unreadable", series: null },
      { status: "unknown", reason: "no_transcript_recorded", series: null },
      { status: "unknown", reason: "runtime_not_measured", series: null },
      {
        status: "measured",
        rough: true,
        transcripts: { unreadable: 2 },
        series: [cost(0, 0, 0), cost(0, 0, 3), cost(1, 1)],
      },
      { status: "no_calls", series: [cost(0, 0, 0), cost(0, 0, 0), cost(0, 0, 0)] },
    ],
  };
  const lines = effortQualifications(ov);
  assert.deepEqual(lines, [
    "These shares are for 3 of 5 agents. Not in them: 1 agent whose transcripts couldn't be read; 1 agent with no transcript saved yet.",
    "2 transcripts couldn't be read, so the calls in them aren't counted.",
    "1 agent on Codex: a rough reading.",
    "In 1 period, model calls were read but carried no cost, so it isn't drawn.",
  ]);
  const e = effortChart(ov);
  assert.deepEqual(e.qualifications, lines, "carried with the chart, drawn beside it");
  assert.match(e.how, /by the agents that could be measured/);
  assert.deepEqual(
    e.series[1].points.map((p) => p.v),
    [1, null, 0.5],
    "the measured subset's shares are kept",
  );
  // Fully measured: nothing to qualify.
  assert.deepEqual(
    effortQualifications({ ok: true, series: ov.series, seats: [ov.seats[0], ov.seats[5]] }),
    [],
  );
  assert.deepEqual(effortQualifications({ ok: false }), []);
  const page = fs.readFileSync(
    path.join(ROOT, "apps/observatory/vendor/observatory/time.mjs"),
    "utf8",
  );
  assert.match(page, /c\.qualifications \?\? \[\]/, "the card draws them");
});

test("a 'since it started' span whose start couldn't be read says it shows the last 24 hours", () => {
  const now = T0 + 10 * H;
  assert.equal(windowFor("start", now, null).startUnknown, true);
  assert.equal("startUnknown" in windowFor("start", now, now - H), false);
  assert.equal("startUnknown" in windowFor("day", now), false);
  assert.match(START_UNKNOWN, /couldn't be read, so this shows the last 24 hours/);
});

// The Time view itself, run from its own source with a stand-in page: a team picker the live view changes without any event (as it
// does when it follows a newly started team or an agent opens one), fetches answered when the test says, and timers it runs by hand.
async function timeView({ team = "alpha", labels = {}, placeholder = false } = {}) {
  const src = fs
    .readFileSync(path.join(ROOT, "apps/observatory/vendor/observatory/time.mjs"), "utf8")
    .replace(/^import \{[\s\S]*?\} from "[^"]+";\n/gm, "");
  // The picker's chosen option, as the live view writes it: a team has its own value attribute; a placeholder ("No teams") has none.
  const els = {
    team: {
      value: team,
      placeholder,
      get selectedOptions() {
        const o = this;
        return [
          {
            value: o.value,
            textContent: labels[o.value] ?? o.value,
            hasAttribute: (n) => n === "value" && !o.placeholder,
          },
        ];
      },
    },
    "time-title": { focus() {} },
    "time-link": {
      focused: 0,
      focus() {
        this.focused++;
      },
    },
  };
  let timeHtml = "",
    bodyHtml = "";
  els.time = {
    dataset: {},
    hidden: true,
    get innerHTML() {
      return timeHtml;
    },
    set innerHTML(v) {
      timeHtml = v;
      bodyHtml = "";
    },
  };
  const body = {
    get innerHTML() {
      return bodyHtml;
    },
    set innerHTML(v) {
      bodyHtml = v;
    },
  };
  const listeners = {},
    docListeners = {},
    timers = new Map();
  let nextTimer = 1;
  const pending = [];
  const env = {
    document: {
      hidden: false,
      body: { classList: { toggle() {} } },
      getElementById: (id) =>
        id === "time-body"
          ? timeHtml.includes('id="time-body"')
            ? body
            : null
          : (els[id] ?? null),
      addEventListener: (t, f) => (docListeners[t] ??= []).push(f),
    },
    location: { hash: "#time", pathname: "/", search: "" },
    history: { replaceState() {} },
    matchMedia: () => ({ matches: false }),
    MutationObserver: class {
      observe() {}
    },
    setInterval: (f, ms) => (timers.set(nextTimer, { f, ms }), nextTimer++),
    clearInterval: (id) => timers.delete(id),
    fetch: (url) =>
      new Promise((resolve) =>
        pending.push({ url: String(url), answer: (body) => resolve({ json: async () => body }) }),
      ),
    addEventListener: (t, f) => (listeners[t] ??= []).push(f),
    lineChart: () => "",
    legend: () => "",
    valuesTable: () => "",
    WINDOWS,
    windowFor,
    workCharts: (h) => (h?.ok ? [{ id: "w", title: `work of ${h.rig}`, series: [] }] : []),
    effortChart: () => null,
    NOT_YET,
    START_UNKNOWN,
    unreadableWords,
  };
  const names = Object.keys(env);
  new Function(...names, src)(...names.map((k) => env[k]));
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  const answer = async (match, body) => {
    const i = pending.findIndex((p) => match.test(p.url));
    assert.ok(
      i >= 0,
      `a request matching ${match} is outstanding: ${pending.map((p) => p.url).join(" | ")}`,
    );
    pending.splice(i, 1)[0].answer(body);
    await settle();
  };
  const tick = async () => {
    for (const t of [...timers.values()]) t.f();
    await settle();
  };
  const answers = (rig) => ({
    ov: { ok: true, window: { since: at(0) }, rig },
    h: { ok: true, rig, since: at(0), until: at(1), buckets: [] },
  });
  return {
    els,
    env,
    pending,
    docListeners,
    answer,
    tick,
    settle,
    answers,
    head: () => timeHtml,
    body: () => bodyHtml,
    hashchange: async () => {
      for (const f of listeners.hashchange ?? []) f();
      await settle();
    },
  };
}

test("the Time view follows a team change the live view makes without an event, and never draws one team's answers under another's name", async () => {
  const v = await timeView({ team: "alpha" });
  await v.settle();
  // alpha's read is out; the live view now follows a newly started team, beta, by setting the picker (no change event).
  v.els.team.value = "beta";
  await v.answer(/overhead\?rig=alpha/, v.answers("alpha").ov);
  // Whatever alpha's read does next, beta's heading never shows alpha's charts.
  if (v.pending.some((p) => /history\?rig=alpha/.test(p.url)))
    await v.answer(/history\?rig=alpha/, v.answers("alpha").h);
  await v.tick();
  assert.doesNotMatch(
    v.body(),
    /work of alpha/,
    "alpha's answer isn't drawn once beta is the team",
  );
  assert.match(v.head(), /Over time · beta/);
  await v.answer(/overhead\?rig=beta/, v.answers("beta").ov);
  await v.answer(/history\?rig=beta/, v.answers("beta").h);
  assert.match(v.body(), /work of beta/);
  // A to B to A: beta's late answer, for a read made before the switch back, is never drawn under alpha.
  v.els.team.value = "gamma";
  await v.tick();
  v.els.team.value = "beta";
  await v.tick();
  v.els.team.value = "alpha";
  await v.tick();
  for (const p of [...v.pending].filter((x) => /rig=(beta|gamma)/.test(x.url)))
    await v.answer(
      new RegExp(p.url.replace(/[?.*+^$()[\]{}|\\]/g, "\\$&")),
      v.answers(/rig=beta/.test(p.url) ? "beta" : "gamma").ov,
    );
  assert.doesNotMatch(v.body(), /work of (beta|gamma)/);
  await v.answer(/overhead\?rig=alpha/, v.answers("alpha").ov);
  await v.answer(/history\?rig=alpha/, v.answers("alpha").h);
  assert.match(v.body(), /work of alpha/);
  assert.match(v.head(), /Over time · alpha/);
});

test("back on the Time view after the team changed while it was hidden, the old team's charts aren't drawn even for a moment", async () => {
  const v = await timeView({ team: "alpha" });
  await v.settle();
  await v.answer(/overhead\?rig=alpha/, v.answers("alpha").ov);
  await v.answer(/history\?rig=alpha/, v.answers("alpha").h);
  assert.match(v.body(), /work of alpha/);
  v.env.location.hash = "";
  await v.hashchange();
  v.els.team.value = "beta"; // an agent opened another team while the live view showed
  v.env.location.hash = "#time";
  await v.hashchange();
  assert.doesNotMatch(v.body(), /work of alpha/);
  assert.match(v.head(), /Over time · beta/);
});

test("the effort notes also say when an agent's transcripts were capped, and when one agent's calls had no cost beside another's", () => {
  const cost = (P, C, calls = 1) => ({ calls, cost: { P, C, O: 0, H: 0 } });
  const series = [0, 1].map((i) => ({ from: at(i), until: at(i + 1) }));
  // Capped: a measured agent whose transcript count OpenRig capped, all its known cost on the work itself.
  const capped = {
    ok: true,
    observedAt: at(2),
    series,
    seats: [
      {
        status: "measured",
        transcripts: { read: 1, unreadable: 0, truncated: true },
        series: [cost(4, 0), cost(2, 0)],
      },
    ],
  };
  assert.deepEqual(effortQualifications(capped), [
    "1 agent: only some of its transcripts were read (OpenRig caps how many it reads), so older calls aren't counted.",
  ]);
  // Mixed: in period 0 one agent's calls cost 4 and another's call has no recorded cost; period 1 is costed throughout.
  const mixed = {
    ok: true,
    observedAt: at(2),
    series,
    seats: [
      { status: "measured", series: [cost(4, 0), cost(1, 1)] },
      { status: "measured", reason: "no_cost_recorded", series: [cost(0, 0, 1), cost(0, 0, 0)] },
    ],
  };
  assert.deepEqual(effortQualifications(mixed), [
    "In 1 period, some agents' calls carried no cost, so those calls aren't in that period's shares.",
  ]);
  assert.deepEqual(
    effortChart(mixed).series[1].points.map((p) => p.v),
    [1, 0.5],
    "the costed calls' shares are still drawn",
  );
});

test("the Time view names the team as the live view's picker does (its name, not its id; no 'stopped' mark)", async () => {
  const v = await timeView({
    team: "pantry-rig",
    labels: { "pantry-rig": "Pantry team (stopped)" },
  });
  await v.settle();
  assert.match(v.head(), /Over time · Pantry team</);
  assert.doesNotMatch(v.head(), /pantry-rig|\(stopped\)/);
});

test("the value axis never shows two grid lines with the same words, for small percentages and short hours alike", () => {
  const labels = (svg) =>
    [...svg.matchAll(/class="obs-tick"[^>]*text-anchor="end">([^<]*)<\/text>/g)].map((m) => m[1]);
  // Two efforts at a tenth of a percent each (costs P 1, C 1, O 998, H 0): the axis runs 0% to 1% in quarter-point steps.
  const pct = lineChart(
    chart(
      [
        { t: T0 + 0.5 * H, v: 0.001 },
        { t: T0 + 1.5 * H, v: 0.001 },
      ],
      { unit: "percent", yLabel: "Share of the effort" },
    ),
    { tzOffsetMin: 0 },
  );
  const p = labels(pct);
  assert.ok(p.length >= 3, `the percent axis has its ticks: ${p.join(", ")}`);
  assert.equal(new Set(p).size, p.length, `each percent tick reads differently: ${p.join(", ")}`);
  assert.ok(p.includes("1%") && p.includes("0%"), `whole points stay whole: ${p.join(", ")}`);
  // A minute's median time to done: the hours axis steps in thousandths of an hour.
  const hrs = lineChart(
    chart(
      [
        { t: T0 + 0.5 * H, v: 1 / 60 },
        { t: T0 + 1.5 * H, v: 1 / 120 },
      ],
      { unit: "hours", yLabel: "Hours" },
    ),
    { tzOffsetMin: 0 },
  );
  const h = labels(hrs);
  assert.equal(new Set(h).size, h.length, `each hours tick reads differently: ${h.join(", ")}`);
  // Steps of a whole point or more read as whole numbers, as before.
  const big = labels(
    lineChart(chart([{ t: T0 + 0.5 * H, v: 0.6 }], { unit: "percent" }), { tzOffsetMin: 0 }),
  );
  assert.ok(
    big.every((s) => /^\d+%$/.test(s)),
    `whole-point steps have no decimals: ${big.join(", ")}`,
  );
});

test("a hidden tab starts no read: not the history after an overhead answer, not a team change's read; showing it again reads", async () => {
  const v = await timeView({ team: "alpha" });
  await v.settle();
  v.env.document.hidden = true;
  await v.answer(/overhead\?rig=alpha/, v.answers("alpha").ov);
  assert.ok(
    !v.pending.some((p) => /history\?/.test(p.url)),
    `no history read while hidden: ${v.pending.map((p) => p.url).join(" | ")}`,
  );
  // The live view follows another team while the tab is hidden: the heading follows, no read starts.
  v.els.team.value = "beta";
  await v.tick();
  assert.ok(
    !v.pending.some((p) => /rig=beta/.test(p.url)),
    `no read for beta while hidden: ${v.pending.map((p) => p.url).join(" | ")}`,
  );
  assert.match(v.head(), /Over time · beta/);
  // Shown again: the existing visibilitychange handler reads beta.
  v.env.document.hidden = false;
  for (const f of v.docListeners?.visibilitychange ?? []) f();
  await v.settle();
  if (!v.pending.some((p) => /overhead\?rig=beta/.test(p.url))) await v.tick();
  await v.answer(/overhead\?rig=beta/, v.answers("beta").ov);
  await v.answer(/history\?rig=beta/, v.answers("beta").h);
  assert.match(v.body(), /work of beta/);
});

test("a span longer than the largest step ticks in whole weeks, within the label budget", () => {
  const DAY = 24 * H;
  for (const days of [42, 90, 180, 400]) {
    const tt = timeTicks(T0, T0 + days * DAY, 6, 0);
    assert.ok(tt.ticks.length <= 7, `${days} days: ${tt.ticks.length} ticks`);
    assert.equal(tt.step % (7 * DAY), 0, `${days} days: whole weeks`);
  }
});

test("day ticks stay on the reader's midnight across a daylight-saving change", () => {
  const change = Date.parse("2026-03-08T10:00:00Z"); // 02:00 local, clocks go forward an hour
  const offset = (t) => (t < change ? 480 : 420);
  const from = Date.parse("2026-03-06T08:00:00Z"),
    until = from + 5 * 24 * H;
  const tt = timeTicks(from, until, 6, offset);
  assert.equal(tt.step, 24 * H);
  for (const t of tt.ticks)
    assert.equal(
      (t - offset(t) * 60_000) % (24 * H),
      0,
      `${new Date(t).toISOString()} is local midnight`,
    );
  assert.ok(
    tt.ticks.includes(Date.parse("2026-03-09T07:00:00Z")),
    "the first midnight after the change",
  );
});

test("a placeholder option ('No teams', 'Couldn't read teams') is never taken as a team", async () => {
  const v = await timeView({ team: "No teams", placeholder: true });
  await v.settle();
  assert.doesNotMatch(v.head(), /No teams/);
  assert.ok(
    !v.pending.some((p) => /rig=No/.test(p.url)),
    "no read is made for a placeholder's words",
  );
});

test("Back to live puts the keyboard back on the Over time link", async () => {
  const v = await timeView({ team: "alpha" });
  await v.settle();
  v.env.location.hash = "";
  for (const f of v.docListeners.click ?? [])
    f({ target: { id: "time-back" }, preventDefault() {} });
  assert.equal(v.els["time-link"].focused, 1);
});

test("a handed_off_to close links its successor only from a done or handed-off row", () => {
  const b = { qitemId: "b" };
  const parked = {
    qitemId: "a",
    state: "pending",
    closureReason: "handed_off_to",
    closureTarget: "b",
  };
  assert.equal(originOf([parked, b])(b), b, "a row not closed doesn't start b's chain");
  const done = { ...parked, state: "done" };
  assert.equal(originOf([done, b])(b), done);
});

test("an item that closed between the two reads counts once in open work", async () => {
  const dupClosed = row("dup", {
    state: "done",
    closureReason: "no-follow-on",
    tsCreated: at(0.5),
    tsUpdated: at(2.5),
  });
  const dupOpen = row("dup", { state: "in-progress", tsCreated: at(0.5), tsUpdated: at(0.6) });
  const rec = recording({
    closed: { ok: true, value: [...closedRows, dupClosed] },
    open: { ok: true, value: [...openRows, dupOpen] },
  });
  const h = await history(
    "pantry",
    { since: at(0), until: at(4), buckets: 4 },
    { run: rec.run, now: T0 + 3.5 * H },
  );
  assert.deepEqual(
    h.buckets.map((b) => b.open),
    [2, 2, 2, 1],
    "dup is open at 1 h and 2 h, closed by 3 h, and never twice",
  );
});

test("week ticks fall on Monday's midnight", () => {
  const DAY = 24 * H;
  const tt = timeTicks(T0, T0 + 90 * DAY, 6, 0);
  assert.equal(tt.step % (7 * DAY), 0);
  for (const t of tt.ticks) assert.equal(new Date(t).getUTCDay(), 1, new Date(t).toISOString());
});

test("an item reopened between the two reads keeps its later, open copy", async () => {
  const oldClosed = row("back", {
    state: "done",
    closureReason: "no-follow-on",
    tsCreated: at(0.5),
    tsUpdated: at(1.5),
  });
  const reopened = row("back", { state: "in-progress", tsCreated: at(0.5), tsUpdated: at(2.0) });
  const rec = recording({
    closed: { ok: true, value: [...closedRows, oldClosed] },
    open: { ok: true, value: [...openRows, reopened] },
  });
  const h = await history(
    "pantry",
    { since: at(0), until: at(4), buckets: 4 },
    { run: rec.run, now: T0 + 3.5 * H },
  );
  assert.deepEqual(
    h.buckets.map((b) => b.open),
    [2, 2, 3, 2],
    "open now, so open at every end after it was made",
  );
});

// A zone's offset at an instant, from the platform's own zone rules, so these tests hold in any TZ the suite runs in.
const zoneOffset = (zone) => {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  return (t) => {
    const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    return Math.round(
      (Math.floor(t / 1000) * 1000 -
        Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second)) /
        60_000,
    );
  };
};
const localOf = (t, off) => t - off(t) * 60_000;

test("a week axis that starts before the clocks go back still ticks on Monday's midnight", () => {
  const off = zoneOffset("America/Los_Angeles");
  const from = Date.parse("2026-10-31T07:00:00Z"); // Sat 31 Oct 00:00 local; the clocks go back on Sun 1 Nov
  const tt = timeTicks(from, from + 60 * 24 * H, 6, off);
  assert.ok(tt.step >= 7 * 24 * H);
  for (const t of tt.ticks) {
    assert.equal(
      localOf(t, off) % (24 * H),
      0,
      `${new Date(localOf(t, off)).toISOString()} is local midnight`,
    );
    assert.equal(new Date(localOf(t, off)).getUTCDay(), 1, "on a Monday");
  }
});

test("a day axis across the clocks going back has every midnight, the Monday after included", () => {
  const off = zoneOffset("America/Los_Angeles");
  for (let h = 0; h < 24; h++) {
    const from = Date.parse("2026-10-31T12:00:00Z") + h * H,
      tt = timeTicks(from, from + 5 * 24 * H, 6, off);
    for (const t of tt.ticks)
      assert.equal(
        localOf(t, off) % (24 * H),
        0,
        `from +${h} h: ${new Date(localOf(t, off)).toISOString()}`,
      );
    const monday = Date.parse("2026-11-02T08:00:00Z"); // Mon 2 Nov 00:00 local, after the change
    if (monday >= from && monday <= from + 5 * 24 * H)
      assert.ok(tt.ticks.includes(monday), `from +${h} h: Monday's midnight`);
  }
});

test("a short axis across a half-hour clock change keeps its ticks in order on the half hour", () => {
  const off = zoneOffset("Australia/Lord_Howe");
  for (const start of ["2026-04-04T14:00:00Z", "2026-10-03T14:30:00Z"]) {
    const from = Date.parse(start),
      tt = timeTicks(from, from + 2 * H, 6, off);
    for (let i = 0; i < tt.ticks.length; i++) {
      assert.equal(
        localOf(tt.ticks[i], off) % (30 * 60_000),
        0,
        `${start}: tick ${i} on the half hour`,
      );
      if (i) assert.ok(tt.ticks[i] > tt.ticks[i - 1], `${start}: ticks in order`);
    }
  }
});

test("where the clocks jump over midnight, that day still gets its tick, at its first instant", () => {
  const off = zoneOffset("Africa/Cairo"); // on Fri 24 Apr 2026 the clocks go from 00:00 straight to 01:00
  const from = Date.parse("2026-04-23T21:00:00Z"),
    tt = timeTicks(from, Date.parse("2026-04-28T21:00:00Z"), 6, off);
  assert.equal(tt.step, 24 * H);
  const days = tt.ticks.map((t) => new Date(localOf(t, off)).toISOString().slice(0, 13));
  assert.deepEqual(days, [
    "2026-04-24T01",
    "2026-04-25T00",
    "2026-04-26T00",
    "2026-04-27T00",
    "2026-04-28T00",
    "2026-04-29T00",
  ]);
});
