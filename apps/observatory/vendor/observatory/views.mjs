// Observatory's board and views on the page: "The last hour" (a row per agent: working, talking to each other, or waiting), the views its
// agent made on request, and the one open now drawn as a chart. Views are files the agent writes (the provider lists them); the page
// checks each against what Observatory can measure and says why when it can't draw one. Copyright 2026 mvschwarz. Licensed under the
// Apache License, Version 2.0.
import {
  checkView,
  viewWindow,
  viewChart,
  VIEW_WINDOWS,
  chartSummary,
} from "/vendor/charts/view-model.mjs?v=c25d8680a65c7a815927256040148e8e9c2f421311b0272abbd6fde22b4a9b71";
import {
  constellation,
  constellationSvg,
  teamRing,
  ringSvg,
} from "/vendor/observatory/constellation.mjs?v=3a5de163355e0e0d66daca64c12ebe55c2fc5289e9e2251b29a7c71614c7d033";
import { lineChart } from "/vendor/charts/chart.mjs?v=9bb23e83d263c3da54400aef96f7bb20c7d0046318b5f45f730a1b2b6c487da6";
import {
  barChart,
  seatsChart,
} from "/vendor/charts/bars.mjs?v=6242e7c565fd20ebf601aeb1866dc42a4e33ec6a59ae007e584442e80e7c47ce";

// A view saved this recently, opened by the agent, is the one it just made for the person.
const JUST_MADE_MS = 10 * 60_000;

const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const q = (o) =>
  new URLSearchParams(
    Object.entries(o).filter(([, v]) => v !== undefined && v !== null),
  ).toString();
const iso = (ms) => new Date(ms).toISOString();

const vs = {
  rig: null,
  // The host the sky and any chart read from: the page's picker decides it ("local" reads this machine as before).
  host: "local",
  // The live view: every team ("all") or one team's ring ("team"), and which tab is showing.
  mode: "all",
  tab: "now",
  team: null,
  teams: null,
  pairs: [],
  // Teams opened this visit: a second one is "Another team".
  opened: [],
  list: null,
  open: null,
  chart: null,
  why: "",
  fresh: false,
  hidden: false,
  inFlight: false,
};

async function get(path, init) {
  try {
    const r = await fetch(path, { cache: "no-store", ...init });
    const body = await r.json().catch(() => ({ ok: false, detail: `HTTP ${r.status}` }));
    return body && typeof body === "object" ? body : { ok: false };
  } catch {
    return { ok: false, detail: "the Observatory provider isn't answering" };
  }
}

/** Read every team and its agents, who is talking to whom now, and the saved views, then draw. The host comes from the page's
 *  picker: the sky shows that host's teams, and another host's read still out is dropped, never drawn over the new picker. */
export async function readSky(host) {
  if (vs.inFlight && vs.host === host) return;
  vs.inFlight = true;
  const from = vs.host;
  vs.host = host;
  // Another host: its teams and lines aren't known yet, and the old host's constellation must not sit under the new picker.
  if (host !== from) {
    vs.teams = null;
    vs.pairs = [];
    vs.talkUnread = false;
    vs.talkCapped = false;
    drawViews();
  }
  try {
    const hq = host !== "local" ? { host } : {};
    const [teams, talk, list] = await Promise.all([
      get(`/api/observatory/teams?${q(hq)}`),
      get(`/api/observatory/talk?${q(hq)}`),
      get("/api/observatory/views"),
    ]);
    if (vs.host !== host) return;
    // A read that failed keeps what was read before, and says so: never "Live" on an old answer, never "0 lines" for one not read.
    if (teams?.ok) {
      vs.teams = teams.teams;
      vs.teamsAt = Date.now();
      vs.teamsStale = false;
    } else vs.teamsStale = true;
    vs.pairs = talk?.ok ? talk.pairs : [];
    vs.talkUnread = !talk?.ok;
    vs.talkCapped = talk?.ok && talk.capped === true;
    vs.list = list?.ok ? list.views : vs.list;
  } finally {
    vs.inFlight = false;
  }
  drawViews();
}

// Two counts keep a slow open from landing where the person no longer is. openSeq counts every open and close of a chart: an open passed
// by a later one commits nothing. teamSeq counts every change of the team the page shows: an open commits only if the team hasn't
// changed since it began, or since its own move to its view's team. `opening` is the view the latest open is for.
let openSeq = 0,
  teamSeq = 0,
  opening = null;

/** The page moved to another team by itself (it follows the newest team until someone picks one): the ring follows, keeping the tab,
 *  and a chart for the previous team closes, so one team's chart never sits under another's ring. */
export function followTeam(name) {
  if (name === vs.rig) return;
  if (vs.mode === "team") return openTeam(name, { keepTab: true });
  teamSeq++;
  if (vs.open) {
    vs.open = vs.chart = null;
    vs.why = "";
  }
  vs.rig = name;
  drawViews();
}

/** Show one team as a ring (the page's team detail follows it), or every team again (null). */
/** keepTab: the team was picked where the person is (the team menu), so Charts stays Charts; from the sky, it opens on Now. */
export function openTeam(name, { keepTab = false } = {}) {
  if (!name) {
    vs.mode = "all";
    vs.team = null;
  } else {
    // Another team: the chart drawn for the last one closes, so its numbers never sit under this team (a view is read for one team).
    // And an open still reading for the last team commits nothing (teamSeq).
    if (name !== vs.rig) teamSeq++;
    if (vs.open && vs.rig && name !== vs.rig) {
      vs.open = vs.chart = null;
      vs.why = "";
    }
    vs.mode = "team";
    vs.team = name;
    if (!vs.opened.includes(name)) vs.opened.push(name);
    vs.rig = name;
  }
  if (!keepTab) vs.tab = "now";
  drawViews();
}

/** Now or Charts. */
export function setTab(tab) {
  if (tab === "now" || tab === "charts") vs.tab = tab;
  drawViews();
}

/** Open a saved view by id, read what it needs for this team on the picker's host, and draw it; `fresh` marks one the agent just
 *  made. Throws when it can't. */
export async function openView(
  id,
  { rig, host = "local", fresh = false, startedAt = null, now = Date.now(), toTeam = null } = {},
) {
  // Each open (and each close) is the latest the person asked for: one that's been passed by another, while its reads were out,
  // commits nothing, so a slow chart never replaces the view the person moved to.
  const ticket = ++openSeq;
  opening = id;
  let teamAt = teamSeq;
  const current = () => ticket === openSeq && teamAt === teamSeq && vs.host === host;
  if (id === null) {
    vs.open = vs.chart = null;
    vs.why = "";
    drawViews();
    return null;
  }
  const list = await get("/api/observatory/views");
  if (!current()) return null;
  vs.list = list?.ok ? list.views : vs.list;
  const saved = vs.list?.find((v) => v.id === id);
  if (!saved) throw new Error(`no view "${id}"`);
  if (saved.why) throw new Error(saved.why);
  const c = checkView(saved.view);
  if (!c.ok) throw new Error(c.why);
  // A view that names its team shows that team (the page moves to it first), never another team's numbers under its title.
  if (c.view.team && c.view.team !== rig) {
    if (!toTeam) throw new Error(`this view is about ${c.view.team}; open that team first`);
    // The page moves only while this open is still the person's (toTeam checks `current`). Its own move is the one team change it
    // accepts: `move` turns the ring and marks the count at that moment, so any pick after it (another team, or away and back) passes it.
    const team = c.view.team;
    const move = () => {
      openTeam(team);
      teamAt = teamSeq;
    };
    const moved = await toTeam(team, { current, move });
    if (!moved || !current() || vs.rig !== team) return null;
    ({ rig, startedAt } = moved);
  }
  const w = viewWindow(c.view, now, startedAt);
  const needs = new Set(
    c.view.series.map((s) =>
      s.measure === "finished" || s.measure === "handoffs" ? "history" : "overhead",
    ),
  );
  const span = { rig, since: iso(w.since), until: iso(w.until), buckets: w.buckets };
  const hq = host !== "local" ? { host } : {};
  const [ov, hist] = await Promise.all([
    needs.has("overhead") ? get(`/api/observatory/overhead?${q({ ...span, ...hq })}`) : null,
    needs.has("history") ? get(`/api/observatory/history?${q({ ...span, ...hq })}`) : null,
  ]);
  if (!current()) return null;
  const drawn = viewChart(c.view, ov, hist);
  vs.open = { id, view: c.view, savedAt: saved.savedAt };
  vs.rig = rig;
  vs.chart = drawn.chart ?? null;
  // "Since the team started" when the start isn't known reads the last 24 hours: the caption says so.
  vs.spanWords = w.startUnknown
    ? "the last 24 hours (when this team started isn't known)"
    : VIEW_WINDOWS[c.view.window].words;
  vs.why = drawn.why ?? "";
  vs.fresh = fresh && now - Date.parse(saved.savedAt) < JUST_MADE_MS;
  vs.tab = "charts";
  drawViews();
  return vs.open;
}

/** The open chart, closed without a fetch: a host switch must not leave one host's chart under another host's picker. */
export function closeOpen() {
  if (!vs.open && !vs.chart) return;
  openSeq++;
  opening = null;
  vs.open = vs.chart = null;
  vs.why = "";
  drawViews();
}

/** Remove the open view, when the person asks: its file goes, and the list is read again. */
export async function removeOpen() {
  if (!vs.open) return;
  const removed = vs.open.id;
  // A write from the page is JSON, as the provider's owner check asks of every browser write (a bare POST is refused with a 403).
  const r = await get(`/api/observatory/views/remove?${q({ id: removed })}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  if (!r.ok) throw new Error(r.detail || r.error || "the view couldn't be removed");
  // An open of this view still reading (it was asked for again) never draws it back.
  if (opening === removed) openSeq++;
  vs.open = vs.chart = null;
  const list = await get("/api/observatory/views");
  vs.list = list?.ok ? list.views : vs.list;
  drawViews();
}

/** Names hidden (a film, a screen share): the page names agents by letter (observatory.mjs), and the per-agent chart names none. */
export function hideNames(on) {
  vs.hidden = !!on;
}

export const viewState = () => ({
  tab: vs.tab,
  team: vs.mode === "team" ? vs.team : null,
  showing: vs.mode === "team" ? "one team" : "every team",
  view: vs.open?.id ?? null,
  ...(vs.open ? { viewTeam: vs.rig, chart: chartSummary(vs.chart, vs.why) } : {}),
  namesHidden: vs.hidden,
  views: vs.list?.length ?? null,
});

function madeWords(o) {
  if (vs.fresh) return "Made just now, because you asked";
  const when = new Date(o.savedAt).toLocaleString([], {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  return o.view.question ? `Made ${when}, for: ${o.view.question}` : `Made ${when}`;
}

/** A view's chart by how it draws: stacked bars, a bar per agent (names only while they're shown), or lines named at their ends. */
function drawChart(c) {
  if (c.kind === "bars") return barChart(c);
  if (c.kind === "seats") return seatsChart(c, vs.hidden ? {} : { name: (r) => r.id });
  return lineChart(c, { direct: true });
}

/** The words beside the title: the whole sky live, or which team is open ("Another team" once a second one is). */
export function subtitle(state = vs) {
  const lastRead = () => {
    const t = new Date(state.teamsAt);
    return `Last read ${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
  };
  if (state.mode === "team") {
    const which = state.opened.indexOf(state.team) > 0 ? "Another team" : "One team";
    return state.teamsStale && state.teamsAt ? `${which} · ${lastRead()}` : which;
  }
  if (!Array.isArray(state.teams)) return "Reading your teams…";
  const c = constellation(state.teams, []);
  const counts = `${c.agents} ${c.agents === 1 ? "agent" : "agents"} in ${c.teams} ${c.teams === 1 ? "team" : "teams"}`;
  if (state.teamsStale && state.teamsAt) return `${lastRead()} · ${counts}`;
  return `Live · ${counts}`;
}

/** Rewrite a region only when what it shows changed (so a screen reader isn't told the same again, and the page doesn't flicker), and
 *  give focus back to the same control afterwards: a team, a view, a tab or a button, by what it is, not by where it was. */
const drawnHtml = new WeakMap();
function rewrite(el, html) {
  if (drawnHtml.get(el) === html) return;
  const had = el.contains(document.activeElement) ? document.activeElement : null;
  const key = had
    ? ["data-team", "data-view", "data-remove-view", "data-all"].find((a) => had.hasAttribute?.(a))
    : null;
  const value = key ? had.getAttribute(key) : null;
  el.innerHTML = html;
  drawnHtml.set(el, html);
  if (key) {
    const again = [...el.querySelectorAll(`[${key}]`)].find((n) => n.getAttribute(key) === value);
    again?.focus?.({ preventScroll: true });
  }
}

export function drawViews() {
  const body = document.body;
  body.classList.toggle("obs-all", vs.mode === "all");
  // Not "obs-charts": that's the Over time section's grid of charts (time.css), and on the body it made the whole page one narrow column.
  body.classList.toggle("obs-tab-charts", vs.tab === "charts");
  const sub = document.getElementById("sub");
  if (sub) sub.textContent = subtitle();
  for (const b of document.querySelectorAll("[data-tab]"))
    b.setAttribute("aria-selected", String(b.dataset.tab === vs.tab));
  const sky = document.getElementById("sky");
  if (sky && Array.isArray(vs.teams)) {
    const ring = vs.mode === "team" ? teamRing(vs.teams, vs.team, vs.pairs) : null;
    const lines = vs.talkUnread
      ? `<p class="obs-note obs-sky-lines">Who is passing work to whom couldn't be read just now.</p>`
      : vs.talkCapped
        ? `<p class="obs-note obs-sky-lines">Too much work moving at once to draw every line: the newest are shown.</p>`
        : "";
    rewrite(
      sky,
      (ring
        ? `${ringSvg(ring)}<p class="obs-sky-back"><button type="button" class="obs-link" data-all>Every team</button></p>`
        : constellationSvg(constellation(vs.teams, vs.pairs))) + lines,
    );
  }
  const el = document.getElementById("views");
  if (!el) return;
  const open = vs.open
    ? `<section class="obs-view${vs.fresh ? " fresh" : ""}" aria-label="${esc(vs.open.view.title)}"><h3>${esc(vs.open.view.title)}</h3><p class="obs-view-made">${esc(madeWords(vs.open))}</p>${
        vs.chart ? drawChart(vs.chart) : `<p class="obs-note">${esc(vs.why)}</p>`
      }<p class="obs-span">${esc(vs.spanWords ?? VIEW_WINDOWS[vs.open.view.window].words)}${vs.chart?.note ? ` · ${esc(vs.chart.note)}` : ""} <button type="button" class="obs-link" data-remove-view>Remove this view</button></p></section>`
    : "";
  const list =
    vs.list && vs.list.length
      ? `<ul class="obs-view-list" aria-label="Views made on request">${vs.list
          .map(
            (v) =>
              `<li><button type="button" data-view="${esc(v.id)}"${vs.open?.id === v.id ? ' aria-current="true"' : ""}>${esc(v.view?.title ?? v.id)}</button></li>`,
          )
          .join("")}</ul>`
      : "";
  // No views yet: say what this tab is for, rather than an empty page.
  const none =
    !vs.open && Array.isArray(vs.list) && !vs.list.length
      ? `<p class="obs-note obs-views-none">No charts yet. Ask the agent beside Observatory a question about your teams, and it makes the chart here.</p>`
      : "";
  rewrite(el, open + list + none);
}
