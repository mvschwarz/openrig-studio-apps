// Observatory's Time view: the team's work and effort over hours and days, as line charts. It opens from "Over time" under the live
// view (#time) and has its own reads and its own state: it reads nothing while it's hidden, and never touches the live view's reads
// or clock. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import {
  lineChart,
  legend,
  valuesTable,
} from "/vendor/observatory/chart.mjs?v=a289d3b19dc49628cfde37ff2512fef6ba5108c176448ffd403d4b85128b7dac";
import {
  WINDOWS,
  windowFor,
  workCharts,
  effortChart,
  NOT_YET,
  unreadableWords,
} from "/vendor/observatory/time-model.mjs?v=cd1ff07ae5bb16232ca528c7fe9f07aa0c132d4f60bd25f1af2666b224ac20c4";

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
/** While the view is open, it reads again this often (the charts' periods are hours, so a minute is plenty). */
const EVERY_MS = 60_000;

const ts = { key: "start", rig: null, history: null, overhead: null, timer: 0, seq: 0 };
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
const teamNow = () => {
  const v = $("team")?.value;
  return v && v !== "Reading…" ? v : null;
};

async function read() {
  const rig = teamNow();
  if (!rig) return draw();
  const seq = ++ts.seq;
  if (ts.rig !== rig) Object.assign(ts, { rig, history: null, overhead: null });
  const now = Date.now();
  // The team's start comes from the overhead read's own window (its default is when the team started).
  const w0 = windowFor(ts.key, now);
  const ov = await get(
    `/api/observatory/overhead?${q({ rig, buckets: w0.buckets, ...(ts.key === "start" ? {} : { since: iso(w0.since) }) })}`,
  );
  if (seq !== ts.seq || !open()) return;
  const started = ov?.ok ? Date.parse(ov.window?.since) : NaN;
  const w = windowFor(ts.key, now, started);
  const h = await get(
    `/api/observatory/history?${q({ rig, since: iso(w.since), until: iso(w.until), buckets: w.buckets })}`,
  );
  if (seq !== ts.seq || !open()) return;
  ts.overhead = ov;
  ts.history = h;
  draw();
}

function card(c) {
  const n = narrow();
  return `<section class="obs-card" data-chart="${esc(c.id)}"><h3>${esc(c.title)}</h3>${legend(c.series)}${lineChart(c, { narrow: n })}<p class="obs-how">${esc(c.how)}</p>${valuesTable(c)}</section>`;
}

function draw() {
  const el = $("time");
  if (!el) return;
  const rig = teamNow();
  const picker = `<label class="obs-span">Show <select id="time-span" aria-label="Time span">${WINDOWS.map(
    (w) =>
      `<option value="${w.key}"${w.key === ts.key ? " selected" : ""}>${esc(w.words)}</option>`,
  ).join("")}</select></label>`;
  const head = `<div class="obs-time-head"><h2 tabindex="-1" id="time-title">Over time${rig ? ` · ${esc(rig)}` : ""}</h2>${picker}<a class="obs-link" href="#" id="time-back">Back to live</a></div>`;
  // The head (with the span picker) is drawn once per team, so a minute's redraw never takes focus off the picker or closes it.
  if (el.dataset.head !== (rig || "") || !$("time-body")) {
    el.innerHTML = `${head}<div id="time-body"></div>`;
    el.dataset.head = rig || "";
  }
  const body = $("time-body");
  if (!rig) {
    body.innerHTML = `<p class="obs-note">Pick a team above to see it over time.</p>`;
    return;
  }
  const work = workCharts(ts.history);
  const effort = effortChart(ts.overhead);
  const workWhy = unreadableWords(ts.history, "the team's work over time");
  const effortWhy = unreadableWords(ts.overhead, "where the effort went");
  const partial =
    ts.history?.ok && ts.history.complete === false
      ? `<p class="obs-note">More work than one read holds: the busiest periods may be undercounted.</p>`
      : "";
  body.innerHTML = `${partial}<div class="obs-charts">${
    work.length
      ? work.map(card).join("")
      : `<p class="obs-note">${esc(workWhy || "Nothing to chart yet.")}</p>`
  }${effort ? card(effort) : `<p class="obs-note">${esc(effortWhy || "No model calls to chart yet.")}</p>`}</div><p class="obs-note obs-notyet">${esc(NOT_YET)}</p>`;
}

function stop() {
  clearInterval(ts.timer);
  ts.timer = 0;
  ts.seq++;
}

function show() {
  const on = open();
  document.body.classList.toggle("obs-timeview", on);
  const el = $("time");
  if (el) el.hidden = !on;
  if (!on) return stop();
  draw();
  $("time-title")?.focus();
  read();
  clearInterval(ts.timer);
  ts.timer = setInterval(() => {
    if (!document.hidden && open()) read();
  }, EVERY_MS);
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
    Object.assign(ts, { rig: null, history: null, overhead: null });
    draw();
    read();
  }
});
document.addEventListener("click", (e) => {
  if (e.target?.id === "time-back") {
    e.preventDefault();
    history.replaceState(null, "", location.pathname + location.search);
    show();
  }
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && open()) read();
});
show();
