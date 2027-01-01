// The Terminal app's agents view on a Core Studio (vendor/terminal/core-panes.js), its own rules read from its source: a seat in the link
// decides the page it opens on, a layout answer for a rig that's no longer selected is dropped, and an enlarged pane that isn't on the page being drawn is let go.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../vendor/terminal/core-panes.js", import.meta.url), "utf8");
const loadLayout = html.match(/async function loadLayout\(\{ page \} = \{\}\) \{[^]*?\n\}/)[0];

test("a seat named in the link decides the page; a page-only link still opens its page", () => {
  assert.match(
    loadLayout,
    /const seatShown = !!state\.seat && r\.body\.pages\.some\(\(pg\) => panesOf\(pg\)\.some\(\(x\) => x\.seat === state\.seat\)\);/,
  );
  assert.match(loadLayout, /seatShown \? pageOf\(r\.body, state\.seat\) : asked \?\? state\.page/);
});

test("a layout answer for a rig that's no longer selected, or from an older request, is dropped before it's drawn", () => {
  assert.match(loadLayout, /const rig = state\.rig, gen = \+\+layoutGen;/);
  assert.match(loadLayout, /if \(rig !== state\.rig \|\| gen !== layoutGen\) return;/);
  assert.ok(
    loadLayout.indexOf("gen !== layoutGen") < loadLayout.indexOf("state.layout = r.body"),
    "checked before anything is kept",
  );
});

test("an enlarged pane whose seat isn't on the page being drawn is let go", () => {
  const draw = html.match(/function draw\(\) \{[^]*?\n\}/)[0];
  assert.match(
    draw,
    /if \(state\.focus && !panes\.some\(\(x\) => x\.node\.seat === state\.focus\)\) state\.focus = "";/,
  );
});

test("an address change applies its page: another rig opens on it, a page-only change opens it, and a named seat still decides its page", () => {
  const follow =
    html.match(
      /const followHash = \(\/\*\* @type \{any\} \*\/ route = wanted\(\)\) => \{[^]*?\n\};/,
    )?.[0] ?? "";
  assert.match(follow, /const m = hashMove\(route, state\); if \(!m\) return;/);
  assert.match(
    follow,
    /if \(m\.rig\) \{ showRig\(m\.rig, \{ seat: m\.seat, page: m\.page \}\); return; \}/,
  );
  assert.match(
    follow,
    /state\.seat = ""; state\.page = state\.layout \? Math\.min\(m\.page, Math\.max\(0, state\.layout\.pages\.length - 1\)\) : m\.page;/,
  );
  const show = html.match(/async function showRig\([^]*?\n\}/)[0];
  assert.match(show, /\{ seat = "", focus = false, page = null \} = \{\}/);
  assert.match(
    show,
    /await loadLayout\(\{ page \}\);/,
    "showRig passes the page on; loadLayout lets a shown seat decide",
  );
});

test("choosing another pane on a phone's strip lets go of the enlarged one, so the chosen pane is shown and can take typing", () => {
  const strip = html.match(/on\(\$\("strip"\), "click", [^\n]*/)[0];
  assert.match(
    strip,
    /state\.seat = b\.dataset\.show; if \(state\.focus !== state\.seat\) state\.focus = ""; draw\(\);/,
  );
});

test("an agent's Watch stops this page's typing into that seat at once, before any read, and a late read never ends a newer Type", async () => {
  const vm = await import("node:vm");
  const { applyOp, rigsOf } = await import("../vendor/terminal/panes-layout.js");
  const seat = "team-lead@team";
  const agents = [{ id: seat, rig: "team", state: "running", about: { thisMachine: true } }];
  let release;
  const slowRead = new Promise((r) => {
    release = r;
  });
  const calls = [],
    p = { pane: { seat } };
  const c = vm.createContext({
    SURFACE: "terminal",
    running: true,
    timers: {},
    URLSearchParams,
    Number,
    Math,
    marker: null,
    applied: 0,
    baseline: false,
    setTimeout: () => 0,
    state: { rigs: rigsOf(agents), agents, rig: "team", seat: "", focus: "", typing: seat },
    live: new Map([[seat, p]]),
    applyOp,
    connect: (pane, typing) => calls.push({ pane, typing }),
    api: async () => ({ status: 200, body: { op: { op: "watch", seat, gen: 1 }, marker: "m1" } }),
    showRig: async () => {
      await slowRead;
    }, // the same-rig layout read, slow
  });
  const src = [
    html.match(/async function driveTo\([^]*?\n\}/)?.[0] ?? "",
    html.match(/\nfunction watchStops\([^]*?\n\}/)?.[0] ?? "",
    html.match(/async function poll\(\) \{[^]*?\n\}/)[0],
    "this.poll = poll;",
  ].join("\n");
  vm.runInContext(src, c);
  const done = c.poll();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(c.state.typing, "", "typing ends before the read finishes");
  assert.deepEqual(
    calls.map((x) => x.typing),
    [false],
    "the seat's socket is back to Watch at once",
  );
  // The person opens Type on that seat again while the read is still out.
  c.state.typing = seat;
  calls.push({ pane: p, typing: true, by: "person" });
  release();
  await done;
  assert.equal(c.state.typing, seat, "the late read leaves the person's newer Type alone");
  assert.equal(calls.length, 2);
});

test("a Watch for the seat this page types into ends that typing at once even when the op is refused (an unknown seat, an agent list not read)", async () => {
  const vm = await import("node:vm");
  const { applyOp } = await import("../vendor/terminal/panes-layout.js");
  const seat = "team-lead@team";
  for (const agents of [
    [],
    [{ id: "team-qa@team", rig: "team", state: "running", about: { thisMachine: true } }],
  ]) {
    const calls = [],
      p = { pane: { seat } };
    let shown = 0;
    const c = vm.createContext({
      SURFACE: "terminal",
      running: true,
      timers: {},
      URLSearchParams,
      Number,
      Math,
      marker: null,
      applied: 0,
      baseline: false,
      setTimeout: () => 0,
      state: {
        rigs: [{ rig: "team", agents: 1, running: 1 }],
        agents,
        rig: "team",
        seat: "",
        focus: "",
        typing: seat,
      },
      live: new Map([[seat, p]]),
      applyOp,
      connect: (pane, typing) => calls.push({ pane, typing }),
      api: async () => ({ status: 200, body: { op: { op: "watch", seat, gen: 1 }, marker: "m1" } }),
      showRig: async () => {
        shown++;
      },
    });
    const src = [
      html.match(/async function driveTo\([^]*?\n\}/)?.[0] ?? "",
      html.match(/\nfunction watchStops\([^]*?\n\}/)?.[0] ?? "",
      html.match(/async function poll\(\) \{[^]*?\n\}/)[0],
      "this.poll = poll;",
    ].join("\n");
    vm.runInContext(src, c);
    assert.ok(
      applyOp({ op: "watch", seat }, { rigs: c.state.rigs, agents }).refused,
      "the op itself is refused",
    );
    await c.poll();
    assert.equal(c.state.typing, "", "typing into that seat ends anyway");
    assert.deepEqual(
      calls.map((x) => [x.pane, x.typing]),
      [[p, false]],
    );
    assert.equal(shown, 0, "a refused op shows nothing");
  }
});

test("a layout read that never settles doesn't hold the next drive-op poll: the op's rig and seat are shown and the poll goes on", async () => {
  const vm = await import("node:vm");
  const { applyOp, rigsOf } = await import("../vendor/terminal/panes-layout.js");
  const seat = "team-lead@team";
  const agents = [{ id: seat, rig: "team", state: "running", about: { thisMachine: true } }];
  const shows = [],
    timers = [];
  const c = vm.createContext({
    SURFACE: "terminal",
    running: true,
    timers: {},
    URLSearchParams,
    Number,
    Math,
    marker: null,
    applied: 0,
    baseline: false,
    setTimeout: (f, ms) => timers.push(ms),
    state: { rigs: rigsOf(agents), agents, rig: "team", seat: "", focus: "", typing: "" },
    live: new Map(),
    applyOp,
    connect: () => {},
    api: async () => ({ status: 200, body: { op: { op: "focus", seat, gen: 1 }, marker: "m1" } }),
    showRig: (rig, opts) => {
      shows.push([rig, opts.seat, opts.focus]);
      return new Promise(() => {}); // a same-rig layout read that never answers
    },
  });
  const src = [
    html.match(/\nfunction watchStops\([^]*?\n\}/)?.[0] ?? "",
    html.match(/async function poll\(\) \{[^]*?\n\}/)[0],
    "this.poll = poll;",
  ].join("\n");
  vm.runInContext(src, c);
  const outcome = await Promise.race([
    c.poll().then(() => "done"),
    new Promise((r) => setTimeout(() => r("held"), 200)),
  ]);
  assert.equal(outcome, "done", "the poll isn't held by the read");
  assert.deepEqual(shows, [["team", seat, true]], "the op reached showRig with its rig and seat");
  assert.deepEqual(timers, [1000], "the next poll is scheduled, so a newer Watch is fetched");
  assert.equal(c.applied, 1);
});

test("the latest page asked for while a layout loads wins over an earlier request's page", async () => {
  const vm = await import("node:vm");
  const { hashMove, routeOf, panesOf, pageOf, changedSeats } =
    await import("../vendor/terminal/panes-layout.js");
  const leaf = (seat) => ({ type: "pane", seat });
  const layout = {
    ok: true,
    pages: [{ root: leaf("a@team") }, { root: leaf("b@team") }, { root: leaf("c@team") }],
  };
  let answer;
  const pending = new Promise((r) => {
    answer = r;
  });
  let hash = "#rig=team&page=3";
  const drawn = [];
  const c = vm.createContext({
    URLSearchParams,
    Math,
    state: {
      agents: [],
      rigs: [{ rig: "team" }],
      layout: null,
      rig: "dev",
      page: 0,
      seat: "",
      focus: "",
      typing: "",
    },
    live: new Map(),
    layoutGen: 0,
    $: () => ({ innerHTML: "" }),
    esc: (t) => String(t),
    W: { loading: "", unread: "", again: "" },
    say() {},
    drop() {},
    drawRigs() {},
    draw: () => drawn.push(c.state.page),
    api: () => pending,
    hashMove,
    panesOf,
    pageOf,
    changedSeats,
    wanted: () => routeOf(hash),
  });
  const src = [
    html.match(/\nlet pageIntent = [^\n]*/)?.[0] ?? "",
    html.match(/async function showRig\([^]*?\n\}/)[0],
    html.match(/async function loadLayout\(\{ page \} = \{\}\) \{[^]*?\n\}/)[0],
    html.match(
      /const followHash = \(\/\*\* @type \{any\} \*\/ route = wanted\(\)\) => \{[^]*?\n\};/,
    )[0],
    "var started = true, pendingRoute = null;",
    "this.followHash = followHash; this.state = state;",
  ].join("\n");
  vm.runInContext(src, c);
  c.followHash(); // another rig, page 3: a layout read starts
  hash = "#rig=team&page=2";
  c.followHash(); // page 2 asked for while it loads
  answer({ status: 200, body: layout });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(c.state.page, 1, "page 2 stays selected");
  assert.equal(drawn.at(-1), 1);
});

// The Terminal page on a Core Studio (the multi-pane view is the Terminal app's, never called Herdr): its agents view is
// this module, mounted beside the shell when the place offers no agents of its own and Core's terminal routes answer.
const page = readFileSync(new URL("../app/terminal.html", import.meta.url), "utf8");
test("the Terminal page: Core's agents view is this module, probed only when the place has none, mounted, kept across checks, unmounted when it goes", () => {
  assert.match(
    page,
    /import \{ coreStudioHere, mountCorePanes, unmountCorePanes \} from "\/vendor\/terminal\/core-panes\.js\?v=[0-9a-f]{64}";/,
  );
  assert.match(
    page,
    /if \(r\.status === 200 && !avail\.agents\) \{ const here = await coreStudioHere\(\); if \(g !== gen\) return; core = here; avail\.agents = here; \}/,
  );
  assert.match(
    page,
    /if \(m === "agents" && !agentsView && core\) \{[^]*?mountCorePanes\(agentsView\);/,
  );
  assert.match(
    page,
    /const forgetAgents = \(\) => \{ if \(core && agentsView\) unmountCorePanes\(\);/,
  );
  assert.match(
    page,
    /if \(core\) avail\.agents = true;/,
    "a check keeps it: the place never lists Core's agents",
  );
  assert.match(
    page,
    /if \(agentsView && !core\) \{ paths = T\.agentsOf/,
    "the Studio-served tiles' list is never read for it",
  );
});
test("our view is never called Herdr: no Herdr in its words, its page or its agent guide", () => {
  const words = readFileSync(
    new URL("../vendor/terminal/panes-layout.js", import.meta.url),
    "utf8",
  );
  const guide = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8");
  assert.doesNotMatch(words, /Herdr/);
  assert.doesNotMatch(guide, /Herdr/);
  // The page names Herdr only where it really is Herdr: the real Herdr's own view (#herdr, its frame and session, opening a rig or agent
  // there) and the note that a Herdr restart gives terminals new ids. Never the agents view.
  // A line that says Herdr belongs with the real Herdr's code (#herdr, asksHerdr, herdrFrame, openInHerdr…) or names it in words.
  const real =
    /herdr|[a-z]Herdr|Herdr's (view|frame)|Herdr (on this computer|in Studio|session|again|restart)|(desktop|started|a) Herdr/;
  const named = page.match(/[^\n]*Herdr[^\n]*/g) ?? [];
  assert.ok(named.length > 0);
  for (const line of named) assert.match(line, real, line.trim());
  assert.doesNotMatch(
    page.slice(
      page.indexOf('if (m === "agents" && !agentsView && core)'),
      page.indexOf('if (m === "agents" && !agentsView && core)') + 400,
    ),
    /Herdr/,
    "the agents view's own code never says Herdr",
  );
  // The module says what it isn't, and its one Core route keeps Core's own name.
  assert.deepEqual(html.match(/Herdr/g), ["Herdr", "Herdr", "Herdr"]);
  assert.match(html, /"\/api\/studio\/terminal\/herdr"/);
});
test("the drive channel is the Terminal app's: surface terminal", () => {
  assert.match(html, /const SURFACE = "terminal";/);
});
test("the view keeps the page's own mode in the address, and unmount stops what mount started", () => {
  assert.match(html, /const addressOf = \(r\) => "#agents" \+/);
  const un = html.match(/export function unmountCorePanes\(\) \{[^]*?\n\}/)[0];
  for (const x of [
    "running = false",
    "clearTimeout(timers.follow)",
    "clearTimeout(timers.poll)",
    "offs.splice(0)",
    "drop(s)",
  ])
    assert.ok(un.includes(x), x);
});
// On a Core Studio, three agents leave a blank cell, and draw()'s CSS.escape threw while the view's own styles were a const named CSS,
// hiding the browser's. The throw ended follow() for good: a started agent kept "isn't running", and the counts froze.
test("a blank cell is drawn with the browser's CSS.escape (nothing in the view is named CSS), and one failed draw never ends the following", () => {
  assert.doesNotMatch(
    html,
    /\b(?:const|let|var|function|class)\s+CSS\b/,
    "a CSS of the view's own hides the browser's CSS.escape",
  );
  assert.match(html, /grid\.querySelector\(`\[data-blank="\$\{CSS\.escape\(key\)\}"\]`\)/);
  const follow = html.match(/async function follow\(\) \{[^]*?\n\}/)[0];
  assert.match(
    follow,
    /\} finally \{\n\s*if \(running\) timers\.follow = setTimeout\(follow, 5_000\);\n\s*\}/,
  );
});
// At a phone's width (390px) the Terminal page lets its agents view take its height from its tiles below 600px, and Core's view fills
// its container, so the shown pane was 12px tall. Below the page's phone width the view's main area has a height of its own.
test("at the Terminal page's phone width the shown pane has room: the view's main area gets its own height below 600px", () => {
  const page = readFileSync(new URL("../app/terminal.html", import.meta.url), "utf8");
  assert.match(page, /@media \(max-width: 600px\) \{\n\s*html:has\(#agents:not\(\[hidden\]\)\)/);
  assert.match(
    html,
    /@media \(max-width: 600px\) \{\n\s*\.cp \{ position:relative; inset:auto; \}\n\s*\.cp \.cp-main \{ flex:none; height:72vh; height:72dvh; min-height:320px; \}/,
  );
});
// Mount, unmount, then mount again while the first mount still awaited loadXterm() or coreStudio() let both continue
// (running was true again), so the following and the drive poll ran twice until the next unmount.
test("only the newest mount starts the following and the drive poll: an older one stops at its next await", () => {
  const mount = html.match(/export async function mountCorePanes\(container\) \{[\s\S]*?\n\}/)[0];
  assert.match(mount, /const mount = \+\+mounts, current = \(\) => running && mount === mounts;/);
  assert.match(mount, /await loadXterm\(\); \} catch \{ if \(current\(\)\) say/);
  assert.match(
    mount,
    /if \(!current\(\)\) return;\n\s*await coreStudio\(\);\n\s*if \(!current\(\)\) return;\n\s*started = true;\n(?:[^\n]*\n)+?\s*timers\.follow = setTimeout\(follow, 5_000\);/,
  );
  assert.doesNotMatch(
    mount,
    /if \(!running\) return;/,
    "no await is followed by a check of running alone",
  );
});
// A Studio page's address change (#agents&rig=new&seat=…) reaches the view: its route is read before the frame's own hash is reset to the
// mode, so wanted() never takes the bare "#agents" in its place. And the Core probe is bounded, so a probe that never answers opens the shell.
test("the parent's route is read before the frame's hash is reset, and the Core probe gives up after a bound", () => {
  assert.match(
    html,
    /on\(window\.parent, "hashchange", \(\) => \{ const route = routeOf\(outer\(\)\); history\.replaceState\(null, "", "#agents"\); followHash\(route\); \}\);/,
  );
  assert.match(
    html,
    /api\("\/api\/studio\/terminal\/herdr", \{ signal: AbortSignal\.timeout\(3000\) \}\)/,
  );
});
// The frame's own hashchange listener calls followHash with no argument: the browser passes its event, which as a route moved nothing.
test("the frame's own address change still follows: its listener passes no event in as the route", async () => {
  assert.match(html, /on\(window, "hashchange", \(\) => followHash\(\)\);/);
  const L = await import("../vendor/terminal/panes-layout.js");
  const body = html.match(
    /const followHash = \(\/\*\* @type \{any\} \*\/ route = wanted\(\)\) => \{[\s\S]*?\n\};/,
  )[0];
  let shown = null;
  const state = { rig: "a", seat: "", page: 0, layout: null };
  const follow = new Function(
    "hashMove",
    "wanted",
    "showRig",
    "state",
    "draw",
    "pageIntent",
    "started",
    "pendingRoute",
    `${body}; return followHash;`,
  )(
    L.hashMove,
    () => L.routeOf("#rig=b"),
    (rig) => {
      shown = rig;
    },
    state,
    () => {},
    null,
    true,
    null,
  );
  follow();
  assert.equal(shown, "b", "the address names rig b, so the view moves to it");
});

test("an address change before the view has started waits, and the newest one is applied once xterm and the agents are in", async () => {
  const L = await import("../vendor/terminal/panes-layout.js");
  const body = html.match(
    /const followHash = \(\/\*\* @type \{any\} \*\/ route = wanted\(\)\) => \{[\s\S]*?\n\};/,
  )[0];
  const shown = [];
  const state = { rig: "a", seat: "", page: 0, layout: null };
  const v = new Function(
    "hashMove",
    "wanted",
    "showRig",
    "state",
    "draw",
    "pageIntent",
    "started",
    "pendingRoute",
    `${body}; return { followHash, start() { started = true; }, get pending() { return pendingRoute; } };`,
  )(
    L.hashMove,
    () => L.routeOf("#rig=a"),
    (rig) => shown.push(rig),
    state,
    () => {},
    null,
    false,
    null,
  );
  v.followHash(L.routeOf("#rig=b"));
  v.followHash(L.routeOf("#rig=c"));
  assert.deepEqual(
    shown,
    [],
    "nothing is drawn before the agents are known (a pane would be called a plain terminal)",
  );
  assert.equal(v.pending.rig, "c", "the newest ask is kept");
  v.start();
  v.followHash(v.pending);
  assert.deepEqual(shown, ["c"]);
  // The mount applies the waiting ask right after its first layout, and a new mount or unmount forgets it.
  assert.match(
    html,
    /await coreStudio\(\);\n {2}if \(!current\(\)\) return;\n {2}started = true;\n(?:[^\n]*\n)*? {2}if \(pendingRoute\) \{ const route = pendingRoute; pendingRoute = null; followHash\(route\); \}/,
  );
  assert.match(
    html,
    /const mount = \+\+mounts, current = \(\) => running && mount === mounts;\n {2}started = false; pendingRoute = null;/,
  );
  assert.match(html, /baseline = true; started = false; pendingRoute = null;/);
});

test("xterm.js that fails to load is forgotten, so a later mount loads it again", async () => {
  const src = html.match(
    /let xtermReady = null;[\s\S]*?\nfunction loadXterm\(\) \{[\s\S]*?\n\}/,
  )[0];
  const added = [];
  const document = {
    createElement: () => ({
      remove() {
        this.removed = true;
      },
    }),
    head: { append: (s) => added.push(s) },
  };
  const loadXterm = new Function("window", "document", `${src}; return loadXterm;`)({}, document);
  const first = loadXterm();
  added[0].onerror(new Error("offline"));
  await assert.rejects(first);
  assert.equal(added[0].removed, true, "the failed script tag goes");
  const again = loadXterm();
  assert.equal(added.length, 2, "a second try adds the script again");
  added[1].onload();
  await again;
});

test("only the newest start of the Terminal page sets whether a Core Studio is here: a start a newer one replaced never changes it", () => {
  const page = readFileSync(new URL("../app/terminal.html", import.meta.url), "utf8");
  assert.match(
    page,
    /const here = await coreStudioHere\(\); if \(g !== gen\) return; core = here; avail\.agents = here;/,
  );
  assert.doesNotMatch(page, /core = await coreStudioHere\(\)/);
});

test("a Studio address change made while the frame was still starting (before this view and its listener existed) is followed once it starts", async () => {
  const L = await import("../vendor/terminal/panes-layout.js");
  const mount = html.match(/export async function mountCorePanes\(container\) \{[\s\S]*?\n\}/)[0];
  const at = mount.indexOf("started = true;");
  const step = mount.slice(at, mount.indexOf("timers.follow", at));
  const run = (frameHash, pageHash, state, pendingRoute = null) => {
    const followed = [],
      replaced = [];
    new Function(
      "routeOf",
      "hashOf",
      "hashMove",
      "outer",
      "location",
      "history",
      "state",
      "followHash",
      "pendingRoute",
      "let started;" + step,
    )(
      L.routeOf,
      L.hashOf,
      L.hashMove,
      () => pageHash,
      { hash: frameHash },
      { replaceState: (_s, _t, u) => replaced.push(u) },
      state,
      (r) => followed.push(r.rig),
      pendingRoute,
    );
    return { followed, replaced };
  };
  // The frame started on starter2; the page moved to starter meanwhile: followed, and the frame's own address is reset as the listener does.
  assert.deepEqual(
    run("#agents&rig=starter2", "#agents&rig=starter", { rig: "starter2", seat: "", page: 0 }),
    { followed: ["starter"], replaced: ["#agents"] },
  );
  // The page still names what's shown: nothing moves, and the frame keeps its address.
  assert.deepEqual(
    run("#agents&rig=starter", "#agents&rig=starter", { rig: "starter", seat: "", page: 0 }),
    { followed: [], replaced: [] },
  );
  // A page with no rig in its address asks for nothing.
  assert.deepEqual(run("#agents&rig=starter", "#agents", { rig: "starter", seat: "", page: 0 }), {
    followed: [],
    replaced: [],
  });
  // An ask made inside the view while it started wins over the page's address.
  assert.deepEqual(
    run(
      "#agents&rig=starter2",
      "#agents&rig=starter",
      { rig: "starter2", seat: "", page: 0 },
      L.routeOf("#rig=other"),
    ),
    { followed: ["other"], replaced: [] },
  );
});
