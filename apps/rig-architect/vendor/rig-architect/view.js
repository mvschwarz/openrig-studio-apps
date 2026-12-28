// Rig Architect's page, the pure parts: the team as the Agents graph draws it, what changed between two teams in plain words, and
// the drive ops an agent beside the app sends. No DOM here (the page and the tests share it).
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const seatsOf = (team) =>
  (team?.pods ?? []).flatMap((p) =>
    (p.members ?? []).map((m) => ({ ...m, pod: p.id, key: `${p.id}.${m.id}` })),
  );
export const RUNTIME_WORD = Object.freeze({ "claude-code": "Claude Code", codex: "Codex" });
export const STATE_WORD = Object.freeze({
  waiting: "Waiting",
  starting: "Starting",
  ready: "Running",
  attention: "Needs you",
  stopped: "Stopped",
  failed: "Didn't start",
});

/** The sizes the team is drawn at (canvas px at 100%): cards big enough to say what each agent does. */
export const C = Object.freeze({
  w: 264,
  h: 100,
  gap: 10,
  podPad: 12,
  podHead: 32,
  colGap: 24,
  leadGap: 52,
  edge: 4,
});

/** An agent's name as a person reads it: "independent-reviewer" is "Independent reviewer". */
export const roleName = (agent) =>
  String(agent ?? "")
    .replace(/[-_]+/g, " ")
    .trim()
    .replace(/^pm$/i, "Product manager")
    .replace(/^qa$/i, "QA")
    .replace(/^./, (c) => c.toUpperCase());

/** A seat as a person reads it: its spec's label ("Builder"), else its agent's name, else its id. */
export const seatName = (s) =>
  (typeof s?.label === "string" && s.label.trim()) || roleName(s?.agent) || s?.id || "";
/** A team as a person reads it: its label ("Build and check"), else its name. */
export const teamTitle = (t) => (typeof t?.label === "string" && t.label.trim()) || t?.name || "";
/** Which saved rig a start-again restarts, said beside the canvas's title when they differ: the rig restarts by its stable name, and a
 *  label (the canvas's, which an agent may edit) never stands in for it. "" when the title already is that name. @param {any} t @param {any} start */
export const restartsWhich = (t, start) => {
  const name = typeof start?.name === "string" ? start.name : "";
  return name && teamTitle(t) !== name
    ? ` It restarts ${name}, the team saved on this machine.`
    : "";
};

/**
 * Where everything goes: the seat called lead on top, each pod a column of cards under it (in the team's own order, so a change
 * never reshuffles the rest), and a line from the lead to each pod. -> { w, h, lead, pods, edges: [{ pod, d }] }
 */
export function teamLayout(team) {
  const seats = seatsOf(team);
  const lead = seats.find((s) => s.id === "lead") ?? null;
  const cols = (team?.pods ?? [])
    .map((p) => ({
      id: p.id,
      label: p.label || p.id,
      seats: seats.filter((s) => s.pod === p.id && s !== lead),
    }))
    .filter((p) => p.seats.length);
  const colW = C.w + 2 * C.podPad;
  const w =
    Math.max(C.w, cols.length * colW + Math.max(0, cols.length - 1) * C.colGap) + 2 * C.edge;
  const top = C.edge + (lead ? C.h + (cols.length ? C.leadGap : 0) : 0);
  const pods = cols.map((p, i) => {
    const x = C.edge + i * (colW + C.colGap);
    return {
      ...p,
      x,
      y: top,
      w: colW,
      h: C.podHead + p.seats.length * (C.h + C.gap) - C.gap + C.podPad,
      nodes: p.seats.map((seat, k) => ({
        seat,
        x: x + C.podPad,
        y: top + C.podHead + k * (C.h + C.gap),
      })),
    };
  });
  const leadNode = lead ? { seat: lead, x: (w - C.w) / 2, y: C.edge } : null;
  const edges = leadNode
    ? pods.map((p) => {
        const mid = C.edge + C.h + C.leadGap / 2;
        return { pod: p.id, d: `M${w / 2} ${C.edge + C.h}V${mid}H${p.x + p.w / 2}V${p.y}` };
      })
    : [];
  const h = Math.max(top, ...pods.map((p) => p.y + p.h)) + C.edge;
  return { w, h, lead: leadNode, pods, edges };
}

/** A card's classes: the page also sets these in place while a team starts, so its colours move instead of jumping. */
export const cardClass = (
  key,
  { lead = false, states = {}, fresh = new Set(), selected = "" } = {},
) =>
  [
    "gc-node",
    lead && "lead",
    states[key] && `st-${states[key]}`,
    fresh.has(key) && "fresh",
    selected === key && "selected",
  ]
    .filter(Boolean)
    .join(" ");

/** The pods with a seat on its way up or running: the line from the lead to each of them is lit. */
export const litPods = (team, states = {}) =>
  new Set(
    seatsOf(team)
      .filter((s) => s.id !== "lead" && ["starting", "ready"].includes(states[s.key]))
      .map((s) => s.pod),
  );

/**
 * The canvas's HTML: a card per seat (its role, its id, its one-line job, what it runs on and the public rig it came from), the pods,
 * and the lines from the lead. `states` maps a seat to waiting/starting/ready/failed; `fresh` marks seats the last change added;
 * `selected` is the seat whose details show beside the canvas; `parts` gives the jobs; `room` is the canvas's height, so a small team
 * sits in the middle of it.
 */
export function canvasHtml(
  team,
  { states = {}, fresh = new Set(), selected = "", parts = [], room = 0 } = {},
) {
  if (!seatsOf(team).length) return "";
  const lay = teamLayout(team);
  const off = Math.max(0, Math.round((room - lay.h) / 2) - 24);
  const lit = litPods(team, states);
  const card = (n, lead = false) => {
    const s = n.seat,
      st = states[s.key],
      job = parts.find((p) => p.agent === s.agent)?.job ?? "";
    return (
      `<button type="button" class="${esc(cardClass(s.key, { lead, states, fresh, selected }))}" style="left:${n.x}px;top:${n.y + off}px;width:${C.w}px;height:${C.h}px" data-seat="${esc(s.key)}">` +
      `<span class="ra-top"><span class="gc-name">${esc(seatName(s))}</span>` +
      `<span class="ra-st" data-st>${esc(st ? (STATE_WORD[st] ?? st) : "")}</span></span>` +
      `<span class="ra-job">${esc(job)}</span>` +
      `<span class="ra-foot"><span class="ra-id">${esc(s.id)}</span><span class="ra-rt ${s.runtime === "codex" ? "codex" : "claude"}">${esc(RUNTIME_WORD[s.runtime] ?? s.runtime)}</span>` +
      `${s.from ? `<span class="ra-from">from ${esc(s.from)}</span>` : ""}</span></button>`
    );
  };
  return (
    `<div class="gc-content" style="width:${lay.w}px;height:${lay.h + 2 * off}px" data-w="${lay.w}" data-h="${lay.h + 2 * off}">` +
    `<svg class="gc-edges" width="${lay.w}" height="${lay.h + 2 * off}" aria-hidden="true"><g transform="translate(0 ${off})">` +
    lay.edges
      .map(
        (e) =>
          `<path d="${e.d}"></path><path class="lit${lit.has(e.pod) ? " on" : ""}" data-pod="${esc(e.pod)}" pathLength="1" d="${e.d}"></path>`,
      )
      .join("") +
    `</g></svg>` +
    lay.pods
      .map(
        (p) =>
          `<div class="ra-pod" style="left:${p.x}px;top:${p.y + off}px;width:${p.w}px;height:${p.h}px"><span class="gc-pod">${esc(p.label)}</span></div>`,
      )
      .join("") +
    (lay.lead ? card(lay.lead, true) : "") +
    lay.pods.flatMap((p) => p.nodes.map((n) => card(n))).join("") +
    `</div>`
  );
}

/** A team as a small picture (the first screen's cards): the same layout, its cards as blocks, the lead outlined. */
export function miniTeam(team) {
  const lay = teamLayout(team);
  const block = (n, lead) =>
    `<rect class="${lead ? "lead" : ""}" x="${n.x}" y="${n.y}" width="${C.w}" height="${C.h}" rx="14"></rect>` +
    `<rect class="ink" x="${n.x + 20}" y="${n.y + 26}" width="${C.w * 0.5}" height="12" rx="6"></rect>` +
    `<rect class="ink dim" x="${n.x + 20}" y="${n.y + 54}" width="${C.w * 0.72}" height="10" rx="5"></rect>`;
  return (
    `<svg class="mini" viewBox="0 0 ${lay.w} ${lay.h}" aria-hidden="true">` +
    lay.edges.map((e) => `<path d="${e.d}"></path>`).join("") +
    lay.pods
      .map(
        (p) =>
          `<rect class="pod" x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="18"></rect>`,
      )
      .join("") +
    (lay.lead ? block(lay.lead, true) : "") +
    lay.pods.flatMap((p) => p.nodes.map((n) => block(n, false))).join("") +
    `</svg>`
  );
}

/** The public rigs a first team starts from, in the order a person meets them, said for someone who has never run one. A rig the
 *  library doesn't have is left out; the Library lists every rig. */
export const STARTERS = Object.freeze([
  { rig: "starter", title: "Build and check", line: "One agent builds. Another checks the work." },
  {
    rig: "code-review",
    title: "Review code",
    line: "Two agents review the same change separately. The lead weighs what they find.",
  },
  {
    rig: "research",
    title: "Research a question",
    line: "One agent digs for evidence. Another turns it into a summary. A lead runs it.",
  },
  {
    rig: "pm",
    title: "Shape a feature",
    line: "A product manager leads a researcher and a builder, from idea to handoff.",
  },
  {
    rig: "factory",
    title: "Run a product team",
    line: "Lead, product, design, build, QA and two reviewers.",
  },
]);
/** A library rig as a person reads it: its spec's label, else the starter's title, else its name. */
export const rigTitle = (rig) =>
  rig?.team?.label || STARTERS.find((s) => s.rig === rig?.name)?.title || rig?.name || "";
export const starters = (library) =>
  STARTERS.flatMap((s) => {
    const rig = library?.rigs?.find((r) => r.name === s.rig);
    return rig && drawable(rig.team) ? [{ ...s, team: rig.team }] : [];
  });

/** The kernel is the rig every machine already runs for itself (its Advisor and Operator), not a team to start from: the Library
 *  lists it, without "Use this". */
export const KERNEL_WORDS =
  "The kernel runs this machine itself (its Advisor and Operator), so it isn't a team to start from.";
export const startsFrom = (rigName) => rigName !== "kernel";

/** How many agents, and on what: { count: "4 agents", on: "3 on Claude Code, 1 on Codex" }. */
export function headcount(team) {
  const seats = seatsOf(team),
    codex = seats.filter((s) => s.runtime === "codex").length,
    claude = seats.length - codex;
  const of = [claude && `${claude} on Claude Code`, codex && `${codex} on Codex`].filter(Boolean);
  return {
    count: `${seats.length} ${seats.length === 1 ? "agent" : "agents"}`,
    on: of.join(", "),
  };
}

/** Whose sign-ins a team uses: "Claude", "Codex" or "Claude and Codex". */
export const signIns = (team) => {
  const r = new Set(seatsOf(team).map((s) => (s.runtime === "codex" ? "Codex" : "Claude")));
  return ["Claude", "Codex"].filter((x) => r.has(x)).join(" and ");
};

/** A length of time as a clock: 0:07, 1:32. */
export const clock = (ms) => {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * The team with one seat on the other runtime (the seat panel's "Runs on" choice), and its note ("QA (review) now runs on Claude
 * Code."), so a person with only one sign-in can still start any starter team. -> { team, note } or null when nothing changes.
 */
export function withRuntime(team, key, runtime) {
  if (!RUNTIME_WORD[runtime]) return null;
  const seat = seatsOf(team).find((s) => s.key === key);
  if (!seat || seat.runtime === runtime) return null;
  const pods = team.pods.map((p) =>
    p.id !== seat.pod
      ? p
      : { ...p, members: p.members.map((m) => (m.id === seat.id ? { ...m, runtime } : m)) },
  );
  return {
    team: { ...team, pods },
    note: `${seatName(seat)} (${seat.id}) now runs on ${RUNTIME_WORD[runtime]}.`,
  };
}

/** Studio's app list (/api/studio/apps) has Observatory, not archived: a running team then links to it, where the person watches it work. */
export const watchable = (r) =>
  Array.isArray(r?.apps) && r.apps.some((a) => a?.id === "observatory" && a.archived !== true);

/** What changed from one team to the next, in one line ("Added Independent reviewer (r2). Removed QA (qa)."), or "". */
export function changeNote(prev, next) {
  const before = new Map(seatsOf(prev).map((s) => [s.key, s])),
    after = new Map(seatsOf(next).map((s) => [s.key, s]));
  const say = (s) => `${seatName(s)} (${s.id})`;
  const added = [...after.values()].filter((s) => !before.has(s.key)),
    removed = [...before.values()].filter((s) => !after.has(s.key));
  const changed = [...after.values()].filter(
    (s) =>
      before.has(s.key) &&
      (before.get(s.key).agent !== s.agent || before.get(s.key).runtime !== s.runtime),
  );
  const out = [];
  if (added.length) out.push(`Added ${added.map(say).join(", ")}.`);
  if (removed.length) out.push(`Removed ${removed.map(say).join(", ")}.`);
  if (changed.length) out.push(`Changed ${changed.map(say).join(", ")}.`);
  if (!out.length && prev?.name !== next?.name && next?.name) out.push(`Named it ${next.name}.`);
  return out.join(" ");
}

/**
 * One drive op from the agent beside the app (the SDK's /api/drive; the newest op wins, so each carries the whole team):
 *   { op: "show-team", team, note? }  the team to draw; note is the agent's own line for this change
 *   { op: "use-rig", rig }            a public rig from the library, drawn as the team
 *   { op: "select", seat }            show this seat's details
 *   { op: "check" }                   say what's wrong with the team now
 * Starting is never a drive op: only the person's own click starts a team. -> { team?, note?, select?, check?, refused? }
 */
/** A team's design as one comparable string: its pods, their seats (agent and runtime) and its lines, in order. Names, labels,
 *  summaries and "from" notes aren't part of it. Two teams with the same key start the same seats. */
export const designKey = (t) =>
  JSON.stringify({
    pods: (t?.pods ?? []).map((p) => [
      p?.id,
      (p?.members ?? []).map((m) => [m?.id, m?.agent, m?.runtime]),
    ]),
    edges: (Array.isArray(t?.edges) ? t.edges : []).map((e) => [e?.from, e?.to, e?.kind]),
  });

/** Shaped enough to draw: pods as a list, each with its seats as a list (the rules themselves are the provider's check). */
export const drawable = (t) =>
  !!t &&
  typeof t === "object" &&
  Array.isArray(t.pods) &&
  t.pods.every(
    (p) =>
      p &&
      typeof p === "object" &&
      Array.isArray(p.members) &&
      p.members.every((m) => m && typeof m === "object"),
  );

export function applyOp(op, { library = null } = {}) {
  if (!op || typeof op !== "object") return { refused: "Not an op." };
  if (op.op === "show-team")
    return drawable(op.team)
      ? { team: op.team, note: typeof op.note === "string" ? op.note.slice(0, 200) : "" }
      : { refused: "show-team needs a team: pods, each with its members as a list." };
  if (op.op === "use-rig") {
    const rig = library?.rigs?.find((r) => r.name === op.rig);
    if (rig && !startsFrom(rig.name)) return { refused: KERNEL_WORDS };
    return rig
      ? { team: rig.team, note: `Based on ${rigTitle(rig)}.`, quiet: true }
      : { refused: `The library has no rig called ${String(op.rig ?? "")}.` };
  }
  if (op.op === "select") return { select: String(op.seat ?? "") };
  if (op.op === "check") return { check: true };
  if (op.op === "start")
    return {
      refused:
        "Starting a team is the person's own click, so the app doesn't take start from an agent.",
    };
  return { refused: `Unknown op ${String(op.op ?? "")}.` };
}
