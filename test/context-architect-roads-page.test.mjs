// Context Architect's Roads view, without a browser: where a road that doesn't arrive stops, the two pictures' layouts, the drawing
// (a lit road, a broken one with its stop, dots for a whole map), and that the view only reads.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import {
  placeNames,
  mainPlaces,
  mapLayout,
  labelWidth,
  marked,
  oldName,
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

test("late Add failures and zero-write answers belong only to the submitting review", async (t) => {
  const page = fs.readFileSync(path.join(V, "roads-view.mjs"), "utf8");
  const start = page.indexOf("async function writeRoads");
  const body = page.slice(start, page.indexOf("\n/**\n * The agent beside the app", start));
  for (const answer of [
    { ok: false, detail: "The save failed." },
    { ok: true, written: [], refused: [{ id: "p1", detail: "Changed since." }] },
  ]) {
    for (const change of ["current", "switch agent", "Not now", "another review"]) {
      await t.test(`${answer.ok ? "zero writes" : "failure"}: ${change}`, async () => {
        let finish;
        const reply = new Promise((resolve) => (finish = resolve));
        const add = { disabled: false, isConnected: true };
        const said = { textContent: "Original review", isConnected: true };
        let current = { "road-many": {}, "many-add": add, "many-said": said };
        const context = vm.createContext({
          $: (id) => current[id] ?? null,
          st: { agent: "builder@acme", summary: null },
          many: { by: "agent", from: null, roads: [{ id: "p1", file: "README.md" }] },
          reviewGen: 1,
          API: "/api/context-architect",
          postJson: () => reply,
          W: ROAD_WORDS,
          shortName,
          say: (r) => r.detail,
        });
        vm.runInContext(`${body}\nglobalThis.submit = writeRoads;`, context);
        const pending = context.submit(["p1"]);
        assert.equal(add.disabled, true);
        if (change !== "current") {
          add.isConnected = said.isConnected = false;
          if (change === "Not now") current = {};
          else {
            context.reviewGen++;
            if (change === "switch agent") context.st.agent = "reviewer@acme";
            current = {
              "many-add": { disabled: true, isConnected: true },
              "many-said": { textContent: "New review", isConnected: true },
            };
          }
        }
        finish(answer);
        await assert.doesNotReject(pending, "a dismissed review has no status element to update");
        if (change === "current") {
          assert.equal(add.disabled, answer.ok);
          assert.match(said.textContent, answer.ok ? /Nothing was written/ : /The save failed/);
        } else {
          assert.equal(add.disabled, true, "a late answer never changes the detached Add");
          assert.equal(said.textContent, "Original review");
          if (change !== "Not now") {
            assert.equal(current["many-add"].disabled, true, "the newer Add stays in flight");
            assert.equal(current["many-said"].textContent, "New review");
          }
        }
      });
    }
  }
});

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
    [
      "architect/list/done",
      "architect/look",
      "architect/start",
      "road/apply",
      "road/apply-many",
      "road/gain",
      "road/propose",
      "road/propose-many",
      "road/undo",
      "road/undo-many",
    ],
  );
  // The architect's card starts it and asks it to look (the person's clicks), and says when the person is done with its list. It
  // never sends a list itself (only the architect does) and never writes: its list opens in the same review, written only by Add.
  assert.doesNotMatch(page, /\$\{API\}\/architect\/roads/);
  const card = page.slice(
    page.indexOf("function drawArchitect"),
    page.indexOf("async function architectListDone"),
  );
  assert.doesNotMatch(card, /apply|undo/);
  // The review is of one agent's saved list, and finishing it names that list, so a newer one sent meanwhile stays.
  assert.match(card, /architect\/list\?session=\$\{encodeURIComponent\(agent\)\}/);
  assert.match(
    card,
    /proposeRoads\(g\.list\.roads, "architect", \[\], \{\s*session: g\.list\.session,\s*id: g\.list\.id,?\s*\}\)/,
  );
  // An Add finishes the list it was pressed for, even if another review opened while it was written, and its result never replaces
  // that review; a list read late doesn't open over another agent or another review.
  assert.match(
    page,
    /const review = \{\s*by: many\.by,\s*from: many\.from,\s*roads: many\.roads,\s*gen: reviewGen,\s*add,\s*said,?\s*\};\s*const a = await postJson\(`\$\{API\}\/road\/apply-many`/,
  );
  assert.match(page, /if \(review\.by === "architect"\) architectListDone\(review\.from\);/);
  assert.match(page, /const road = review\.roads\.find/);
  assert.match(
    page,
    /if \(reviewGen === review\.gen\) el\.innerHTML = result;\s*else el\.insertAdjacentHTML\("afterbegin", result\);/,
  );
  assert.doesNotMatch(page, /architectListDone\(many\.from\)/);
  assert.match(
    card,
    /const agent = st\.agent,\s*gen = reviewGen;[\s\S]*if \(st\.agent !== agent \|\| reviewGen !== gen\) return;/,
  );
  assert.match(page, /a\.listsUnread \? `<p class="muted">\$\{esc\(W\.archListsUnread\)\}<\/p>`/);
  // An architect route's refusal says its why (red before: only a road verb's detail was read, so the page said nothing useful).
  assert.match(page, /r\?\.detail \|\| r\?\.why \|\| "That couldn't be read\."/);
  // A list that couldn't be read, or is done already, is said below the card, outside what the card redraws, and the card reads again.
  assert.match(
    card,
    /\$\("road-architect-said"\)\.textContent = g\.ok \? W\.archListGone : say\(g\);\s*readArchitect\(\);/,
  );
  assert.match(
    fs.readFileSync(path.join(V, "..", "..", "app", "context-architect.html"), "utf8"),
    /<section id="road-architect"[^>]*><\/section>\s*<p id="road-architect-said"/,
  );
  // An Add that wrote nothing keeps the list, saved and on screen, and says why: it's finished only by an Add that wrote, or Not now
  // (red before: a zero-write Add finished the saved list and replaced the review).
  const add = page.slice(
    page.indexOf("async function writeRoads"),
    page.indexOf("const refused = a.refused.map"),
  );
  assert.ok(
    add.indexOf("if (!a.written.length)") > 0 &&
      add.indexOf("if (!a.written.length)") < add.indexOf("architectListDone(review.from)"),
  );
  assert.match(add, /if \(!a\.written\.length\) \{[\s\S]*W\.manyNoneWritten[\s\S]*return;\s*\}/);
  assert.equal(
    ROAD_WORDS.manyNoneWritten,
    "Nothing was written. Check the roads again to propose them against the files as they are now.",
  );
  assert.match(page, /Object\.assign\(many, \{ roads: m\.roads, by, from \}\)/);
  assert.match(
    page,
    /postJson\(`\$\{API\}\/architect\/list\/done`, \{ session: from\.session, id: from\.id \}\)/,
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
  // Many roads: written only by writeRoads, and writeRoads only from the Add button; the agent's ops (applyRoads) only list them.
  assert.equal([...page.matchAll(/road\/apply-many/g)].length, 1);
  assert.ok(/async function writeRoads[^]*?road\/apply-many/.test(page));
  assert.deepEqual(
    [...page.matchAll(/writeRoads\(/g)].map(
      (m) =>
        page.slice(m.index - 40, m.index).includes("function") ||
        page.slice(m.index - 60, m.index).includes('add.addEventListener("click"'),
    ),
    [true, true],
  );
  const ops = page.slice(page.indexOf("export async function applyRoads"));
  assert.doesNotMatch(
    ops.slice(0, ops.indexOf("\nexport function start")),
    /writeRoads|apply-many|undo-many/,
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

// A broken road runs on as it was up to a big ringed x, "The road stops here", then faint red dots to the file it
// couldn't reach, a grey dot named as it is ("it was messaging.md" for a moved one); the agent walks it once, or stands still.
test("a broken road: as it was up to a ringed x and its words, red dots after, a grey file with its old name", () => {
  const stops = [
    { file: "~/p/CLAUDE.md", title: null, via: null },
    { file: "~/p/docs/index.md", title: "Docs", via: { line: 4, when: "See `docs/index.md`." } },
  ];
  const map = roadLayout({
    stops,
    target: { file: "~/p/docs/messages.md", title: null, was: "messaging.md" },
  });
  const broken = map.edges.at(-1);
  assert.deepEqual(
    [broken.state, broken.lead, broken.stopAt.label],
    ["broken", "lit", ROAD_WORDS.stop],
  );
  assert.equal(ROAD_WORDS.stop, "The road stops here");
  assert.equal(map.nodes.at(-1).sub, "it was messaging.md");
  const svg = routeSvg(map);
  // Up to the stop: the lit road, then red dots, and nothing red is a solid line before it.
  assert.match(svg, /class="road lit lead"[^>]*stroke="var\(--accent/);
  assert.match(svg, /class="road broken"[^>]*stroke-dasharray/);
  assert.match(
    svg,
    /<g class="stop"><circle [^>]*r="21"[^>]*stroke="var\(--bad[^"]*"[^>]*stroke-width="3"\/>/,
    "a big ringed x",
  );
  assert.match(svg, /font-weight="600"[^>]*>The road stops here<\/text>/);
  // The file it couldn't reach is grey, its name in ink: the red is the road's.
  assert.match(svg, /<circle cx="\d+" cy="\d+" r="7" fill="#8d9088"\/>/);
  assert.match(svg, />it was messaging\.md</);
  // Beside the long way (plain), the road up to the stop is ink, not the accent.
  assert.match(
    routeSvg(roadLayout({ stops, target: { file: "~/p/x.md", title: null } }, { plain: true })),
    /class="road plain lead"/,
  );
});

test("a file that only changed folder says the folder, a phone's last leg has room, the agent's head stays inside", () => {
  // The name alone when it changed; with its folder when only the folder did ("it was handoff-checklist.md" said nothing).
  assert.equal(oldName("docs/messaging.md", "~/p/docs/messages.md"), "messaging.md");
  assert.equal(
    oldName("old/handoff-checklist.md", "~/p/handoff-checklist.md"),
    "old/handoff-checklist.md",
  );
  assert.equal(
    oldName("handoff-checklist.md", "~/p/docs/handoff-checklist.md"),
    "handoff-checklist.md",
  );
  assert.equal(oldName("", "~/p/x.md"), "");
  assert.equal(
    oldName("old/handoff-checklist.md#steps", "~/p/handoff-checklist.md"),
    "old/handoff-checklist.md",
  );
  const stops = [
    { file: "~/p/CLAUDE.md", title: null, via: null },
    { file: "~/p/docs/index.md", title: "Acme", via: { line: 4, when: "x" } },
  ];
  const target = { file: "~/p/m.md", title: null };
  // Wide, the old name under the file fits inside the drawing: the last dot stands in far enough for it.
  const wide = roadLayout({ stops, target: { ...target, was: "old/handoff-checklist.md" } });
  const end = wide.nodes.at(-1);
  assert.equal(end.sub, "it was old/handoff-checklist.md");
  assert.ok(end.x + labelWidth(end.sub) / 2 <= wide.w, "the whole old name shows");
  // On a phone the leg to the file it couldn't reach is 48 px longer than the others, so the ring sits clear of both dots.
  const phone = roadLayout({ stops, target }, { w: 390 });
  const ys = phone.nodes.map((n) => n.y);
  assert.equal(ys[2] - ys[1], ys[1] - ys[0] + 48);
  assert.ok(phone.h >= ys[2] + 40, "the drawing grows with it");
  // The agent stands 45 px above its dot: with a walk, every dot has that room above it, wide and on a phone.
  for (const w of [1280, 390]) {
    const m = roadLayout(
      { stops: [...stops, { ...stops[1], file: "~/p/z.md" }], target },
      { w, walk: "go" },
    );
    assert.ok(Math.min(...m.nodes.map((n) => n.y)) - 45 >= 2, `room above at ${w}`);
  }
});

test("just after a fix the agent starts where the road stopped and walks on to the file; after a new road, from the start", () => {
  const stops = [
    { file: "~/p/CLAUDE.md", title: null, via: null },
    { file: "~/p/docs/index.md", title: "Docs", via: { line: 4, when: "x" } },
    { file: "~/p/docs/handoff.md", title: "Handoff", via: { line: 2, when: "y" } },
  ];
  const pathOf = (svg) => /animateMotion[^>]* path="([^"]+)"/.exec(svg)?.[1] ?? "";
  for (const w of [1280, 390]) {
    const map = roadLayout({ stops }, { w, walk: "go", walkFrom: "~/p/docs/index.md" });
    assert.equal(map.walkFrom, "s1");
    const [, a, b] = map.nodes;
    const d = pathOf(routeSvg(map));
    // One leg, from half way between the sign's file and the file it was after, to that file.
    assert.match(
      d,
      new RegExp(`^M${Math.round((a.x + b.x) / 2)},${Math.round((a.y + b.y) / 2)}\\b`),
      `starts at the stop (${w})`,
    );
    assert.equal((d.match(/M/g) ?? []).length, 1);
    // The broken road stopped at the same place.
    const broken = roadLayout(
      { stops: stops.slice(0, 2), target: { file: "~/p/docs/handoff.md", title: null } },
      { w, walk: "go" },
    );
    const stop = broken.edges.at(-1).stopAt;
    if (w === 1280)
      assert.deepEqual(
        [stop.x, stop.y],
        [Math.round((a.x + b.x) / 2), Math.round((a.y + b.y) / 2)],
      );
  }
  // Given where the x stood in the broken picture, it starts exactly there.
  const exact = pathOf(
    routeSvg(
      roadLayout({ stops }, { walk: "go", walkFrom: { file: "~/p/docs/index.md", x: 777, y: 91 } }),
    ),
  );
  assert.match(exact, /^M777,91\b/);
  // No walkFrom, or one that isn't on the road: the whole road from its first dot.
  const whole = pathOf(routeSvg(roadLayout({ stops }, { walk: "go" })));
  const all = pathOf(routeSvg(roadLayout({ stops }, { walk: "go", walkFrom: "~/p/elsewhere.md" })));
  assert.equal(all, whole);
  assert.ok(
    whole.length >
      pathOf(routeSvg(roadLayout({ stops }, { walk: "go", walkFrom: "~/p/docs/index.md" }))).length,
  );
});

test("the agent walks the road once: to where it stops, or to the answer; it stands still for less motion, and isn't drawn unless asked", () => {
  const stops = [
    { file: "~/p/CLAUDE.md", title: null, via: null },
    { file: "~/p/docs/index.md", title: "Docs", via: { line: 4, when: "x" } },
    { file: "~/p/docs/team.md", title: "Team", via: { line: 2, when: "y" } },
  ];
  const go = routeSvg(
    roadLayout({ stops, target: { file: "~/p/m.md", title: null } }, { walk: "go" }),
  );
  const walk =
    /<g class="walker" aria-hidden="true">[^]*?<animateMotion dur="[\d.]+s" fill="freeze" calcMode="paced" path="([^"]+)"\/><\/g>/.exec(
      go,
    );
  assert.ok(walk, "it walks once and stays where it ends");
  assert.equal((walk[1].match(/M/g) ?? []).length, 1, "one path: the legs joined, in order");
  assert.ok(go.lastIndexOf("walker") > go.lastIndexOf('class="node'), "drawn over the dots");
  // To the answer, on a road that arrives (after a fix).
  assert.match(routeSvg(roadLayout({ stops }, { walk: "go" })), /animateMotion/);
  // Less motion: standing at the end, no animation.
  const still = routeSvg(roadLayout({ stops }, { walk: "still" }));
  assert.match(
    still,
    /<g class="walker" aria-hidden="true" transform="translate\([\d.-]+,[\d.-]+\)">/,
  );
  assert.doesNotMatch(still, /animateMotion/);
  assert.doesNotMatch(routeSvg(roadLayout({ stops })), /walker/, "no walk asked for: no agent");
  assert.doesNotMatch(
    routeSvg(roadLayout({ stops: [stops[0]] }, { walk: "go" })),
    /walker/,
    "one dot: nowhere to walk",
  );
});

test("Build me the roads: each box is named by where it goes and its line; an Undo that left a changed file says so", () => {
  const page = fs.readFileSync(path.join(V, "roads-view.mjs"), "utf8");
  assert.match(page, /aria-label="\$\{esc\(W\.manyBox\(where, r\.text\)\)\}"/);
  assert.equal(
    ROAD_WORDS.manyBox("proj/README.md, at the end", "- Runbooks: read `runbooks/README.md`."),
    "proj/README.md, at the end: - Runbooks: read `runbooks/README.md`.",
  );
  assert.match(
    page,
    /!u\.refused\.length \? W\.manyUndone : changedOnly \? W\.manyUndonePart\(u\.restored\.length, u\.refused\.length, keptRoads\(u\.refused\)\) : W\.manyUndoneNot\(u\.restored\.length, u\.refused\.length\)/,
  );
  assert.equal(
    ROAD_WORDS.manyUndonePart(2, 1),
    "2 files are back as they were. 1 file changed since, so its road stays: take it out there by hand.",
  );
  assert.equal(
    ROAD_WORDS.manyUndonePart(1, 2),
    "1 file is back as it was. 2 files changed since, so the roads in them stay: take them out there by hand.",
  );
  // One changed file that held two roads: both stay, said as roads.
  assert.equal(
    ROAD_WORDS.manyUndonePart(1, 1, 2),
    "1 file is back as it was. 1 file changed since, so the roads in it stay: take them out there by hand.",
  );
  // The first headline counts only the ticked roads, and weighs them when some start unticked.
  assert.match(
    page,
    /const startTicked = m\.roads\.filter\(\s*\(r, i\) => r\.ok && ticks\[i\] !== false && r\.tick !== false,?\s*\)\.length;/,
  );
  assert.match(
    page,
    /const allTicked = startTicked === m\.roads\.filter\(\(r\) => r\.ok\)\.length;[\s\S]*if \(!allTicked\) weigh\(\);/,
  );
  // A fix found by a file's name alone starts unticked: the person judges it.
  assert.match(
    page,
    /r\.ok \? \(ticks\[i\] === false \|\| r\.tick === false \? "" : " checked"\) : " disabled"/,
  );
  // An agent's list never replaces one the person is reviewing: it's kept, said on the open list and to the agent, and shown once
  // the person closes theirs (Not now) or from a button after Add or Undo.
  assert.match(
    page,
    /if \(\$\("road-many"\)\?\.querySelector\("\.ca-many"\) \|\| held\) \{\s*held = op;[^}]*W\.manyHeld;\s*focus\(\);\s*return;/,
  );
  // Every report to the agent says its list is kept while it is, and showing it clears that.
  assert.match(page, /\.\.\.\(held \? \{ roadsHeld: W\.manyHeldAgent \} : \{\}\)/);
  // Moving to another agent drops a list kept for the one left (its Show button goes with the panel).
  assert.match(
    page,
    /if \(session !== st\.agent\) \{[^}]*\$\("road-many"\)\.innerHTML = "";[^}]*held = null;\s*reviewGen\+\+;\s*\}/,
  );
  assert.match(page, /\$\("many-next"\)\?\.remove\(\);\s*focus\(\);/);
  assert.match(
    page,
    /\$\("many-not"\)\.addEventListener\("click", \(\) => \{\s*setReview\(""\);\s*if \(by === "architect"\) architectListDone\(from\);\s*showHeld\(\);/,
  );
  assert.equal([...page.matchAll(/\$\{heldButton\(\)\}/g)].length, 2, "after Add and after Undo");
  assert.equal(
    [...page.matchAll(/\$\("many-next"\)\?\.addEventListener\("click", showHeld\)/g)].length,
    2,
  );
  assert.match(
    page,
    /function showHeld\(\) \{\s*const op = held;\s*held = null;\s*if \(!op\) return;\s*\$\("many-next"\)\?\.remove\(\);/,
  );
  // What the person just added stays above the agent's list, and its Undo changes only that part, never the list under review.
  assert.match(page, /\$\("road-many"\)\.prepend\(\.\.\.done\);/);
  // Each Add's result keeps its own Undo: an earlier one stays above a new one, and each button is found inside its own block.
  assert.match(
    page,
    /const earlier = \[\.\.\.el\.querySelectorAll\("\.many-done"\)\];[^]*el\.prepend\(\.\.\.earlier\);/,
  );
  assert.match(page, /done\.querySelector\("\.many-undo"\)\?\.addEventListener/);
  assert.doesNotMatch(page, /id="many-undo"|id="many-done"/);
  // The Studio keeps only surface, selection, view and note: everything for the agent rides inside view.
  const fb = page.slice(
    page.indexOf("function focus("),
    page.indexOf("}).catch", page.indexOf("function focus(")),
  );
  assert.match(
    fb,
    /surface: "context-architect",\s*selection: [^\n]*\n\s*view: \{\s*open: "roads",\s*agent: st\.agent,\s*question:/,
  );
  assert.match(fb, /\.\.\.extra,\s*\},\s*by: "context-architect",\s*\}\)/);
  assert.match(page, /done\.innerHTML = `<p>\$\{esc\(!u\.refused\.length/);
  assert.doesNotMatch(
    page.slice(page.indexOf("async function writeRoads")),
    /\bel\.innerHTML = `<p>\$\{esc\(u\./,
  );
  assert.match(ROAD_WORDS.manyHeld, /Not now/);
  assert.match(ROAD_WORDS.manyHeldAgent, /no need to send it again/);
  assert.match(
    page,
    /proposeRoads\(\s*g\.roads\.map\(asProposed\),\s*"app",\s*g\.roads\.map\(\(r\) => r\.tick !== false\),?\s*\)/,
  );
});

test("the review list: earlier results stay, late answers are dropped, a failed Add can be pressed again, words fit", () => {
  const page = fs.readFileSync(path.join(V, "roads-view.mjs"), "utf8");
  // Replacing a list keeps earlier Adds' results and their Undo: every redraw of the review goes through setReview, which puts them back.
  assert.match(
    page,
    /function setReview\(html\) \{[^}]*const done = \[\.\.\.el\.querySelectorAll\("\.many-done"\)\];\s*el\.innerHTML = html;\s*el\.prepend\(\.\.\.done\);/,
  );
  const build = page.slice(
    page.indexOf("async function buildRoads"),
    page.indexOf("async function proposeRoads"),
  );
  const propose = page.slice(
    page.indexOf("async function proposeRoads"),
    page.indexOf("async function writeRoads"),
  );
  for (const f of [build, propose]) {
    assert.doesNotMatch(f, /el\.innerHTML =|el\.textContent =/, "no redraw clears the results");
    // A late answer for an earlier review, or another agent, is dropped before anything is drawn.
    assert.match(f, /const gen = \+\+reviewGen,\s*agent = st\.agent;/);
    assert.match(f, /if \(gen !== reviewGen \|\| st\.agent !== agent\) return STALE;/);
  }
  assert.match(page, /held = null;\s*reviewGen\+\+;/, "a new agent drops answers for the last one");
  // The gain line claims a gain only for the ticked roads, once known, for this review.
  assert.match(
    propose,
    /allTicked \? W\.manyLine\(startTicked, m\.gained\) : W\.manyLineCount\(startTicked\)/,
  );
  assert.match(propose, /if \(mine === asked && gen === reviewGen && line\.isConnected && g\.ok\)/);
  // A failed Add leaves the list as it was, and Add can be pressed again.
  assert.match(
    page,
    /if \(!a\.ok\) \{\s*if \(review\.gen === reviewGen && review\.add\.isConnected && review\.said\.isConnected\) \{\s*review\.add\.disabled = false;/,
  );
  // Where a road goes: null is the end, 0 the top.
  assert.equal(ROAD_WORDS.manyEnd("SPEC.md", null), "SPEC.md, at the end");
  assert.equal(ROAD_WORDS.manyEnd("SPEC.md", 0), "SPEC.md, at the top");
  assert.equal(ROAD_WORDS.manyEnd("SPEC.md", 4), "SPEC.md, after line 4");
  assert.match(ROAD_WORDS.manyUndoneNot(1, 1), /couldn't be put back/);
  assert.doesNotMatch(ROAD_WORDS.manyUndoneNot(1, 1), /changed/);
});
