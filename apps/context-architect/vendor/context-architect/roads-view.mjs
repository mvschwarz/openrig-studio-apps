// Context Architect's Roads view: pick an agent, ask how it would find something out, and get one short verdict: it already knows,
// it gets there in so many steps, the sign is broken but the long way works, the sign is broken, maybe, or no road. Under it, the road
// close up and the line that answers, then everything the agent can reach. It writes only a road or a fix a person accepts.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import {
  ROAD_WORDS as W,
  mainPlaces,
  marked,
  oldName,
  placeNames,
  roadLayout,
  shortLabel,
  shortName,
} from "/vendor/context-architect/roads-model.mjs?v=4fbddbf49371094d46a1681d24e1b95d774e30d60f888d5c39297fb02d7730ac";
import {
  areaSvg,
  routeSvg,
} from "/vendor/context-architect/route-svg.mjs?v=4b7bbc1e774a9afd875d17e93fe6fd1eed93267b77680659bab20365b0332a14";

const API = "/api/context-architect";
const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const getJson = async (path) => {
  try {
    return await (await fetch(path, { headers: { accept: "application/json" } })).json();
  } catch {
    return {
      ok: false,
      reason: "provider-error",
      detail: "Context Architect's provider didn't answer",
    };
  }
};
const postJson = async (path, body) => {
  try {
    const r = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
    return await r.json();
  } catch {
    return {
      ok: false,
      reason: "provider-error",
      detail: "Context Architect's provider didn't answer",
    };
  }
};
// An answer's own words: a road verb's detail, or an architect route's why.
const say = (r) =>
  r?.reason === "older-core" ? W.older : r?.detail || r?.why || "That couldn't be read.";
/** How a stop or a sign is named: its library name or its last folder and name, never a whole path. */
const nameOf = (x) => (x ? shortLabel(x.label ?? x.file) : "");
/** The width a picture is drawn at: its box's, else the page's (a page still hidden in a Studio frame measures 0), never a guess. */
const width = (id) => {
  const el = $(id);
  return Math.max(
    320,
    el.clientWidth || el.parentElement?.clientWidth || window.innerWidth - 48 || 1180,
  );
};

/** order: the places as the agent's first read laid them out, kept while it's the same agent. */
const st = {
  agent: null,
  summary: null,
  question: "",
  order: null,
  redraw: null,
  walkNext: false,
  walkFrom: null,
};
/** The agent on a road walks it once, or stands at its end for a person who asked for less motion. */
const walkMode = () => {
  try {
    return globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ? "still" : "go";
  } catch {
    return "go";
  }
};

/** Tell the Studio (and the agent beside the app) what's on screen. @param {Record<string, any>} [extra] */
function focus(extra = {}) {
  fetch("/api/focus", {
    method: "POST",
    headers: { "content-type": "application/json" },
    // The Studio keeps only surface, selection, view and note, so everything the agent needs rides inside view.
    body: JSON.stringify({
      surface: "context-architect",
      selection: st.agent ? { seat: st.agent } : null,
      view: {
        open: "roads",
        agent: st.agent,
        question: st.question || null,
        // While the agent's list is kept for later, every report says so, until it's shown.
        ...(held ? { roadsHeld: W.manyHeldAgent } : {}),
        // The missing roads just found, so the agent beside the app can reword them and send its own list (propose-roads).
        ...extra,
      },
      by: "context-architect",
    }),
  }).catch(() => {});
}

/** The agent picker: the kit's menu, each agent by its seat name (the team is in its own line). */
async function loadAgents() {
  const t = await getJson(`${API}/teams`);
  const list = $("road-agent-list");
  if (!t.ok || !Array.isArray(t.teams) || !t.teams.length) {
    $("road-agent-name").textContent = t.ok ? "No team on this OpenRig" : say(t);
    return;
  }
  const items = [];
  for (const team of t.teams.slice(0, 12)) {
    const r = await getJson(`${API}/team?rig=${encodeURIComponent(team.name)}`);
    for (const a of r.ok && Array.isArray(r.agents) ? r.agents : [])
      if (a.session)
        items.push(
          `<button type="button" role="menuitem" data-session="${esc(a.session)}">${esc(a.session.split("@")[0])} <span class="muted">${esc(team.name)}</span></button>`,
        );
  }
  list.innerHTML = items.join("") || `<p class="muted">No agents</p>`;
  const menu = /** @type {HTMLDetailsElement} */ ($("road-agent"));
  const menuItems = () => [...list.querySelectorAll("[role=menuitem]")];
  list.addEventListener("click", (e) => {
    const b = /** @type {HTMLElement} */ (e.target).closest("[data-session]");
    if (!b) return;
    menu.open = false;
    $("road-agent-name").focus();
    pick(b.getAttribute("data-session"));
  });
  // The menu by keyboard: opening it goes to its first agent; arrows, Home and End move; Escape closes it back to the button.
  menu.addEventListener("toggle", () => {
    if (menu.open) /** @type {HTMLElement | undefined} */ (menuItems()[0])?.focus();
  });
  menu.addEventListener("keydown", (e) => {
    const all = menuItems(),
      at = all.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    const go = (i) => {
      e.preventDefault();
      /** @type {HTMLElement} */ (all[(i + all.length) % all.length])?.focus();
    };
    if (e.key === "ArrowDown") go(at + 1);
    else if (e.key === "ArrowUp") go(at < 0 ? all.length - 1 : at - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(all.length - 1);
    else if (e.key === "Escape" && menu.open) {
      e.preventDefault();
      menu.open = false;
      $("road-agent-name").focus();
    }
  });
  const first = list.querySelector("[data-session]");
  if (first) pick(first.getAttribute("data-session"));
}

function clearAnswer() {
  st.redraw = null;
  for (const id of ["road-verdict", "road-why", "road-ride", "road-quote", "road-build"])
    $(id).innerHTML = "";
}

async function pick(session) {
  if (session !== st.agent) {
    st.order = null;
    $("road-many").innerHTML = "";
    // A list the agent sent for the agent the person just left goes with it: the next focus no longer says it's kept.
    held = null;
    reviewGen++;
  }
  st.agent = session;
  $("road-agent-name").textContent = String(session).split("@")[0];
  clearAnswer();
  $("road-lead").textContent = "Reading its roads… (a big world takes a while the first time)";
  $("road-try").innerHTML = "";
  const s = await getJson(`${API}/roads?session=${encodeURIComponent(session)}`);
  st.summary = s;
  if (!s.ok) {
    $("road-lead").textContent = say(s);
    return;
  }
  $("road-lead").textContent = "";
  drawTries(s.tries ?? []);
  drawPlaces();
  drawLists();
  drawArchitect();
  focus();
}

/** Something to press: two or three questions this agent's own roads answer. */
function drawTries(tries) {
  if (!tries.length) return;
  $("road-try").innerHTML =
    `${esc(W.tryOne)}` +
    tries.map((q) => ` <button type="button" class="ca-try-q">${esc(q)}</button>`).join("");
  for (const b of $("road-try").querySelectorAll("button"))
    b.addEventListener("click", () => {
      /** @type {HTMLInputElement} */ ($("road-q")).value = b.textContent ?? "";
      ask(b.textContent ?? "");
    });
}

/** Everything it can reach: about eight places in their own cells, in the same places after a fix, the rest folded. */
function drawPlaces(lit = new Set()) {
  const s = st.summary;
  const { shown, rest } = mainPlaces(s.areas, 8, st.order);
  st.order ??= [...shown, ...rest].map((a) => a.area);
  const names = placeNames(s.areas.map((a) => a.area));
  const biggest = Math.max(1, ...s.areas.map((a) => a.reached + a.dark));
  const start = new Set(s.start);
  const cell = (a) =>
    `<div class="ca-place">${areaSvg(
      a,
      s.dots.filter((d) => d.area === a.area),
      { lit, start, biggest },
    )}<b title="${esc(a.area)}">${esc(names.get(a.area) ?? shortName(a.area))}</b><span>${esc(W.ofReached(a))}</span></div>`;
  $("road-reach-h").textContent = W.reach;
  $("road-reach-line").textContent = W.reachLine(s.counts, shown.length);
  $("road-places").innerHTML = shown.map(cell).join("");
  $("road-more").hidden = !rest.length;
  $("road-more-label").textContent = W.more(rest.length);
  $("road-places-more").innerHTML = rest.map(cell).join("");
}

/** The folded lists: places no road reaches, signs that point nowhere (with a fix when a file only moved), names it couldn't follow. */
function drawLists() {
  const s = st.summary;
  const dark = s.areas.filter((a) => a.dark).sort((a, b) => b.dark - a.dark);
  $("road-dark").innerHTML =
    `<summary>${esc(W.dark(dark.length))}</summary><ul>` +
    dark
      .slice(0, 40)
      .map(
        (a) =>
          `<li><code title="${esc(a.area)}">${esc(shortName(a.area))}</code> <span class="muted">${a.dark} of ${a.dark + a.reached}</span></li>`,
      )
      .join("") +
    "</ul>";
  const row = (x) =>
    `<li><code title="${esc(x.file)}">${esc(nameOf(x))}</code> ${esc(W.stopLine(x.line))}: <code>${esc(x.written)}</code> <span class="muted">${esc(x.fix ? W.movedTo(nameOf({ file: x.fix.to })) : (W.why[x.reason] ?? ""))}</span></li>`;
  const first = new Set(s.start);
  const broken = [...s.broken].sort(
    (a, b) => Number(first.has(b.file)) - Number(first.has(a.file)),
  );
  $("road-broken").innerHTML =
    `<summary>${esc(W.broken(s.counts.broken))}</summary><ul>${broken.slice(0, 60).map(row).join("")}</ul>`;
  $("road-dark").hidden = !dark.length;
  $("road-broken").hidden = !s.counts.broken;
  $("road-unclear").hidden = !s.counts.unclear;
  $("road-unclear").innerHTML =
    `<summary>${esc(W.unclear(s.counts.unclear ?? 0))}</summary><ul>${(s.unclear ?? []).slice(0, 60).map(row).join("")}</ul>`;
}

/** The line that answers (or the sign), with the words that matter lit. */
function quote(where, line, text, marks) {
  const pieces = marked(String(text ?? ""), marks ?? [])
    .map((p) => (p.on ? `<mark>${esc(p.text)}</mark>` : esc(p.text)))
    .join("");
  return `<span class="muted">${esc(W.from(where, line))}</span><br>${pieces}`;
}

/** The broken sign's road and the long way, one above the other: the short road white to the sign, then red to the answer; the long way white. */
function twoRoads(r, ans) {
  const w = width("road-ride");
  const target = { file: ans.file, label: ans.label, title: ans.title };
  const short = r.signStops?.length
    ? routeSvg(roadLayout({ stops: r.signStops, target }, { w, plain: true }))
    : "";
  const long = routeSvg(roadLayout({ stops: r.stops }, { w, plain: true }));
  return (
    (short ? `<p class="ca-roadcap">${esc(W.shortRoad)}</p>${short}` : "") +
    `<p class="ca-roadcap">${esc(W.longRoad)}</p>${long}`
  );
}

async function ask(words) {
  st.question = words;
  focus();
  clearAnswer();
  const a = encodeURIComponent(st.agent ?? "");
  const r = await getJson(`${API}/ask?session=${a}&q=${encodeURIComponent(words)}`);
  if (!r.ok) return ($("road-verdict").textContent = say(r));
  const ans = r.answer;
  const stops = r.stops ?? [];
  let verdict,
    why,
    target = null;
  if (r.verdict === "knows") {
    verdict = W.knows;
    why = W.knowsWhy;
  } else if (r.verdict === "reached") {
    verdict = W.reached(r.steps);
    why = W.reachedWhy(ans.line ? `${nameOf(ans)}, line ${ans.line}` : (ans.title ?? nameOf(ans)));
  } else if (r.verdict === "long-way") {
    verdict = W.longWay;
    why = W.longWayWhy(nameOf(r.sign), r.sign.line, r.steps);
  } else if (r.verdict === "maybe") {
    verdict = W.maybe;
    why =
      r.loose === "one-word"
        ? W.maybeOneWhy(nameOf(ans), ans.line)
        : W.maybeWhy(nameOf(ans), ans.line);
  } else if (r.verdict === "sign-broken") {
    verdict = W.signBroken;
    why = r.fix
      ? W.movedWhy(nameOf(r.sign), r.sign.line, nameOf({ file: r.fix.to }))
      : W.signWhy(nameOf(r.sign), r.sign.line);
    // A moved file: its new name, with the name the sign still writes under it ("it was messaging.md", or "it was old/messaging.md" when
    // only its folder changed).
    const was = r.fix?.written ? oldName(r.fix.written, ans.file) : "";
    target = { file: ans.file, label: ans.label, title: ans.title, ...(was ? { was } : {}) };
  } else {
    verdict = W.none;
    why = ans ? W.unreachedWhy(ans.title ?? nameOf(ans)) : `${W.noneWhy} ${W.tryOther}`;
  }
  $("road-verdict").textContent = verdict;
  $("road-why").textContent = why;
  // The agent walks the road once: to where a broken sign stops it, or, just after a fix or a new road, all the way to the answer. A redraw
  // (a new width) shows it standing at its end, never walking again.
  let walk =
    r.verdict === "sign-broken" || (st.walkNext && r.verdict === "reached") ? walkMode() : null;
  // Just after a fix it starts where the road stopped (it waits at the x, the road joins up, and it walks on); after a new road where
  // nothing stopped, from the start. A broken road remembers where it stops for that.
  const walkFrom = st.walkNext && r.verdict === "reached" ? st.walkFrom : null;
  st.walkFrom = r.verdict === "sign-broken" ? (stops.at(-1)?.file ?? null) : null;
  st.walkNext = false;
  st.redraw = () => {
    if (r.verdict === "long-way") $("road-ride").innerHTML = twoRoads(r, ans);
    else if (stops.length) {
      const m = roadLayout({ stops, target }, { w: width("road-ride"), walk, walkFrom });
      // Where the x stands, so after a fix the agent starts exactly there (the fixed picture has no stop and lays out a little apart).
      const x = r.verdict === "sign-broken" ? m.edges.at(-1)?.stopAt : null;
      if (x && st.walkFrom) st.walkFrom = { file: stops.at(-1)?.file, x: x.x, y: x.y };
      $("road-ride").innerHTML = routeSvg(m);
    }
    if (walk) walk = "still";
  };
  st.redraw();
  // The line itself: the answer's, or for a broken sign the sign's.
  if (r.verdict === "sign-broken" || r.verdict === "long-way")
    $("road-quote").innerHTML = quote(nameOf(r.sign), r.sign.line, r.sign.when, []);
  else if (ans?.line) $("road-quote").innerHTML = quote(nameOf(ans), ans.line, ans.text, ans.marks);
  const lit = new Set([
    ...stops.map((s) => s.file),
    ...(r.signStops ?? []).map((s) => s.file),
    ...(target ? [target.file] : []),
  ]);
  drawPlaces(lit);
  if (r.fix?.cant)
    $("road-build").innerHTML =
      `<p class="muted">${esc(r.fix.cant === "managed" ? W.fixManaged(r.fix.block) : W.fixElsewhere(nameOf(r.fix), r.fix.line))}</p>`;
  else if (r.fix)
    offerChange({
      kind: "fix",
      fix: r.fix,
      shorter: r.verdict === "long-way" ? r.sign.line : null,
    });
  else if (ans && (r.verdict === "sign-broken" || r.verdict === "none")) offerRoad(ans);
}

/** After an Accept: read the roads again, ask again, bring the verdict into view with focus on it, and offer Undo. */
async function afterWrite(id, doneWords) {
  const words = st.question;
  const again = async () => {
    // The road the write made: the agent walks it to the answer.
    st.walkNext = true;
    await pick(st.agent);
    /** @type {HTMLInputElement} */ ($("road-q")).value = words;
    await ask(words);
    const v = $("road-verdict");
    v.scrollIntoView({ block: "start", behavior: "smooth" });
    v.focus({ preventScroll: true });
  };
  await again();
  $("road-build").innerHTML =
    `<p>${esc(doneWords)} <button class="ca-btn" id="road-undo" type="button">${esc(W.undo)}</button></p><p id="road-undo-said" class="muted" aria-live="polite"></p>`;
  $("road-undo").addEventListener("click", async () => {
    const u = await postJson(`${API}/road/undo`, { id });
    // Refused (the file changed since): the sentence says why, and Undo stays for another try.
    if (!u.ok) return ($("road-undo-said").textContent = say(u));
    await again();
    // The offer comes back with the answer; the word that it was taken out sits above it.
    $("road-build").insertAdjacentHTML("afterbegin", `<p>${esc(W.undone)}</p>`);
  });
}

/**
 * A change to offer: a fix to one line (the old line struck out above the new one) or a new road (the new line). It's checked as soon as
 * it's shown and again after an edit; then Fix it (or Add this road), the one orange button, writes it, and Not now drops it.
 * @param {{ kind: "fix", fix: any, shorter?: number|null } | { kind: "road", file: string, afterLine: number|null, text: string }} c
 */
function offerChange(c) {
  const el = $("road-build");
  const fix = c.kind === "fix";
  const file = fix ? c.fix.file : c.file;
  const text = fix ? c.fix.text : c.text;
  el.innerHTML = `<h2>${esc(fix ? W.fix : W.build)}</h2>
    <p class="muted">${esc(fix ? W.fixWhere(nameOf(c.fix), c.fix.line) : W.buildWhere(shortName(c.file), c.afterLine))}</p>
    <div class="ca-diff">${fix ? `<div class="del">- ${esc(c.fix.was)}</div>` : ""}<div class="add">+ <span id="road-new">${esc(text)}</span></div></div>
    <p><button class="ca-btn" id="road-edit" type="button">${esc(W.edit)}</button></p>
    <input id="road-line" type="text" value="${esc(text)}" aria-label="${esc(fix ? "The fixed line" : "The road's line")}" hidden>
    <p id="road-gain" aria-live="polite"></p>`;
  const input = /** @type {HTMLInputElement} */ ($("road-line"));
  $("road-edit").addEventListener("click", () => {
    input.hidden = false;
    $("road-edit").hidden = true;
    input.focus();
  });
  let checked = null,
    timer = 0;
  const check = async () => {
    const line = input.value.trim();
    $("road-new").textContent = line;
    const p = await postJson(`${API}/road/propose`, {
      read: { session: st.agent },
      file,
      ...(fix ? { replaceLine: c.fix.line } : { afterLine: c.afterLine }),
      text: line,
    });
    // The box may have gone while it was checked (an Undo, a new question): then there's nothing to say.
    // The box may have gone while it was checked (an Undo, a new question), or its text changed since: then this answer is stale, and
    // the check for the new text (already on its way) says what's true.
    if (!$("road-gain") || $("road-line") !== input || input.value.trim() !== line) return;
    checked = p.ok ? { ...p, for: line } : null;
    if (!p.ok) return ($("road-gain").textContent = say(p));
    const gain = p.gained
      ? W.buildGain(p.gained)
      : fix && c.shorter
        ? W.fixShorter(c.shorter)
        : W.buildGain(0);
    $("road-gain").innerHTML =
      `${esc(gain)} <button class="ca-go" id="road-add" type="button">${esc(fix ? W.fixAdd : W.buildAdd)}</button> <button class="ca-btn" id="road-not" type="button">${esc(W.buildNot)}</button>`;
    $("road-not").addEventListener("click", () => (el.innerHTML = ""));
    $("road-add").addEventListener("click", async () => {
      // Only the proposal made for exactly the text in the box is written.
      if (!checked || checked.for !== input.value.trim()) return;
      const done = await postJson(`${API}/road/apply`, { id: checked.id });
      if (!done.ok) return ($("road-gain").textContent = say(done));
      await afterWrite(
        checked.id,
        fix ? W.fixed(nameOf(done), done.line) : W.built(shortName(done.file), done.line),
      );
    });
  };
  input.addEventListener("input", () => {
    checked = null;
    const add = $("road-add");
    if (add) add.disabled = true;
    clearTimeout(timer);
    timer = setTimeout(check, 400);
  });
  check();
}

/** A road toward an answer no road reaches: suggested by the provider, then offered as a change. */
async function offerRoad(target) {
  const a = encodeURIComponent(st.agent ?? "");
  const g = await getJson(`${API}/road/suggest?session=${a}&to=${encodeURIComponent(target.file)}`);
  if (g.ok) offerChange({ kind: "road", file: g.file, afterLine: g.afterLine, text: g.text });
}

// ---------------------------------------------------------------- the architect

/** The app's own agent, as the provider last said: whether it runs, its seat, its last walk, and the list it left for the person. */
const arch = { state: /** @type {any} */ (null), timer: /** @type {any} */ (0) };

/** Read the architect again and draw its card; while it's starting, again in a few seconds. */
async function readArchitect() {
  const a = await getJson(`${API}/architect`);
  arch.state = a;
  drawArchitect();
  clearTimeout(arch.timer);
  if (a.ok && a.state === "starting") arch.timer = setTimeout(readArchitect, 4000);
}

/** The architect's card: Start (the person's click), its state and how any agent asks it, Look now, and its list. */
function drawArchitect() {
  const el = $("road-architect");
  const a = arch.state;
  if (!el) return;
  if (!a || !a.ok) {
    el.innerHTML = a ? `<p class="muted">${esc(say(a))}</p>` : "";
    return;
  }
  const said = `<span id="arch-said" class="muted" aria-live="polite"></span>`;
  const head =
    a.state === "running"
      ? `<p><strong>${esc(W.archRunning)}</strong> ${esc(a.needs ? W.archNeeds[a.needs] : W.archAsk(a.seat))}</p>${a.last ? `<p class="muted">${esc(W.archLast(a.last.line))}</p>` : ""}<p><button class="ca-btn" id="arch-look" type="button">${esc(W.archLook)}</button> ${said}</p>`
      : a.state === "starting"
        ? `<p class="muted">${esc(W.archStarting)}</p>`
        : `<p>${esc(a.failed ? W.archFailed(a.failed.why) : a.state === "stopped" ? W.archStopped : W.archAbsent)}</p><p><button class="ca-go" id="arch-start" type="button">${esc(W.archStart)}</button> ${said}</p>`;
  // Its lists, one per agent: this agent's to review here, and the others' (up to five) to open.
  const lists = Array.isArray(a.lists) ? a.lists : [];
  const mine = lists.find((l) => l.session === st.agent);
  const list =
    (mine
      ? `<p>${esc(W.archList(mine.roads))} <button class="ca-go" id="arch-review" type="button">${esc(W.archReview)}</button></p>`
      : "") +
    lists
      .filter((l) => l.session !== st.agent)
      .slice(0, 5)
      .map(
        (l) =>
          `<p class="muted">${esc(W.archListFor(l.roads, String(l.session).split("@")[0]))} <button class="ca-btn arch-open" data-session="${esc(l.session)}" type="button">${esc(W.archOpen)}</button></p>`,
      )
      .join("");
  el.innerHTML =
    head + list + (a.listsUnread ? `<p class="muted">${esc(W.archListsUnread)}</p>` : "");
  $("arch-start")?.addEventListener("click", async () => {
    /** @type {HTMLButtonElement} */ ($("arch-start")).disabled = true;
    const r = await postJson(`${API}/architect/start`, {});
    if (!r.ok) {
      $("arch-said").textContent = say(r);
      /** @type {HTMLButtonElement} */ ($("arch-start")).disabled = false;
      return;
    }
    readArchitect();
  });
  $("arch-look")?.addEventListener("click", async () => {
    const r = await postJson(`${API}/architect/look`, {});
    $("arch-said").textContent = !r.ok ? say(r) : r.already ? W.archAlready : W.archAsked;
  });
  // The architect's list opens in the same review as any list: checked again now, and written only by the person's Add.
  // The review remembers which list it opened, so finishing it never clears a newer one sent meanwhile.
  $("arch-review")?.addEventListener("click", async () => {
    const agent = st.agent,
      gen = reviewGen;
    $("road-architect-said").textContent = "";
    const g = await getJson(`${API}/architect/list?session=${encodeURIComponent(agent)}`);
    // The person moved to another agent, or opened another review, while it was read: this list doesn't open over that.
    if (st.agent !== agent || reviewGen !== gen) return;
    if (g.ok && g.list?.session === agent)
      return proposeRoads(g.list.roads, "architect", [], {
        session: g.list.session,
        id: g.list.id,
      });
    // It couldn't be read, or it's done already (Added or Not now in another tab): said below the card, which reads again.
    $("road-architect-said").textContent = g.ok ? W.archListGone : say(g);
    readArchitect();
  });
  for (const b of el.querySelectorAll(".arch-open"))
    b.addEventListener("click", async () => {
      await pick(/** @type {HTMLElement} */ (b).dataset.session);
      drawArchitect();
    });
}

/** The person is done with the architect's list they reviewed (added, or Not now): that list leaves the card, and a newer one for the
 *  same agent stays. @param {{ session: string, id: string } | null} from */
async function architectListDone(from) {
  if (from) await postJson(`${API}/architect/list/done`, { session: from.session, id: from.id });
  readArchitect();
}

// ---------------------------------------------------------------- "Build me the roads"

/** The road list on screen: each road as checked, who proposed it (this app, the agent beside it, or the architect), and for the
 *  architect's, which of its saved lists it is. */
const many = { roads: /** @type {any[]} */ ([]), by: "app", from: /** @type {any} */ (null) };

/** An agent's list sent while the person reviews another: kept, said on the open list, and shown once they close it or after Add. */
let held = /** @type {any} */ (null);

/** The button that shows a kept list, if there is one. */
const heldButton = () =>
  held
    ? ` <button class="ca-btn" id="many-next" type="button">${esc(W.manyHeldShow)}</button>`
    : "";

/** Show the agent's kept list, now that the person has closed theirs. What they just added stays above it, with its Undo. */
function showHeld() {
  const op = held;
  held = null;
  if (!op) return;
  $("many-next")?.remove();
  focus();
  const done = [...$("road-many").querySelectorAll(".many-done")];
  applyRoads(op)
    .catch((e) => {
      $("road-many").textContent = e.message;
    })
    .then(() => {
      $("road-many").prepend(...done);
    });
}

/** A road from the gaps, as propose takes it (the file under ~ as the provider shows it). @param {any} g */
const asProposed = (g) => ({
  file: g.file,
  afterLine: g.replaceLine ? null : (g.afterLine ?? null),
  replaceLine: g.replaceLine ?? null,
  text: g.text,
  why: g.why,
});

/** Each review, and each new agent, moves this on: an answer that comes back for an earlier one is dropped, never drawn. */
let reviewGen = 0;
/** The review part of the panel: what was there is replaced, but earlier Adds' results (.many-done, each with its own Undo) stay above
 *  it. @param {string} html */
function setReview(html) {
  const el = $("road-many");
  const done = [...el.querySelectorAll(".many-done")];
  el.innerHTML = html;
  el.prepend(...done);
  return el;
}
const STALE = { ok: false, stale: true };

/** Find the roads this agent is missing, check them all, and list them for the person (the agent beside the app sees them in focus). */
async function buildRoads() {
  const gen = ++reviewGen,
    agent = st.agent;
  setReview(`<p class="muted">${esc(W.manyLooking)}</p>`);
  const g = await getJson(`${API}/road/gaps?session=${encodeURIComponent(agent ?? "")}`);
  // Another agent picked, or another list started, meanwhile: this answer is theirs no more.
  if (gen !== reviewGen || st.agent !== agent) return STALE;
  if (!g.ok) {
    setReview(`<p>${esc(say(g))}</p>`);
    return g;
  }
  focus({ gaps: g.roads });
  if (!g.roads.length) {
    setReview(`<p>${esc(W.manyNone)}</p>`);
    return g;
  }
  return proposeRoads(
    g.roads.map(asProposed),
    "app",
    g.roads.map((r) => r.tick !== false),
  );
}

/** Check a list of roads and show it for review: every good one ticked, a refused one unticked with why. */
async function proposeRoads(roads, by, ticks = [], from = null) {
  const el = $("road-many");
  const gen = ++reviewGen,
    agent = st.agent;
  setReview(`<p class="muted">${esc(W.manyChecking(roads.length))}</p>`);
  const m = await postJson(`${API}/road/propose-many`, { read: { session: agent }, roads });
  if (gen !== reviewGen || st.agent !== agent) return STALE;
  if (!m.ok) {
    setReview(`<p>${esc(say(m))}</p>`);
    return m;
  }
  Object.assign(many, { roads: m.roads, by, from });
  const item = (r, i) => {
    const where = r.replaceLine
      ? W.manyAt(shortName(r.file), r.replaceLine)
      : W.manyEnd(shortName(r.file), r.afterLine);
    const what = r.ok
      ? r.ask
        ? W.manyAsk
        : r.gained
          ? W.manyBrings(r.gained)
          : r.replaceLine
            ? W.manyFixes
            : W.manyBrings(0)
      : say(r);
    return `<li class="ca-many-item${r.ok ? "" : " refused"}"><label><input type="checkbox" data-many="${i}" aria-label="${esc(W.manyBox(where, r.text))}"${r.ok ? (ticks[i] === false || r.tick === false ? "" : " checked") : " disabled"}> ${esc(where)}</label>
      <div class="ca-diff">${r.was ? `<div class="del">- ${esc(r.was)}</div>` : ""}<div class="add">+ ${esc(r.text)}</div></div>
      <p class="muted">${r.why ? `${esc(r.why)} · ` : ""}${esc(what)}</p></li>`;
  };
  // The headline's gain is for the ticked roads only: the list's own sum counts every good one, so when some start unticked it says how
  // many until their gain is weighed (weigh, below).
  const startTicked = m.roads.filter(
    (r, i) => r.ok && ticks[i] !== false && r.tick !== false,
  ).length;
  const allTicked = startTicked === m.roads.filter((r) => r.ok).length;
  setReview(`<h2>${esc(W.manyTitle)}</h2>
    <p id="many-line">${esc(allTicked ? W.manyLine(startTicked, m.gained) : W.manyLineCount(startTicked))}</p>
    <p class="muted">${esc(W.manyBy[by] ?? W.manyBy.app)}</p>
    <ol class="ca-many">${m.roads.map(item).join("")}</ol>
    <p><button class="ca-go" id="many-add" type="button"></button> <button class="ca-btn" id="many-not" type="button">${esc(W.buildNot)}</button></p>
    <p id="many-said" aria-live="polite"></p>
    <p id="many-held" class="muted" aria-live="polite">${held ? esc(W.manyHeld) : ""}</p>`);
  const ticked = () =>
    [...el.querySelectorAll("[data-many]")]
      .filter((b) => /** @type {HTMLInputElement} */ (b).checked)
      .map((b) => many.roads[Number(/** @type {HTMLElement} */ (b).dataset.many)].id);
  const add = /** @type {HTMLButtonElement} */ ($("many-add"));
  const count = (n) => {
    add.textContent = W.manyAdd(n);
    add.disabled = !n;
  };
  count(ticked().length);
  // Unticking (or ticking again) says what the rest would bring. Until that's known the line claims no gain; a late answer for an older
  // choice, or for a review that's gone, is dropped.
  let asked = 0;
  const line = /** @type {HTMLElement} */ ($("many-line"));
  const weigh = async () => {
    const ids = ticked();
    count(ids.length);
    line.textContent = W.manyLineCount(ids.length);
    const mine = ++asked;
    const g = await postJson(`${API}/road/gain`, { read: { session: agent }, ids });
    if (mine === asked && gen === reviewGen && line.isConnected && g.ok)
      line.textContent = W.manyLine(ids.length, g.gained);
  };
  el.querySelector(".ca-many")?.addEventListener("change", weigh);
  // Some start unticked (a fix found by a name alone): the first line says what the ticked ones bring, as every later one does.
  if (!allTicked) weigh();
  $("many-not").addEventListener("click", () => {
    setReview("");
    if (by === "architect") architectListDone(from);
    showHeld();
  });
  add.addEventListener("click", () => writeRoads(ticked()));
  return m;
}

/** The person's one Accept: write the ticked roads, read the map again, light what's newly on it, and offer one Undo for them all. */
async function writeRoads(ids) {
  if (!ids.length) return;
  const el = $("road-many");
  const add = /** @type {HTMLButtonElement} */ ($("many-add"));
  const said = /** @type {HTMLElement} */ ($("many-said"));
  add.disabled = true;
  const reachedNow = () =>
    new Set((st.summary?.dots ?? []).filter((d) => d.step !== null).map((d) => d.file));
  const before = reachedNow();
  // The review this Add is for, as it is now: another may open while the write is on its way, and this one's result is its own.
  const review = { by: many.by, from: many.from, roads: many.roads, gen: reviewGen, add, said };
  const a = await postJson(`${API}/road/apply-many`, { ids });
  // Nothing was written: the list stays as it was, and Add can be pressed again.
  if (!a.ok) {
    if (review.gen === reviewGen && review.add.isConnected && review.said.isConnected) {
      review.add.disabled = false;
      review.said.textContent = say(a);
    }
    return;
  }
  // Nothing was written (every file changed since, or couldn't be written): the list stays, saved and on screen, with why. Checking it
  // again (Review, or Build me the roads) proposes it against the files as they are now.
  if (!a.written.length) {
    if (review.gen === reviewGen && review.add.isConnected && review.said.isConnected) {
      review.said.textContent = [
        W.manyNoneWritten,
        ...a.refused.map((r) => {
          const road = review.roads.find((x) => x.id === r.id);
          return W.manyRefused(shortName(road?.file ?? ""), r.detail);
        }),
      ].join(" ");
    }
    return;
  }
  if (review.by === "architect") architectListDone(review.from);
  const refused = a.refused.map((r) => {
    const road = review.roads.find((x) => x.id === r.id);
    return `<li>${esc(W.manyRefused(shortName(road?.file ?? ""), r.detail))}</li>`;
  });
  const count0 = st.summary?.counts?.reached ?? 0;
  await pick(st.agent);
  const lit = new Set([...reachedNow()].filter((f) => !before.has(f)));
  if (st.summary?.ok) drawPlaces(lit);
  const gained = (st.summary?.counts?.reached ?? count0) - count0;
  // An earlier Add's result (shown above a kept list) stays, with its own Undo, above this one. If another review opened meanwhile,
  // this result goes on top of it, with its Undo, and that review stays as it is.
  const earlier = [...el.querySelectorAll(".many-done")];
  const result = `<div class="many-done"><p>${esc(W.manyAdded(a.written.length, gained))}${a.batch ? ` <button class="ca-btn many-undo" type="button">${esc(W.undo)}</button>` : ""}${heldButton()}</p>
    ${refused.length ? `<ul class="muted">${refused.join("")}</ul>` : ""}<p class="muted done-said" aria-live="polite"></p></div>`;
  if (reviewGen === review.gen) el.innerHTML = result;
  else el.insertAdjacentHTML("afterbegin", result);
  // The result keeps its own lines: a list the agent sends later is drawn below it, and an Undo changes only this part.
  const done = /** @type {HTMLElement} */ (el.querySelector(".many-done"));
  if (reviewGen === review.gen) el.prepend(...earlier);
  $("many-next")?.addEventListener("click", showHeld);
  $("road-reach-h").scrollIntoView({ block: "start", behavior: "smooth" });
  // How many of the written roads are in the files an Undo couldn't put back (they stay).
  const keptRoads = (/** @type {any[]} */ refused) =>
    a.written.filter((w) => refused.some((r) => r.file === w.file)).length;
  done.querySelector(".many-undo")?.addEventListener("click", async () => {
    const u = await postJson(`${API}/road/undo-many`, { batch: a.batch });
    const said = /** @type {HTMLElement} */ (done.querySelector(".done-said"));
    if (!u.ok) return (said.textContent = say(u));
    await pick(st.agent);
    // "Changed since" only when every file it couldn't put back did change; otherwise (one that can't be written) the plain words.
    const changedOnly = u.refused.every((r) => r.reason === "changed");
    done.innerHTML = `<p>${esc(!u.refused.length ? W.manyUndone : changedOnly ? W.manyUndonePart(u.restored.length, u.refused.length, keptRoads(u.refused)) : W.manyUndoneNot(u.restored.length, u.refused.length))}${heldButton()}</p>${u.refused.length ? `<ul class="muted">${u.refused.map((r) => `<li>${esc(W.manyRefused(shortName(r.file), r.detail))}</li>`).join("")}</ul>` : ""}`;
    $("many-next")?.addEventListener("click", showHeld);
  });
}

/**
 * The agent beside the app, on the Roads view: build-roads {seat} finds the missing roads and lists them; propose-roads {seat, roads:
 * [{file, afterLine | replaceLine, text, why}]} lists its own (reworded, or fewer). Either way only the person's Add writes.
 * @param {any} op
 */
export async function applyRoads(op) {
  // A list the person is reviewing isn't replaced under them, nor is a kept one waiting behind Show (with an Add's result and its
  // Undo above it). The agent's newest list is kept, said on the open list, and shown once they Add or choose Not now; the agent
  // learns it's kept from what the page tells it (the drive answer carries no reason).
  if ($("road-many")?.querySelector(".ca-many") || held) {
    held = op;
    const said = $("many-held");
    if (said) said.textContent = W.manyHeld;
    focus();
    return;
  }
  document.getElementById("tab-roads")?.click();
  if (op.seat && op.seat !== st.agent) await pick(op.seat);
  if (!st.agent || !st.summary?.ok)
    throw new Error(`couldn't read ${op.seat ?? "the agent"}'s roads`);
  if (op.op === "build-roads") {
    const r = await buildRoads();
    if (!r.ok && !r.stale) throw new Error(say(r));
    return;
  }
  if (!Array.isArray(op.roads) || !op.roads.length)
    throw new Error("propose-roads needs roads: [{ file, afterLine or replaceLine, text, why }]");
  const m = await proposeRoads(op.roads.map(asProposed), "agent");
  if (!m.ok && !m.stale) throw new Error(say(m));
}

export function start() {
  let wasPhone = window.innerWidth < 640;
  window.addEventListener("resize", () => {
    const phone = window.innerWidth < 640;
    if (phone !== wasPhone) st.redraw?.();
    wasPhone = phone;
  });
  $("road-many-go").addEventListener("click", () => {
    if (st.agent) buildRoads();
  });
  $("road-ask").addEventListener("submit", (e) => {
    e.preventDefault();
    const words = /** @type {HTMLInputElement} */ ($("road-q")).value.trim();
    if (words && st.agent) ask(words);
  });
  loadAgents();
  readArchitect();
  // A list the architect leaves while the page is open shows within half a minute (never while the page is hidden).
  setInterval(() => {
    if (!document.hidden) readArchitect();
  }, 30_000);
}
