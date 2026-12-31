// Views made on request: an agent turns a question into a view (data, never code), Observatory checks it against the vocabulary it can
// measure, and draws it from the team's own record. A measure it can't take is refused by name; an agent it doesn't know is said, never
// drawn as zero. Invented teams and agents.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import {
  VIEW_SCHEMA,
  VIEW_WINDOWS,
  MEASURES,
  checkView,
  viewWindow,
  viewChart,
  chartSummary,
} from "../vendor/charts/view-model.mjs";

const H = 3_600_000;
const T0 = Date.parse("2026-11-02T00:00:00Z");
const bucket = (i) => ({
  from: new Date(T0 + i * H).toISOString(),
  until: new Date(T0 + (i + 1) * H).toISOString(),
});
// Two agents over four hours; the last hour hasn't begun when the team was read.
const seat = (logicalId, costs) => ({
  logicalId,
  sessionName: `${logicalId}@cafe`,
  status: "measured",
  series: costs.map((c) =>
    c
      ? { calls: c.calls, cost: { P: c.P ?? 0, C: c.C ?? 0, O: c.O ?? 0, H: c.H ?? 0 } }
      : { calls: 0, cost: { P: 0, C: 0, O: 0, H: 0 } },
  ),
});
const OV = {
  ok: true,
  observedAt: new Date(T0 + 3 * H).toISOString(),
  series: [0, 1, 2, 3].map(bucket),
  seats: [
    seat("barista", [{ calls: 10, P: 6, C: 4 }, { calls: 8, P: 2, C: 6 }, null, null]),
    seat("cashier", [{ calls: 5, P: 9, C: 1 }, { calls: 2, P: 2, C: 0 }, null, null]),
  ],
};
const HIST = {
  ok: true,
  since: OV.series[0].from,
  until: OV.series[3].until,
  buckets: [
    { ...bucket(0), finished: 2, handoffs: 1 },
    { ...bucket(1), finished: 0, handoffs: 3 },
    { ...bucket(2), finished: 1, handoffs: 0, partial: true },
    { ...bucket(3), future: true },
  ],
};

test("a view is checked against what Observatory can measure: title, span, one to four lines, one kind of number", () => {
  const ok = checkView({
    title: "Talking vs working",
    question: "How much of the team's effort is talk?",
    window: "day",
    series: [{ measure: "share:C" }, { measure: "share:P" }],
    by: "Wren",
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.view, {
    schema: VIEW_SCHEMA,
    title: "Talking vs working",
    question: "How much of the team's effort is talk?",
    window: "day",
    kind: "line",
    series: [
      { measure: "share:C", seat: null, label: "Talking to each other" },
      { measure: "share:P", seat: null, label: "Working" },
    ],
    by: "Wren",
  });
  for (const [bad, why] of [
    [{ window: "day", series: [{ measure: "calls" }] }, /needs a title/],
    [
      { title: "x", window: "year", series: [{ measure: "calls" }] },
      /span is one of: hour, day, week, month, half, start/,
    ],
    [{ title: "x", window: "day", series: [] }, /one to four lines/],
    [
      { title: "x", window: "day", series: [{ measure: "mood" }] },
      /can't measure "mood". It can draw: share:P/,
    ],
    [
      { title: "x", window: "day", series: [{ measure: "share:C" }, { measure: "calls" }] },
      /one kind of number/,
    ],
    [
      { title: "x", window: "day", series: [{ measure: "finished", seat: "barista" }] },
      /whole team, not one agent/,
    ],
    [
      { title: "x", window: "day", series: [{ measure: "calls", seat: "../etc" }] },
      /named by its id/,
    ],
  ]) {
    const r = checkView(bad);
    assert.equal(r.ok, false);
    assert.match(r.why, why);
  }
  assert.deepEqual(Object.keys(VIEW_WINDOWS), ["hour", "day", "week", "month", "half", "start"]);
  assert.equal(MEASURES["share:C"].words, "Talking to each other", "plain words");
});

test("a share view: each period's share of the measured agents' spend, for the team or one agent; a period with no calls isn't measured; one not begun is blank", () => {
  const team = viewChart(
    checkView({ title: "Talk", window: "day", series: [{ measure: "share:C" }] }).view,
    OV,
  ).chart;
  assert.equal(team.unit, "percent");
  assert.equal(team.yLabel, "Share of model spend");
  // Hour 0: C = 4 + 1 of 10 + 10 = 25%; hour 1: 6 of 10 = 60%; hour 2: no calls (not measured); hour 3: not begun.
  assert.deepEqual(
    team.series[0].points.map((p) => (p.future ? "future" : p.v === null ? null : +p.v.toFixed(2))),
    [0.25, 0.6, null, "future"],
  );
  const one = viewChart(
    checkView({
      title: "Barista",
      window: "day",
      series: [{ measure: "share:C", seat: "barista", label: "Barista talking" }],
    }).view,
    OV,
  ).chart;
  assert.equal(one.series[0].label, "Barista talking");
  assert.deepEqual(
    one.series[0].points.slice(0, 2).map((p) => +p.v.toFixed(2)),
    [0.4, 0.75],
  );
});

test("counts: model calls for an agent, and work finished and handed on for the team, from the history read", () => {
  const calls = viewChart(
    checkView({ title: "Calls", window: "day", series: [{ measure: "calls", seat: "cashier" }] })
      .view,
    OV,
  ).chart;
  assert.deepEqual(
    calls.series[0].points.slice(0, 3).map((p) => p.v),
    [5, 2, 0],
  );
  const work = viewChart(
    checkView({
      title: "Work",
      window: "day",
      series: [{ measure: "finished" }, { measure: "handoffs" }],
    }).view,
    null,
    HIST,
  ).chart;
  assert.deepEqual(
    work.series.map((s) => s.points.map((p) => (p.future ? "future" : p.v))),
    [
      [2, 0, 1, "future"],
      [1, 3, 0, "future"],
    ],
  );
  assert.equal(work.series[0].points[2].partial, true, "the period still filling is marked");
});

test("what a view can't draw is said: an agent not in the reading, or a read that failed", () => {
  const v = (s) => checkView({ title: "x", window: "day", series: [s] }).view;
  assert.deepEqual(viewChart(v({ measure: "calls", seat: "baker" }), OV), {
    why: 'No agent called "baker" in this team\'s reading.',
  });
  assert.deepEqual(viewChart(v({ measure: "share:C" }), { ok: false }), {
    why: "The team's effort over time couldn't be read.",
  });
  assert.deepEqual(viewChart(v({ measure: "finished" }), OV, null), {
    why: "The team's work over time couldn't be read.",
  });
});

test("a view's span: the last hour, day, week or month from now; since the team started when its start is known", () => {
  const now = T0 + 10 * H;
  assert.deepEqual(viewWindow({ window: "hour" }, now), {
    since: now - H,
    until: now,
    buckets: 60,
  });
  assert.deepEqual(viewWindow({ window: "month" }, now), {
    since: now - 30 * 24 * H,
    until: now,
    buckets: 30,
  });
  assert.deepEqual(viewWindow({ window: "start" }, now, T0), {
    since: T0,
    until: now,
    buckets: 24,
  });
  assert.equal(viewWindow({ window: "start" }, now, null).startUnknown, true);
});

test("a view's chart: each line named at its end (no key to look up), coloured by what it measures; a chart made just now has a bright edge", async () => {
  const { lineChart } = await import("../vendor/charts/chart.mjs");
  const c = viewChart(
    checkView({
      title: "Talk vs work",
      window: "day",
      series: [{ measure: "share:C" }, { measure: "share:P" }],
    }).view,
    OV,
  ).chart;
  assert.deepEqual(
    c.series.map((s) => s.cls),
    ["C", "P"],
  );
  const svg = lineChart(c, { direct: true, fresh: true });
  assert.match(svg, /<svg class="obs-chart direct fresh"/);
  assert.match(
    svg,
    /aria-label="Talk vs work: Share of model spend over time; lines: Talking to each other, Working"/,
  );
  assert.match(svg, /<polyline class="obs-line t0 k-C"/);
  // Both names at their lines' ends, never on top of each other.
  const labels = [
    ...svg.matchAll(
      /<text class="obs-direct t(\d) k-([PC])" x="[\d.]+" y="([\d.]+)">([^<]+)<\/text>/g,
    ),
  ].map((m) => ({ cls: m[2], y: +m[3], text: m[4] }));
  assert.deepEqual(
    labels.map((l) => l.text).sort(),
    ["Talking to each other 60%", "Working 40%"],
    "each name with its line's last value",
  );
  assert.match(svg, /<polygon class="obs-area t0 k-C"/, "a soft fill under the first line");
  assert.ok(Math.abs(labels[0].y - labels[1].y) >= 15, "nudged apart");
  // Without the option, the existing charts draw as before.
  assert.doesNotMatch(lineChart(c), /obs-direct|fresh/);
});

test("a view over a week ticks once a day, named by weekday (Mon to Sun), as the person reads a week", async () => {
  const { lineChart, timeTicks, tickWords } = await import("../vendor/charts/chart.mjs");
  const D = 24 * H,
    from = T0,
    until = T0 + 7 * D;
  const tt = timeTicks(from, until, 8, 0);
  assert.equal(tt.step, D);
  assert.equal(
    tickWords(T0 + 12 * H, D, { weekday: true }).length,
    3,
    "a weekday's short name alone",
  );
  assert.equal(
    tickWords(T0 + 12 * H, D),
    new Date(T0 + 12 * H).toDateString().slice(0, 3) + " " + new Date(T0 + 12 * H).getDate(),
    "the existing charts keep the date",
  );
  const pts = Array.from({ length: 7 }, (_, i) => ({ t: T0 + i * D + 12 * H, v: 0.5 }));
  const svg = lineChart(
    {
      title: "Week",
      yLabel: "Share of model spend",
      unit: "percent",
      from,
      until,
      series: [{ label: "Working", cls: "P", points: pts }],
    },
    { direct: true, tzOffsetMin: 0 },
  );
  const ticks = [
    ...svg.matchAll(
      /<text class="obs-tick" x="[\d.]+" y="[\d.]+" text-anchor="middle">([^<]+)<\/text>/g,
    ),
  ].map((m) => m[1]);
  assert.ok(ticks.length >= 7, `a tick a day: ${ticks.join(", ")}`);
});

test("doing the work and talking make the whole; a view draws as lines, stacked bars, or one bar per agent, with marks", () => {
  const v = checkView({
    title: "One team, week by week",
    window: "half",
    kind: "bars",
    series: [{ measure: "share:W" }, { measure: "share:T", label: "talking about it" }],
    marks: [{ at: "2026-11-02T00:00:00Z", words: "I stepped in" }],
  });
  assert.equal(v.ok, true);
  assert.deepEqual(v.view.marks, [{ at: "2026-11-02T00:00:00.000Z", words: "I stepped in" }]);
  const c = viewChart(v.view, OV).chart;
  assert.equal(c.kind, "bars");
  assert.deepEqual(c.marks, [{ at: Date.parse("2026-11-02T00:00:00Z"), words: "I stepped in" }]);
  // Hour 0: work = 6 + 9 of 20 = 75%, talk 25%: the two make the whole.
  assert.equal(+(c.series[0].points[0].v + c.series[1].points[0].v).toFixed(6), 1);
  assert.equal(+c.series[0].points[0].v.toFixed(2), 0.75);
  const seats = viewChart(
    checkView({
      title: "What each of them spent its tokens on",
      window: "day",
      kind: "seats",
      series: [{ measure: "share:W" }, { measure: "share:T" }],
    }).view,
    OV,
  ).chart;
  assert.deepEqual(
    seats.rows.map((r) => [r.id, r.shares.map((x) => +x.toFixed(2))]),
    [
      ["barista", [0.44, 0.56]],
      ["cashier", [0.92, 0.08]],
    ],
  );
  for (const [bad, why] of [
    [
      { title: "x", window: "day", kind: "pie", series: [{ measure: "share:C" }] },
      /draws as one of: line, bars, seats/,
    ],
    [
      { title: "x", window: "day", kind: "bars", series: [{ measure: "calls" }] },
      /counts draw as lines/,
    ],
    [
      {
        title: "x",
        window: "day",
        kind: "seats",
        series: [{ measure: "share:C", seat: "barista" }],
      },
      /name no agent/,
    ],
    [
      {
        title: "x",
        window: "day",
        series: [{ measure: "share:C" }],
        marks: [{ at: "soon", words: "x" }],
      },
      /mark needs a time/,
    ],
  ]) {
    const r = checkView(bad);
    assert.equal(r.ok, false);
    assert.match(r.why, why);
  }
});

// What a person and the agent beside the page meet on a fresh Studio.
test("a view with nothing measured in its whole span says so in words; it never draws an empty axis or a flat 0%", () => {
  const none = {
    ...OV,
    seats: OV.seats.map((s) => ({
      ...s,
      series: s.series.map(() => ({ calls: 0, cost: { P: 0, C: 0, O: 0, H: 0 } })),
    })),
  };
  const talk = checkView({
    title: "Talking about the work",
    window: "day",
    series: [{ measure: "share:T" }],
  }).view;
  assert.match(viewChart(talk, none).why, /^Nothing measured in this span yet/);
  const bars = checkView({
    title: "Week by week",
    window: "half",
    kind: "bars",
    series: [{ measure: "share:W" }, { measure: "share:T" }],
  }).view;
  assert.match(viewChart(bars, none).why, /^Nothing measured in this span yet/);
  const per = checkView({
    title: "Each of them",
    window: "week",
    kind: "seats",
    series: [{ measure: "share:W" }, { measure: "share:T" }],
  }).view;
  assert.match(viewChart(per, none).why, /^Nothing measured in this span yet/);
  // Counts are real zeros: a span with no calls draws 0 calls.
  const calls = checkView({ title: "Calls", window: "day", series: [{ measure: "calls" }] }).view;
  assert.ok(viewChart(calls, none).chart);
  // Some of it measured: drawn, the rest left as not measured.
  assert.ok(viewChart(talk, OV).chart);
});

test("a view may name the team it's about, and keeps it; a name that isn't a team's is refused", () => {
  const v = checkView({
    team: "website",
    title: "The website team, week by week",
    window: "half",
    series: [{ measure: "share:T" }],
  });
  assert.equal(v.ok, true);
  assert.equal(v.view.team, "website");
  assert.equal(
    checkView({ title: "Any team", window: "day", series: [{ measure: "share:T" }] }).view.team,
    undefined,
  );
  assert.equal(
    checkView({ team: "no such/team", title: "x", window: "day", series: [{ measure: "share:T" }] })
      .ok,
    false,
  );
});

test("what the open chart shows, for the agent to read back: each line's first and latest measured value, low, high, how many periods", () => {
  const talk = checkView({
    title: "Talking to each other",
    window: "day",
    series: [{ measure: "share:C", label: "Talking" }],
  }).view;
  const s = chartSummary(viewChart(talk, OV).chart);
  assert.equal(s.unit, "percent");
  assert.deepEqual(
    s.lines.map(({ label, measured, of, low, high }) => ({ label, measured, of, low, high })),
    [{ label: "Talking", measured: 2, of: 3, low: 0.25, high: 0.6 }],
  );
  assert.equal(s.lines[0].first.v, 0.25);
  assert.equal(s.lines[0].latest.v, 0.6);
  assert.deepEqual(chartSummary(null, "Nothing measured in this span yet."), {
    why: "Nothing measured in this span yet.",
  });
  assert.equal(chartSummary(null), null);
});

test("a view's one line, as it's redrawn: values where it turns, the half line, its name at the lower left, the part week dotted", async () => {
  const { lineChart } = await import("../vendor/charts/chart.mjs");
  const DAY = 24 * H,
    W0 = Date.parse("2026-09-07T00:00:00Z");
  const shape = [0.4, 0.45, 0.5, 0.55, 0.6, 0.55, 0.5, 0.45, 0.5, 0.55, 0.6];
  const points = shape.map((v, i) => ({
    t: W0 + i * 7 * DAY + 3.5 * DAY,
    v,
    ...(i === shape.length - 1 ? { partial: true } : {}),
  }));
  const svg = lineChart(
    {
      title: "One team, week by week",
      yLabel: "Share of model spend",
      unit: "percent",
      from: W0,
      until: W0 + shape.length * 7 * DAY,
      series: [{ label: "Keeping up with each other", cls: "T", points }],
    },
    { direct: true, tzOffsetMin: 0 },
  );
  const turns = [...svg.matchAll(/<text class="obs-direct turn t0 k-T"[^>]*>([^<]+)<\/text>/g)].map(
    (m) => m[1],
  );
  assert.deepEqual(
    turns,
    ["40%", "60%"],
    "first (also the lowest), and highest (also the highest after the lowest)",
  );
  assert.match(svg, /<text class="obs-direct turn part t0 k-T"[^>]*>60%<\/text>/);
  assert.match(svg, /<text class="obs-direct partwords t0 k-T"[^>]*>part week<\/text>/);
  assert.match(
    svg,
    /<line class="obs-line part t0 k-T"/,
    "a dotted step to the week still filling",
  );
  assert.match(svg, /<line class="obs-half-line"/);
  assert.match(svg, />half<\/text>/);
  assert.doesNotMatch(
    svg,
    /class="obs-tick"[^>]*>\d+%<\/text>/,
    "no other value ticks on the axis",
  );
  assert.match(
    svg,
    /<text class="obs-direct start t0 k-T"[^>]*>Keeping up with each other<\/text>/,
  );
});

test("the chart summary names each line's colour as the view draws it, so the agent never guesses which is which", () => {
  const v = checkView({
    title: "Week by week",
    window: "half",
    kind: "bars",
    series: [{ measure: "share:W" }, { measure: "share:T" }],
  }).view;
  const s = chartSummary(viewChart(v, OV).chart);
  assert.deepEqual(
    s.lines.map((l) => l.colour),
    ["grey", "blue"],
  );
});

test("a view's one line names four distinct turns: first, highest, lowest, and the highest after the lowest", async () => {
  const { lineChart } = await import("../vendor/charts/chart.mjs");
  const DAY = 24 * H,
    W0 = Date.parse("2026-09-07T00:00:00Z");
  // A made-up zig-zag.
  const points = [0.5, 0.7, 0.3, 0.6, 0.4].map((v, i) => ({ t: W0 + i * 7 * DAY + 3.5 * DAY, v }));
  const svg = lineChart(
    {
      title: "Zig",
      yLabel: "y",
      unit: "percent",
      from: W0,
      until: W0 + 5 * 7 * DAY,
      series: [{ label: "Z", cls: "T", points }],
    },
    { direct: true, tzOffsetMin: 0 },
  );
  const turns = [...svg.matchAll(/<text class="obs-direct turn t0 k-T"[^>]*>([^<]+)<\/text>/g)].map(
    (m) => m[1],
  );
  assert.deepEqual(turns, ["50%", "70%", "30%", "60%"]);
});
