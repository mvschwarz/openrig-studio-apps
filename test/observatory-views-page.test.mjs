// The page's views module as the page runs it: a slow chart read never overwrites the view the person moved to since, and when the
// page follows another team by itself, its ring and any chart follow too. Loaded fresh for each test with its imports pointed at the
// repository's files, a stand-in fetch whose answers the test releases in any order, and a minimal document. Invented teams and views.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** A fresh copy of views.mjs, its /vendor imports pointed at the repository's files. */
async function freshViews() {
  const src = fs
    .readFileSync(path.join(ROOT, "apps/observatory/vendor/observatory/views.mjs"), "utf8")
    .replace(/"\/vendor\/charts\/([\w.-]+)\?v=[0-9a-f]+"/g, (_, f) =>
      JSON.stringify(pathToFileURL(path.join(ROOT, "vendor/charts", f)).href),
    )
    .replace(/"\/vendor\/observatory\/([\w.-]+)\?v=[0-9a-f]+"/g, (_, f) =>
      JSON.stringify(pathToFileURL(path.join(ROOT, "apps/observatory/vendor/observatory", f)).href),
    );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obs-views-page-"));
  const file = path.join(dir, "views.mjs");
  fs.writeFileSync(file, src);
  return { mod: await import(pathToFileURL(file).href), dir };
}

/** A minimal page: the elements views.mjs draws into, and what they were last given. */
function page() {
  const el = () => ({ innerHTML: "", contains: () => false, querySelectorAll: () => [] });
  const els = { sky: el(), views: el(), sub: el() };
  globalThis.document = {
    getElementById: (id) => els[id] ?? null,
    body: { classList: { toggle() {} } },
    querySelectorAll: () => [],
    activeElement: null,
  };
  return els;
}

const H = 3_600_000;
const T0 = Date.parse("2026-11-02T10:00:00Z");
const view = (id, title) => ({
  id,
  savedAt: new Date(T0 - 60_000).toISOString(),
  view: {
    schema: "openrig.observatory-view.v1",
    id,
    title,
    window: "day",
    series: [{ measure: "share:T" }],
  },
});
const overhead = () => ({
  ok: true,
  observedAt: new Date(T0).toISOString(),
  series: [0, 1].map((i) => ({
    from: new Date(T0 - (2 - i) * H).toISOString(),
    until: new Date(T0 - (1 - i) * H).toISOString(),
  })),
  seats: [
    {
      logicalId: "barista",
      status: "measured",
      series: [
        { calls: 3, cost: { P: 1, C: 1, O: 0, H: 0 } },
        { calls: 2, cost: { P: 2, C: 0, O: 0, H: 0 } },
      ],
    },
  ],
});
const answer = (body) => ({ status: 200, json: async () => body });

test("two opens, the first answering last: the second view stays, and only it is 'made just now'", async (t) => {
  const els = page();
  const { mod, dir } = await freshViews();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let release;
  const slow = new Promise((r) => {
    release = r;
  });
  let overheadCalls = 0;
  globalThis.fetch = async (url) => {
    if (url.startsWith("/api/observatory/views"))
      return answer({
        ok: true,
        views: [view("first", "First chart"), view("second", "Second chart")],
      });
    if (url.startsWith("/api/observatory/overhead"))
      return ++overheadCalls === 1 ? slow.then(() => answer(overhead())) : answer(overhead());
    return answer({ ok: false });
  };
  const first = mod.openView("first", { rig: "cafe", fresh: true, now: T0 });
  await new Promise((r) => setTimeout(r, 10));
  await mod.openView("second", { rig: "cafe", fresh: true, now: T0 });
  release();
  await first.catch(() => {});
  assert.equal(mod.viewState().view, "second", "the view the person moved to");
  assert.match(els.views.innerHTML, /Second chart/);
  assert.doesNotMatch(els.views.innerHTML, /First chart<\/h3>/, "the slow first never replaces it");
  assert.equal((els.views.innerHTML.match(/Made just now, because you asked/g) ?? []).length, 1);
});

test("when the page follows another team by itself, its ring and any chart follow: the old team's chart closes", async (t) => {
  page();
  const { mod, dir } = await freshViews();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  globalThis.fetch = async (url) => {
    if (url.startsWith("/api/observatory/views"))
      return answer({ ok: true, views: [view("cafe-weeks", "Cafe, week by week")] });
    if (url.startsWith("/api/observatory/overhead")) return answer(overhead());
    return answer({ ok: false });
  };
  mod.openTeam("cafe");
  await mod.openView("cafe-weeks", { rig: "cafe", now: T0 });
  assert.equal(mod.viewState().view, "cafe-weeks");
  mod.followTeam("bakery");
  assert.equal(mod.viewState().team, "bakery", "the ring is the new team's");
  assert.equal(mod.viewState().view, null, "the old team's chart closed");
  mod.followTeam("bakery");
  assert.equal(mod.viewState().team, "bakery", "following the same team again changes nothing");
});

test("an open still reading for a team the person has left commits nothing", async (t) => {
  page();
  const { mod, dir } = await freshViews();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let release;
  const slow = new Promise((r) => {
    release = r;
  });
  globalThis.fetch = async (url) => {
    if (url.startsWith("/api/observatory/views"))
      return answer({ ok: true, views: [view("cafe-weeks", "Cafe, week by week")] });
    if (url.startsWith("/api/observatory/overhead")) return slow.then(() => answer(overhead()));
    return answer({ ok: false });
  };
  mod.openTeam("cafe");
  const open = mod.openView("cafe-weeks", { rig: "cafe", now: T0 });
  await new Promise((r) => setTimeout(r, 10));
  mod.openTeam("bakery");
  release();
  await open;
  assert.equal(mod.viewState().team, "bakery");
  assert.equal(mod.viewState().view, null, "the cafe's chart never lands under the bakery");
});

test("a view about another team moves the page there and draws: the open's own move never passes it", async (t) => {
  const els = page();
  const { mod, dir } = await freshViews();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bk = view("bk", "The bakery, week by week");
  bk.view.team = "bakery";
  globalThis.fetch = async (url) => {
    if (url.startsWith("/api/observatory/views")) return answer({ ok: true, views: [bk] });
    if (url.startsWith("/api/observatory/overhead")) return answer(overhead());
    return answer({ ok: false });
  };
  mod.openTeam("cafe");
  // As the page's own toTeam does: it moves the views to the team (the open's own move), then answers.
  const toTeam = async (team, { move }) => {
    move();
    return { rig: team, startedAt: null };
  };
  const opened = await mod.openView("bk", { rig: "cafe", fresh: true, now: T0, toTeam });
  assert.equal(opened?.id, "bk", "it opened");
  assert.equal(mod.viewState().view, "bk");
  assert.equal(mod.viewState().team, "bakery");
  assert.match(els.views.innerHTML, /The bakery, week by week/);
});

test("while an open moves the page to its view's team, the person picking another team still passes it", async (t) => {
  page();
  const { mod, dir } = await freshViews();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bk = view("bk", "The bakery, week by week");
  bk.view.team = "bakery";
  globalThis.fetch = async (url) => {
    if (url.startsWith("/api/observatory/views")) return answer({ ok: true, views: [bk] });
    if (url.startsWith("/api/observatory/overhead")) return answer(overhead());
    return answer({ ok: false });
  };
  mod.openTeam("cafe");
  const toTeam = async (team, { move }) => {
    move();
    // The person picks the pantry while the page is still moving.
    mod.openTeam("pantry");
    return { rig: team, startedAt: null };
  };
  const opened = await mod.openView("bk", { rig: "cafe", now: T0, toTeam });
  assert.equal(opened, null, "passed by the person's own pick");
  assert.equal(mod.viewState().team, "pantry");
  assert.equal(mod.viewState().view, null, "no bakery chart under the pantry");
});

/** The page's own toTeam (observatory.mjs), lifted out and run with stand-ins for what it calls. */
function pageToTeam(stubs) {
  const src = fs.readFileSync(
    path.join(ROOT, "apps/observatory/vendor/observatory/observatory.mjs"),
    "utf8",
  );
  const fn = src.match(/async function toTeam\([\s\S]*?\n}\n/)?.[0];
  assert.ok(fn, "the page's toTeam");
  return new Function(...Object.keys(stubs), `return (${fn});`)(...Object.values(stubs));
}

test("a move the person has passed never takes the ring back: the page's toTeam checks the open is still theirs", async () => {
  const calls = [];
  const st = {
    rig: "cafe",
    teams: { ok: true, teams: [{ name: "cafe" }, { name: "bakery" }, { name: "pantry" }] },
  };
  let picked = false;
  const toTeam = pageToTeam({
    st,
    readTeams: async () => {},
    started: () => null,
    openTeam: (t) => calls.push(`ring ${t}`),
    showTeam: async (t) => {
      st.rig = t;
      calls.push(`detail ${t}`);
    },
  });
  // While the teams are read, the person picks the pantry: the open is no longer theirs, and the bakery never takes the ring.
  const known = st.teams;
  st.teams = null;
  const moving = toTeam("bakery", { current: () => !picked });
  picked = true;
  st.teams = known;
  st.rig = "pantry";
  assert.equal(await moving, null);
  assert.deepEqual(calls, [], "neither the ring nor the detail moved");
  // Still theirs: the ring and the detail move together, the ring first.
  const r = await toTeam("bakery", { current: () => true });
  assert.equal(r.rig, "bakery");
  assert.deepEqual(calls, ["ring bakery", "detail bakery"]);
  // Given the open's own move, it moves the ring with that (which marks the open's team count), not on its own.
  calls.length = 0;
  st.rig = "cafe";
  await toTeam("bakery", { current: () => true, move: () => calls.push("own move bakery") });
  assert.deepEqual(calls, ["own move bakery", "detail bakery"]);
});

test("with every team showing and no chart open, an open still reading when the page follows another team commits nothing", async (t) => {
  page();
  const { mod, dir } = await freshViews();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let release;
  const slow = new Promise((r) => {
    release = r;
  });
  globalThis.fetch = async (url) => {
    if (url.startsWith("/api/observatory/views"))
      return answer({ ok: true, views: [view("cafe-weeks", "Cafe, week by week")] });
    if (url.startsWith("/api/observatory/overhead")) return slow.then(() => answer(overhead()));
    return answer({ ok: false });
  };
  mod.followTeam("cafe");
  const open = mod.openView("cafe-weeks", { rig: "cafe", now: T0 });
  await new Promise((r) => setTimeout(r, 10));
  mod.followTeam("bakery");
  release();
  assert.equal(await open, null);
  assert.equal(
    mod.viewState().view,
    null,
    "the cafe's chart never lands once the page follows the bakery",
  );
});

test("a view removed while it's being opened again stays removed", async (t) => {
  const els = page();
  const { mod, dir } = await freshViews();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let release,
    reads = 0,
    removed = false;
  const slow = new Promise((r) => {
    release = r;
  });
  globalThis.fetch = async (url) => {
    if (url.startsWith("/api/observatory/views/remove")) {
      removed = true;
      return answer({ ok: true });
    }
    if (url.startsWith("/api/observatory/views"))
      return answer({ ok: true, views: removed ? [] : [view("cafe-weeks", "Cafe, week by week")] });
    if (url.startsWith("/api/observatory/overhead"))
      return ++reads === 1 ? answer(overhead()) : slow.then(() => answer(overhead()));
    return answer({ ok: false });
  };
  await mod.openView("cafe-weeks", { rig: "cafe", now: T0 });
  const again = mod.openView("cafe-weeks", { rig: "cafe", now: T0, fresh: true });
  await new Promise((r) => setTimeout(r, 10));
  await mod.removeOpen();
  release();
  assert.equal(await again, null);
  assert.equal(mod.viewState().view, null, "removed, and not drawn again");
  assert.doesNotMatch(els.views.innerHTML, /Cafe, week by week<\/h3>/);
});

test("a pick away and back while the page moves to a view's team still passes the open: the chart never opens over the person's choice", async (t) => {
  page();
  const { mod, dir } = await freshViews();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bk = view("bk", "The bakery, week by week");
  bk.view.team = "bakery";
  globalThis.fetch = async (url) => {
    if (url.startsWith("/api/observatory/views")) return answer({ ok: true, views: [bk] });
    if (url.startsWith("/api/observatory/overhead")) return answer(overhead());
    return answer({ ok: false });
  };
  mod.openTeam("cafe");
  // As the page's toTeam does: the ring moves (the open's own move), then the detail reads; meanwhile the person picks the pantry, then
  // the bakery again.
  const toTeam = async (team, { move = () => mod.openTeam(team) } = {}) => {
    move();
    await new Promise((r) => setTimeout(r, 5));
    mod.openTeam("pantry", { keepTab: true });
    mod.openTeam("bakery", { keepTab: true });
    return { rig: team, startedAt: null };
  };
  const opened = await mod.openView("bk", { rig: "cafe", now: T0, toTeam });
  assert.equal(opened, null, "passed by the person's own picks");
  assert.equal(mod.viewState().team, "bakery");
  assert.equal(mod.viewState().view, null, "no chart opened over the person's choice");
  assert.equal(mod.viewState().tab, "now", "and the tab is where the person left it");
});
