// Terminal: what a read of the Studio's place means, the words for each state, the agents view's tile rules, and the page run in a
// stand-in browser. On a Studio that doesn't serve the agents view (every Studio reached only from this computer) the page is the
// shell alone; where the place advertises the agents, the page shows them as tiles. Copyright 2026 mvschwarz. Licensed under the
// Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import { T, all, runPage } from "./terminal-page.mjs";

const T1 = "term_65ec4de94ab672",
  T2 = "term_65ec4de94c37a4";
const AGENTS = { watch: "/agents/watch/", type: "/agents/type/" };

test("only a plain path on this Studio is a terminal: never another host, a query or a climb", () => {
  assert.equal(T.terminalOf({ terminal: "/terminal/" }), "/terminal/");
  for (const bad of [
    null,
    "",
    "https://example.invalid/terminal/",
    "//example.invalid/",
    "/terminal/?x=1",
    "/a/../b/",
    "/./x",
    7,
  ])
    assert.equal(T.terminalOf({ terminal: bad }), null, String(bad));
});

test("a read of the place: 200 with a terminal is open, 200 without one is not set up, anything else is unread (never 'off')", () => {
  assert.equal(T.stateOf({ status: 200, body: { terminal: "/terminal/" } }), "open");
  assert.equal(T.stateOf({ status: 200, body: { terminal: null } }), "notset");
  for (const status of [0, 403, 500])
    assert.equal(T.stateOf({ status, body: null }), "unread", String(status));
  assert.equal(T.stateOf({ status: 403, body: null, signInEnded: true }), "refused");
});

test("the words: open says what it is and that closing ends it; not set up gives the SDK's reason and the exact commands", () => {
  const open = T.stateHtml("open");
  assert.ok(open.includes(T.LINE) && open.includes(T.ENDS));
  assert.doesNotMatch(open, /data-act="mode"/, "one view: no switch");
  const notset = T.stateHtml("notset", {
    local: true,
    reason: T.reasonOf({
      terminals: { terminal: { reason: "Set STUDIO_TERMINAL_SOCKET to <the socket>." } },
    }),
  });
  assert.match(notset, /Terminal isn&#39;t set up yet\./);
  assert.match(
    notset,
    /Set STUDIO_TERMINAL_SOCKET to &lt;the socket&gt;\./,
    "the SDK's reason, escaped",
  );
  assert.match(notset, /node tools\/start-terminal\.mjs shell/);
  assert.match(notset, /data-act="retry"/);
  assert.match(T.stateHtml("unread"), /doesn't mean it's off/);
});

test("not set up: only a local Studio shows how to start the listener; anywhere else says who can set it up", () => {
  // A hosted Studio's person can't run the listener, so the card never shows commands there (don't show a step they can't take).
  for (const opts of [{}, { local: false }]) {
    const html = T.stateHtml("notset", opts);
    assert.match(html, /Terminal isn&#39;t set up yet\./);
    assert.match(html, /When it is, a terminal on your machine opens here\./);
    assert.ok(html.includes(T.HELP.replace(/'/g, "&#39;")), "who can set it up");
    assert.doesNotMatch(html, /start-terminal|STUDIO_TERMINAL_SOCKET/);
  }
  assert.match(T.stateHtml("notset", { local: true }), /node tools\/start-terminal\.mjs shell/);
});

test("the agents view is offered only when the place advertises it: a Studio without it is the shell alone", () => {
  // A loopback-only Studio answers agents { watch: null, type: null }.
  const local = { terminal: "/terminal/", team: null, agents: { watch: null, type: null } };
  assert.equal(T.agentsOf(local), null);
  assert.deepEqual(T.availOf(local), { shell: true, agents: false, herdr: false });
  assert.equal(T.modeFor("agents", T.availOf(local)), "shell", "#agents falls back to the shell");
  for (const bad of [
    { watch: "https://x.invalid/agents/" },
    { watch: "/a/../b/" },
    { watch: 7 },
    "x",
  ])
    assert.equal(T.agentsOf({ agents: bad }), null, JSON.stringify(bad));
  const hosted = { terminal: "/terminal/", agents: AGENTS };
  assert.deepEqual(T.agentsOf(hosted), AGENTS);
  assert.deepEqual(T.agentsOf({ agents: { watch: "/agents/watch/", type: null } }), {
    watch: "/agents/watch/",
    type: null,
  });
  assert.deepEqual(T.availOf(hosted), { shell: true, agents: true, herdr: false });
  assert.equal(T.modeFor("agents", T.availOf(hosted)), "agents");
  assert.match(T.stateHtml("open", { mode: "shell", both: true }), /data-act="mode"/);
  assert.deepEqual(T.availOf(hosted, "#agents&only=agents"), {
    shell: false,
    agents: true,
    herdr: false,
  });
});

test("the team's terminal opens only when there is neither a terminal of your own nor the agents view", () => {
  assert.equal(T.teamOf({ terminal: null, team: "/team/", agents: null }), "/team/");
  assert.equal(T.teamOf({ terminal: "/terminal/", team: "/team/" }), null);
  assert.equal(T.teamOf({ team: "/team/", agents: AGENTS }), null);
  assert.equal(T.teamOf({ team: "/elsewhere/" }), null);
  assert.match(T.stateHtml("open", { team: true }), /data-view="team"/);
});

test("a tile's frame is the advertised watch or type path with the terminal id; nothing else is ever built", () => {
  assert.equal(
    T.tileUrl(AGENTS, T1),
    `/agents/watch/?arg=${T1}&disableReconnect=true&disableLeaveAlert=true`,
  );
  assert.equal(
    T.tileUrl(AGENTS, T1, "type"),
    `/agents/type/?arg=${T1}&arg=type&disableReconnect=true&disableLeaveAlert=true`,
  );
  assert.equal(
    T.tileUrl(AGENTS, T1, "watch", "qitem:fix-1"),
    `/agents/watch/?arg=qitem%3Afix-1&arg=${T1}&disableReconnect=true&disableLeaveAlert=true`,
  );
  assert.equal(T.tileUrl({ watch: "/agents/watch/", type: null }, T1, "type"), null);
  for (const bad of ["x", "term_xyz", "../term_1"]) assert.equal(T.tileUrl(AGENTS, bad), null, bad);
  assert.equal(T.tileUrl(AGENTS, T1, "sudo"), null);
  assert.equal(T.tileUrl(AGENTS, T1, "watch", "qitem:../x"), null);
});

test("the agents list: a read list makes tiles (members without a terminal kept), anything else is unread, never 'none'", () => {
  const r = T.terminalsOf({
    status: 200,
    body: {
      terminals: [
        { seat: "app.builder", session: "app-builder@rig1", terminal_id: T1, state: "working" },
        { seat: "app.checker", terminal_id: null, state: "idle" },
        { seat: "x.bad", terminal_id: "not-a-terminal" },
      ],
      ambiguous: ["ops.lead"],
    },
  });
  assert.equal(r.read, true);
  assert.deepEqual(
    r.terminals.map((t) => [t.key, t.name, !!t.unavailable]),
    [
      [T1, "app-builder@rig1", false],
      ["seat:app.checker", "app.checker", true],
      ["ambiguous:ops.lead", "ops.lead", true],
    ],
  );
  for (const bad of [
    { status: 503, body: { ok: false } },
    { status: 200, body: {} },
    { status: 0 },
  ])
    assert.equal(T.terminalsOf(bad).read, false);
  assert.equal(
    T.terminalsOf({ status: 503, body: { code: "task_views_unsupported" } }).unsupported,
    true,
  );
});

test("a tile that closed: typing goes back to Watch saying why; a changed terminal reads the list again", () => {
  assert.equal(T.closeReasonOf(["terminal is in use elsewhere"]), "inuse");
  assert.equal(T.afterClose("inuse", "type").next, "watch");
  assert.equal(T.afterClose("changed", "watch").next, "list");
  assert.equal(T.afterClose(null, "watch").next, "stay");
  assert.equal(T.capFor(1300, 900), 4);
  assert.equal(T.capFor(0, 900), null);
});

test("Herdr is its own view wherever the Studio serves /team/ beside a terminal of your own: #herdr opens it, and the switch offers it", () => {
  // A Studio on this computer with Herdr and ttyd installed: its own shell, and /team/ attached to this computer's Herdr session.
  const here = {
    profile: "local",
    terminal: "/terminal/",
    team: "/team/",
    agents: { watch: null, type: null },
  };
  assert.equal(T.herdrOf(here), "/team/");
  assert.equal(T.herdrOf({ team: "/elsewhere/" }), null);
  assert.equal(T.herdrOf({ team: "https://x.invalid/team/" }), null);
  assert.deepEqual(T.availOf(here), { shell: true, agents: false, herdr: true });
  // No terminal of your own: /team/ is already the page's shell view (teamOf), so it isn't offered twice.
  assert.deepEqual(T.availOf({ terminal: null, team: "/team/", agents: null }), {
    shell: true,
    agents: false,
    herdr: false,
  });
  assert.equal(T.askedOf("#herdr"), "herdr");
  assert.equal(T.askedOf("#agents&view=qitem:q1"), "agents");
  assert.equal(T.askedOf(""), "shell");
  assert.equal(T.modeFor("herdr", T.availOf(here)), "herdr");
  assert.equal(
    T.modeFor("herdr", { shell: true, agents: false, herdr: false }),
    "shell",
    "#herdr without Herdr falls back to the shell",
  );
  const open = T.stateHtml("open", { mode: "herdr", choices: ["shell", "herdr"] });
  assert.match(open, /data-state="open" data-mode="herdr"/);
  assert.ok(open.includes(T.HERDR_LINE.replace(/'/g, "&#39;")));
  // Shared with a desktop Herdr, which fits the smaller screen: said once, beside the view.
  assert.ok(open.includes(`${T.HERDR_ENDS} ${T.HERDR_SIZE}`.replace(/'/g, "&#39;")));
  assert.match(open, /data-act="mode"[^>]*data-mode="shell"[^>]*>Your terminal</);
  assert.match(open, /aria-pressed="true" data-mode="herdr">Herdr</);
  assert.match(
    T.stateHtml("open", { mode: "shell", choices: ["shell", "herdr"] }),
    /data-mode="herdr">Herdr</,
    "and from the shell",
  );
  assert.doesNotMatch(
    T.stateHtml("open", { mode: "shell", choices: ["shell"] }),
    /data-act="mode"/,
    "one view: no switch",
  );
});

test("Full screen: on its own page it asks the browser for full screen with the keyboard, inside Studio it opens the page on its own first", () => {
  // Keys like Ctrl+W, T and N reach a terminal only through the Keyboard Lock API, in full screen, on a top-level page.
  const top = T.fullscreenHtml({ framed: false, lockable: true });
  assert.match(top, /data-act="fullscreen"/);
  assert.ok(top.includes(T.FULL_KEYS.replace(/'/g, "&#39;")));
  const framed = T.fullscreenHtml({
    framed: true,
    lockable: true,
    href: "/surfaces/terminal.html#herdr",
  });
  assert.match(framed, /<a [^>]*href="\/surfaces\/terminal\.html#herdr"[^>]*target="_blank"/);
  assert.doesNotMatch(
    framed,
    /data-act="fullscreen"/,
    "full screen and the keyboard need the page on its own",
  );
  // A browser without keyboard lock (Safari, Firefox): full screen still works, and the page says which keys stay the browser's.
  const noLock = T.fullscreenHtml({ framed: false, lockable: false });
  assert.match(noLock, /data-act="fullscreen"/);
  assert.ok(noLock.includes(T.FULL_NO_LOCK.replace(/'/g, "&#39;")));
  assert.match(
    T.stateHtml("open", {
      mode: "herdr",
      choices: ["shell", "herdr"],
      full: { framed: false, lockable: true },
    }),
    /data-act="fullscreen"/,
  );
  assert.match(
    T.stateHtml("open", { mode: "shell", full: { framed: false, lockable: true } }),
    /data-act="fullscreen"/,
    "the shell too",
  );
  assert.doesNotMatch(
    T.stateHtml("open", { mode: "agents", both: true, full: { framed: false, lockable: true } }),
    /data-act="fullscreen"/,
    "not the agents' tiles",
  );
});

// ---- the page ----

const place = (o = {}) => ({
  status: 200,
  body: {
    profile: "local",
    terminal: "/terminal/",
    team: null,
    agents: { watch: null, type: null },
    ...o,
  },
});
const answers = (places, list = null) => {
  let i = 0;
  return (url) => {
    if (url === "/api/studio/place") return places[Math.min(i++, places.length - 1)];
    if (url.startsWith("/api/agents/terminals")) return list;
    throw new Error(`unexpected request ${url}`);
  };
};

test("page, no agents view advertised: the shell alone, and it never asks for the agents list (even with #agents)", async () => {
  for (const hash of ["", "#agents"]) {
    const p = await runPage(answers([place()]), { hash });
    assert.equal(p.nodes.screen.children.length, 1, hash);
    assert.equal(p.nodes.screen.children[0].tagName, "IFRAME");
    assert.equal(p.nodes.screen.children[0].src, "/terminal/");
    assert.match(p.nodes.status.innerHTML, /data-state="open" data-mode="shell"/);
    assert.doesNotMatch(p.nodes.status.innerHTML, /data-act="mode"|Agents/, "no switch");
    assert.deepEqual(p.fetched, ["/api/studio/place"], "only the place");
  }
});

test("page: a place that names /terminal/ opens it in a frame; when the place stops naming it, the frame goes and the page says so", async () => {
  const p = await runPage(
    answers([place(), { status: 500, body: null }, place({ terminal: null })]),
  );
  assert.equal(p.nodes.screen.children.length, 1);
  assert.equal(p.nodes.screen.children[0].src, "/terminal/");
  assert.match(p.nodes.status.innerHTML, /data-state="open"/);
  await p.tick();
  assert.equal(p.nodes.screen.children.length, 1, "a check that didn't answer leaves it open");
  await p.tick();
  assert.equal(p.nodes.screen.children.length, 0);
  assert.match(p.nodes.status.innerHTML, /data-state="notset"/);
});

test("page: not set up opens nothing and offers Check again; an unanswered check says so; a refused sign-in says so", async () => {
  const a = await runPage(
    answers([
      place({ terminal: null, terminals: { terminal: { reason: "Set STUDIO_TERMINAL_SOCKET." } } }),
    ]),
  );
  assert.equal(a.nodes.screen.children.length, 0);
  assert.match(a.nodes.status.innerHTML, /Set STUDIO_TERMINAL_SOCKET\./);
  const b = await runPage(answers([{ status: 0, body: null }]));
  assert.match(b.nodes.status.innerHTML, /data-state="unread"/);
  const c = await runPage(
    answers([
      place(),
      { status: 403, body: { ok: false }, headers: { "x-openrig-front-door": "closed" } },
    ]),
  );
  await c.tick();
  assert.equal(c.nodes.screen.children.length, 0);
  assert.match(c.nodes.status.innerHTML, /data-state="refused"/);
});

test("page, agents advertised: #agents shows a tile per agent from the list, each framing the advertised watch path", async () => {
  const list = {
    status: 200,
    body: {
      terminals: [
        { seat: "app.builder", session: "app-builder@rig1", terminal_id: T1, state: "working" },
        { seat: "app.checker", terminal_id: T2, state: "idle" },
        { seat: "app.planner", terminal_id: null, state: "idle" },
      ],
      ambiguous: [],
    },
  };
  const p = await runPage(answers([place({ profile: "hosted", agents: AGENTS })], list), {
    hash: "#agents",
  });
  assert.ok(p.fetched.includes("/api/agents/terminals"), "the list was read");
  assert.match(p.nodes.status.innerHTML, /data-state="open" data-mode="agents"/);
  assert.match(p.nodes.status.innerHTML, /data-act="mode"/, "both set up: the switch");
  const view = p.nodes.screen.children.find((c) => c.id === "agents");
  assert.ok(view, "the agents view");
  const frames = all(view).filter((e) => e.tagName === "IFRAME");
  assert.deepEqual(
    frames.map((f) => f.src),
    [T1, T2].map((id) => T.tileUrl(AGENTS, id)),
  );
  const heads = all(view)
    .filter((e) => /class="tile-head"/.test(e.markup ?? ""))
    .map((e) => e.markup);
  assert.equal(heads.length, 3, "two terminals and the member without one");
  assert.match(heads[0], /app-builder@rig1.*working.*You&#39;re watching/);
  assert.match(heads[0], /data-act="type"/, "a type path is advertised, so Type is offered");
  assert.match(heads.join(""), /app\.planner.*Not available in the terminal view yet\./);
  // Watch only where the place gives no type path.
  const q = await runPage(
    answers([place({ agents: { watch: "/agents/watch/", type: null } })], list),
    { hash: "#agents" },
  );
  const qh = all(q.nodes.screen)
    .filter((e) => /class="tile-head"/.test(e.markup ?? ""))
    .map((e) => e.markup);
  assert.doesNotMatch(qh.join(""), /data-act="type"/);
});

test("page, agents advertised but no terminal: the agents view opens without #agents; an unreadable list keeps saying so", async () => {
  const p = await runPage(
    answers([place({ terminal: null, agents: AGENTS })], {
      status: 503,
      body: { ok: false },
    }),
  );
  assert.match(p.nodes.status.innerHTML, /data-mode="agents"/);
  const grid = all(p.nodes.screen).find((e) => e.id === "tiles");
  assert.match(grid.innerHTML, /Couldn&#39;t read the agents&#39; terminals just now\./);
});

test("page, a Studio on this computer with Herdr: the shell opens as before and offers Herdr; #herdr opens /team/ full height", async () => {
  const withHerdr = place({ team: "/team/" });
  const p = await runPage(answers([withHerdr]));
  assert.equal(p.nodes.screen.children.length, 1);
  assert.equal(p.nodes.screen.children[0].src, "/terminal/");
  assert.match(p.nodes.status.innerHTML, /data-mode="herdr">Herdr</, "the switch offers Herdr");
  const h = await runPage(answers([withHerdr]), { hash: "#herdr" });
  assert.equal(h.nodes.screen.children.length, 1);
  assert.equal(h.nodes.screen.children[0].tagName, "IFRAME");
  assert.equal(h.nodes.screen.children[0].src, "/team/");
  assert.equal(h.nodes.screen.children[0].title, "Herdr");
  assert.match(h.nodes.status.innerHTML, /data-state="open" data-mode="herdr"/);
  // The switch to the shell keeps Herdr's frame, let go (blank, so a desktop Herdr gets its size back), and adds the shell beside it.
  await h.nodes.status.listeners.click({
    target: { closest: () => ({ dataset: { act: "mode", mode: "shell" } }) },
  });
  await h.settle();
  const frames = h.nodes.screen.children.filter((c) => c.tagName === "IFRAME");
  assert.deepEqual(
    frames.map((f) => [f.src, f.hidden]),
    [
      ["about:blank", true],
      ["/terminal/", false],
    ],
  );
  // No Herdr here: #herdr is the shell, with no switch.
  const none = await runPage(answers([place()]), { hash: "#herdr" });
  assert.equal(none.nodes.screen.children[0].src, "/terminal/");
  assert.doesNotMatch(none.nodes.status.innerHTML, /data-act="mode"/);
});

test("Herdr is held only while its view is on screen: another view in front, a page in the background, a hidden page or a frame with no width lets it go", () => {
  const on = { mode: "herdr", hidden: false, pageHidden: false, width: 1200 };
  assert.equal(T.herdrHeld(on), true);
  assert.equal(
    T.herdrHeld({ ...on, width: undefined }),
    true,
    "a width that can't be read isn't taken as hidden",
  );
  assert.equal(T.herdrHeld({ ...on, mode: "shell" }), false, "your terminal in front");
  assert.equal(T.herdrHeld({ ...on, hidden: true }), false, "the deployment hid the page");
  assert.equal(T.herdrHeld({ ...on, pageHidden: true }), false, "the tab is in the background");
  assert.equal(
    T.herdrHeld({ ...on, width: 0 }),
    false,
    "Studio keeps the app's frame, hidden, behind another app",
  );
});

test("page: Herdr lets go when it isn't on screen, so a desktop Herdr gets its size back, and attaches again on return", async () => {
  const h = await runPage(answers([place({ team: "/team/" })]), { hash: "#herdr" });
  const herdr = () => h.nodes.screen.children.find((c) => c.dataset?.mode === "herdr");
  assert.equal(herdr().src, "/team/");
  // Your terminal in front: Herdr's connection ends (its frame goes blank), the frame stays for the way back.
  await h.nodes.status.listeners.click({
    target: { closest: () => ({ dataset: { act: "mode", mode: "shell" } }) },
  });
  await h.settle();
  assert.equal(herdr().src, "about:blank");
  await h.nodes.status.listeners.click({
    target: { closest: () => ({ dataset: { act: "mode", mode: "herdr" } }) },
  });
  await h.settle();
  assert.equal(herdr().src, "/team/", "back to Herdr: attached again");
  // The tab goes to the background, and comes back.
  h.ctx.document.hidden = true;
  await h.listeners["document:visibilitychange"]();
  await h.settle();
  assert.equal(herdr().src, "about:blank");
  h.ctx.document.hidden = false;
  await h.listeners["document:visibilitychange"]();
  await h.settle();
  assert.equal(herdr().src, "/team/");
});

// Studio's "Open in" › Herdr in Studio sends #herdr&rig=<rig>&seat=<agent>: once Herdr's view is up, that rig or agent is opened in it.
test("herdrTarget reads a rig, or one agent of it, from #herdr; a bad name opens nothing rather than more", () => {
  assert.deepEqual(T.herdrTarget("#herdr&rig=team&seat=lead%40team"), {
    rig: "team",
    seat: "lead@team",
  });
  assert.deepEqual(T.herdrTarget("#herdr&rig=team&seat=lead@team"), {
    rig: "team",
    seat: "lead@team",
  });
  assert.deepEqual(T.herdrTarget("#herdr&rig=research"), { rig: "research" });
  for (const h of [
    "#herdr",
    "#herdr&seat=lead@team",
    "#herdr&rig=../x",
    "#herdr&rig=team&seat=lead",
    "#herdr&rig=team&seat=a%20b@team",
    "#herdr&rig=%E0%A4%A",
    "#agents&rig=team",
    "",
  ])
    assert.equal(T.herdrTarget(h), null, h);
});

test("openInHerdr asks again while Herdr's server is starting, then says what it did; another failure or no answer in time is said", async () => {
  const sleep = async () => {};
  const bodies = [];
  let n = 0;
  const said = await T.openInHerdr(
    { rig: "team", seat: "lead@team" },
    async (b) => {
      bodies.push(b);
      n++;
      return n < 3
        ? { ok: false, kind: "herdr_down" }
        : { ok: true, opened: 1, absent: 0, focused: true };
    },
    { sleep },
  );
  assert.equal(said, T.HERDR_OPEN_WORDS.focused("lead"));
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies[0], { rig: "team", seat: "lead@team", inStudio: true });
  assert.equal(
    await T.openInHerdr(
      { rig: "team", seat: "lead@team" },
      async () => ({ ok: true, opened: 1, absent: 0, focused: false }),
      { sleep },
    ),
    "Opened lead in Herdr, in its own space.",
  );
  assert.equal(
    await T.openInHerdr(
      { rig: "team", seat: "lead@team" },
      async () => ({ ok: true, opened: 0, absent: 1, focused: false }),
      { sleep },
    ),
    T.HERDR_OPEN_WORDS.notRunning("lead"),
  );
  assert.equal(
    await T.openInHerdr({ rig: "research" }, async () => ({ ok: true, opened: 4, absent: 0 }), {
      sleep,
    }),
    "Opened research in Herdr.",
  );
  assert.equal(
    await T.openInHerdr(
      { rig: "team" },
      async () => ({ ok: false, why: "That isn't a rig on this machine." }),
      { sleep },
    ),
    "Herdr couldn't open it: That isn't a rig on this machine.",
  );
  let tries = 0;
  assert.equal(
    await T.openInHerdr(
      { rig: "team" },
      async () => {
        tries++;
        return null;
      },
      { sleep, tries: 4 },
    ),
    T.HERDR_OPEN_WORDS.late,
  );
  assert.equal(tries, 4, "no answer is asked again too, up to the limit");
});

// Walked with Herdr 0.9.5: opening a rig already open in Herdr answered { ok: true, opened: 0, absent: 0 } and
// brought its space to the front, yet the page said the rig "isn't running". Only agents that weren't running (absent) mean that.
test("a rig already open in Herdr is said to be in front, and only a rig with no running agents is said not to be running", async () => {
  const sleep = async () => {};
  const rigSaid = (answer) => T.openInHerdr({ rig: "starter" }, async () => answer, { sleep });
  assert.equal(
    await rigSaid({ ok: true, opened: 0, absent: 0 }),
    "starter was already open in Herdr. It's in front now.",
  );
  assert.equal(await rigSaid({ ok: true, opened: 2, absent: 0 }), "Opened starter in Herdr.");
  assert.equal(
    await rigSaid({ ok: true, opened: 1, absent: 1 }),
    "Opened starter in Herdr. Some of its agents weren't running, so they're not in it.",
  );
  assert.equal(
    await rigSaid({ ok: true, opened: 0, absent: 2 }),
    T.HERDR_OPEN_WORDS.notRunning("starter"),
  );
});

test("what the open did is said under Herdr's view, and nowhere else", () => {
  const open = T.stateHtml("open", {
    mode: "herdr",
    choices: ["shell", "herdr"],
    said: "Opened lead in Herdr, in its own space.",
  });
  assert.match(
    open,
    /<p class="meta" role="status" data-herdr-said>Opened lead in Herdr, in its own space\.<\/p>/,
  );
  assert.doesNotMatch(
    T.stateHtml("open", { mode: "herdr", choices: ["shell", "herdr"] }),
    /data-herdr-said/,
  );
  // stateHtml says whatever it's given; the page passes it only for Herdr's view, the team's terminal, or while Herdr starts.
  assert.match(
    T.stateHtml("open", {
      mode: "shell",
      choices: ["shell", "herdr"],
      said: T.HERDR_OPEN_WORDS.starting,
    }),
    /data-herdr-said>Starting Herdr on this computer\. It opens here in a moment\.<\/p>/,
  );
  // The team's terminal (no terminal of your own: it's Herdr's session) says it too.
  assert.match(
    T.stateHtml("open", { mode: "shell", team: true, said: "Opened research in Herdr." }),
    /data-herdr-said>Opened research in Herdr\.<\/p>/,
  );
});

test("the page opens what #herdr asks once Herdr's view has loaded, and again for a new address while it's open", async () => {
  const { HTML } = await import("./terminal-page.mjs");
  assert.match(
    HTML,
    /herdrFrame\.addEventListener\("load", \(\) => \{ if \(herdrFrame\?\.src !== "about:blank"\) \{ reload\(g\); void openAsked\(g\); \} \}\);/,
  );
  assert.match(
    HTML,
    /if \(T\.asksHerdr\(location\.hash\) && state === "open" && \(\(mode === "herdr" && herdrFrame\) \|\| \(team && shellFrame\)\)\) return void openAsked\(gen\);/,
  );
  // The team's terminal is Herdr's session too (no terminal of your own beside it).
  assert.match(
    HTML,
    /shellFrame\.addEventListener\("load", \(\) => \{ reload\(g\); if \(team\) void openAsked\(g\); \}\);/,
  );
  assert.match(HTML, /fetch\("\/api\/studio\/terminal\/open-all", \{ method: "POST"/);
  assert.match(HTML, /said: mode === "herdr" \|\| team \|\| herdrStarting \? herdrSaid : ""/);
  // Herdr in Studio asked while Herdr isn't running: Studio starts it (the open, inStudio), the page says so and waits for Herdr's view.
  assert.match(
    HTML,
    /if \(T\.asksHerdr\(location\.hash\) && !avail\.herdr && avail\.shell\) void startHerdr\(g\);/,
  );
  assert.match(HTML, /const HERDR_START_MS = 30000;/);
  assert.match(HTML, /herdrSaid = T\.HERDR_OPEN_WORDS\.starting;/);
  assert.match(
    HTML,
    /if \(p\.status === 200 && T\.availOf\(p\.body, location\.hash\)\.herdr\) \{[^]*?return openMode\("herdr", g, p\.body\);/,
  );
});
