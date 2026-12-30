// Context Architect's Roads view, without a browser: where a road that doesn't arrive stops, the two pictures' layouts, the drawing
// (a lit road, a broken one with its stop, dots for a whole map), and that the view only reads.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  placeNames,
  mainPlaces,
  mapLayout,
  marked,
  nearestReached,
  roadLayout,
  shortLabel,
  shortName,
  ROAD_WORDS,
} from "../apps/context-architect/vendor/context-architect/roads-model.mjs";
import {
  areaSvg,
  mapSvg,
  routeSvg,
  textWidth,
} from "../apps/context-architect/vendor/context-architect/route-svg.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const V = path.join(ROOT, "apps/context-architect/vendor/context-architect");

test("a road that doesn't arrive stops at the reached file nearest the answer", () => {
  const dots = [
    { file: "~/p/CLAUDE.md", step: 0 },
    { file: "~/p/docs/index.md", step: 1 },
    { file: "~/p/docs/team/notes.md", step: 3 },
    { file: "~/p/other/x.md", step: 1 },
    { file: "~/p/docs/team/messaging.md", step: null },
  ];
  assert.equal(nearestReached(dots, "~/p/docs/team/messaging.md").file, "~/p/docs/team/notes.md");
  assert.equal(nearestReached([{ file: "~/a.md", step: null }], "~/b.md"), null);
  assert.equal(shortName("~/p/docs/team/notes.md"), "team/notes.md");
});

test("one road's picture: the stops lit left to right, and a red stop before an answer no road reaches", () => {
  const stops = [
    { file: "~/p/CLAUDE.md", title: "Start", via: null },
    { file: "~/p/docs/index.md", title: "Docs", via: { line: 4, when: "See `docs/index.md`." } },
  ];
  const lit = roadLayout({ stops });
  assert.deepEqual(
    lit.edges.map((e) => e.state),
    ["lit"],
  );
  assert.equal(lit.nodes.at(-1).on, true);
  const cut = roadLayout({
    stops,
    target: { file: "~/p/docs/team/messaging.md", title: "Messaging" },
  });
  assert.equal(cut.edges.at(-1).state, "broken");
  assert.equal(
    cut.edges.at(-1).to,
    "target",
    "the faint dots run on to the answer; the x sits on them",
  );
  assert.equal(cut.nodes.at(-1).bad, true);
  assert.match(
    cut.nodes[1].why,
    /line 4: See `docs\/index\.md`\./,
    "the path and its line are behind each dot",
  );
  assert.ok(cut.h <= 170, "close up: no tall empty band around the road");
  const svg = routeSvg(cut);
  assert.match(svg, /class="road lit"/);
  assert.match(svg, /class="road broken"[^>]*stroke="var\(--bad/);
  assert.match(svg, /class="stop"/);
  assert.match(svg, /Messaging/);
  assert.ok(!/font-size="(?:[0-9]|1[0-5])"/.test(svg), "no label under 16 px; names at 18");
  assert.doesNotMatch(
    routeSvg(roadLayout({ stops: [stops[0]], target: { file: "~/x.md", title: "<b>x</b>" } })),
    /<b>x<\/b>/,
    "titles are escaped",
  );
});

test("the whole map: each folder a circle sized by its files, its dots inside, the road's files lit", () => {
  const areas = [
    { area: "~/p/docs", reached: 30, dark: 5 },
    { area: "~/p/notes", reached: 0, dark: 400 },
    { area: "~/p/small", reached: 2, dark: 0 },
  ];
  const L = mapLayout(areas, { w: 800 });
  assert.equal(L.circles.length, 3);
  assert.equal(L.circles[0].area, "~/p/docs", "the most-reached folder comes first");
  assert.ok(L.circles.every((c) => c.cx + c.r <= 800 - 40 + 1));
  const dots = [
    { file: "~/p/docs/a.md", area: "~/p/docs", step: 1 },
    { file: "~/p/docs/b.md", area: "~/p/docs", step: null },
  ];
  const svg = mapSvg(L, dots, { lit: new Set(["~/p/docs/a.md"]), start: new Set() });
  assert.equal((svg.match(/class="dot/g) ?? []).length, 2);
  assert.match(svg, /class="dot on"/);
  assert.match(svg, /30 of 35 reached/);
});

test("the Roads view writes only through the road verbs, a person's Accept; it never touches a repair", () => {
  const page = fs.readFileSync(path.join(V, "roads-view.mjs"), "utf8");
  assert.deepEqual(
    [...new Set([...page.matchAll(/postJson\(`\$\{API\}\/([a-z/-]+)`/g)].map((m) => m[1]))].sort(),
    ["road/apply", "road/propose", "road/undo"],
  );
  assert.match(page, /fetch\("\/api\/focus"/);
  assert.doesNotMatch(page, /repair/);
  // The verdicts are short, and "broken" is said only with a sign.
  assert.deepEqual(
    [ROAD_WORDS.knows, ROAD_WORDS.longWay, ROAD_WORDS.signBroken, ROAD_WORDS.none],
    [
      "It already knows.",
      "The sign is broken. The long way works.",
      "The sign is broken.",
      "I couldn't find a road.",
    ],
  );
  assert.doesNotMatch(
    ROAD_WORDS.none + ROAD_WORDS.noneWhy + ROAD_WORDS.unreachedWhy("x"),
    /broken/,
  );
  assert.match(page, /\$\{API\}\/ask\?/);
  // A fix replaces the line it was offered for, through the same propose, Accept and Undo.
  assert.match(page, /replaceLine: c\.fix\.line/);
  // Apply is only reached from the Add button a person presses, after a check (propose) showed what it brings.
  assert.ok(page.indexOf("road/propose") < page.indexOf("road/apply"));
  assert.match(
    page,
    /addEventListener\("click", async \(\) => \{\s*\/\/[^\n]*\n\s*if \(!checked \|\| checked\.for !== input\.value\.trim\(\)\) return;\s*const done = await postJson\(`\$\{API\}\/road\/apply`/,
  );
});

test("the map's main places: what its roads reach most first, about eight, the rest folded; each in its own cell", () => {
  const areas = Array.from({ length: 11 }, (_, i) => ({
    area: `~/p/a${i}`,
    reached: i,
    dark: 20 - i,
  }));
  const { shown, rest } = mainPlaces(areas);
  assert.equal(shown.length, 8);
  assert.equal(rest.length, 3);
  assert.equal(shown[0].area, "~/p/a10", "lead with what it can reach");
  const svg = areaSvg(
    areas[3],
    [
      { file: "~/p/a3/x.md", step: 1 },
      { file: "~/p/a3/y.md", step: null },
    ],
    { lit: new Set(["~/p/a3/x.md"]), biggest: 20 },
  );
  assert.equal((svg.match(/class="dot/g) ?? []).length, 2);
  assert.match(svg, /class="dot on"/);
});

test("the line under the road: the words that matter lit, and labels, not paths", () => {
  assert.deepEqual(
    marked("send a message", [
      [0, 4],
      [7, 14],
    ]),
    [
      { text: "send", on: true },
      { text: " a ", on: false },
      { text: "message", on: true },
    ],
  );
  assert.deepEqual(
    marked("abc", [[5, 9]]),
    [{ text: "abc", on: false }],
    "a mark outside the line is dropped",
  );
  assert.equal(shortLabel("rig context get openrig-user"), "openrig-user");
  assert.equal(shortLabel("~/code/p/seats/x/CLAUDE.md"), "x/CLAUDE.md");
  assert.ok(
    textWidth("abcdef", "sans") < textWidth("abcdef"),
    "an idea's sans label is narrower than a file's mono one",
  );
  const sans = routeSvg({
    w: 300,
    h: 100,
    nodes: [{ id: "a", kind: "piece", label: "an idea", x: 20, y: 40, font: "sans" }],
    edges: [],
  });
  assert.match(sans, /font-family="Helvetica Neue[^"]*">an idea</);
});

test("after a fix the places keep their order, and two places with one name get the folder above", () => {
  const areas = [
    { area: "~/p/a", reached: 1, dark: 5 },
    { area: "~/p/b", reached: 9, dark: 0 },
  ];
  assert.deepEqual(
    mainPlaces(areas).shown.map((a) => a.area),
    ["~/p/b", "~/p/a"],
  );
  const later = [{ ...areas[0], reached: 20 }, areas[1]];
  assert.deepEqual(
    mainPlaces(later, 8, ["~/p/b", "~/p/a"]).shown.map((a) => a.area),
    ["~/p/b", "~/p/a"],
    "the first read's order holds",
  );
  const names = placeNames([
    "~/x/rigs/acme/seats/builder",
    "~/x/work/acme-app/seats/builder",
    "~/x/notes",
  ]);
  assert.deepEqual(
    ["~/x/rigs/acme/seats/builder", "~/x/work/acme-app/seats/builder", "~/x/notes"].map((a) =>
      names.get(a),
    ),
    ["acme/seats/builder", "acme-app/seats/builder", "x/notes"],
  );
});

test("the long way beside its broken sign: both roads in plain ink, only the answer lit", () => {
  const stops = [
    { file: "~/p/CLAUDE.md", title: "Start", via: null },
    { file: "~/p/guide.md", title: "Guide", via: { line: 3, when: "x" } },
  ];
  const plain = roadLayout({ stops }, { plain: true });
  assert.deepEqual(
    plain.edges.map((e) => e.state),
    ["plain"],
  );
  assert.match(routeSvg(plain), /class="road plain"/);
  assert.equal(plain.nodes.at(-1).on, true, "the answer is still lit");
});
