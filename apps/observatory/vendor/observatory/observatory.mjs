// Observatory's page: a team you just started, live. Who's working, how much of its model spend goes on coordinating, and what it
// finished, from this machine's OpenRig through the Observatory provider. Copyright 2026 mvschwarz. Licensed under the Apache
// License, Version 2.0.
//
// It reads; it never changes the team. Every number says what it's made of, and anything it can't read says so instead of
// drawing an empty panel or a zero. An agent can open a team, a seat or the method through the SDK's drive contract
// (surface "observatory"), and the page reports what's on screen through focus.
import {
  CLASSES,
  bucketWords,
  callsOf,
  clock,
  doing,
  focusKey,
  focusTarget,
  inOrder,
  leadLine,
  seatName,
  hostLeadPrefix,
  hostOptionWords,
  noTeamsWords,
  OVERHEAD_WAITS,
  TERMINAL_WORK,
  teamName,
  workMoved,
  hasWork,
  sawWork,
  outcomesAgainIn,
  OUTCOMES_SHARE_MS,
  moveClock,
  outcomesLine,
  pct,
  seatOverheadWords,
  stateWords,
  strips,
  teamHeadline,
  unreadable,
  upFor,
  workingLine,
} from "/vendor/observatory/model.mjs?v=8e1edcbe46b28fe9d091f393e7af7ad46a4c6e7b87ec75406c7cff2c07b1f48e";
import {
  readSky,
  openTeam,
  followTeam,
  setTab,
  openView,
  removeOpen,
  hideNames,
  viewState,
  drawViews,
  closeOpen,
} from "/vendor/observatory/views.mjs?v=65cbebe406bae630ddd7eb5e61444d95018a88e08a99e9a33cf929a6133d96b8";

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const BUCKETS = 24;
const POLL = { team: 3000, work: 6000, overhead: 6000, outcomes: 15000, teams: 15000 };

const st = {
  // The host the whole page is scoped to: "local" reads this machine as before (its requests carry no host at all); a picked
  // host scopes every read, the sky and the Time view. Each host keeps its own last-good answers in st.saved, in memory only.
  host: "local",
  hosts: null,
  saved: new Map(),
  teams: null,
  rig: null,
  team: null,
  work: null,
  overhead: null,
  outcomes: null,
  // This team has had work since the page started showing it (hasWork): from then on it's never offered its first task (leadLine).
  hadWork: false,
  // When the work read last moved (a finished read must come after it), the one follow-up read waiting for it, and which showing of a team
  // this is (an answer for an earlier showing of the same team is dropped).
  movedAt: 0,
  againTimer: 0,
  // The failed-read retries spent on the current move (at most one).
  againTries: 0,
  visit: 0,
  seat: null,
  narration: "",
  readAt: 0,
  fixedTeam: false,
};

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
const q = (o) =>
  new URLSearchParams(
    Object.entries(o).filter(([, v]) => v !== undefined && v !== null),
  ).toString();
// The picked host rides on every read once it isn't "local"; local requests keep the exact URLs they always had, so local
// traffic and tests are unchanged.
const hostQuery = (host) => (host && host !== "local" ? { host } : {});
// What finished is read from the overhead window's start, or, when that read failed (an older OpenRig, a timeout), from when the
// team started: Finished doesn't wait on the overhead read.
const since = () =>
  st.overhead?.ok
    ? st.overhead.window.since
    : (st.teams?.ok ? st.teams.teams.find((t) => t.name === st.rig)?.startedAt : null) || null;

// A read that fails keeps the last good answer on screen (a slow `rig` while a team starts must not blank the page); the
// Live mark then turns to "Last read" so the person sees it's not fresh. Each read says whether it brought a fresh answer.
const keep = (prev, r) => (r.ok || !prev?.ok ? r : prev);
async function readTeams() {
  const host = st.host;
  const teams = await get(`/api/observatory/teams?${q(hostQuery(host))}`);
  // A host that was switched away while this was out answers nothing here: its list belongs to its own scope.
  if (st.host !== host) return false;
  if (!teams.ok && st.teams?.ok) return false;
  st.teams = teams;
  const names = teams.ok ? teams.teams.map((t) => t.name) : [];
  // The team someone just started leads the list, so until the person (or an agent) picks one the page follows it: a team started
  // while Observatory is open shows up on its own. A choice that was made stays while that team exists.
  const next = st.fixedTeam && names.includes(st.rig) ? st.rig : (names[0] ?? null);
  if (next !== st.rig) {
    st.rig = next;
    // The views (its ring, any chart) follow the team the page now shows.
    followTeam(next);
    st.team = st.work = st.overhead = st.outcomes = null;
    st.hadWork = false;
    newVisit();
    st.seat = null;
    // What changed is judged within one team: another team's seats share logical ids (orch.lead) but not their history.
    seen.clear();
    lit.clear();
  }
  return teams.ok;
}
// The host list is the one global read: it is not scoped by the picked host, so it feeds the picker wherever the page is. A
// failed refresh keeps the last good list (the picker must not blank); the scope note says the refresh failed.
async function readHosts() {
  const r = await get("/api/observatory/hosts");
  st.hosts = keep(st.hosts, r);
  return r.ok;
}
// Each read applies its answer only if the page still shows the same showing of the team it asked about, so a slow answer never lands on
// another team, or on the same team shown again since (A, then B, then A).
async function readTeam() {
  const rig = st.rig,
    host = st.host,
    visit = st.visit;
  if (!rig) return;
  const r = await get(`/api/observatory/team?${q({ rig, ...hostQuery(host) })}`);
  // An answer for an earlier showing, or another host, is dropped, and isn't news for this one: only an applied answer counts as Live.
  if (st.host !== host || st.rig !== rig || st.visit !== visit) return false;
  st.team = keep(st.team, r);
  st.hadWork ||= hasWork(st.team, st.work);
  return r.ok;
}
async function readWork() {
  const rig = st.rig,
    host = st.host,
    visit = st.visit;
  if (!rig) return;
  const r = await get(`/api/observatory/work?${q({ rig, ...hostQuery(host) })}`);
  if (st.host !== host || st.rig !== rig || st.visit !== visit) return false;
  const before = st.work;
  st.work = keep(st.work, r);
  st.hadWork ||= hasWork(st.team, st.work);
  // Work taken up, handed on or closed: what finished is read now, not at its next 15 s tick.
  if (workMoved(before, st.work)) {
    st.movedAt = Date.now();
    st.againTries = 0;
    clearTimeout(st.againTimer);
    st.againTimer = 0;
    refresh(["outcomes"]);
  }
  return r.ok;
}
// Another team, or the same one shown again: what was waiting for the last showing is dropped.
function newVisit() {
  st.visit++;
  st.movedAt = 0;
  st.againTries = 0;
  clearTimeout(st.againTimer);
  st.againTimer = 0;
}
async function readOverhead() {
  const rig = st.rig,
    host = st.host,
    visit = st.visit;
  if (!rig) return;
  const r = await get(
    `/api/observatory/overhead?${q({ rig, buckets: BUCKETS, ...hostQuery(host) })}`,
  );
  if (st.host !== host || st.rig !== rig || st.visit !== visit) return false;
  st.overhead = keep(st.overhead, r);
  return r.ok;
}
async function readOutcomes() {
  const rig = st.rig,
    host = st.host,
    from = since();
  if (!rig) return;
  // Without a start time there is nothing to read from yet: said, not "Reading…" forever; each poll tries again.
  if (!from) {
    if (!st.outcomes?.ok)
      st.outcomes = {
        ok: false,
        reason: "no-start",
        detail: "when this team started isn't known yet",
      };
    return false;
  }
  const visit = st.visit,
    startedAt = Date.now();
  const r = await get(`/api/observatory/outcomes?${q({ rig, since: from, ...hostQuery(host) })}`);
  if (st.host !== host || st.rig !== rig || st.visit !== visit) return false;
  st.outcomes = keep(st.outcomes, r);
  // Work once seen stays seen for this showing: two answers can land out of order, and an older empty one mustn't offer the first task.
  st.hadWork ||= sawWork(st.outcomes);
  // This answer may come from before the work moved (a read already out, or the provider's shared answer): read once more when a read is
  // sure to be fresh. A refresh skipped because this read was out comes back here, so nothing waits for the next 15 s tick.
  const clock = moveClock(st.movedAt, startedAt, Date.now());
  if (clock !== st.movedAt) {
    // A read that began before the move: its answer is shared from now, so a follow-up timed from the move would get it again.
    st.movedAt = clock;
    clearTimeout(st.againTimer);
    st.againTimer = 0;
  }
  // A failed read tries once more after the share window, once per move, armed from this failure: a timer left from earlier would fire into
  // the provider's cached failure. A retry still waiting to run is armed again from this failure, not spent: only a retry that ran and
  // failed ends the move's tries (its timer has cleared itself by then). That failure keeps the move; a read that answers fresh clears it.
  if (!r.ok) {
    if (st.againTimer) st.againTries = 0;
    clearTimeout(st.againTimer);
    st.againTimer = 0;
  }
  const again = outcomesAgainIn(
    st.movedAt,
    startedAt,
    Date.now(),
    OUTCOMES_SHARE_MS,
    r.ok,
    st.againTries,
  );
  if (!r.ok && again !== null) st.againTries += 1;
  if (again === null) {
    if (r.ok) st.movedAt = 0;
  } else if (!st.againTimer)
    st.againTimer = setTimeout(() => {
      st.againTimer = 0;
      refresh(["outcomes"]);
    }, again);
  return r.ok;
}

// ---------------------------------------------------------------- drawing

// The host picker: This machine first, then each registered host with its probe in words. A host the page is showing but the
// refreshed list no longer has keeps its option, said as such: switching the page back by itself would move the person without
// their say. Disabled only when the local option is the only one there can be.
function drawHost() {
  const sel = $("host");
  const remotes = st.hosts?.ok ? st.hosts.hosts.filter((h) => h.kind !== "local") : null;
  const lost = st.host !== "local" && remotes && !remotes.some((h) => h.id === st.host);
  const options = [
    `<option value="local"${st.host === "local" ? " selected" : ""}>This machine</option>`,
  ];
  if (remotes)
    for (const h of remotes)
      options.push(
        `<option value="${esc(h.id)}"${h.id === st.host ? " selected" : ""}>${esc(hostOptionWords(h))}</option>`,
      );
  if (lost)
    options.push(
      `<option value="${esc(st.host)}" selected>${esc(st.host)} (no longer listed)</option>`,
    );
  sel.innerHTML = options.join("");
  sel.disabled =
    (remotes !== null && remotes.length === 0 && !lost) ||
    (remotes === null && st.host === "local");
}

function drawHead() {
  const sel = $("team");
  const list = st.teams?.ok ? st.teams.teams : [];
  sel.innerHTML = list.length
    ? list
        .map(
          (t) =>
            `<option value="${esc(t.name)}"${t.name === st.rig ? " selected" : ""}>${esc(teamName(t))}${t.running ? "" : " (stopped)"}</option>`,
        )
        .join("")
    : `<option>${st.teams ? (st.teams.ok ? "No teams" : "Couldn't read teams") : "Reading…"}</option>`;
  sel.disabled = list.length < 2;
  const t = list.find((x) => x.name === st.rig);
  const started = st.overhead?.ok ? st.overhead.window.since : t?.startedAt;
  $("started").textContent = t && !t.running ? "Stopped" : upFor(started);
  $("started").title = started ? `Started ${new Date(started).toLocaleString()}` : "";
  const fresh = Date.now() - st.readAt < 15000;
  $("live").className = `obs-live obs-meta${fresh ? "" : " stale"}`;
  $("live-words").textContent = st.readAt
    ? fresh
      ? "Live"
      : `Last read ${new Date(st.readAt).toLocaleTimeString()}`
    : "Connecting…";
}

// What was on the page last time, so something that just changed can be marked once: an agent that started working, work that finished.
const seen = new Map();
const changed = (key, value) => {
  const was = seen.get(key);
  seen.set(key, value);
  return was !== undefined && was !== value;
};
// The page redraws every few seconds, so a mark carries how far its glow has run (a negative delay) and plays once, to the end, across redraws.
const GLOW_MS = 2600;
const lit = new Map();
const glow = (key, now, start = false) => {
  if (start) lit.set(key, now);
  const t = lit.get(key);
  if (t === undefined) return "";
  if (now - t >= GLOW_MS) {
    lit.delete(key);
    return "";
  }
  return ` just" style="animation-delay:-${now - t}ms`;
};

function drawLead() {
  const l = leadLine(st.team, st.outcomes, st.work, st.hadWork);
  const lead =
    st.team?.ok && st.team.seats.find((s) => String(s.logicalId).endsWith(".lead"))?.session;
  const prefix = esc(hostLeadPrefix(st.host));
  $("lead").innerHTML = st.team?.ok
    ? `${prefix}${esc(l.words)}${l.idle ? ` <a href="/agents${lead ? `/${encodeURIComponent(lead)}` : ""}" target="_top">Give ${lead ? "the lead its" : "one a"} first task</a>` : ""}`
    : st.rig || !st.teams
      ? esc(unreadable(st.team, "your team", st.host))
      : st.teams.ok
        ? esc(noTeamsWords(st.host))
        : esc(unreadable(st.teams, "the teams here", st.host));
}

// Names hidden (a screen share, a film: drive {names: "hidden"}): every agent the page names reads as a letter, the same letter in its
// row, in the Finished list and in How it's measured, in the rows' own order. Its address isn't put in a tooltip either.
const hidden = () => viewState().namesHidden === true;
function hiddenName(logicalId) {
  const i = st.team?.ok ? inOrder(st.team.seats).findIndex((x) => x.logicalId === logicalId) : -1;
  if (i < 0) return "An agent";
  return `Agent ${String.fromCharCode(65 + (i % 26))}${i >= 26 ? Math.floor(i / 26) + 1 : ""}`;
}

/** Who finished a piece of work, by the same one name as its row (seatName), else its session's name. */
function byName(session) {
  const seat = st.team?.ok && st.team.seats.find((x) => x.session === session);
  if (hidden()) return seat ? hiddenName(seat.logicalId) : "An agent";
  const kernel = !!(st.teams?.ok && st.teams.teams.find((x) => x.name === st.rig)?.kernel);
  return seat ? seatName(seat, { kernel }).name : String(session ?? "").split("@")[0];
}
/** How many pieces of work the team has finished, as far as the page has read (0 until it has). */
const finishedCount = () => (st.outcomes?.ok ? st.outcomes.finished.length : 0);
function drawTiles() {
  const ov = st.overhead;
  if (ov?.ok) {
    const h = teamHeadline(ov);
    $("overhead").innerHTML = h.value
      ? `<div class="obs-split" role="img" aria-label="${esc(h.split.map((c) => `${c.plain} ${pct(c.share)}`).join(", "))}">${h.split
          .filter((c) => c.share > 0)
          .map((c) => `<span class="k-${c.key}" style="flex:${c.share}"></span>`)
          .join("")}</div>
         <ul class="obs-legend">${h.split
           .filter((c) => c.share > 0)
           .map(
             (c) => `<li><b>${esc(pct(c.share))}</b><i class="k-${c.key}"></i>${esc(c.plain)}</li>`,
           )
           .join("")}</ul>
         ${
           finishedCount() > 0
             ? `<p class="obs-headline"><b>${esc(h.value)}</b> coordination overhead${h.young ? " so far" : ""}: coordinating and reading in, out of everything the team spent <button class="obs-link" data-open="method">How it's measured</button></p>
         <p class="obs-note">${esc(h.note)}</p>`
             : `<p class="obs-note">${esc(OVERHEAD_WAITS)}</p>
         <p class="obs-note">${esc(h.note)} <button class="obs-link" data-open="method">How it's measured</button></p>`
         }`
      : `<p class="obs-note">${esc(h.words)}. ${esc(h.note)} <button class="obs-link" data-open="method">How it's measured</button></p>`;
  } else
    $("overhead").innerHTML =
      `<p class="obs-problem">${esc(unreadable(ov, "coordination overhead", st.host))}</p>`;

  const o = st.outcomes;
  if (o?.ok) {
    const first = !seen.has("finished");
    seen.set("finished", true);
    $("outcomes").innerHTML =
      (o.finished.length
        ? `<ul class="obs-finished">${o.finished
            .slice(0, 6)
            .map((x) => {
              const isNew = !first && !seen.has(`done ${x.id}`);
              seen.set(`done ${x.id}`, true);
              return `<li class="${glow(`done ${x.id}`, Date.now(), isNew)}" title="${esc(x.task ? `${x.task}: ${x.summary}` : x.summary)}"><span class="tick" aria-hidden="true">✓</span><span class="what">${esc(x.task || x.summary || x.id)}</span><small>${esc(byName(x.by))}</small></li>`;
            })
            .join("")}</ul>`
        : "") + `<p class="obs-note">${esc(outcomesLine(o))}</p>`;
  } else
    $("outcomes").innerHTML =
      `<p class="${o ? "obs-problem" : "obs-note"}">${esc(o ? outcomesLine(o) : "Reading what the team finished…")}</p>`;
}

function drawSeats() {
  const team = st.team;
  if (!team?.ok) {
    $("seats").innerHTML = "";
    return;
  }
  const ovSeats = new Map((st.overhead?.ok ? st.overhead.seats : []).map((s) => [s.logicalId, s]));
  const strip = st.overhead?.ok ? strips(st.overhead) : new Map();
  const series = st.overhead?.ok ? (st.overhead.series ?? []) : [];
  const now = Date.now();
  // A young team's per-agent shares are nearly all reading in: the calls show, the percentages wait for a settled reading.
  const young = st.overhead?.ok && teamHeadline(st.overhead).young;
  // No overhead percentage, per agent or for the team, until the team has finished something ("100% coordination overhead" reads as nonsense
  // over a team that has only read in); the split and the calls show from the start.
  const shares = !young && finishedCount() > 0;
  const kernel = !!(st.teams?.ok && st.teams.teams.find((x) => x.name === st.rig)?.kernel);
  const at = clock;
  const rows = inOrder(team.seats).map((s) => {
    const o = seatOverheadWords(ovSeats.get(s.logicalId), st.host);
    const bars = strip.get(s.logicalId);
    const { name, pod } = hidden()
      ? { name: hiddenName(s.logicalId), pod: "" }
      : seatName(s, { kernel });
    const task = doing(s, st.work);
    const plain = s.runtime === "terminal";
    const waits = s.session && (s.state.kind === "asked" || s.state.kind === "prompt");
    const stripHtml = bars
      ? `<div class="obs-strip">${bars
          .map(
            (b, i) =>
              `<div class="b" tabindex="0" data-tip="${esc(bucketWords(b))}" data-i="${i}" aria-label="${esc(bucketWords(b))}">${b.parts
                .map(
                  (p) =>
                    `<span class="k-${p.key}" style="height:${(b.height * p.share * 100).toFixed(2)}%"></span>`,
                )
                .join("")}</div>`,
          )
          .join("")}</div>`
      : `<span class="empty">${esc(plain ? "A terminal, not an agent" : o.note)}</span>`;
    // Marked once when it starts working or takes up a new piece of work.
    const started = changed(`state ${s.logicalId}`, s.state.kind) && s.state.kind === "working";
    const tookUp = changed(`task ${s.logicalId}`, task) && !!task;
    return `<div class="obs-row${st.seat === s.logicalId ? " selected" : ""}${plain ? " plain" : ""}${glow(`seat ${s.logicalId}`, now, started || tookUp)}" data-seat="${esc(s.logicalId)}">
      <div class="obs-who"><div class="obs-name"${hidden() ? "" : ` title="${esc(s.session ?? s.logicalId)}"`}>${esc(name)}${pod ? `<small>${esc(pod)}</small>` : ""}</div></div>
      <div class="obs-now"><div class="obs-state ${esc(s.state.cls)}"><span class="dot ${esc(s.state.cls)}" aria-hidden="true"></span>${waits ? `<a href="/agents/${encodeURIComponent(s.session)}" target="_top" data-focus="agent">${esc(stateWords(s.state, now))}</a>` : esc(stateWords(s.state, now))}</div>${task ? `<div class="obs-task" title="${esc(task)}">${esc(task)}</div>` : ""}</div>
      <div class="obs-stripcell">${stripHtml}</div>
      <div class="obs-ov">${o.value ? `${shares ? `${esc(o.value)} overhead` : ""}<small>${esc(o.note)}</small>` : bars ? `<small>${esc(o.note)}</small>` : ""}</div>
    </div>`;
  });
  const axis = series.length
    ? `<div class="obs-row obs-axisrow" aria-hidden="true"><div class="obs-key">${CLASSES.filter(
        (c) => st.overhead.team?.shares?.[c.key] > 0,
      )
        .map((c) => `<span><i class="k-${c.key}"></i>${esc(c.plain)}</span>`)
        .join(
          "",
        )}</div><div class="obs-axis"><span>${esc(at(series[0].from))}</span><span>${esc(at(series[series.length - 1].until))}</span></div><div></div></div>`
    : "";
  $("seats").innerHTML = rows.join("") + axis;
}

function drawMethod() {
  const ov = st.overhead;
  const body = $("method-body");
  if (!ov?.ok) {
    body.innerHTML = `<h2 tabindex="-1" id="method-title">How coordination overhead is measured</h2><p>${esc(unreadable(ov, "coordination overhead", st.host))}</p>
    <p style="margin-top:16px"><button class="or-btn small" id="close-method">Close</button></p>`;
    $("close-method").onclick = () => closePanel();
    return;
  }
  const m = ov.method;
  body.innerHTML = `<h2 tabindex="-1" id="method-title">How coordination overhead is measured</h2>
    <p>Every model call an agent makes is counted once, weighted by what it costs, and put in one class by what its tools did.
    A call that only reads or thinks takes the class of the next thing it does. Overhead is coordinating plus reading in, out of everything. It counts cost, not usefulness: coordinating that saves rework still counts.</p>
    <dl><dt>Overhead</dt><dd>${esc(m.headline)}</dd><dt>Unit</dt><dd>${esc(m.unit)}</dd><dt>Weight</dt><dd>${esc(m.weight)}</dd>
    ${CLASSES.map((c) => `<dt><i class="k-${c.key}" style="display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:6px"></i>${esc(c.plain)}</dt><dd>${esc(c.says)}</dd>`).join("")}</dl>
    <p class="obs-note">${m.limits.map(esc).join(" ")} ${esc(TERMINAL_WORK)}</p>
    <h2 style="margin-top:18px">This reading</h2>
    <p class="obs-note">From each agent's own transcript on this machine, since ${esc(new Date(ov.window.since).toLocaleString())}; read ${esc(new Date(ov.observedAt).toLocaleTimeString())}. Each call is classed from its tools as it is read; only counts and times are kept, and nothing an agent wrote is stored or shown.</p>
    <table><thead><tr><th>Seat</th><th>Calls</th>${CLASSES.map((c) => `<th>${esc(c.plain)}</th>`).join("")}<th>Overhead</th></tr></thead><tbody>${ov.seats
      .map((s) => {
        const o = seatOverheadWords(s);
        // The overhead read carries ids only: the name comes from the same seat in the team read.
        const seat = (st.team?.ok && st.team.seats.find((x) => x.logicalId === s.logicalId)) || s;
        const nm = seatName(seat, {
          kernel: !!st.teams?.ok && !!st.teams.teams.find((x) => x.name === st.rig)?.kernel,
        });
        // The table names a seat with its pod, so two pods' seats of the same name (two leads) stay apart.
        const who = hidden()
          ? hiddenName(s.logicalId)
          : nm.pod
            ? `${nm.name} · ${nm.pod}`
            : nm.name;
        return s.shares
          ? `<tr><td>${esc(who)}${s.rough ? " (rough)" : ""}</td><td>${callsOf(s.tally)}</td>${CLASSES.map((c) => `<td>${pct(s.shares[c.key])}</td>`).join("")}<td>${pct(s.shares.overhead)}</td></tr>`
          : `<tr><td>${esc(who)}</td><td colspan="${CLASSES.length + 2}" style="text-align:left">${esc(o.note)}</td></tr>`;
      })
      .join("")}${
      ov.team.shares
        ? `<tr><td><b>Team</b></td><td>${callsOf(ov.team.tally)}</td>${CLASSES.map((c) => `<td>${pct(ov.team.shares[c.key])}</td>`).join("")}<td><b>${pct(ov.team.shares.overhead)}</b></td></tr>`
        : ""
    }</tbody></table>
    <p style="margin-top:16px"><button class="or-btn small" id="close-method">Close</button></p>`;
  $("close-method").onclick = () => closePanel();
}

function drawNarration() {
  const n = $("narration");
  n.hidden = !st.narration;
  n.textContent = st.narration;
}

// The small scope note under the picker, only when something true needs saying: the host list couldn't be read, work in hand
// couldn't (its absence shows nowhere else — the captions would just be empty), or a remote host kept its last good answer over
// a failed refresh. The normal local page stays bare.
function drawScope() {
  const note = $("scope-note");
  const lines = [];
  if (st.hosts && !st.hosts.ok)
    lines.push(
      `Couldn't read other hosts${st.hosts.detail ? ` (${st.hosts.detail})` : ""}. This machine is still shown.`,
    );
  if (st.work && !st.work.ok && st.team?.ok)
    lines.push(`Work in hand couldn't be read${st.work.detail ? ` (${st.work.detail})` : ""}.`);
  if (st.host !== "local") {
    const failed = [st.teams, st.team, st.work, st.overhead, st.outcomes].find(
      (a) => a && !a.ok && a.reason !== "cross-host-unavailable",
    );
    if (failed && (st.team?.ok || st.work?.ok || st.outcomes?.ok || st.teams?.ok))
      lines.push(
        `Showing the last read from ${st.host}; couldn't refresh (${failed.detail ?? failed.reason}).`,
      );
  }
  note.hidden = !lines.length;
  note.textContent = lines.join(" ");
}

// Where keyboard focus was, said so it survives a redraw: an element with an id, or the nth focusable inside a seat's row (a strip
// bucket, the agent link). The redraws replace the markup every few seconds, and without this a keyboard user is thrown out each time.
// Each control is found again by its own key (focusKey in model.mjs), never by its position: a row that gains a link before its
// buckets (an agent waiting at a prompt) would otherwise move focus onto a different control.
function focusSpot() {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  const row = el.closest?.(".obs-row[data-seat]");
  return focusKey({
    id: el.id,
    i: el.dataset?.i,
    focus: el.dataset?.focus,
    seat: row?.dataset.seat,
  });
}
function refocus(spot) {
  if (!spot || (document.activeElement && document.activeElement !== document.body)) return;
  const { id, row, within } = focusTarget(spot);
  const el = id
    ? document.getElementById(id)
    : document.querySelector(`.obs-row[data-seat="${CSS.escape(row)}"]`)?.querySelector(within);
  el?.focus({ preventScroll: true });
}

function draw() {
  const spot = focusSpot();
  drawHost();
  drawHead();
  drawLead();
  drawTiles();
  drawSeats();
  drawNarration();
  drawScope();
  drawViews();
  if ($("method").open) drawMethod();
  refocus(spot);
}

// ---------------------------------------------------------------- interaction

function openPanel(name) {
  if (name === "method") {
    drawMethod();
    if (!$("method").open) $("method").showModal();
    // Open at the top: showModal focuses the first control, the Close button at the end, which would scroll past the definition.
    $("method").scrollTop = 0;
    $("method-title")?.focus();
  }
  reportFocus();
}
function closePanel() {
  if ($("method").open) $("method").close();
  reportFocus();
}
document.addEventListener("click", (e) => {
  const open = e.target.closest?.("[data-open]");
  if (open) return openPanel(open.dataset.open);
  if (e.target.closest?.("[data-remove-view]"))
    return removeOpen()
      .then(() => reportFocus())
      .catch((err) => {
        st.narration = `Not removed: ${err.message}`;
        drawNarration();
        reportFocus();
      });
  // The live view: a team's cluster opens it as a ring (and the team's detail below); "Every team" goes back; Now and Charts.
  const cluster = e.target.closest?.("[data-team]");
  if (cluster) {
    const team = cluster.dataset.team;
    openTeam(team);
    return showTeam(team).then(() => (draw(), reportFocus()));
  }
  if (e.target.closest?.("[data-all]")) {
    openTeam(null);
    return reportFocus();
  }
  const tab = e.target.closest?.("[data-tab]");
  if (tab) {
    setTab(tab.dataset.tab);
    return reportFocus();
  }
  const pick = e.target.closest?.("[data-view]");
  if (pick) {
    const id = pick.dataset.view;
    return openView(id === viewState().view ? null : id, {
      rig: st.rig,
      host: st.host,
      startedAt: started(),
      toTeam,
    })
      .then(() => reportFocus())
      .catch((err) => {
        st.narration = `Not shown: ${err.message}`;
        drawNarration();
        reportFocus();
      });
  }
  const row = e.target.closest?.(".obs-row[data-seat]");
  if (row) {
    st.seat = st.seat === row.dataset.seat ? null : row.dataset.seat;
    drawSeats();
    reportFocus();
  }
});
/** Show another team: drop the last one's answers and read the new one now. Not through refresh(), whose per-read guard would skip a
 *  read still in flight for the old team (that answer is then dropped), leaving the new team unread until each schedule's next tick. */
async function showTeam(rig) {
  st.rig = rig;
  st.fixedTeam = true;
  st.team = st.work = st.overhead = st.outcomes = null;
  st.hadWork = false;
  newVisit();
  seen.clear();
  lit.clear();
  st.seat = null;
  draw();
  // Done once its seats are read, which is all a drive op needs to check a seat; the slower reads draw as they land, and the focus is
  // reported again once they have, so an agent sees the team's numbers too.
  Promise.all([landed(readWork()), landed(readOverhead())])
    .then(() => landed(readOutcomes()))
    .then(() => st.rig === rig && reportFocus())
    .catch(() => {});
  await landed(readTeam());
}

/** The state that belongs to one host's showing, saved per host (in memory only) so a switch back shows its last good answers
 *  at once, marked Last read when stale; a reload starts on this machine again. */
const HOST_STATE = {
  teams: null,
  rig: null,
  fixedTeam: false,
  team: null,
  work: null,
  overhead: null,
  outcomes: null,
  readAt: 0,
  seat: null,
  hadWork: false,
};

/** Another host: the team detail, the sky and the Time view change scope together. The new host's own answers are read at once;
 *  an old host's read still out is dropped by its own host guard, never waited for. */
async function showHost(host) {
  if (!host || host === st.host) return;
  st.saved.set(st.host, Object.fromEntries(Object.keys(HOST_STATE).map((f) => [f, st[f]])));
  const restore = st.saved.get(host);
  st.saved.delete(host);
  Object.assign(st, HOST_STATE);
  if (restore) Object.assign(st, restore);
  st.host = host;
  newVisit();
  // What changed is judged within one host's showing: another host's seats share logical ids (orch.lead) but not their history.
  seen.clear();
  lit.clear();
  // The chart drawn for the old host closes (a view is read for one scope); the ring follows the restored or new team.
  closeOpen();
  followTeam(st.rig);
  readSky(host).catch(() => {});
  draw();
  await landed(readTeams());
  if (st.host !== host) return;
  // Done once its seats are read, which is all a drive op needs to check a seat; the slower reads draw as they land.
  Promise.all([landed(readWork()), landed(readOverhead())])
    .then(() => landed(readOutcomes()))
    .then(() => st.host === host && reportFocus())
    .catch(() => {});
  await landed(readTeam());
}

/** A view about another team moves the page to that team, as opening the team would, and answers what the view reads it with. Only
 *  while the open asking is still the person's (`current`): one they've passed by moving on leaves the page where they put it (null). */
async function toTeam(team, { current = () => true, move = () => openTeam(team) } = {}) {
  if (!(st.teams?.ok && st.teams.teams.some((t) => t.name === team))) await readTeams();
  if (!(st.teams?.ok && st.teams.teams.some((t) => t.name === team)))
    throw new Error(`no team "${team}" here`);
  if (!current()) return null;
  // The ring first (the open's own move), then the detail, as the team menu does: a pick the person makes while the detail reads then
  // moves both, and passes the open.
  move();
  if (st.rig !== team) await showTeam(team);
  return { rig: team, startedAt: started() };
}

$("team").addEventListener("change", async (e) => {
  // The ring above and any chart open follow the team picked here, as they do for a team opened from the sky.
  openTeam(e.target.value, { keepTab: true });
  await showTeam(e.target.value);
  draw();
  reportFocus();
});
$("host").addEventListener("change", async (e) => {
  await showHost(e.target.value);
  draw();
  reportFocus();
});
$("method").addEventListener("close", () => reportFocus());

const tip = $("tip");
function showTip(el) {
  const words = el?.dataset?.tip;
  if (!words) return hideTip();
  tip.textContent = words;
  tip.hidden = false;
  const r = el.getBoundingClientRect();
  tip.style.left = `${Math.min(window.innerWidth - 330, Math.max(8, r.left + r.width / 2 - 100))}px`;
  tip.style.top = `${Math.max(8, r.top - 34)}px`;
}
function hideTip() {
  tip.hidden = true;
}
document.addEventListener("pointerover", (e) => showTip(e.target.closest?.("[data-tip]")));
document.addEventListener("focusin", (e) => showTip(e.target.closest?.("[data-tip]")));
document.addEventListener("pointerout", (e) => {
  if (!e.relatedTarget?.closest?.("[data-tip]")) hideTip();
});

// ---------------------------------------------------------------- reading on a schedule

// One guard per read, not one for all: the four schedules share ticks (every 6 s and 15 s tick is also a 3 s tick), and with a
// single guard the seat read, which fires first, made every other read skip, so overhead, outcomes and the team list were read
// once at load and never again.
const inFlight = new Set();
// The host is part of the key: an in-flight read for one host must not skip the same read for another (a switch starts its own
// reads; the old answer is dropped by the read's own guard). Keys are computed once, at the start, so a host switch mid-round
// can't release the wrong ones. The host list itself is global.
const inFlightKey = (k) => (k === "hosts" ? k : `${st.host}:${k}`);
// Each answer is drawn as it lands, so the agents show while the slower reads (outcomes waits for the overhead window) are still out:
// on a busy machine that is seconds sooner than drawing once at the end of the whole round.
const landed = (read) =>
  read.then((fresh) => {
    if (fresh === true) st.readAt = Date.now();
    draw();
    return fresh;
  });
async function refresh(which = ["teams", "hosts", "team", "work", "overhead", "outcomes"]) {
  const keys = new Map();
  for (const k of which) {
    const key = inFlightKey(k);
    if (!inFlight.has(key)) {
      keys.set(k, key);
      inFlight.add(key);
    }
  }
  const todo = [...keys.keys()];
  if (!todo.length) return;
  const fresh = [];
  try {
    if (todo.includes("hosts")) fresh.push(await readHosts());
    if (todo.includes("teams")) {
      const was = st.rig;
      fresh.push(await readTeams());
      // A newly shown team is drawn empty ("Reading your team…") at once, so its name never sits over the last team's rows, and read
      // at once rather than at each schedule's next tick.
      if (st.rig !== was) {
        draw();
        for (const k of ["team", "work", "overhead", "outcomes"])
          if (!todo.includes(k) && !inFlight.has(inFlightKey(k))) {
            todo.push(k);
            keys.set(k, inFlightKey(k));
            inFlight.add(keys.get(k));
          }
      }
    }
    fresh.push(
      ...(await Promise.all([
        todo.includes("team") && landed(readTeam()),
        todo.includes("work") && landed(readWork()),
        todo.includes("overhead") && landed(readOverhead()),
      ])),
    );
    if (todo.includes("outcomes")) fresh.push(await landed(readOutcomes()));
    if (fresh.some((x) => x === true)) st.readAt = Date.now();
  } finally {
    for (const key of keys.values()) inFlight.delete(key);
  }
  draw();
  // An agent beside the page sees the numbers as they change, not only after a click or an op.
  reportFocus({ ifChanged: true });
}
const every = (ms, which) => setInterval(() => !document.hidden && refresh(which), ms);
every(POLL.team, ["team"]);
every(POLL.work, ["work"]);
every(POLL.overhead, ["overhead"]);
every(POLL.outcomes, ["outcomes"]);
every(POLL.teams, ["teams"]);
setInterval(drawHead, 5000);
// Every team and who is talking to whom, and the saved views: read with the page, then every 15 s, on the picked host.
const started = () =>
  (st.teams?.ok
    ? Date.parse(st.teams.teams.find((t) => t.name === st.rig)?.startedAt ?? "")
    : NaN) || null;
setInterval(() => !document.hidden && readSky(st.host), 15000);
// A team's cluster opened from the keyboard, as from a click.
document.addEventListener("keydown", (e) => {
  if ((e.key === "Enter" || e.key === " ") && e.target.closest?.("[data-team]")) {
    e.preventDefault();
    e.target.closest("[data-team]").dispatchEvent(new MouseEvent("click", { bubbles: true }));
  }
});

// ---------------------------------------------------------------- the agent beside it: drive and focus

/** Apply one drive op: { open: { team?, seat?, panel? }, all?, tab?, view?, names?, say? }: a team opens as its ring, all: true shows
 *  every team again, tab "now" or "charts", view opens a view the agent saved (null closes it), names: "hidden" keeps names off. Unknown teams or seats say so rather than silently doing nothing. */
async function apply(op) {
  const open = op?.open && typeof op.open === "object" ? op.open : {};
  if (open.host !== undefined) {
    if (typeof open.host !== "string" || !open.host)
      throw new Error("open.host names a host by its id");
    // "local" is always this page's own machine; anything else must be in the host list, which is read once more for a host the
    // page doesn't have yet (newly registered), as for a team it doesn't know.
    const known = () =>
      open.host === "local" || !!(st.hosts?.ok && st.hosts.hosts.some((h) => h.id === open.host));
    if (open.host !== st.host && !known()) await readHosts();
    if (!known()) throw new Error(`no host "${open.host}" here`);
    if (open.host !== st.host) {
      await showHost(open.host);
      // The person may have picked another host while the reads were out: the op is then out of date, not applied to that host.
      if (st.host !== open.host)
        throw new Error(`superseded: the page moved to ${st.host} meanwhile`);
    }
  }
  if (typeof open.team === "string" && open.team !== st.rig) {
    // The page's last list of teams answers it; the list is read again only for a team it doesn't have yet (just started).
    const known = () => st.teams?.ok && st.teams.teams.some((t) => t.name === open.team);
    if (!known()) await readTeams();
    if (!known()) throw new Error(`no team "${open.team}" here`);
    await showTeam(open.team);
    // The person may have picked another team while the seats were read: the op is then out of date, not applied to that team.
    if (st.rig !== open.team) throw new Error(`superseded: the page moved to ${st.rig} meanwhile`);
  }
  if (typeof open.team === "string") openTeam(open.team);
  if (op.all === true) openTeam(null);
  if (op.tab === "now" || op.tab === "charts") setTab(op.tab);
  if (open.seat !== undefined) {
    if (
      open.seat !== null &&
      !(st.team?.ok && st.team.seats.some((s) => s.logicalId === open.seat))
    )
      throw new Error(`no seat "${open.seat}" in ${st.rig}`);
    st.seat = open.seat;
  }
  if (op.names === "hidden" || op.names === "shown") {
    hideNames(op.names === "hidden");
    // The whole page, not only the views: the team's rows and Finished name agents too (draw() below redraws them).
    drawViews();
  }
  // A view the agent opens is the one it just made for the person, so it's marked as made just now.
  if (op.view !== undefined) {
    if (op.view !== null && typeof op.view !== "string")
      throw new Error("a view is opened by its id");
    await openView(op.view, {
      rig: st.rig,
      host: st.host,
      fresh: true,
      startedAt: started(),
      toTeam,
    });
    document.getElementById("views")?.scrollIntoView({ block: "nearest" });
  }
  if (open.panel === "method") openPanel("method");
  else if (open.panel === null) closePanel();
  if (typeof op.say === "string") st.narration = op.say.slice(0, 400);
  // An op that went through clears an earlier refusal; a line an agent chose to say stays until it says another.
  else if (st.narration.startsWith("Not applied: ")) st.narration = "";
  if (op.refresh) await refresh();
  draw();
  if (st.seat)
    document
      .querySelector(`.obs-row[data-seat="${CSS.escape(st.seat)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  reportFocus();
}

let lastFocus = "";
function reportFocus({ ifChanged = false } = {}) {
  const selection = [
    st.host && { kind: "host", id: st.host },
    st.rig && { kind: "team", id: st.rig },
    st.seat && { kind: "seat", id: st.seat },
  ].filter(Boolean);
  const ov = st.overhead?.ok ? st.overhead : null;
  const view = {
    panel: $("method").open ? "method" : null,
    host: st.host,
    team: st.rig,
    seat: st.seat,
    overhead: ov?.team.shares ? Math.round(ov.team.shares.overhead * 1000) / 1000 : null,
    calls: ov ? callsOf(ov.team.tally) : null,
    working: st.team?.ok ? workingLine(st.team.seats).words : null,
    finished: st.outcomes?.ok ? st.outcomes.finished.length : null,
    ...viewState(),
    // The page's last refusal (an op it couldn't apply, a view it couldn't draw or remove), so the agent that asked learns why: the drive
    // answer only says the op was recorded.
    ...(/^Not (applied|shown|removed): /.test(st.narration) ? { refused: st.narration } : {}),
    // The finished read stops at 500 rows across this machine: a count that may be short says so.
    ...(st.outcomes?.ok && st.outcomes.complete === false ? { finishedCapped: true } : {}),
  };
  const body = JSON.stringify({ surface: "observatory", selection, view, by: "observatory" });
  if (ifChanged && body === lastFocus) return;
  lastFocus = body;
  fetch("/api/focus", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  }).catch(() => {});
}

window.observatory = {
  state: () => ({
    host: st.host,
    team: st.rig,
    seat: st.seat,
    panel: $("method").open ? "method" : null,
  }),
  apply,
  refresh,
};

(async () => {
  // The drive channel starts listening at once, beside the first read, not after it: the SDK's first poll adopts whatever op is already
  // there as "before this page" and never applies it, so on a busy machine (a first round of 5-10 s) an agent's op sent just after
  // the page opened was recorded, acknowledged and then silently never applied.
  refresh()
    .then(() => readSky())
    .then(reportFocus);
  try {
    const { driveSurface } = await import("/signal.js");
    driveSurface({
      surface: "observatory",
      apply: async (op) => {
        try {
          await apply(op);
        } catch (e) {
          st.narration = `Not applied: ${e.message}`;
          drawNarration();
          reportFocus();
          throw e;
        }
      },
    });
  } catch {
    // No drive channel here (an older Studio): the page works without an agent pointing at it.
  }
})();
