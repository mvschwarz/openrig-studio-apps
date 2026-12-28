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
} from "../apps/observatory/vendor/observatory/chart.mjs";
import {
  windowFor,
  workCharts,
  effortChart,
  unreadableWords,
  NOT_YET,
} from "../apps/observatory/vendor/observatory/time-model.mjs";
import { history, outcomes } from "../providers/studio-observatory/observatory-read.mjs";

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
