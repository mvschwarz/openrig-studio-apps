// Rig Architect's page, the pure parts: the team as the Agents graph draws it, what changed between two teams in plain words, and
// the drive ops an agent beside the app sends. No DOM here (the page and the tests share it).
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import { layoutGraph } from "./graph-canvas.js";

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

/** The team as one graph region: its lead (the seat called lead) on top, each pod a column. */
export function teamLayout(team) {
  const rows = seatsOf(team).map((s) => ({
    id: s.key,
    name: `${s.pod}-${s.id}`,
    pod: s.pod,
    seat: s,
  }));
  return layoutGraph([
    {
      key: "team",
      title: team?.name || "New team",
      sub: team?.summary || "",
      rigs: [{ key: "team", name: team?.name || "team", rows }],
    },
  ]);
}

/**
 * The canvas's HTML (Core's .gc-* classes): the team's box, its lines, the pods' labels and a node per seat. A seat shows its id, its
 * runtime, and once a start is under way its state. `states` maps a seat to waiting/starting/ready/failed; `fresh` marks seats the
 * last change added (they're highlighted briefly); `selected` is the seat whose details show beside the canvas.
 */
export function canvasHtml(team, { states = {}, fresh = new Set(), selected = "" } = {}) {
  if (!seatsOf(team).length)
    return `<p class="ra-empty">No team yet. Pick a public rig in the Library to start from.</p>`;
  const lay = teamLayout(team);
  const px = (b) =>
    `left:${Math.round(b.x)}px;top:${Math.round(b.y)}px${b.w ? `;width:${Math.round(b.w)}px` : ""}${b.h ? `;height:${Math.round(b.h)}px` : ""}`;
  const node = (n, lead = false) => {
    const s = n.row.seat,
      st = states[s.key];
    const cls = [
      "gc-node",
      lead && "lead",
      st && `st-${st}`,
      fresh.has(s.key) && "fresh",
      selected === s.key && "selected",
    ]
      .filter(Boolean)
      .join(" ");
    return (
      `<button type="button" class="${cls}" style="${px(n)}" data-seat="${esc(s.key)}" title="${esc(`${s.key} · ${RUNTIME_WORD[s.runtime] ?? s.runtime}${s.from ? ` · from ${s.from}` : ""}`)}">` +
      `<span class="ra-dot" aria-hidden="true"></span><span class="gc-name">${esc(s.id)}</span>` +
      (lead
        ? `<span class="gc-leadtag">Lead</span>`
        : `<span class="ra-rt">${esc(s.runtime === "codex" ? "Codex" : "Claude")}</span>`) +
      (st ? `<span class="ra-st">${esc(STATE_WORD[st] ?? st)}</span>` : "") +
      `</button>`
    );
  };
  const g = lay.regions[0];
  const rig = g.rigs[0];
  return (
    `<div class="gc-content" style="width:${Math.ceil(lay.w)}px;height:${Math.ceil(lay.h)}px" data-w="${Math.ceil(lay.w)}" data-h="${Math.ceil(lay.h)}">` +
    `<section class="gc-region" style="${px(g)}"><header class="gc-rhead"><b>${esc(g.title)}</b>${g.sub ? `<span class="gc-sub">${esc(g.sub)}</span>` : ""}` +
    `<span class="gc-meta">${seatsOf(team).length} agents</span></header></section>` +
    `<div class="gc-rig" style="${px(rig)}"></div>` +
    `<svg class="gc-edges" width="${Math.ceil(lay.w)}" height="${Math.ceil(lay.h)}" aria-hidden="true"><path d="${lay.edges.join("")}"></path></svg>` +
    (rig.lead ? node(rig.lead, true) : "") +
    rig.pods
      .map(
        (p) =>
          `${p.name ? `<span class="gc-pod" style="${px({ x: p.x + 16, y: p.y })}">${esc(podLabel(team, p.name))}</span>` : ""}${p.nodes.map((n) => node(n)).join("")}`,
      )
      .join("") +
    `</div>`
  );
}
const podLabel = (team, id) => (team.pods ?? []).find((p) => p.id === id)?.label || id;

/** What changed from one team to the next, in one line ("Added review.r2 (Independent reviewer). Removed dev.qa."), or "". */
export function changeNote(prev, next, parts = []) {
  const before = new Map(seatsOf(prev).map((s) => [s.key, s])),
    after = new Map(seatsOf(next).map((s) => [s.key, s]));
  const job = (a) => parts.find((p) => p.agent === a)?.agent ?? a;
  const added = [...after.keys()].filter((k) => !before.has(k)),
    removed = [...before.keys()].filter((k) => !after.has(k));
  const changed = [...after.keys()].filter(
    (k) =>
      before.has(k) &&
      (before.get(k).agent !== after.get(k).agent ||
        before.get(k).runtime !== after.get(k).runtime),
  );
  const out = [];
  if (added.length)
    out.push(`Added ${added.map((k) => `${k} (${job(after.get(k).agent)})`).join(", ")}.`);
  if (removed.length) out.push(`Removed ${removed.join(", ")}.`);
  if (changed.length) out.push(`Changed ${changed.join(", ")}.`);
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
    return rig
      ? { team: rig.team, note: `Started from the ${rig.name} rig.` }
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
