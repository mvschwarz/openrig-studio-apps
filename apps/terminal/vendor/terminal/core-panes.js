// The Terminal app's agents view on an OpenRig Core Studio: every agent's terminal on one screen, a tab per rig, pages of 16, a
// near-square grid of equal panes. The layout is Core's own plan for each rig, read through the Studio; each pane is the Studio's own
// terminal for that agent, with its Watch and Type rules. The Terminal page mounts it in its agents view (mountCorePanes) and unmounts
// it when that view goes; one view at a time. This is Studio's own terminal view: it is never called Herdr ("Open in Herdr" opens the
// person's own Herdr). Not Prettier-formatted: its tests read its structure as text, as the pages' tests do.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import { W, rigsOf, rectsOf, panesOf, nameOf, pageOf, typeWhy, routeOf, hashOf, hashMove, changedSeats, applyOp, paneNext } from "/vendor/terminal/panes-layout.js?v=ba1cfdd74bc45860f8154b62bca0a88d0f26554ce623eb237a3891eda53848f2";
import { termConnection } from "/vendor/terminal/term-socket.js?v=63212a93f6201c2736b9326e9251045e841d1670194aa6bbcabad91f0cb583f3";

const SURFACE = "terminal";
/** The view's own elements, made by mountCorePanes in its container (never page-level ids: the Terminal page has its own). */
let el = {};
const $ = (id) => el[id];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const api = async (p, opts) => { try { const r = await fetch(p, { cache: "no-store", ...opts }); return { status: r.status, body: await r.json().catch(() => null) }; } catch { return { status: 0, body: null }; } };
const phone = () => matchMedia("(max-width: 760px)").matches;
// The address (#agents&rig=…&seat=…): the frame's own, else the Studio page's around it (links to this view put it there; the frame is
// this Studio's own page, so it can read it). A Studio that passes the address into the frame needs only the first.
const outer = () => { try { return window.parent !== window ? window.parent.location.hash : ""; } catch { return ""; } };
const wanted = () => routeOf(location.hash.length > 1 ? location.hash : outer());
let MONO = "ui-monospace, Menlo, monospace";

const state = { agents: [], rigs: [], layout: null, rig: "", page: 0, seat: "", focus: "", typing: "" };
/** Live panes by seat: { el, term, conn, info, pane, ro } — a pane keeps its terminal across re-plans. */
const live = new Map();

function say(html) { $("grid").innerHTML = `<p class="say">${html}</p>`; for (const s of [...live.keys()]) drop(s); }

async function coreStudio() {
  const r = await api("/api/studio/agents");
  state.agents = Array.isArray(r.body?.agents) ? r.body.agents : [];
  state.rigs = rigsOf(state.agents);
  const want = wanted();
  if (!state.rig) state.rig = state.rigs.some((x) => x.rig === want.rig) ? want.rig : state.rigs[0]?.rig ?? "";
  if (!state.seat && want.seat) state.seat = want.seat;
  drawRigs();
  if (!state.rigs.length) return say(esc(W.noRigs));
  await loadLayout({ page: want.page });
}

function drawRigs() {
  $("rigs").innerHTML = state.rigs.map((r) => `<button class="btn" type="button" role="tab" data-rig="${esc(r.rig)}" aria-pressed="${r.rig === state.rig}">${esc(r.rig)}<span class="n">${r.running}/${r.agents}</span></button>`).join("");
}

// The latest page asked for (an address, a rig's link) while a layout loads: the read that lands applies it, so a newer ask is never
// overwritten by an older request's page.
let pageIntent = null;
async function showRig(rig, { seat = "", focus = false, page = null } = {}) {
  if (rig !== state.rig) { state.rig = rig; state.layout = null; state.typing = ""; pageIntent = null; for (const s of [...live.keys()]) drop(s); }
  state.seat = seat; state.focus = focus ? seat : "";
  drawRigs(); await loadLayout({ page });
}

let layoutGen = 0;
async function loadLayout({ page } = {}) {
  if (!state.rig) return;
  if (page !== undefined && page !== null) pageIntent = page;
  if (!state.layout) $("grid").innerHTML = `<p class="say">${esc(W.loading)}</p>`;
  // An answer for a rig that's no longer selected, or from an older request, is dropped before it's drawn.
  const rig = state.rig, gen = ++layoutGen;
  const r = await api(`/api/studio/terminal/layout?${new URLSearchParams({ rig })}`);
  if (rig !== state.rig || gen !== layoutGen) return;
  if (r.status !== 200 || !r.body?.ok) {
    if (!state.layout) say(`${esc(r.body?.why || W.unread)} <button class="btn" type="button" data-retry>${esc(W.again)}</button>`);
    return;
  }
  const before = state.layout;
  state.layout = r.body;
  for (const s of changedSeats(before, r.body).removed) drop(s);
  const n = r.body.pages.length;
  // A seat named in the link decides the page it's on; a page-only link still opens its page.
  const seatShown = !!state.seat && r.body.pages.some((pg) => panesOf(pg).some((x) => x.seat === state.seat));
  const asked = pageIntent;
  pageIntent = null;
  state.page = Math.min(Math.max(0, seatShown ? pageOf(r.body, state.seat) : asked ?? state.page), Math.max(0, n - 1));
  draw();
}

function draw() {
  const L = state.layout; if (!L) return;
  const pages = L.pages.length;
  $("pages").innerHTML = pages > 1 ? `${esc(W.page(state.page + 1, pages))} ${L.pages.map((_, i) => `<button class="btn" type="button" data-page="${i}" aria-pressed="${i === state.page}">${i + 1}</button>`).join("")}` : "";
  const page = L.pages[state.page];
  const rects = rectsOf(page?.root);
  const panes = rects.filter((x) => x.node.type === "pane");
  // An enlarged pane whose seat isn't on this page is let go, so a page change or a refresh never hides every pane.
  if (state.focus && !panes.some((x) => x.node.seat === state.focus)) state.focus = "";
  const gone = (L.absent ?? []).map((a) => nameOf(a.seat, state.agents));
  $("absent").textContent = gone.length ? W.absent(gone.join(", ")) : "";
  // A rig whose agents are all stopped: say so (and who isn't shown), never "no rig".
  if (!panes.length) { say(esc(W.rigQuiet(state.rig))); $("strip").innerHTML = ""; return; }
  const grid = $("grid");
  if (grid.querySelector(".say")) grid.innerHTML = "";
  const shown = new Set();
  for (const rc of rects) {
    const n = rc.node, key = n.type === "pane" ? n.seat : `blank-${rc.x}-${rc.y}`;
    let el = n.type === "pane" ? live.get(n.seat)?.el : grid.querySelector(`[data-blank="${CSS.escape(key)}"]`);
    if (!el) el = n.type === "pane" ? mountPane(n) : Object.assign(document.createElement("div"), { className: "pane blank", innerHTML: '<div class="box"></div>' });
    if (n.type !== "pane") el.dataset.blank = key;
    const big = state.focus && n.seat === state.focus;
    Object.assign(el.style, big ? { left: "0", top: "0", width: "100%", height: "100%" } : { left: `${rc.x * 100}%`, top: `${rc.y * 100}%`, width: `${rc.w * 100}%`, height: `${rc.h * 100}%` });
    el.classList.toggle("focus", !!big); el.hidden = !!state.focus && !big;
    if (!el.isConnected) grid.append(el);
    shown.add(el);
  }
  for (const el of [...grid.children]) if (!shown.has(el)) { if (el.dataset.seat) drop(el.dataset.seat); else el.remove(); }
  // A phone: one pane, chosen from the strip (the seat asked for, else the first).
  const seats = panes.map((x) => x.node.seat);
  if (!seats.includes(state.seat)) state.seat = seats[0];
  $("strip").innerHTML = seats.map((s) => `<button class="btn" type="button" data-show="${esc(s)}" aria-pressed="${s === state.seat}">${esc(nameOf(s, state.agents))}</button>`).join("");
  for (const [s, p] of live) p.el.classList.toggle("shown", s === state.seat);
  // A typing pane that's no longer shown (another pane large, or another on a phone's strip) goes back to Watch: nothing types unseen.
  const tp = live.get(state.typing);
  if (tp && (tp.el.hidden || (phone() && state.typing !== state.seat))) { state.typing = ""; connect(tp, false); }
  const addr = addressOf({ rig: state.rig, seat: state.seat, page: state.page });
  if (location.hash !== addr) history.replaceState(null, "", addr);
  requestAnimationFrame(() => { for (const p of live.values()) fit(p); });
}

// ---- one pane: the Studio's own terminal for that agent
function agentOf(seat) { return state.agents.find((a) => a.id === seat); }
function mountPane(n) {
  const name = nameOf(n.seat, state.agents), a = agentOf(n.seat);
  const el = document.createElement("div");
  el.className = "pane"; el.dataset.seat = n.seat;
  el.innerHTML = `<div class="box"><div class="head"><span class="dot ${esc(a?.state === "running" ? "running" : a?.about?.needsInput || a?.about?.signinNeeded ? "attention" : "")}"></span>`
    + `<b title="${esc(n.seat)}">${esc(name)}</b><span class="sp"></span>`
    + `<button class="btn" type="button" data-mode="watch" aria-pressed="true">${esc(W.watch)}</button><button class="btn" type="button" data-mode="type" aria-pressed="false">${esc(W.type)}</button>`
    + `<a href="/agents/${encodeURIComponent(n.seat)}" target="_top">${esc(W.open)}</a></div>`
    + (n.remote ? `<div class="remote">${esc(W.remote)}</div>` : `<div class="term"></div>`)
    + `<div class="note" role="status" hidden></div></div>`;
  const p = { el, term: null, conn: null, info: null, pane: n, ro: null, name, dead: false };
  live.set(n.seat, p);
  // A seat in Core's plan that isn't one of this Studio's agents (a plain terminal seat): say what it is, never "not on this machine".
  if (!a && !n.remote) note(p, esc(W.plain(name)));
  else if (!n.remote) start(p);
  return el;
}

async function start(p) {
  const r = await api(`/api/studio/agents/${encodeURIComponent(p.pane.seat)}/terminal`);
  // This very pane, not just its seat: a pane dropped and drawn again while this read ran is a new pane with its own start.
  if (live.get(p.pane.seat) !== p) return;
  p.info = r.body ?? {};
  // A Studio that answers but streams no terminal here (no live terminals): say that, not "another machine".
  // An agent that isn't running answers the same way, so its pane counts as not live: follow() draws it again when the agent starts.
  if (r.status === 200 && !p.info.ws) {
    const running = !!agentOf(p.pane.seat)?.capabilities?.terminal;
    p.dead = !running; note(p, esc(running ? W.noLive(p.name) : W.notRunning(p.name))); return;
  }
  if (r.status !== 200 || !p.info.ws) { p.dead = r.status !== 200; note(p, esc(r.body?.why || W.noTerminals)); return; }
  const g = p.info.geometry, cols = Number(g?.cols) || 90, rows = Number(g?.rows) || 30;
  // Global from xterm.js (vendored, loaded before this module).
  p.term = new window.Terminal({ cols, rows, disableStdin: true, convertEol: false, cursorBlink: false, cursorStyle: "block", scrollback: 2000,
    fontFamily: MONO, fontSize: 12, lineHeight: 1, theme: { background: "#0d0d0c", foreground: "#e6e3dc" } });
  p.term.open(p.el.querySelector(".term"));
  connect(p, false);
  p.ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => fit(p)) : null;
  p.ro?.observe(p.el.querySelector(".term"));
  fit(p);
  followSize(p);
}

/** The agent's own terminal size, followed as an agent's Terminal tab follows it: every 3 s while the pane is shown, a resize redraws the
 *  pane at the new size (and refits its font), so a resized agent never wraps garbled here. */
function followSize(p) {
  p.sizeTimer = setTimeout(async () => {
    if (live.get(p.pane.seat) !== p) return;
    if (!document.hidden && !p.el.hidden && p.el.offsetParent !== null) {
      const r = await api(`/api/studio/agents/${encodeURIComponent(p.pane.seat)}/terminal-size`);
      if (live.get(p.pane.seat) !== p) return;
      const cols = Number(r.body?.geometry?.cols), rows = Number(r.body?.geometry?.rows);
      if (Number.isInteger(cols) && Number.isInteger(rows) && cols >= 2 && rows >= 2 && cols <= 1000 && rows <= 500 && (cols !== p.term.cols || rows !== p.term.rows)) {
        // A fresh screen at the new size: what was drawn at the old width would stay, since the agent's redraw sends only its changes.
        p.term.resize(cols, rows); p.term.reset(); p.conn?.reconnect(); fit(p);
      }
    }
    followSize(p);
  }, 3000);
}

/** Type or Watch: a new socket either way, so input is taken only by a socket opened for typing (term-socket.js). */
function connect(p, typing) {
  p.conn?.close();
  p.term.options.disableStdin = !typing; p.term.options.cursorBlink = typing;
  p.conn = termConnection({
    connect: () => new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${p.info.ws}`),
    term: p.term, typing,
    onState: (s, info) => {
      if (live.get(p.pane.seat) !== p) return;
      p.dead = s !== "open" && s !== "connecting";
      if (s === "open") { note(p, ""); return; }
      if (s === "connecting") { note(p, esc(W.connecting)); return; }
      note(p, `<span>${esc(info?.everOpened ? W.down(p.name) : W.never(p.name))}</span><button class="btn" type="button" data-reconnect>${esc(W.reconnect)}</button>`);
    },
  });
  p.el.classList.toggle("typing", typing);
  for (const b of p.el.querySelectorAll("[data-mode]")) b.setAttribute("aria-pressed", String((b.dataset.mode === "type") === typing));
}

/** An agent that stopped while typing: Core refuses any socket to it, so close it rather than open a Watch one that fails ("didn't
 *  open" over the reason). The pane shows Watch and why, and counts as not live, so follow() draws it again once the agent runs. */
function stopped(p) {
  p.conn?.close(); p.conn = null; p.dead = true;
  if (p.term) { p.term.options.disableStdin = true; p.term.options.cursorBlink = false; }
  p.el.classList.remove("typing");
  for (const b of p.el.querySelectorAll("[data-mode]")) b.setAttribute("aria-pressed", String(b.dataset.mode !== "type"));
  note(p, esc(W.quit(p.name)));
}

function note(p, html) { const n = p.el.querySelector(".note"); n.innerHTML = html; n.hidden = !html; }

/** The terminal at the agent's own size, scaled to the pane: the font shrinks or grows so the whole screen fits (4-15 px). On a phone it
 *  stays readable (9 px at least) and the pane scrolls sideways, as an agent's Terminal tab does. */
function fit(p) {
  if (!p.term) return;
  const box = p.el.querySelector(".term"), scr = p.el.querySelector(".xterm-screen");
  if (!box || !scr || !box.clientWidth || !scr.clientWidth) return;
  const f = p.term.options.fontSize, k = Math.min((box.clientWidth - 4) / scr.clientWidth, (box.clientHeight - 4) / scr.clientHeight);
  const next = Math.max(phone() ? 9 : 4, Math.min(15, Math.floor(f * k * 4) / 4));
  if (Math.abs(next - f) >= 0.25) { p.term.options.fontSize = next; requestAnimationFrame(() => fit(p)); }
}

function drop(seat) {
  const p = live.get(seat); if (!p) return;
  live.delete(seat); clearTimeout(p.sizeTimer); p.conn?.close(); p.ro?.disconnect(); try { p.term?.dispose(); } catch { /* gone */ }
  p.el.remove(); if (state.typing === seat) state.typing = "";
}

// An address change: another rig or seat opens there, on the address's page unless a seat is named (a seat decides its own page); the
// same rig with only a page opens that page.
const followHash = (/** @type {any} */ route = wanted()) => {
  // Before the view has started (xterm and the agents' list), the newest ask waits and is applied once it has: a pane drawn before the
  // agents are known would be called a plain terminal.
  if (!started) { pendingRoute = route; return; }
  const m = hashMove(route, state); if (!m) return;
  if (m.rig) { showRig(m.rig, { seat: m.seat, page: m.page }); return; }
  state.seat = ""; state.page = state.layout ? Math.min(m.page, Math.max(0, state.layout.pages.length - 1)) : m.page;
  if (state.layout) draw(); else pageIntent = m.page;
};

// Core's plan follows the rig: a seat that starts or stops joins or leaves the grid; the others keep their live terminals. A typing pane
// whose agent stopped goes back to Watch and says so (the Studio's socket refuses its keys anyway); a pane left without a terminal
// whose agent runs again is drawn again, so it reconnects without a reload.
async function follow() {
  // One failed read or draw never ends the following: the next look is set whatever happened in this one.
  try {
    if (!document.hidden) {
      const r = await api("/api/studio/agents");
      if (Array.isArray(r.body?.agents)) {
        state.agents = r.body.agents; state.rigs = rigsOf(state.agents); drawRigs();
        for (const [seat, p] of [...live]) {
          if (p.pane.remote || !agentOf(seat)) continue;
          // Running by the Studio's own gate (capabilities.terminal is the `available` its typing socket checks), never one state word.
          const next = paneNext({ typing: state.typing === seat, live: !p.dead, running: !!agentOf(seat).capabilities?.terminal });
          if (next === "quit") { state.typing = ""; stopped(p); }
          else if (next === "restart") drop(seat);
        }
        if (!state.rig && state.rigs.length) { state.rig = state.rigs[0].rig; }
      }
      if (state.rig) await loadLayout();
    }
  } finally {
    if (running) timers.follow = setTimeout(follow, 5_000);
  }
}

// ---- the agent beside the app: the Studio's drive channel for this surface (the newest op wins; ops from before the page loaded are skipped)
let marker = null, applied = 0, baseline = true;
// An agent's Watch for the seat this page types into ends that typing at once: before the op is checked or anything is read, so a
// refused op (an unknown seat, an agent list not read yet) or a slow read never leaves keys going to it. The read that follows only
// shows the rig and never touches typing, so a Type the person opens meanwhile stays theirs.
function watchStops(op) {
  if (op?.op !== "watch" || typeof op.seat !== "string" || !op.seat || state.typing !== op.seat) return;
  state.typing = ""; const p = live.get(op.seat); if (p) connect(p, false);
}
async function poll() {
  const q = new URLSearchParams({ surface: SURFACE, ...(marker ? { since: marker } : {}), ...(applied ? { applied: String(applied) } : {}) });
  const r = await api(`/api/drive?${q}`);
  const b = r.body ?? {};
  if (r.status === 200 && b.changed !== false && b.op) {
    const gen = Number(b.op.gen) || 0;
    if (!baseline && gen > applied) {
      watchStops(b.op);
      const out = applyOp(b.op, { rigs: state.rigs, agents: state.agents });
      // Not awaited: a layout read that hangs never holds the next poll, so a newer Watch is always fetched (an older read's answer
      // is dropped by loadLayout's generation check).
      if (out.rig) showRig(out.rig, { seat: out.seat ?? "", focus: !!out.focus }).catch(() => {});
    }
    applied = Math.max(applied, gen);
  }
  if (r.status === 200) { marker = b.marker ?? marker; baseline = false; }
  if (running) timers.poll = setTimeout(poll, r.status === 404 || r.status === 0 ? 5000 : 1000);
}

// ---- the view's life: mounted in the Terminal page's agents view, unmounted when it goes
let running = false;
// Each mount's own number: a mount that's still awaiting when it's unmounted and mounted again stops at its next await, so only the newest
// mount starts the following and the drive poll.
let mounts = 0;
// Started: xterm and the agents' list are in, so an address change can draw. pendingRoute: the newest one asked for before that.
let started = false, pendingRoute = null;
const timers = {};
const offs = [];
function on(target, type, fn, opts) { target.addEventListener(type, fn, opts); offs.push(() => target.removeEventListener(type, fn, opts)); }
/** The page's address keeps the Terminal page's own mode (#agents), then this view's rig, seat and page. */
const addressOf = (r) => "#agents" + ((h) => (h.length > 1 ? "&" + h.slice(1) : ""))(hashOf(r));
let xtermReady = null;
/** xterm.js (vendored, unmodified) defines window.Terminal: loaded once, before the first pane. */
function loadXterm() {
  if (window.Terminal) return Promise.resolve();
  xtermReady ??= new Promise((ok, no) => {
    const s = document.createElement("script");
    // A script that fails to load is forgotten, so a later mount tries again.
    s.src = "/vendor/terminal/xterm.js?v=1f991ac3b4b283ebf96e60ae23a00a52765dd3a2e46fa6fdda9f1aab032f7495"; s.onload = ok;
    s.onerror = (e) => { xtermReady = null; s.remove(); no(e); }; document.head.append(s);
  });
  return xtermReady;
}
// The view's own styles. Never named CSS: that would hide the browser's CSS, whose CSS.escape draw() uses for a blank cell.
const PANES_CSS = `
  .cp { --c-base:var(--or-base, #121212); --c-bg:var(--or-bg, #151513); --c-text:var(--or-text, #ece9e2); --c-muted:var(--or-muted, #a19d94);
    --c-line:var(--or-line, #2c2b28); --c-panel:var(--or-panel, #1c1b19); --c-signal:var(--or-signal, #f39a4a); --c-ok:var(--or-ok, #a6d189);
    --c-warn:var(--or-wait, #e5c07b); --c-bad:var(--or-danger, #e5907b); --c-sans:var(--or-sans, system-ui, -apple-system, "Segoe UI", sans-serif);
    --c-mono:var(--or-mono, ui-monospace, Menlo, monospace); color-scheme:dark; }
  .cp, .cp * { box-sizing:border-box; }
  .cp { position:absolute; inset:0; background:var(--c-base); color:var(--c-text); font:14px/1.45 var(--c-sans); display:flex; flex-direction:column; }
  .cp .cp-top { flex:none; display:flex; align-items:center; gap:8px; padding:10px 16px; box-shadow:inset 0 -1px 0 var(--c-line); flex-wrap:wrap; }
  .cp .cp-top h1 { margin:0 8px 0 0; font-size:17px; font-weight:600; }
  .cp .tabs { display:flex; gap:4px; flex-wrap:wrap; }
  .cp .btn { font:inherit; font-size:13px; color:var(--c-text); background:var(--c-panel); border:1px solid var(--c-line); border-radius:6px; padding:4px 10px; cursor:pointer; text-decoration:none; }
  .cp .btn:hover { border-color:var(--c-muted); } .cp .btn:disabled { opacity:.45; cursor:not-allowed; }
  .cp .btn[aria-pressed="true"] { border-color:var(--c-signal); background:var(--c-bg); }
  .cp .btn .n { color:var(--c-muted); margin-left:6px; font-variant-numeric:tabular-nums; }
  .cp .pages { margin-left:auto; display:flex; gap:4px; align-items:center; color:var(--c-muted); font-size:13px; }
  .cp :focus-visible { outline:2px solid var(--c-signal); outline-offset:2px; }
  .cp .cp-main { flex:1 1 auto; min-height:0; position:relative; }
  .cp .say { margin:0; padding:32px 24px; color:var(--c-muted); max-width:640px; }
  .cp .say .btn { margin-left:8px; }
  .cp .cp-grid { position:absolute; inset:6px; }
  .cp .pane { position:absolute; padding:3px; }
  .cp .pane > .box { position:relative; height:100%; display:flex; flex-direction:column; border:1px solid var(--c-line); border-radius:6px; background:#0d0d0c; overflow:hidden; }
  .cp .pane.typing > .box { border-color:var(--c-signal); }
  .cp .pane.focus { z-index:3; }
  .cp .head { flex:none; display:flex; align-items:center; gap:6px; padding:3px 6px 3px 8px; background:var(--c-panel); box-shadow:inset 0 -1px 0 var(--c-line); font-size:12px; min-width:0; }
  .cp .head b { font-weight:600; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .cp .dot { flex:none; width:7px; height:7px; border-radius:50%; background:var(--c-muted); } .cp .dot.running { background:var(--c-ok); } .cp .dot.attention { background:var(--c-warn); }
  .cp .head .sp { flex:1; }
  .cp .head .btn { font-size:11px; padding:1px 7px; }
  .cp .head a { color:var(--c-muted); font-size:11px; white-space:nowrap; } .cp .head a:hover { color:var(--c-text); }
  .cp .term { flex:1; min-height:0; overflow:hidden; display:flex; align-items:flex-start; justify-content:center; padding:2px; }
  .cp .note { position:absolute; left:8px; right:8px; bottom:8px; padding:6px 8px; border-radius:6px; background:var(--or-popover, #1d1d1a); box-shadow:0 0 0 1px var(--c-line);
    font-size:12px; display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  .cp .note[hidden] { display:none; }
  .cp .blank > .box { border-style:dashed; background:transparent; }
  .cp .remote { padding:12px; color:var(--c-muted); font-size:12px; }
  .cp .cp-absent { flex:none; margin:0; padding:6px 16px 10px; color:var(--c-muted); font-size:12px; }
  .cp .cp-absent:empty { display:none; }
  .cp .cp-team { position:absolute; inset:0; width:100%; height:100%; border:0; }
  /* A phone shows one pane at a time: a strip of the rig's agents to switch between, and that pane full width. */
  .cp .cp-strip { display:none; }
  @media (max-width: 760px) {
    .cp .cp-top { padding:8px 12px; } .cp .pages { margin-left:0; }
    .cp .cp-strip { display:flex; flex:none; gap:6px; overflow-x:auto; padding:8px 12px; box-shadow:inset 0 -1px 0 var(--c-line); }
    .cp .cp-strip .btn { flex:none; padding:6px 12px; font-size:14px; }
    .cp .cp-grid { inset:0; }
    .cp .pane { display:none; } .cp .pane.shown { display:block; left:0 !important; top:0 !important; width:100% !important; height:100% !important; padding:6px; }
    .cp .head { font-size:14px; padding:6px 8px; } .cp .head .btn { font-size:13px; padding:4px 10px; } .cp .head a { font-size:13px; }
    .cp .pane.shown .term { overflow:auto; justify-content:flex-start; -webkit-overflow-scrolling:touch; }
  }
  /* At the Terminal page's phone width (600px) the page scrolls as one and gives this view no height of its own: the view joins the page's
     flow there (never placed over it against the window), and the shown pane takes most of the screen. */
  @media (max-width: 600px) {
    .cp { position:relative; inset:auto; }
    .cp .cp-main { flex:none; height:72vh; height:72dvh; min-height:320px; }
  }
`;

/** Is this a Core Studio, which serves its agents' terminals this way? Its terminal status route answers (Core's route name; the same probe
 *  its agent pages use). */
export async function coreStudioHere() {
  // Bounded: a probe that never answers is no Core Studio, so the shell still opens (an unanswered fetch otherwise held the page at checking).
  const r = await api("/api/studio/terminal/herdr", { signal: AbortSignal.timeout(3000) });
  return r.status === 200 && !!r.body && typeof r.body === "object" && "herdr" in r.body;
}

/** Draw the view in `container` and keep it following the rigs. Resolves once the first layout is drawn (or said). */
export async function mountCorePanes(container) {
  if (running) return;
  running = true;
  const mount = ++mounts, current = () => running && mount === mounts;
  started = false; pendingRoute = null;
  if (!document.querySelector("style[data-core-panes]")) {
    const link = Object.assign(document.createElement("link"), { rel: "stylesheet", href: "/vendor/terminal/xterm.css?v=ba8e6985669488981ccf40c0cefe3aba80722cb6c92de7ad628b0bd717faf2b6" });
    link.dataset.corePanes = "";
    const style = Object.assign(document.createElement("style"), { textContent: PANES_CSS });
    style.dataset.corePanes = "";
    document.head.append(link, style);
  }
  container.innerHTML = `<div class="cp"><header class="cp-top"><div class="tabs" role="tablist" aria-label="Rigs"></div><div class="pages"></div></header>`
    + `<nav class="cp-strip" aria-label="This rig's agents"></nav><div class="cp-main"><div class="cp-grid"></div></div><p class="cp-absent" role="status"></p></div>`;
  const root = container.firstElementChild, q = (s) => root.querySelector(s);
  el = { rigs: q(".tabs"), pages: q(".pages"), strip: q(".cp-strip"), main: q(".cp-main"), grid: q(".cp-grid"), absent: q(".cp-absent") };
  MONO = getComputedStyle(root).getPropertyValue("--c-mono").trim() || MONO;
  on($("rigs"), "click", (e) => { const b = e.target.closest("[data-rig]"); if (b) showRig(b.dataset.rig); });
  on($("main"), "click", (e) => { if (e.target.closest("[data-retry]")) loadLayout(); });
  on($("pages"), "click", (e) => { const b = e.target.closest("[data-page]"); if (b) { state.page = Number(b.dataset.page); state.seat = ""; draw(); } });
  // The strip's pane is the one shown: an enlarged pane that isn't it is let go (else draw() would hide the chosen one, and its Type end).
  on($("strip"), "click", (e) => { const b = e.target.closest("[data-show]"); if (b) { state.seat = b.dataset.show; if (state.focus !== state.seat) state.focus = ""; draw(); } });
  // Watch / Type / Reconnect on a pane. One pane takes typing at a time: choosing Type on another puts the first back to Watch.
  on($("grid"), "click", (e) => {
    const el = e.target.closest(".pane"); const p = el && live.get(el.dataset.seat); if (!p) return;
    if (e.target.closest("[data-reconnect]")) { p.conn?.reconnect(); return; }
    const m = e.target.closest("[data-mode]")?.dataset.mode; if (!m || !p.term) return;
    if (m === "watch") { if (state.typing === p.pane.seat) { state.typing = ""; connect(p, false); } return; }
    const why = typeWhy(p.info, p.pane, p.name);
    if (why) { note(p, esc(why)); setTimeout(() => { if (p.el.querySelector(".note").textContent === why) note(p, ""); }, 5000); return; }
    const was = live.get(state.typing); if (was && was !== p) connect(was, false);
    state.typing = p.pane.seat; connect(p, true); p.term.focus();
  });
  // Double-click a pane's header: that pane large (again: back to the grid). Escape too.
  on($("grid"), "dblclick", (e) => { const el = e.target.closest(".head")?.closest(".pane"); if (!el) return; state.focus = state.focus === el.dataset.seat ? "" : el.dataset.seat; draw(); });
  on(window, "keydown", (e) => { if (e.key === "Escape" && state.focus && !state.typing) { state.focus = ""; draw(); } });
  on(window, "hashchange", () => followHash());   // never the event as its route: the frame's own address is read
  try { if (window.parent !== window) on(window.parent, "hashchange", () => { const route = routeOf(outer()); history.replaceState(null, "", "#agents"); followHash(route); }); } catch { /* another origin: only the frame's own address */ }
  on(matchMedia("(max-width: 760px)"), "change", () => draw());
  try { await loadXterm(); } catch { if (current()) say(esc(W.unread)); return; }
  if (!current()) return;
  await coreStudio();
  if (!current()) return;
  started = true;
  // The Studio page's address may have moved on while the frame was still starting, before this view (and its listener) existed: a page
  // address that differs from the one the frame started on is followed, as the listener would have.
  const page = routeOf(outer());
  if (!pendingRoute && hashMove(page, state) && hashOf(page) !== hashOf(routeOf(location.hash))) { history.replaceState(null, "", "#agents"); pendingRoute = page; }
  if (pendingRoute) { const route = pendingRoute; pendingRoute = null; followHash(route); }
  timers.follow = setTimeout(follow, 5_000);
  poll();
}

/** The view goes: every pane's connection closes, its timers and listeners stop. */
export function unmountCorePanes() {
  running = false;
  clearTimeout(timers.follow); clearTimeout(timers.poll);
  for (const off of offs.splice(0)) off();
  for (const s of [...live.keys()]) drop(s);
  Object.assign(state, { agents: [], rigs: [], layout: null, rig: "", page: 0, seat: "", focus: "", typing: "" });
  pageIntent = null; marker = null; applied = 0; baseline = true; started = false; pendingRoute = null;
  el = {};
}
