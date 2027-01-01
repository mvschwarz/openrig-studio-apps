// Ideas' provider: the board's ops (a link only with a why from both sides, a dismissed link that stays dismissed, a view that stays once
// it's there), talk kept as said and waiting for the agent, one writer for the page and the agent at once, and the routes with the marker.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStore, createServer, ideasRoot, DRAW_AT, indexOf } from "../ideas.mjs";

const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), "ideas-test-"));
let clock = Date.UTC(2026, 11, 30, 10, 12);
const store = (root = fresh()) => createStore({ root, now: () => clock });

test("the board lives in ~/.openrig/ideas (or OPENRIG_HOME's), and starts empty with only the board view", () => {
  assert.equal(ideasRoot({ HOME: "/home/p" }), "/home/p/.openrig/ideas");
  assert.equal(ideasRoot({ HOME: "/home/p", OPENRIG_HOME: "/srv/or" }), "/srv/or/ideas");
  const b = store().board();
  assert.deepEqual(
    [b.ideas, b.groups, b.connections, b.views, b.marker],
    [[], [], [], ["board"], "r0"],
  );
});

test("ideas and groups: added, moved, retitled, merged into another; a bad op changes nothing", async () => {
  const s = store();
  const g = (await s.change([{ op: "add-group", title: "Garden club" }], "agent")).done[0].id;
  const r = await s.change(
    [
      {
        op: "add-idea",
        title: "Seed swaps instead of sales",
        saidAt: "2026-12-27T15:00:00Z",
        group: g,
        source: { talk: "talk-1", excerpt: "seed swaps, not sales" },
      },
      { op: "add-idea", title: "The menu should change with the season", state: "tentative" },
    ],
    "agent",
  );
  assert.equal(r.ok, true);
  const [a, b] = r.done.map((x) => x.id);
  let board = s.board();
  assert.equal(board.ideas.length, 2);
  assert.equal(board.ideas[0].saidAt, "2026-12-27T15:00:00.000Z");
  assert.equal(board.ideas[1].state, "tentative");
  assert.equal(
    "saidAt" in board.ideas[1],
    false,
    "no day when none is given: never the import day as the day it was said",
  );
  assert.equal((await s.change([{ op: "move", id: b, group: g }], "person")).ok, true);
  assert.equal(s.board().ideas[1].movedBy, "person");
  const before = s.board().marker;
  const bad = await s.change(
    [
      { op: "update-idea", id: a, title: "Swaps first" },
      { op: "move", id: a, group: "group-nope" },
    ],
    "agent",
  );
  assert.equal(bad.ok, false);
  assert.match(bad.error, /^Op 2 \(move\): there's no group group-nope/);
  board = s.board();
  assert.equal(
    board.ideas[0].title,
    "Seed swaps instead of sales",
    "all or none: op 1 didn't stick either",
  );
  assert.equal(board.marker, before, "and the marker didn't move");
  assert.equal(
    (await s.change([{ op: "update-idea", id: b, state: "merged", into: a }], "agent")).ok,
    true,
  );
  assert.equal(s.board().ideas[1].into, a);
  assert.equal(
    (await s.change([{ op: "update-idea", id: b, state: "merged", into: b }], "agent")).ok,
    false,
    "not into itself",
  );
  assert.equal(
    (await s.change([{ op: "add-group", title: "garden CLUB" }], "agent")).ok,
    false,
    "one group per name",
  );
});

test("a link says why and, from the agent, quotes both ideas; a dismissed link stays dismissed", async () => {
  const s = store();
  const [a, b] = (
    await s.change(
      [
        { op: "add-idea", title: "Sell bread by weight", saidAt: "2026-03-03T12:00:00Z" },
        { op: "add-idea", title: "Weigh each loaf at the counter" },
      ],
      "agent",
    )
  ).done.map((x) => x.id);
  const noWhy = await s.change([{ op: "link", from: a, to: b }], "agent");
  assert.match(noWhy.error, /a link says why/);
  const oneSide = await s.change(
    [
      {
        op: "link",
        from: a,
        to: b,
        why: "the same idea",
        evidence: [{ idea: a, excerpt: "soft" }],
      },
    ],
    "agent",
  );
  assert.match(oneSide.error, /quotes both ideas/, "a guess isn't drawn");
  const ok = await s.change(
    [
      {
        op: "link",
        from: a,
        to: b,
        kind: "builds-on",
        sure: 0.9,
        why: "Today says why March's idea works.",
        evidence: [
          { idea: a, excerpt: "sell it by weight, like the old shop did" },
          { idea: b, excerpt: "weigh it at the counter" },
        ],
      },
    ],
    "agent",
  );
  assert.equal(ok.ok, true);
  let c = s.board().connections[0];
  assert.deepEqual([c.kind, c.state, c.sure, c.evidence.length], ["builds-on", "proposed", 0.9, 2]);
  assert.ok(c.sure >= DRAW_AT, "sure enough to draw");
  await s.change([{ op: "settle", id: c.id, state: "dismissed" }], "person");
  const again = await s.change(
    [
      {
        op: "link",
        from: b,
        to: a,
        why: "again",
        evidence: [
          { idea: a, excerpt: "x" },
          { idea: b, excerpt: "y" },
        ],
      },
    ],
    "agent",
  );
  assert.match(again.error, /dismissed this link; it stays dismissed/, "either direction");
  // The person can join two ideas themselves, no quotes needed, and theirs is kept.
  await s.change([{ op: "link", from: a, to: b, why: "They go together." }], "person");
  c = s.board().connections[0];
  assert.deepEqual([s.board().connections.length, c.state, c.sure, c.by], [1, "kept", 1, "person"]);
});

test("talk is kept as said and waits for the agent; done-talk says which ideas came from it", async () => {
  const root = fresh();
  const s = store(root);
  assert.equal((await s.talk("   ", "person")).ok, false);
  clock += 1000;
  const t1 = (await s.talk("The other thing is, the menu should change with the season.", "person"))
    .talk;
  clock += 1000;
  const t2 = (await s.talk("A stall at the Saturday market.", "person")).talk;
  assert.deepEqual(
    s.waiting().map((x) => x.id),
    [t1.id, t2.id],
    "oldest first",
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(root, "sessions", `${t1.id}.json`), "utf8")).text,
    "The other thing is, the menu should change with the season.",
  );
  const idea = (
    await s.change(
      [
        {
          op: "add-idea",
          title: "The menu should change with the season",
          source: { talk: t1.id, excerpt: "the menu should change with the season" },
        },
      ],
      "agent",
    )
  ).done[0].id;
  assert.equal(
    (await s.change([{ op: "done-talk", talk: t1.id, ideas: [idea, "idea-gone"] }], "agent")).ok,
    true,
  );
  assert.deepEqual(
    s.waiting().map((x) => x.id),
    [t2.id],
  );
  assert.deepEqual(
    s.board().completedTalks.find((t) => t.id === t1.id).ideas,
    [idea],
    "only ideas on the board",
  );
  assert.equal(
    (await s.change([{ op: "done-talk", talk: "../board" }], "agent")).ok,
    false,
    "a talk id, never a path",
  );
});

test("the map, once the agent adds it, stays; suggestions open and close", async () => {
  const s = store();
  assert.equal((await s.change([{ op: "show-view", view: "map" }], "agent")).ok, true);
  await s.change([{ op: "show-view", view: "map" }], "agent");
  assert.deepEqual(s.board().views, ["board", "map"]);
  assert.equal((await s.change([{ op: "show-view", view: "gallery" }], "agent")).ok, false);
  const n = (
    await s.change(
      [
        {
          op: "suggest",
          text: "Ask a researcher what other bakeries charge by weight.",
          why: "It's an open question in two ideas.",
        },
      ],
      "agent",
    )
  ).done[0].id;
  await s.change([{ op: "done-suggestion", id: n, state: "dismissed" }], "person");
  assert.equal(s.board().suggestions[0].state, "dismissed");
});

test("the page and the agent writing at once: one writer, both changes kept, the marker moves once per change", async () => {
  const s = store();
  const g = (await s.change([{ op: "add-group", title: "Cookbook" }], "agent")).done[0].id;
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      s.change(
        [{ op: "add-idea", title: `idea ${i}`, group: i % 2 ? g : undefined }],
        i % 2 ? "person" : "agent",
      ),
    ),
  );
  const b = s.board();
  assert.equal(b.ideas.length, 20);
  assert.equal(b.marker, "r21");
});

test("a board.json that isn't JSON is said, not overwritten", async () => {
  const root = fresh();
  fs.writeFileSync(path.join(root, "board.json"), "{ not json");
  const s = store(root);
  assert.throws(() => s.board(), /board\.json isn't valid JSON\. Nothing was changed\./);
  const r = await s
    .change([{ op: "add-group", title: "x" }], "agent")
    .catch((e) => ({ thrown: e.message }));
  assert.match(String(r.thrown), /isn't valid JSON/);
  assert.equal(
    fs.readFileSync(path.join(root, "board.json"), "utf8"),
    "{ not json",
    "left as it was",
  );
});

test("routes: the marker (changed: false when nothing moved), who wrote (the page names an Origin), JSON only, unknown paths", async () => {
  const root = fresh();
  const server = createServer({ store: store(root) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const first = await (await fetch(`${base}/api/ideas/board`)).json();
    assert.equal(first.changed, true);
    assert.equal(first.drawAt, DRAW_AT);
    const same = await (await fetch(`${base}/api/ideas/board?since=${first.marker}`)).json();
    assert.deepEqual(same, { ok: true, changed: false, marker: first.marker });
    const page = await fetch(`${base}/api/ideas/change`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ ops: [{ op: "add-group", title: "Podcast" }] }),
    });
    assert.equal(page.status, 200);
    const agent = await fetch(`${base}/api/ideas/talk`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "A newsletter for the street." }),
    });
    assert.equal((await agent.json()).talk.by, "agent");
    const b = await (await fetch(`${base}/api/ideas/board?since=${first.marker}`)).json();
    assert.equal(b.changed, true);
    assert.equal(b.groups[0].by, "person");
    const waiting = await (await fetch(`${base}/api/ideas/talk`)).json();
    assert.equal(waiting.waiting.length, 1);
    const notJson = await fetch(`${base}/api/ideas/change`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    assert.equal(notJson.status, 400);
    assert.equal((await fetch(`${base}/api/ideas/nope`)).status, 405);
    assert.equal((await fetch(`${base}/elsewhere`)).status, 404);
  } finally {
    server.close();
  }
});

test("a change sent twice (the agent retried) adds each idea once; the page can mark a write as the agent's", async () => {
  const s = store();
  const ops = [
    { op: "add-idea", id: "idea-text-when-ready", title: "A text when your order is ready" },
  ];
  assert.equal((await s.change(ops, "agent")).ok, true);
  const again = await s.change(ops, "agent");
  assert.deepEqual(again.done, [{ op: "add-idea", id: "idea-text-when-ready", already: true }]);
  assert.equal(s.board().ideas.length, 1);
  const root = fresh();
  const server = createServer({ store: store(root) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const post = (body) =>
      fetch(`${base}/api/ideas/change`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify(body),
      }).then((r) => r.json());
    await post({
      ops: [
        { op: "add-idea", id: "a", title: "A" },
        { op: "add-idea", id: "b", title: "B" },
      ],
    });
    const carried = await post({
      as: "agent",
      ops: [{ op: "link", from: "a", to: "b", why: "no quotes" }],
    });
    assert.match(
      carried.error,
      /quotes both ideas/,
      "the page carrying the agent's change keeps the agent's rules",
    );
    const mine = await post({
      ops: [{ op: "link", from: "a", to: "b", why: "They go together." }],
    });
    assert.equal(mine.ok, true, "the person's own link needs no quotes");
  } finally {
    server.close();
  }
});

test("the drive marker of the agent's change the page applied is kept, so a page that opens later doesn't apply it again", async () => {
  const s = store();
  await s.change([{ op: "add-idea", id: "idea-x", title: "X" }], "agent", "one idea", "boot1.7");
  assert.equal(s.board().driveApplied, "boot1.7");
  await s.change([{ op: "add-group", title: "G" }], "person");
  assert.equal(s.board().driveApplied, "boot1.7", "a person's change leaves it as it was");
});

test("an idea's short label for the map: given on add, changed or cleared on update", async () => {
  const s = store();
  const id = (
    await s.change(
      [
        {
          op: "add-idea",
          title: "A recipe box two cooks share",
          short: "Two cooks",
        },
      ],
      "agent",
    )
  ).done[0].id;
  assert.equal(s.board().ideas[0].short, "Two cooks");
  await s.change([{ op: "update-idea", id, short: "Two cooks, one box" }], "agent");
  assert.equal(s.board().ideas[0].short, "Two cooks, one box");
  await s.change([{ op: "update-idea", id, short: "" }], "agent");
  assert.equal(s.board().ideas[0].short, undefined);
});

test("index.md beside the board: one line an idea, rewritten on every change, merged and dropped ones left out", async () => {
  const root = fresh();
  const s = store(root);
  const g = (await s.change([{ op: "add-group", title: "Apps" }], "agent")).done[0].id;
  await s.change(
    [
      {
        op: "add-idea",
        id: "idea-seed-library",
        title: "We're building a seed library",
        saidAt: "2026-03-11T10:00:00Z",
        group: g,
      },
      { op: "add-idea", id: "idea-gone", title: "Gone", state: "dropped" },
    ],
    "agent",
  );
  const idx = fs.readFileSync(path.join(root, "index.md"), "utf8");
  assert.match(idx, /^- idea-seed-library · 2026-03-11 · Apps · We're building a seed library$/m);
  assert.doesNotMatch(idx, /idea-gone/);
  assert.equal(
    indexOf({ ideas: [] }).trim(),
    "# Ideas, one line each (written by the board; don't edit)",
  );
});

test("an imported calendar day stays a day, while a spoken timestamp keeps its instant", async () => {
  const root = fresh(),
    s = store(root);
  const result = await s.change(
    [
      { op: "add-idea", id: "calendar", title: "Share a seed library", saidAt: "2026-03-11" },
      {
        op: "add-idea",
        id: "timed",
        title: "Open it on Saturdays",
        saidAt: "2026-03-11T10:30:00-07:00",
      },
    ],
    "agent",
  );
  assert.equal(result.ok, true);
  assert.equal(
    s.board().ideas[0].saidAt,
    "2026-03-11",
    "do not invent midnight for an old note that gives only its day",
  );
  assert.equal(s.board().ideas[1].saidAt, "2026-03-11T17:30:00.000Z");
  assert.match(fs.readFileSync(path.join(root, "index.md"), "utf8"), /calendar · 2026-03-11/);
  assert.equal(
    createStore({ root }).board().ideas[0].saidAt,
    "2026-03-11",
    "the day survives a fresh reader",
  );
});

test("an undated idea keeps no day: the board and index.md never give it the day it was imported", async () => {
  const root = fresh(),
    s = store(root);
  const r = await s.change(
    [
      { op: "add-idea", id: "undated", title: "Keep a jar of spare seeds" },
      { op: "add-idea", id: "dated", title: "Swap day in spring", saidAt: "2026-03-11" },
    ],
    "agent",
  );
  assert.equal(r.ok, true);
  const undated = s.board().ideas.find((i) => i.id === "undated");
  assert.equal("saidAt" in undated, false);
  const idx = fs.readFileSync(path.join(root, "index.md"), "utf8");
  assert.match(idx, /^- undated · no day · no group · Keep a jar of spare seeds$/m);
  assert.match(idx, /^- dated · 2026-03-11 · no group · Swap day in spring$/m);
});

test("notes.md, the keeper's file, is kept private like the board: 0600, even after the keeper writes it with a looser mode", async () => {
  const root = fresh(),
    s = store(root);
  await s.change([{ op: "add-idea", title: "Swap day in spring", saidAt: "2026-03-11" }], "agent");
  const notes = path.join(root, "notes.md");
  assert.equal(fs.statSync(notes).mode & 0o777, 0o600, "made private with the board's first write");
  fs.rmSync(notes);
  fs.writeFileSync(notes, "The person dismissed the kiln link.\n", { mode: 0o644 });
  await s.change(
    [{ op: "add-idea", title: "Seed packets by hand", saidAt: "2026-03-12" }],
    "agent",
  );
  assert.equal(
    fs.statSync(notes).mode & 0o777,
    0o600,
    "a keeper's looser file is made private again",
  );
  assert.equal(
    fs.readFileSync(notes, "utf8"),
    "The person dismissed the kiln link.\n",
    "its words are never touched",
  );
});
