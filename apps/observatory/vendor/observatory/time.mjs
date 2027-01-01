// Observatory's Time view: the team's work and effort over hours and days, as line charts. It opens from "Over time" under the live
// view (#time) and has its own reads and its own state: it reads nothing while it's hidden, and never touches the live view's reads
// or clock. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import {
  lineChart,
  legend,
  valuesTable,
} from "/vendor/charts/chart.mjs?v=9bb23e83d263c3da54400aef96f7bb20c7d0046318b5f45f730a1b2b6c487da6";
import {
  WINDOWS,
  windowFor,
  workCharts,
  effortChart,
  NOT_YET,
  START_UNKNOWN,
  unreadableWords,
} from "/vendor/observatory/time-model.mjs?v=e8f14e7d45fd77851b24bfdc10cdd61b01d53511ba49f3783cf2d77fd282e162";

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
/** While the view is open, it reads again this often (the charts' periods are hours, so a minute is plenty). */
const EVERY_MS = 60_000;
/** While the view is open, it looks at the team picker this often: the live view changes it without an event when it follows a
 *  newly started team or an agent opens one, and this view must never draw one team's answers under another's name. */
const FOLLOW_MS = 1_000;

const ts = {
  key: "start",
  rig: null,
  host: null,
  history: null,
  overhead: null,
  startUnknown: false,
  timer: 0,
  follow: 0,
  seq: 0,
};
const iso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
const q = (o) =>
  Object.entries(o)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join("&");

async function get(path) {
  try {
    const r = await fetch(path, { cache: "no-store" });
    const body = await r
      .json()
      .catch(() => ({ ok: false, reason: "provider-error", detail: `HTTP ${r.status}` }));
    return body && typeof body === "object" ? body : { ok: false, reason: "provider-error" };
  } catch {
    return {
      ok: false,
      reason: "provider-error",
      detail: "the Observatory provider isn't answering",
    };
  }
}

const open = () => location.hash === "#time";
const narrow = () => matchMedia("(max-width: 560px)").matches;
/** The team the live view's picker shows: only an option with its own value is a team. "Reading…", "No teams" and "Couldn't read
 *  teams" carry no value attribute, so their words never pass as a team id. */
const teamNow = () => {
  const o = $("team")?.selectedOptions?.[0];
  return o?.hasAttribute("value") && o.value ? o.value : null;
};
/** The host the live view's picker shows, by the same rule as the team's. A page without the picker, or before its first draw
 *  filled it, reads this machine: the picker only ever narrows the scope, never gates the reads. */
const hostNow = () => {
  const o = $("host")?.selectedOptions?.[0];
  return (o?.hasAttribute("value") && o.value) || "local";
};
/** The team's name as the live view's picker shows it (one name per team), without its " (stopped)" mark; the id when there's no label. */
const teamWords = () => {
  const o = $("team")?.selectedOptions?.[0];
  const t = String(o?.textContent ?? "")
    .replace(/ \(stopped\)$/, "")
    .trim();
  return t || teamNow();
};

/** The stored answers belong to ts.rig on ts.host. When the picker shows another team, or the page another host (whoever changed
 *  either), drop them and make any read still out for the old scope stale. Returns whether the scope changed. */
function follow() {
  const rig = teamNow();
  const host = hostNow();
  if (rig === ts.rig && host === ts.host) return false;
  ts.seq++;
  Object.assign(ts, { rig, host, history: null, overhead: null, startUnknown: false });
  return true;
}

async function read() {
  // A changed scope is drawn at once (its name, and "Reading…" for its charts), never after its answers arrive.
  if (follow()) draw();
  const rig = ts.rig,
    host = ts.host;
  if (!rig) return draw();
  if (document.hidden) return;
  const seq = ++ts.seq;
  // An answer is kept only for the read that asked for it, while the view is open and the picker still shows that team and host.
  const current = () => seq === ts.seq && open() && teamNow() === rig && hostNow() === host;
  const now = Date.now();
  // The team's start comes from the overhead read's own window (its default is when the team started).
  const w0 = windowFor(ts.key, now);
  const hq = host !== "local" ? { host } : {};
  const ov = await get(
    `/api/observatory/overhead?${q({ rig, buckets: w0.buckets, ...(ts.key === "start" ? {} : { since: iso(w0.since) }), ...hq })}`,
  );
  // A tab hidden meanwhile starts no second read; showing it again reads afresh (the visibilitychange handler below).
  if (!current() || document.hidden) return;
  const started = ov?.ok ? Date.parse(ov.window?.since) : NaN;
  const w = windowFor(ts.key, now, started);
  const h = await get(
    `/api/observatory/history?${q({ rig, since: iso(w.since), until: iso(w.until), buckets: w.buckets, ...hq })}`,
  );
  if (!current()) return;
  ts.overhead = ov;
  ts.history = h;
  ts.startUnknown = w.startUnknown === true;
  draw();
}

function card(c) {
  const n = narrow();
  const left = (c.qualifications ?? [])
    .map((w) => `<p class="obs-note obs-qualify">${esc(w)}</p>`)
    .join("");
  return `<section class="obs-card" data-chart="${esc(c.id)}"><h3>${esc(c.title)}</h3>${legend(c.series)}${lineChart(c, { narrow: n })}<p class="obs-how">${esc(c.how)}</p>${left}${valuesTable(c)}</section>`;
}

function draw() {
  const el = $("time");
  if (!el) return;
  const rig = teamNow();
  const picker = `<label class="obs-span">Show <select id="time-span" aria-label="Time span">${WINDOWS.map(
    (w) =>
      `<option value="${w.key}"${w.key === ts.key ? " selected" : ""}>${esc(w.words)}</option>`,
  ).join("")}</select></label>`;
  const head = `<div class="obs-time-head"><h2 tabindex="-1" id="time-title">Over time${rig ? ` · ${esc(teamWords())}` : ""}</h2>${picker}<a class="obs-link" href="#" id="time-back">Back to live</a></div>`;
  // The head (with the span picker) is drawn once per team, so a minute's redraw never takes focus off the picker or closes it.
  if (el.dataset.head !== `${rig || ""}|${rig ? teamWords() : ""}` || !$("time-body")) {
    el.innerHTML = `${head}<div id="time-body"></div>`;
    el.dataset.head = `${rig || ""}|${rig ? teamWords() : ""}`;
  }
  const body = $("time-body");
  if (!rig) {
    body.innerHTML = `<p class="obs-note">Pick a team above to see it over time.</p>`;
    return;
  }
  // Answers held for another team or host are never drawn under this picker's names: until this scope's own read lands, it's still reading.
  const mine = ts.rig === rig && ts.host === hostNow();
  const history = mine ? ts.history : null,
    overhead = mine ? ts.overhead : null;
  const work = workCharts(history);
  const effort = effortChart(overhead);
  const workWhy = unreadableWords(history, "the team's work over time");
  const effortWhy = unreadableWords(overhead, "where the effort went");
  const partial =
    (history?.ok && history.complete === false
      ? `<p class="obs-note">More work than one read holds: the busiest periods may be undercounted.</p>`
      : "") +
    (mine && history && ts.startUnknown ? `<p class="obs-note">${esc(START_UNKNOWN)}</p>` : "");
  body.innerHTML = `${partial}<div class="obs-charts">${
    work.length
      ? work.map(card).join("")
      : `<p class="obs-note">${esc(workWhy || "Nothing to chart yet.")}</p>`
  }${effort ? card(effort) : `<p class="obs-note">${esc(effortWhy || "No model calls to chart yet.")}</p>`}</div><p class="obs-note obs-notyet">${esc(NOT_YET)}</p>`;
}

function stop() {
  clearInterval(ts.timer);
  clearInterval(ts.follow);
  ts.timer = ts.follow = 0;
  ts.seq++;
}

function show() {
  const on = open();
  document.body.classList.toggle("obs-timeview", on);
  const el = $("time");
  if (el) el.hidden = !on;
  if (!on) return stop();
  follow();
  draw();
  $("time-title")?.focus();
  read();
  clearInterval(ts.timer);
  ts.timer = setInterval(() => {
    if (!document.hidden && open()) read();
  }, EVERY_MS);
  clearInterval(ts.follow);
  ts.follow = setInterval(() => {
    if (open() && follow()) {
      draw();
      if (!document.hidden) read();
    }
  }, FOLLOW_MS);
}

addEventListener("hashchange", show);
// The live view fills the team picker after its first read: a Time view opened straight from a link reads once it has a team.
const picker = $("team");
if (picker)
  new MutationObserver(() => {
    if (open() && !ts.rig && teamNow()) read();
  }).observe(picker, { childList: true });
document.addEventListener("change", (e) => {
  if (e.target?.id === "time-span") {
    ts.key = e.target.value;
    Object.assign(ts, { history: null, overhead: null });
    draw();
    read();
  } else if (e.target?.id === "team" && open()) {
    follow();
    draw();
    read();
  }
});
document.addEventListener("click", (e) => {
  if (e.target?.id === "time-back") {
    e.preventDefault();
    history.replaceState(null, "", location.pathname + location.search);
    show();
    $("time-link")?.focus(); // closing hides the focused link: the keyboard goes back to where Time was opened from
  }
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && open()) read();
});
show();
