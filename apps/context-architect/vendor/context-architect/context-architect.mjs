// Context Architect's page: what each agent of a team was told and where it came from, the team's check for gaps, and a repair put
// in front of a person in Needs you, from this machine's OpenRig through the Context Architect provider. Copyright 2026 mvschwarz.
// Licensed under the Apache License, Version 2.0.
//
// It reads, and it files a Needs you card; it never changes a file. A person's Accept on that card is what applies a repair (OpenRig
// does it). Anything it can't read says so in words. An agent can open a team, an agent, a piece or a finding, or run the check,
// through the SDK's drive contract (surface "context-architect"), and the page reports what's on screen through focus.
import {
  WORDS,
  agentName,
  checkSentence,
  diffLines,
  groupsOf,
  leadFirst,
  lineInPiece,
  marksFor,
  pieceWhere,
  routingLine,
  statusOf,
  takesEffect,
  teamFindings,
  toldHref,
  toldTo,
  unreadableWords,
  whoDecides,
} from "/vendor/context-architect/model.mjs?v=8c7ea49df19f8233d5a1ed6f1d4bf4b26fa9683cc18bf978cc22369329273eae";
import { applyRoads } from "/vendor/context-architect/roads-view.mjs?v=0c28428b10ab7b3357e2bd17a1218a2f1b5b83d3e5ea3224c7a31d72bf17cad5";

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const API = "/api/context-architect";

const st = {
  teams: null,
  rig: null,
  team: null,
  check: null,
  checking: false,
  // What's open: "team" (the whole team's check) or an agent's session; that agent's read, its open piece and its unfolded groups.
  sel: "team",
  seatRead: null,
  piece: null,
  groups: new Set(),
  finding: null,
  people: null,
  pick: null,
  // A repair put in Needs you: id -> { state "proposing" | "waiting" | "fixed", name (who decides) } or { said } when it couldn't be.
  proposed: new Map(),
};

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
const agents = () => (st.team?.ok ? leadFirst(st.team.agents) : []);
const nameOf = (session) => agentName(agents().find((a) => a.session === session)) || session;

// ---------------------------------------------------------------- drawing

function drawHead() {
  const sel = $("team");
  sel.innerHTML = st.teams?.ok
    ? st.teams.teams
        .map(
          (t) =>
            `<option value="${esc(t.name)}"${t.name === st.rig ? " selected" : ""}>${esc(t.displayName || t.name)}</option>`,
        )
        .join("")
    : `<option>${esc(st.teams ? "Couldn't read the teams" : "Reading…")}</option>`;
  $("lead").textContent =
    st.teams?.ok && !st.teams.teams.length
      ? WORDS.noTeams
      : st.teams && !st.teams.ok
        ? unreadableWords(st.teams)
        : st.team && !st.team.ok
          ? unreadableWords(st.team)
          : st.team
            ? WORDS.lead
            : WORDS.reading;
}

function drawList() {
  const box = $("agents");
  if (!st.team?.ok) return (box.innerHTML = "");
  const gaps = st.check?.ok
    ? teamFindings(st.check).filter((e) => e.severity === "gap").length
    : null;
  const team = `<button class="ca-row${st.sel === "team" ? " on" : ""}" type="button" data-sel="team" aria-pressed="${st.sel === "team"}">
    <span class="ca-name">${esc(WORDS.wholeTeam)}</span><span class="ca-state ${gaps === null ? "idle" : gaps ? "gap" : "ok"}">${esc(gaps === null ? WORDS.notChecked : gaps ? WORDS.gaps(gaps) : WORDS.noGaps)}</span></button>`;
  const rows = agents().map((a) => {
    const s = statusOf(st.check, a.session);
    const sub = a.unreadable
      ? WORDS.unreadableAgent(unreadableWords(a.unreadable))
      : a.totals
        ? WORDS.pieces(a.totals.pieces)
        : "";
    return `<button class="ca-row${st.sel === a.session ? " on" : ""}" type="button" data-sel="${esc(a.session)}" aria-pressed="${st.sel === a.session}">
      <span class="ca-name">${esc(agentName(a))}</span><span class="ca-state ${s.tone}">${esc(s.words)}</span><span class="ca-sub">${esc(sub)}</span></button>`;
  });
  box.innerHTML =
    team +
    rows.join("") +
    (st.team.bounded
      ? `<p class="ca-note">${esc(WORDS.bounded(st.team.bounded.shown, st.team.bounded.of))}</p>`
      : "");
}

function fixTpl(e) {
  const many = e.agents.length > 1,
    name = many ? "Each agent" : nameOf(e.agents[0].session);
  const first = e.agents[0];
  const see = Number.isInteger(first.piece?.order)
    ? ` <button class="ca-link" type="button" data-see="${esc(first.session)}" data-order="${first.piece.order}">${esc(WORDS.seePiece(first.piece.order))}</button>`
    : "";
  const told = toldTo(e, st.check, nameOf);
  let act = "";
  if (e.repair) {
    const p = st.proposed.get(e.repair.id);
    act = `<p class="ca-sub"><b>${esc(WORDS.fix)}</b></p><pre class="ca-diff">${diffLines(
      e.repair.diff,
    )
      .map(
        (l) => `<span class="${l[0] === "-" ? "del" : l[0] === "+" ? "add" : ""}">${esc(l)}</span>`,
      )
      .join("\n")}</pre>
      <p class="ca-effect">${esc(takesEffect(name, e.repair.effectAt))}</p>`;
    act +=
      p?.state === "fixed"
        ? `<p class="ca-said ok" role="status">${esc(WORDS.fixed(name, e.repair.effectAt === "next-start"))}</p>`
        : p?.state === "waiting"
          ? `<p class="ca-said" role="status">${esc(WORDS.waitingFor(p.name))}</p>`
          : p?.state === "proposing"
            ? `<p class="ca-said" role="status">${esc(WORDS.proposing)}</p>`
            : `${p?.said ? `<p class="ca-said" role="status">${esc(p.said)}</p>` : ""}<button class="ca-btn" type="button" data-propose="${esc(e.repair.id)}">${esc(WORDS.propose)}</button>`;
  } else if (e.decide)
    act = `<p class="ca-sub"><b>${esc(WORDS.decide)}</b></p><p class="ca-effect">${esc(e.decide)}</p>`;
  const on = e.agents.some((a) => a.findingId === st.finding);
  return `<li class="ca-finding ${e.severity}${on ? " on" : ""}" data-finding="${esc(first.findingId ?? "")}">
    <p><b>${e.severity === "gap" ? "Gap" : "Note"}</b> · ${esc(e.message)}${see}</p>${told ? `<p class="ca-sub">${esc(told)}</p>` : ""}${act}</li>`;
}

function drawTeam() {
  const btn = `<button class="ca-btn primary" id="check-team" type="button"${st.checking ? " disabled" : ""}>${esc(st.checking ? WORDS.checking : st.check ? WORDS.checkAgain : WORDS.checkTeam)}</button>`;
  if (!st.check)
    return `<div class="ca-teamhead">${btn}<p class="ca-note">${esc(WORDS.checkWhy)}</p></div>`;
  if (!st.check.ok)
    return `<div class="ca-teamhead">${btn}<p class="ca-note">${esc(WORDS.checkFailed)} ${esc(unreadableWords(st.check))}</p></div>`;
  const all = teamFindings(st.check),
    gaps = all.filter((e) => e.severity === "gap"),
    notes = all.filter((e) => e.severity === "note");
  const routing = st.check.seats.map((s) => [s, routingLine(s)]).filter(([, l]) => l);
  return `<div class="ca-teamhead">${btn}<p class="ca-headline" role="status">${esc(checkSentence(st.check))}</p></div>
    ${gaps.length ? `<ul class="ca-findings">${gaps.map(fixTpl).join("")}</ul>` : ""}
    ${notes.length ? `<details><summary>${esc(WORDS.notes(notes.length))}</summary><p class="ca-note">${esc(WORDS.notesWhy)}</p><ul class="ca-findings">${notes.map(fixTpl).join("")}</ul></details>` : ""}
    ${routing.length ? `<details><summary>Sample tasks</summary>${routing.map(([s, l]) => `<p class="ca-note">${esc(nameOf(s.seat.session))}: ${esc(l)}</p>`).join("")}</details>` : ""}`;
}

function drawAgent() {
  const a = agents().find((x) => x.session === st.sel);
  const r = st.seatRead;
  const head = `<div class="ca-agenthead"><h2>${esc(agentName(a))}</h2><a class="ca-link" href="${esc(toldHref(st.sel))}" target="_top">${esc(WORDS.readInFull)} ↗</a></div>
    <p class="ca-note">${esc(WORDS.lede(agentName(a)))}</p>`;
  if (!r) return `${head}<p class="ca-note">${esc(WORDS.reading)}</p>`;
  if (!r.ok) return `${head}<p class="ca-note">${esc(unreadableWords(r))}</p>`;
  const marks = marksFor(st.check, st.sel);
  const groups = groupsOf(r.pieces).map((g) => {
    const rows = g.items.map(
      (
        p,
      ) => `<li><button class="ca-piece${p.order === st.piece ? " on" : ""}${marks.has(p.order) ? " gap" : ""}" type="button" data-piece="${p.order}">
      <span class="ca-order">#${p.order}</span><span class="ca-title">${esc(p.title)}${marks.has(p.order) ? ` <span class="ca-mark">${esc(WORDS.gaps(marks.get(p.order).length))}</span>` : ""}</span>
      <span class="ca-from">${esc(p.source.describe)}</span></button></li>`,
    );
    return `<details class="ca-group" data-group="${esc(g.key)}"${st.groups.has(g.key) ? " open" : ""}><summary>${esc(g.label)} <span class="ca-sub">${g.items.length}</span></summary><ol>${rows.join("")}</ol></details>`;
  });
  const p = r.pieces.find((x) => x.order === st.piece);
  let pane = "";
  if (p) {
    const here = marks.get(p.order) ?? [];
    const lit = here.map((e) => lineInPiece(p, e.at)).filter((i) => i >= 0);
    const text =
      typeof p.text === "string"
        ? `<pre class="ca-text">${p.text
            .split("\n")
            .map((l, i) => `<span class="${lit.includes(i) ? "gap" : ""}">${esc(l)}</span>`)
            .join("\n")}</pre>`
        : `<p class="ca-note">${esc(WORDS.readByName)}</p>`;
    pane = `<button class="ca-link ca-back" type="button" data-piece-close>${esc(WORDS.back)}</button><h3>#${p.order} ${esc(p.title)}</h3>
      <p class="ca-sub">${esc(p.source.describe)}${pieceWhere(p) ? ` · ${esc(pieceWhere(p))}` : ""}</p>${text}${p.truncated ? `<p class="ca-note">${esc(WORDS.truncated)}</p>` : ""}
      ${p.notes.length ? `<p class="ca-note">${esc(p.notes.join(" "))}</p>` : ""}${here.length ? `<ul class="ca-findings">${here.map(fixTpl).join("")}</ul>` : ""}`;
  }
  return `${head}<div class="ca-split${p ? " has-pane" : ""}"><div class="ca-list">${groups.join("")}${r.notes.length ? `<p class="ca-note">${esc(r.notes.join(" "))}</p>` : ""}</div>
    <aside class="ca-pane" aria-label="The piece">${pane}</aside></div>`;
}

function draw() {
  drawHead();
  drawList();
  $("main").innerHTML = !st.team?.ok ? "" : st.sel === "team" ? drawTeam() : drawAgent();
  reportFocus(true);
}

// ---------------------------------------------------------------- reads and acts

async function readTeams() {
  st.teams = await getJson(`${API}/teams`);
  if (st.teams.ok && !st.rig) st.rig = st.teams.teams[0]?.name ?? null;
}

async function readTeam() {
  if (!st.rig) return;
  const rig = st.rig;
  const t = await getJson(`${API}/team?rig=${encodeURIComponent(rig)}`);
  if (st.rig === rig) st.team = t;
}

async function showTeam(rig) {
  Object.assign(st, {
    rig,
    team: null,
    check: null,
    sel: "team",
    seatRead: null,
    piece: null,
    finding: null,
  });
  st.groups.clear();
  st.proposed.clear();
  draw();
  await readTeam();
  draw();
}

/** Open an agent, and a piece of it (its first when none is named), with the piece's group unfolded and the rest folded. */
async function showSeat(session, piece = null) {
  const same = st.sel === session && st.seatRead?.ok;
  st.sel = session;
  if (!same) {
    st.seatRead = null;
    st.groups.clear();
    draw();
    const r = await getJson(`${API}/seat?session=${encodeURIComponent(session)}`);
    if (st.sel !== session) return;
    st.seatRead = r;
  }
  const r = st.seatRead;
  const p = r?.ok
    ? (r.pieces.find((x) => x.order === piece) ??
      (same && piece === null ? r.pieces.find((x) => x.order === st.piece) : null) ??
      r.pieces[0])
    : null;
  st.piece = p ? p.order : null;
  if (p) st.groups.add(p.channel);
  draw();
}

async function runCheck() {
  if (!st.rig || st.checking) return;
  st.checking = true;
  draw();
  const rig = st.rig;
  const c = await postJson(`${API}/check`, { rig });
  st.checking = false;
  if (st.rig !== rig) return;
  st.check = c;
  // A repair that was waiting in Needs you and no longer shows in the check was accepted: it reads as fixed where it was.
  if (c.ok) {
    const now = new Set(
      teamFindings(c)
        .map((e) => e.repair?.id)
        .filter(Boolean),
    );
    for (const p of st.proposed.values())
      if (p.state === "waiting" && !now.has(p.id)) p.state = "fixed";
  }
  draw();
}

// Who a repair waits for goes by the person picked in People, as Core's own Context check routes it. The
// app context's `person` is the signed-in actor, which records who did something and doesn't route, so it's not read here. When the SDK
// adds the People pick to GET /api/context (with Core #5699), it becomes whoDecides's `pick`; until then the page asks.
const peoplePick = async () => null;

async function proposeRepair(id, person) {
  st.proposed.set(id, { id, state: "proposing" });
  draw();
  const r = await postJson(`${API}/propose`, { repair: id, person });
  const name = st.people?.people?.find((x) => x.id === person)?.name ?? person;
  st.proposed.set(id, r.ok ? { id, state: "waiting", name } : { id, said: unreadableWords(r) });
  draw();
}

async function propose(id) {
  if (!st.people)
    [st.people, st.pick] = await Promise.all([getJson(`${API}/people`), peoplePick()]);
  if (!st.people.ok) return (st.proposed.set(id, { id, said: unreadableWords(st.people) }), draw());
  if (!st.people.people.length) return (st.proposed.set(id, { id, said: WORDS.noPeople }), draw());
  const who = whoDecides(st.people.people, st.pick);
  if (!who.choose && who.pick) return proposeRepair(id, who.pick);
  const dlg = $("who");
  $("who-list").innerHTML = st.people.people
    .map(
      (x) =>
        `<label><input type="radio" name="who" value="${esc(x.id)}"${x.id === who.pick ? " checked" : ""}> ${esc(x.name)}</label>`,
    )
    .join("");
  dlg.returnValue = "";
  dlg.onclose = () => {
    const picked =
      dlg.returnValue === "ok" ? dlg.querySelector("input[name=who]:checked")?.value : null;
    if (picked) proposeRepair(id, picked);
  };
  dlg.showModal();
}

// Back from Needs you: check again by itself, keeping the same agent and piece open, so an accepted repair shows as fixed where it was.
const waitingOnNeeds = () => [...st.proposed.values()].some((p) => p.state === "waiting");
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && waitingOnNeeds()) runCheck();
});
window.addEventListener("focus", () => {
  if (waitingOnNeeds()) runCheck();
});

// ---------------------------------------------------------------- the agent beside the app: drive and focus

/**
 * An op from the agent beside the app: show-team {team}, show-seat {seat}, open-piece {seat, order}, run-check, open-finding {id}; and on
 * the Roads view build-roads {seat}, propose-roads {seat, roads}.
 */
async function apply(op) {
  const k = op?.op;
  if (k === "show-team") {
    if (!st.teams?.ok || !st.teams.teams.some((t) => t.name === op.team))
      throw new Error(`no team named ${op.team} on this machine`);
    return showTeam(op.team);
  }
  if (k === "show-seat" || k === "open-piece") {
    if (!agents().some((a) => a.session === op.seat))
      throw new Error(`no agent ${op.seat} in this team`);
    await showSeat(op.seat, k === "open-piece" ? op.order : null);
    if (k === "open-piece" && !st.seatRead?.ok)
      throw new Error(`couldn't read what ${op.seat} was told`);
    if (k === "open-piece" && !st.seatRead.pieces.some((p) => p.order === op.order))
      throw new Error(`no piece ${op.order} for ${op.seat}`);
    return;
  }
  if (k === "run-check") {
    st.sel = "team";
    return runCheck();
  }
  if (k === "open-finding") {
    if (!st.check?.ok) await runCheck();
    const f = st.check?.ok
      ? st.check.seats.flatMap((s) => s.findings).find((x) => x.id === op.id)
      : null;
    if (!f) throw new Error(`no finding ${op.id} in the last check`);
    Object.assign(st, { finding: f.id, sel: "team" });
    draw();
    document
      .querySelector(`[data-finding="${CSS.escape(f.id)}"]`)
      ?.scrollIntoView({ block: "center" });
    return;
  }
  // The Roads view's own: the missing roads, found by the app or proposed by the agent, listed for the person's one Add.
  if (k === "build-roads" || k === "propose-roads") return applyRoads(op);
  throw new Error(`unknown op ${k}`);
}

let lastFocus = "";
function reportFocus(ifChanged = false) {
  const view = {
    team: st.rig,
    open: st.sel,
    piece: st.sel !== "team" ? st.piece : null,
    finding: st.finding,
    checked: st.check?.ok ? { gaps: st.check.counts.gaps, notes: st.check.counts.notes } : null,
  };
  const body = JSON.stringify({
    surface: "context-architect",
    selection: st.sel !== "team" ? { seat: st.sel, piece: st.piece } : null,
    view,
    by: "context-architect",
  });
  if (ifChanged && body === lastFocus) return;
  lastFocus = body;
  fetch("/api/focus", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  }).catch(() => {});
}

window.contextArchitect = {
  state: () => ({ team: st.rig, open: st.sel, piece: st.piece, finding: st.finding }),
  apply,
};

// ---------------------------------------------------------------- events

$("team").addEventListener("change", (e) => showTeam(e.target.value));
document.addEventListener("click", (e) => {
  const t = e.target.closest?.(
    "[data-sel],[data-piece],[data-piece-close],[data-propose],[data-see],#check-team",
  );
  if (!t) return;
  if (t.id === "check-team") return runCheck();
  if (t.dataset.sel)
    return t.dataset.sel === "team" ? ((st.sel = "team"), draw()) : showSeat(t.dataset.sel);
  if (t.dataset.piece) return ((st.piece = Number(t.dataset.piece)), draw());
  if (t.hasAttribute("data-piece-close")) return ((st.piece = null), draw());
  if (t.dataset.propose) return propose(t.dataset.propose);
  if (t.dataset.see) return showSeat(t.dataset.see, Number(t.dataset.order));
});
// A group folded or unfolded by hand stays that way across redraws.
document.addEventListener(
  "toggle",
  (e) => {
    const g = e.target?.dataset?.group;
    if (g) e.target.open ? st.groups.add(g) : st.groups.delete(g);
  },
  true,
);

(async () => {
  // The drive channel listens from the start, beside the first read (Observatory's lesson: an op sent just after the page opened would
  // otherwise be taken as "before this page" and never applied).
  readTeams()
    .then(() => (draw(), readTeam()))
    .then(draw);
  try {
    const { driveSurface } = await import("/signal.js");
    driveSurface({ surface: "context-architect", apply });
  } catch {
    // No drive channel here (an older Studio): the page works without an agent pointing at it.
  }
})();
