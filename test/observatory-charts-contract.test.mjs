// The shared charts' contract: every measure has a colour wherever a chart draws it, a stack never counts the same spend twice (in the
// page and in the agent's save script alike), what a chart can't show is said, and a view's input can't name the language's own keys.
// Invented teams and numbers.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MEASURES, checkView, viewChart } from "../vendor/charts/view-model.mjs";
import { lineChart } from "../vendor/charts/chart.mjs";
import { whyNot } from "../apps/observatory/skills/answering-in-observatory/scripts/save-view.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const css = fs
  .readFileSync(path.join(ROOT, "vendor/charts/charts.css"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "");
/** Every declaration the sheet gives this exact selector, across all its rules. */
const rule = (selector) =>
  css
    .split("}")
    .filter((block) =>
      block
        .split("{")[0]
        .split(",")
        .map((s) => s.trim())
        .includes(selector),
    )
    .map((block) => block.split("{")[1])
    .join(";") || null;

test("every measure a view can draw has its colour on bars, lines, points and areas, and every line has a stroke", () => {
  const classes = [
    ...new Set(
      Object.values(MEASURES)
        .map((m) => m.cls)
        .filter(Boolean),
    ),
  ];
  assert.deepEqual(classes.sort(), ["C", "H", "O", "P", "T", "W"]);
  for (const k of classes) {
    assert.match(rule(`.obs-bar.k-${k}`) ?? "", /fill:/, `bar ${k}`);
    assert.match(rule(`.obs-line.k-${k}`) ?? "", /stroke:/, `line ${k}`);
    assert.match(rule(`.obs-pt.k-${k}`) ?? "", /fill:/, `point ${k}`);
    assert.match(rule(`.obs-area.k-${k}`) ?? "", /fill:/, `area ${k}`);
  }
  assert.match(rule(".obs-line") ?? "", /stroke:/, "a line with no class still draws");
  for (const t of ["t0", "t1", "t2", "t3"])
    assert.match(rule(`.obs-line.${t}`) ?? "", /stroke:/, t);
});

test("a stack never counts the same spend twice: refused by the page and by the agent's save script alike", () => {
  const base = { id: "s", title: "Stack", window: "half" };
  const cases = [
    [["share:T", "share:C"], false],
    [["share:T", "share:O"], false],
    [["share:W", "share:P"], false],
    [["share:W", "share:H"], false],
    [["share:W", "share:T"], true],
    [["share:P", "share:C", "share:O", "share:H"], true],
  ];
  for (const kind of ["bars", "seats"])
    for (const [measures, ok] of cases) {
      const v = { ...base, kind, series: measures.map((measure) => ({ measure })) };
      assert.equal(checkView(v).ok, ok, `page: ${kind} ${measures}`);
      assert.equal(whyNot(v) === null, ok, `script: ${kind} ${measures}`);
    }
  // Lines may overlap: they don't add up.
  assert.equal(
    checkView({ ...base, series: [{ measure: "share:T" }, { measure: "share:C" }] }).ok,
    true,
  );
});

test("the language's own keys are never a span, a kind or a measure", () => {
  const base = { id: "k", title: "Keys", window: "day", series: [{ measure: "calls" }] };
  for (const bad of [
    { window: "toString" },
    { kind: "constructor" },
    { series: [{ measure: "constructor" }] },
    { series: [{ measure: "__proto__" }] },
  ]) {
    const r = checkView({ ...base, ...bad });
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.ok(whyNot({ ...base, ...bad }), `script: ${JSON.stringify(bad)}`);
  }
});

test("a line chart draws its marks, and a share line under half still has a scale", () => {
  const DAY = 86_400_000,
    T0 = Date.parse("2026-11-02T00:00:00Z");
  const points = [0.12, 0.18, 0.22, 0.16].map((v, i) => ({ t: T0 + i * 7 * DAY + 3.5 * DAY, v }));
  const svg = lineChart(
    {
      title: "Low",
      yLabel: "y",
      unit: "percent",
      from: T0,
      until: T0 + 28 * DAY,
      marks: [{ at: T0 + 14 * DAY, words: "A real moment" }],
      series: [{ label: "Keeping up", cls: "T", points }],
    },
    { direct: true, tzOffsetMin: 0 },
  );
  assert.match(svg, /<line class="obs-mark"/);
  assert.match(svg, />A real moment<\/text>/);
  assert.doesNotMatch(svg, />half<\/text>/, "no half line when nothing comes near it");
  assert.match(svg, /<text class="obs-tick"[^>]*>\d+%<\/text>/, "its top, said as a share");
});

test("a history read that stopped at its limit says the chart may count short", () => {
  const view = checkView({ title: "Work", window: "day", series: [{ measure: "finished" }] }).view;
  const b = (i) => ({
    from: new Date(Date.UTC(2026, 10, 2, i)).toISOString(),
    until: new Date(Date.UTC(2026, 10, 2, i + 1)).toISOString(),
    finished: 1,
    handoffs: 0,
  });
  assert.equal(viewChart(view, null, { ok: true, buckets: [b(0), b(1)] }).chart.note, undefined);
  assert.match(
    viewChart(view, null, { ok: true, complete: false, buckets: [b(0), b(1)] }).chart.note,
    /may count short/,
  );
});

test("the save script reads its view from stdin, so a person's words need no quoting", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "obs-stdin-"));
  try {
    const script = path.join(
      ROOT,
      "apps/observatory/skills/answering-in-observatory/scripts/save-view.mjs",
    );
    const view = {
      id: "quoted",
      title: "Sam's team, week by week",
      question: "What's it been $(like)?",
      window: "half",
      kind: "bars",
      series: [{ measure: "share:W" }, { measure: "share:T" }],
    };
    execFileSync("node", [script, "-"], {
      input: JSON.stringify(view),
      env: { ...process.env, OPENRIG_HOME: home },
      encoding: "utf8",
    });
    const saved = JSON.parse(
      fs.readFileSync(path.join(home, "observatory/views/quoted.json"), "utf8"),
    );
    assert.equal(saved.question, "What's it been $(like)?", "kept as written");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("bars over a short span still have a readable time axis: hours over a day, days over a week, months over half a year", async () => {
  const { barChart } = await import("../vendor/charts/bars.mjs");
  const ticks = (periodMs, n) => {
    const from = Date.parse("2026-11-02T00:00:00Z");
    const pts = (v) =>
      Array.from({ length: n }, (_, i) => ({ t: from + i * periodMs + periodMs / 2, v }));
    const svg = barChart({
      kind: "bars",
      title: "x",
      from,
      until: from + n * periodMs,
      series: [
        { label: "doing the work", cls: "W", points: pts(0.6) },
        { label: "keeping up", cls: "T", points: pts(0.4) },
      ],
    });
    return [
      ...svg.matchAll(
        /<text class="obs-tick" x="[\d.]+" y="[\d.]+" text-anchor="middle">([^<]+)<\/text>/g,
      ),
    ].map((m) => m[1]);
  };
  const H = 3_600_000;
  const day = ticks(H, 24);
  assert.ok(day.length >= 4 && day.every((w) => /^\d\d:\d\d$/.test(w)), `hours: ${day}`);
  const week = ticks(24 * H, 7);
  assert.ok(
    week.length >= 4 && week.every((w) => /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat)$/.test(w)),
    `days: ${week}`,
  );
  const half = ticks(7 * 24 * H, 26);
  assert.ok(
    half.some((w) => /^(November|December|January|February|March|April)$/.test(w)),
    `months: ${half}`,
  );
});

test("the colour the agent names is the colour drawn: Observatory maps the charts' classes onto its own, and each word matches its hue", async () => {
  const { VIEW_COLOURS } = await import("../vendor/charts/view-model.mjs");
  const obsCss = fs.readFileSync(
    path.join(ROOT, "apps/observatory/vendor/observatory/observatory.css"),
    "utf8",
  );
  const hexOf = (sheet, name) => sheet.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`))?.[1];
  for (const k of ["P", "C", "O", "H"])
    assert.match(
      obsCss,
      new RegExp(`--chart-${k}:\\s*var\\(--obs-${k}\\)`),
      `Observatory draws ${k} in its own colour`,
    );
  // A hue in a word: grey when it's nearly colourless, else by its hue angle.
  const word = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    const max = Math.max(r, g, b),
      min = Math.min(r, g, b);
    if (max - min < 0.12) return "grey";
    const h =
      max === r
        ? ((g - b) / (max - min)) * 60
        : max === g
          ? (2 + (b - r) / (max - min)) * 60
          : (4 + (r - g) / (max - min)) * 60;
    const deg = (h + 360) % 360;
    return deg < 45
      ? "orange"
      : deg < 70
        ? "yellow"
        : deg < 170
          ? "green"
          : deg < 260
            ? "blue"
            : "purple";
  };
  const drawn = {
    P: hexOf(obsCss, "--obs-P"),
    C: hexOf(obsCss, "--obs-C"),
    O: hexOf(obsCss, "--obs-O"),
    H: hexOf(obsCss, "--obs-H"),
    T: hexOf(css, "--chart-talk"),
    W: hexOf(css, "--chart-work"),
  };
  for (const [k, hex] of Object.entries(drawn))
    assert.equal(VIEW_COLOURS[k].replace(/^(light|darker) /, ""), word(hex), `${k} ${hex}`);
});

test("the key and the values table are styled with the charts, for any app that draws them", () => {
  for (const sel of [
    ".obs-legend",
    ".obs-legend i",
    ".obs-scroll",
    ".obs-values table",
    ".obs-legend .t0 i",
    ".obs-legend .t3 i",
  ])
    assert.ok(rule(sel), sel);
});

test("a person's note: the same name typed another way is the same note; a view is measured as it's written, in bytes", async () => {
  const { personSlug } =
    await import("../apps/observatory/skills/answering-in-observatory/scripts/save-pref.mjs");
  assert.equal(personSlug("O'Brien"), personSlug("o'brien"));
  assert.equal(personSlug("José"), personSlug("José"), "composed and decomposed letters");
  const big = {
    id: "big",
    title: "Big",
    window: "day",
    series: [{ measure: "calls" }],
    extra: "é".repeat(9000),
  };
  assert.ok(JSON.stringify(big).length < 16 * 1024, "under 16K characters");
  assert.match(whyNot(big) ?? "", /16 KB/, "but over 16 KB as written");
});

test("two lines a view may draw together never share a colour word", async () => {
  const { VIEW_COLOURS } = await import("../vendor/charts/view-model.mjs");
  const words = Object.values(VIEW_COLOURS);
  // W and H are both grey by design: W is everything but keeping up (H is part of it), so they're never two lines of one stack.
  const together = [
    ["T", "P"],
    ["T", "W"],
    ["C", "P"],
    ["O", "C"],
    ["T", "H"],
    ["P", "O"],
  ];
  for (const [a, b] of together) assert.notEqual(VIEW_COLOURS[a], VIEW_COLOURS[b], `${a} and ${b}`);
  assert.ok(words.length >= 6);
});

test("a value wider than its bar (a full bar over half a year) still reads: drawn in the text colour with a halo, not the bar's own", async () => {
  const { barChart } = await import("../vendor/charts/bars.mjs");
  const from = Date.parse("2026-06-01T00:00:00Z"),
    WEEK = 7 * 86_400_000;
  const pts = (last) =>
    Array.from({ length: 26 }, (_, i) => ({
      t: from + i * WEEK + WEEK / 2,
      v: i === 25 ? last : NaN,
      partial: i === 25,
    }));
  const svg = barChart({
    kind: "bars",
    title: "x",
    from,
    until: from + 26 * WEEK,
    series: [
      { label: "doing the work", cls: "W", points: pts(0) },
      { label: "keeping up", cls: "T", points: pts(1) },
    ],
  });
  assert.match(
    svg,
    /<text class="obs-bar-value wide"[^>]*>100%<\/text>/,
    "the full bar's label is marked wide",
  );
  assert.match(svg, /<text class="obs-bar-sofar wide"/, "and so is its 'so far'");
  for (const sel of [".obs-bar-value.wide", ".obs-bar-sofar.wide"]) {
    assert.match(rule(sel) ?? "", /fill:\s*var\(--chart-text\)/, `${sel} in the text colour`);
    assert.match(rule(sel) ?? "", /paint-order:\s*stroke/, `${sel} with a halo`);
  }
  // A label that fits its bar stays as it was.
  const wide = barChart({
    kind: "bars",
    title: "x",
    from,
    until: from + 4 * WEEK,
    series: [
      {
        label: "a",
        cls: "W",
        points: Array.from({ length: 4 }, (_, i) => ({ t: from + i * WEEK + WEEK / 2, v: 0.4 })),
      },
      {
        label: "b",
        cls: "T",
        points: Array.from({ length: 4 }, (_, i) => ({ t: from + i * WEEK + WEEK / 2, v: 0.6 })),
      },
    ],
  });
  assert.match(wide, /<text class="obs-bar-value" /);
  assert.doesNotMatch(wide, /obs-bar-value wide/);
});
