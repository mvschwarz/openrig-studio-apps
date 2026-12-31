// Observatory's bar charts for views made on request: stacked bars over time with the talk share on each bar and the axis from 0, a
// period still filling drawn whole and marked, marks only where given; and one bar per agent. Invented numbers.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import { barChart, seatsChart } from "../vendor/charts/bars.mjs";

const DAY = 86_400_000,
  T0 = Date.parse("2026-09-07T00:00:00Z");
const week = (i, v, extra = {}) => ({ t: T0 + i * 7 * DAY + 3.5 * DAY, v, ...extra });
const chart = (marks) => ({
  kind: "bars",
  title: "One team, week by week",
  from: T0,
  until: T0 + 4 * 7 * DAY,
  ...(marks ? { marks } : {}),
  series: [
    {
      label: "doing the work",
      cls: "W",
      points: [week(0, 0.47), week(1, 0.43), week(2, null), week(3, 0.5, { partial: true })],
    },
    {
      label: "talking about it",
      cls: "C",
      points: [week(0, 0.53), week(1, 0.57), week(2, null), week(3, 0.5, { partial: true })],
    },
  ],
});

test("week by week: talking at the bottom with its share written on the bar, work on top, the axis from 0, the key top right", () => {
  const svg = barChart(chart());
  assert.match(
    svg,
    /aria-label="One team, week by week: doing the work and talking about it, a bar per period"/,
  );
  const talk = [
    ...svg.matchAll(
      /<rect class="obs-bar t1 k-C( partial)?" x="([\d.]+)" y="([\d.]+)" width="[\d.]+" height="([\d.]+)">/g,
    ),
  ];
  const work = [
    ...svg.matchAll(/<rect class="obs-bar t0 k-W( partial)?" x="([\d.]+)" y="([\d.]+)"/g),
  ];
  assert.equal(talk.length, 3, "three measured weeks; the unmeasured one draws no bar");
  assert.ok(+work[0][3] < +talk[0][3], "work sits above talking");
  assert.deepEqual(
    [...svg.matchAll(/<text class="obs-bar-value"[^>]*>(\d+%)<\/text>/g)].map((m) => m[1]),
    ["53%", "57%", "50%"],
  );
  assert.match(
    svg,
    /<text class="obs-tick" x="[\d.]+" y="[\d.]+" text-anchor="end">half<\/text>/,
    "the axis in words: 0, half, all",
  );
  assert.match(svg, /<text class="obs-legend-words"[^>]*>doing the work<\/text>/);
  assert.match(svg, />\d+ Sep<\/text>/, "the date under its first week");
});

test("a week still filling is drawn whole and marked, never as a drop; a mark appears only where one is given", () => {
  const svg = barChart(chart());
  assert.match(svg, /<line class="obs-half"/, "the half line across the bars");
  assert.match(
    svg,
    /<text class="obs-bar-sofar"[^>]*>so far<\/text>/,
    "the week still filling says so under its number",
  );
  assert.equal((svg.match(/obs-bar-sofar/g) ?? []).length, 1, "only that week");
  const last = [
    ...svg.matchAll(/<rect class="obs-bar t[01] k-[WC] partial"[^>]*height="([\d.]+)"/g),
  ].map((m) => +m[1]);
  assert.equal(last.length, 2);
  const full = 320 - 54 - 30;
  assert.ok(Math.abs(last[0] + last[1] - full) < 0.5, "the two shares fill the bar");
  assert.match(svg, /still filling/);
  assert.doesNotMatch(svg, /obs-mark/, "no mark unless the view names one");
  const marked = barChart(chart([{ at: T0 + 2 * 7 * DAY, words: "A real moment" }]));
  assert.match(marked, /<line class="obs-mark"/);
  assert.match(marked, />A real moment<\/text>/);
});

test("one bar per agent: each agent's split, the last measure's share at the end; names only when they're shown", () => {
  const c = {
    kind: "seats",
    title: "What each of them spent its tokens on",
    series: [
      { label: "doing the work", cls: "W" },
      { label: "talking about it", cls: "C" },
    ],
    rows: [
      { id: "lead", shares: [0.27, 0.73] },
      { id: "hosts", shares: [0.68, 0.32] },
      { id: "quiet", shares: null },
    ],
  };
  const hidden = seatsChart(c);
  assert.deepEqual(
    [...hidden.matchAll(/<text class="obs-bar-value end"[^>]*>(\d+%)<\/text>/g)].map((m) => m[1]),
    ["73%", "32%"],
  );
  assert.match(hidden, /no spend in this span/);
  assert.doesNotMatch(hidden, /lead|hosts/, "no names when they're hidden");
  assert.match(seatsChart(c, { name: (r) => r.id }), />lead<\/text>/);
});

test("half a year week by week: narrow bars take every other label and always the latest, so no two labels touch", () => {
  const n = 26;
  const pts = (f) =>
    Array.from({ length: n }, (_, i) => ({
      t: T0 + i * 7 * DAY + 3.5 * DAY,
      v: f(i),
      ...(i === n - 1 ? { partial: true } : {}),
    }));
  const svg = barChart({
    kind: "bars",
    title: "Week by week",
    from: T0,
    until: T0 + n * 7 * DAY,
    series: [
      { label: "doing the work", cls: "W", points: pts(() => 0.5) },
      { label: "talking about it", cls: "T", points: pts((i) => 0.4 + (i % 5) / 50) },
    ],
  });
  const xs = [...svg.matchAll(/<text class="obs-bar-value(?: wide)?" x="([\d.]+)"/g)].map(
    (m) => +m[1],
  );
  assert.ok(xs.length >= 13 && xs.length < n, `${xs.length} labels`);
  for (let k = 1; k < xs.length; k++)
    assert.ok(xs[k] - xs[k - 1] > 30, "labels never side by side");
  const bars = [
    ...svg.matchAll(/<rect class="obs-bar t1 k-T[^"]*" x="([\d.]+)" y="[\d.]+" width="([\d.]+)"/g),
  ];
  const last = bars.at(-1);
  assert.ok(Math.abs(xs.at(-1) - (+last[1] + +last[2] / 2)) < 0.2, "the latest week is labelled");
});
