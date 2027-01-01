// Ideas' view: the board's columns (groups, then Not sorted, then New today next to the agent), the count that tells the truth, what a
// card says it goes with (the other idea by name; only drawn links), and the map (one lit link, ideas in the normal font, no line through
// a word). Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import {
  columnsOf,
  countLine,
  goesWith,
  saidWords,
  isToday,
  drawn,
  litLink,
  mapOf,
  mapSvg,
  shown,
} from "../vendor/ideas/view.mjs";

const NOW = new Date(2026, 11, 30, 10, 30).getTime();
const at = (y, m, d, h = 12, min = 0) => new Date(y, m, d, h, min).toISOString();
const board = () => ({
  drawAt: 0.7,
  views: ["board"],
  groups: [
    { id: "g-cook", title: "Cookbook" },
    { id: "g-garden", title: "Garden club" },
  ],
  ideas: [
    {
      id: "a",
      title: "Loaves you keep, and loaves you freeze",
      saidAt: at(2026, 11, 27),
      group: "g-cook",
      state: "kept",
    },
    {
      id: "b",
      title: "Seed swaps instead of sales",
      saidAt: at(2026, 11, 27),
      group: "g-garden",
      state: "kept",
    },
    { id: "soft", title: "Sell bread by weight", saidAt: at(2026, 2, 3), state: "kept" },
    {
      id: "back",
      title: "Weigh each loaf at the counter",
      saidAt: at(2026, 11, 30, 10, 12),
      state: "kept",
    },
    {
      id: "stream",
      title: "The menu should change with the season",
      saidAt: at(2026, 11, 30, 10, 12),
      state: "tentative",
    },
    {
      id: "gone",
      title: "A merged one",
      saidAt: at(2026, 11, 30, 10, 12),
      state: "merged",
      into: "back",
    },
  ],
  connections: [
    {
      id: "l1",
      from: "back",
      to: "soft",
      kind: "builds-on",
      why: "Today says why March's works.",
      sure: 0.9,
      state: "proposed",
      at: at(2026, 11, 30, 10, 13),
    },
    {
      id: "l2",
      from: "stream",
      to: "b",
      why: "weak",
      sure: 0.4,
      state: "proposed",
      at: at(2026, 11, 30, 10, 13),
    },
    {
      id: "l3",
      from: "a",
      to: "b",
      why: "no",
      sure: 1,
      state: "dismissed",
      at: at(2026, 11, 30, 10, 13),
    },
  ],
});

test("columns: each group, then Not sorted for older loose ideas, then New today next to the agent; merged ideas hidden", () => {
  const cols = columnsOf(board(), NOW);
  assert.deepEqual(
    cols.map((c) => c.title),
    ["Cookbook", "Garden club", "Not sorted", "New today"],
  );
  assert.deepEqual(
    cols.at(-1).ideas.map((i) => i.id),
    ["back", "stream"],
  );
  assert.equal(cols.at(-1).today, true);
  assert.deepEqual(
    cols[2].ideas.map((i) => i.id),
    ["soft"],
  );
  assert.ok(!shown(board()).some((i) => i.id === "gone"));
  const none = { ...board(), ideas: board().ideas.filter((i) => i.id !== "soft") };
  assert.deepEqual(
    columnsOf(none, NOW).map((c) => c.title),
    ["Cookbook", "Garden club", "New today"],
    "no Not sorted when empty",
  );
});

test("the count says what the board shows", () => {
  assert.equal(countLine(board(), NOW), "5 ideas · 2 from today");
  assert.equal(countLine({ ideas: [] }, NOW), "No ideas yet");
  assert.equal(
    countLine({ ideas: [{ id: "x", title: "x", saidAt: at(2026, 0, 1) }] }, NOW),
    "1 idea",
  );
});

test("when it was said: today with the time, else the day; another year says the year", () => {
  assert.equal(saidWords(at(2026, 11, 30, 10, 12), NOW), "Today, 10:12");
  assert.equal(saidWords(at(2026, 2, 3), NOW), "3 Mar");
  assert.equal(saidWords(at(2025, 9, 3), NOW), "3 Oct 2025");
});

test("only drawn links show: kept, or proposed and sure enough; never dismissed", () => {
  assert.deepEqual(
    drawn(board()).map((c) => c.id),
    ["l1"],
  );
});

test("a card names the idea it goes with, says today's when it's today's, and offers Keep and Dismiss while it's open", () => {
  assert.deepEqual(goesWith(board(), "back", NOW), {
    link: "l1",
    idea: "soft",
    words: "Goes with “Sell bread by weight”",
    why: "Today says why March's works.",
    open: true,
    more: 0,
  });
  assert.equal(
    goesWith(board(), "soft", NOW).words,
    "Goes with today's “Weigh each loaf at the counter”",
  );
  assert.equal(goesWith(board(), "stream", NOW), null, "a weak link says nothing");
  const kept = board();
  kept.connections[0].state = "kept";
  assert.equal(goesWith(kept, "back", NOW).open, false);
});

test("the map: groups as circles, one lit link, ideas in the normal font with their day under them, labels clear of lines", () => {
  const b = board();
  assert.equal(litLink(b, null), "l1");
  assert.equal(litLink(b, "a"), "l1", "an idea with no drawn link: the board's strongest is lit");
  const m = mapOf(b, { now: NOW, selected: "back" });
  assert.deepEqual(
    m.groups.map((g) => g.title),
    ["Cookbook", "Garden club"],
  );
  assert.equal(m.edges.length, 1);
  assert.equal(m.edges[0].state, "lit");
  const x = (id) => m.nodes.find((n) => n.id === id).x;
  assert.ok(
    x(m.edges[0].from) <= x(m.edges[0].to),
    "a line starts at the idea further left, so it never loops back",
  );
  const back = m.nodes.find((n) => n.id === "back");
  assert.deepEqual([back.font, back.sub, back.on], ["sans", "today", true]);
  assert.equal(m.nodes.find((n) => n.id === "soft").sub, "3 Mar");
  for (const n of m.nodes)
    assert.ok(n.x >= 0 && n.y >= 0 && n.x < m.w && n.y < m.h, `${n.id} is on the map`);
  const svg = mapSvg(b, { now: NOW });
  assert.match(svg, /^<svg /);
  assert.match(svg, /class="road lit"/);
  assert.equal((svg.match(/class="road lit"/g) ?? []).length, 1, "one lit road at a time");
});

test("many ideas: the map wraps its groups into rows and puts loose ideas in columns, so it grows down, not sideways", () => {
  const b = { drawAt: 0.7, groups: [], ideas: [], connections: [] };
  for (let g = 0; g < 6; g++) {
    b.groups.push({ id: `g${g}`, title: `Group ${g}` });
    for (let k = 0; k < 4; k++)
      b.ideas.push({
        id: `i${g}-${k}`,
        title: `An idea with a fairly ordinary title ${g}${k}`,
        saidAt: at(2026, 11, 20),
        group: `g${g}`,
      });
  }
  for (let k = 0; k < 25; k++)
    b.ideas.push({ id: `loose-${k}`, title: `A loose idea ${k}`, saidAt: at(2026, 11, 21) });
  const m = mapOf(b, { now: NOW });
  assert.ok(m.w <= 1600, `the map is ${m.w} wide`);
  assert.ok(new Set(m.groups.map((g) => g.cy)).size > 1, "groups take more than one row");
  for (const n of m.nodes) assert.ok(n.x + 10 < m.w && n.y < m.h, `${n.id} is on the map`);
});

test("a big group keeps the overview: two columns in its circle, short labels, and the map fits the width it's given", () => {
  const b = {
    drawAt: 0.7,
    groups: [{ id: "g", title: "Bakery website and online orders" }],
    ideas: [],
    connections: [],
  };
  for (let k = 0; k < 8; k++)
    b.ideas.push({
      id: `i${k}`,
      title: `A rather long idea title that keeps going and going ${k}`,
      saidAt: at(2026, 11, 20),
      group: "g",
    });
  const m = mapOf(b, { now: NOW, width: 1061 });
  const c = m.groups[0];
  assert.ok(2 * c.r <= 660, `the circle is ${2 * c.r} tall`);
  assert.equal(new Set(m.nodes.map((n) => n.x)).size, 2, "two columns");
  assert.ok(
    m.nodes.every((n) => n.label.length <= 36),
    "labels are cut short on the map",
  );
  assert.match(m.nodes[0].why, /keeps going and going 0/, "the whole title is on hover");
  assert.ok(m.w <= 1061, `the map is ${m.w} wide in a 1061 box`);
});

test("the map at scale: with many ideas only those that matter now are named (picked, linked, today's), the rest quiet dots in their circle", () => {
  const b = { drawAt: 0.7, groups: [{ id: "g1", title: "Apps" }], ideas: [], connections: [] };
  for (let k = 0; k < 30; k++)
    b.ideas.push({
      id: `old${k}`,
      title: `An older idea number ${k}`,
      saidAt: at(2026, 10, 1),
      group: "g1",
    });
  b.ideas.push({
    id: "two",
    title: "A recipe box two cooks share",
    short: "Two cooks",
    saidAt: at(2026, 2, 11),
    group: "g1",
  });
  b.ideas.push({
    id: "today",
    title: "A scale on the counter",
    saidAt: at(2026, 11, 30, 9, 0),
    group: "g1",
  });
  b.connections.push({
    id: "l",
    from: "today",
    to: "two",
    why: "Today's says how March's works.",
    sure: 0.9,
    state: "proposed",
  });
  const m = mapOf(b, { now: NOW, selected: "old3" });
  assert.deepEqual(m.nodes.map((n) => n.id).sort(), ["old3", "today", "two"]);
  assert.equal(m.nodes.find((n) => n.id === "two").label, "Two cooks", "the keeper's short words");
  assert.equal(m.dots.length, 29);
  const c = m.groups[0];
  for (const d of m.dots)
    assert.ok(Math.hypot(d.x - c.cx, d.y - c.cy) <= c.r, `${d.id} sits inside its group`);
  const svg = mapSvg(b, { now: NOW, selected: "old3" });
  assert.equal((svg.match(/class="quiet"/g) ?? []).length, 29);
  assert.match(svg, /<\/g><\/svg>$/);
});

test("every named and quiet map idea has a keyboard-reachable selection link, including after a quiet one is picked", () => {
  const b = { ideas: [], groups: [], connections: [] };
  for (let k = 0; k < 20; k++)
    b.ideas.push({ id: `idea-${k}`, title: `Seed packet ${k}`, saidAt: at(2026, 1, 1) });
  for (const selected of [null, "idea-3"]) {
    const svg = mapSvg(b, { now: NOW, selected });
    const links = [...svg.matchAll(/<a href="#idea:([^"]+)"/g)].map((m) => m[1]);
    assert.equal(links.length, 20);
    assert.ok(links.includes("idea-3"));
  }
});

test("two linked ideas in one column: a straight road top to bottom, never a loop back through their words", () => {
  const b = {
    drawAt: 0.7,
    groups: [{ id: "g", title: "Bread range" }],
    connections: [{ id: "l", from: "b", to: "a", why: "w", sure: 0.9, state: "proposed" }],
    ideas: [
      { id: "a", title: "People keep asking for rye", saidAt: at(2026, 11, 30, 9), group: "g" },
      { id: "b", title: "A rye loaf every Friday", saidAt: at(2026, 11, 30, 9), group: "g" },
    ],
  };
  const m = mapOf(b, { now: NOW });
  assert.equal(m.edges.length, 1);
  assert.equal(m.edges[0].vertical, true);
  const y = (id) => m.nodes.find((n) => n.id === id).y;
  assert.ok(y(m.edges[0].from) < y(m.edges[0].to), "from the upper one down");
});

test("New today shows only with ideas in it (or on an empty board); a group's circle is wide enough for its name", () => {
  const b = {
    groups: [{ id: "g", title: "Podcast" }],
    connections: [],
    ideas: [{ id: "a", title: "A", saidAt: at(2026, 11, 30, 9), group: "g" }],
  };
  assert.deepEqual(
    columnsOf(b, NOW).map((c) => c.title),
    ["Podcast"],
  );
  assert.deepEqual(
    columnsOf({ ideas: [] }, NOW).map((c) => c.title),
    ["New today"],
  );
  for (let k = 0; k < 20; k++)
    b.ideas.push({ id: `o${k}`, title: `Old ${k}`, saidAt: at(2026, 2, 1), group: "g" });
  b.ideas[0].saidAt = at(2026, 2, 1);
  const c = mapOf(b, { now: NOW }).groups[0];
  assert.ok(
    2 * Math.sqrt(c.r * c.r - (c.r - 50) ** 2) >= "Podcast".length * 16,
    `r ${c.r} holds the name`,
  );
  assert.equal(c.title, "Podcast");
  const long = mapOf(
    {
      groups: [{ id: "g", title: "Bakery website and online orders, and the market stall" }],
      connections: [],
      ideas: [{ id: "a", title: "A", group: "g", saidAt: at(2026, 2, 1) }],
    },
    { now: NOW },
  ).groups[0];
  assert.ok(long.r <= 260 && long.title.endsWith("…"), `${long.r} ${long.title}`);
});

test("a date-only old note keeps its calendar day west and east of UTC without inventing a time", () => {
  const previous = process.env.TZ;
  try {
    for (const timezone of ["America/Los_Angeles", "Pacific/Auckland"]) {
      process.env.TZ = timezone;
      const now = new Date(2026, 2, 11, 14, 30).getTime();
      assert.equal(saidWords("2026-03-10", now), "10 Mar", timezone);
      assert.equal(isToday("2026-03-11", now), true, timezone);
      assert.equal(saidWords("2026-03-11", now), "Today", "a day-only note has no clock time");
      const cols = columnsOf(
        {
          ideas: [
            { id: "old", saidAt: "2026-03-10" },
            { id: "new", saidAt: "2026-03-11" },
          ],
        },
        now,
      );
      assert.deepEqual(
        cols.find((c) => c.today).ideas.map((i) => i.id),
        ["new"],
        timezone,
      );
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("an idea with no day sorts after the dated ones and shows no day, never 1 Jan 1970", () => {
  const b = {
    ideas: [
      { id: "undated", title: "Keep a jar of spare seeds", state: "kept" },
      { id: "old", title: "Swap day in spring", saidAt: "2026-03-11", state: "kept" },
      { id: "older", title: "Seed packets by hand", saidAt: "2025-05-02", state: "kept" },
    ],
    groups: [],
    connections: [],
    views: ["board"],
  };
  const loose = columnsOf(b, NOW).find((c) => c.title === "Not sorted");
  assert.deepEqual(
    loose.ideas.map((i) => i.id),
    ["old", "older", "undated"],
  );
  assert.equal(saidWords(undefined, NOW), "");
});

test("on a phone, ideas in no group fit the width the map is given: today's new one included, never cut off at the right", () => {
  const b = { groups: [], ideas: [], connections: [] };
  // Twelve, so every one is named (a bigger board names only the ones that matter now).
  for (let k = 0; k < 11; k++)
    b.ideas.push({
      id: `old${k}`,
      title: `An idea about the bakery's spring menu, number ${k}`,
      saidAt: at(2026, 10, 1),
    });
  b.ideas.push({
    id: "today",
    title: "Weigh each loaf at the counter, the way the old shop did",
    saidAt: at(2026, 11, 30, 9, 0),
  });
  const m = mapOf(b, { now: NOW, width: 358 });
  assert.ok(m.w <= 358, `the map is ${m.w} wide in a 358 px box`);
  const t = m.nodes.find((n) => n.id === "today");
  assert.ok(t, "today's idea is named on the map");
  for (const n of m.nodes)
    assert.ok(n.x + n.label.length * 9.5 + 20 <= 358, `${n.id} (${n.label}) fits`);
  // A wide screen keeps its columns of ten.
  assert.ok(new Set(mapOf(b, { now: NOW, width: 1400 }).nodes.map((n) => n.x)).size > 1);
});
