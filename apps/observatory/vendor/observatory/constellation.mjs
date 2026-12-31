// Observatory's live view: every team on this machine as a cluster of dots, one per agent; an agent working now glows, the rest are dim;
// a thin line joins two agents while work passes between them, across teams too. Then one team on its own, as a ring. Pure layout and
// SVG strings, so tests read every dot. No agent's name or address is drawn: the view is safe to show on a screen share as it is.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.

const GOLDEN = Math.PI * (3 - Math.sqrt(5));
const r1 = (n) => +n.toFixed(1);
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

/** A member's queue address: its session, or `<pod>-<member>@<team>` from its id (as the shared reader's seatAddress makes it). */
const addressOf = (team, m) =>
  typeof m?.session === "string" && m.session
    ? m.session
    : `${String(m?.logicalId ?? "").replaceAll(".", "-")}@${team}`;
const lit = (m) => m?.state?.kind === "working";

/** Points spread evenly inside a circle of radius R, the same for the same count (a sunflower's pattern). */
function spread(n, R) {
  return Array.from({ length: n }, (_, i) => {
    const r = R * Math.sqrt((i + 0.5) / Math.max(1, n)),
      a = i * GOLDEN;
    return [r * Math.cos(a), r * Math.sin(a)];
  });
}

/** The teams worth drawing: running (some seats up counts), not the kernel, with their members. */
export const drawnTeams = (teams) =>
  (Array.isArray(teams) ? teams : []).filter(
    (t) => t && t.running && !t.kernel && Array.isArray(t.members) && t.members.length,
  );

/**
 * Every team's cluster laid out on a grid, each agent a dot, and the lines between agents talking now (pairs from talkNow).
 * @param {any[]} teams teams() with members @param {any[]} pairs @param {{ width?: number, height?: number }} [o]
 */
export function constellation(teams, pairs = [], { width = 1100, height = 560 } = {}) {
  const list = drawnTeams(teams);
  const n = list.length;
  const cols = Math.max(1, Math.ceil(Math.sqrt((n * width) / height))),
    rows = Math.max(1, Math.ceil(n / cols));
  const cw = width / cols,
    ch = height / rows;
  const where = new Map();
  const clusters = list.map((t, k) => {
    // The last row, when it isn't full, sits centred under the rest.
    const row = Math.floor(k / cols),
      inRow = row === rows - 1 ? n - row * cols : cols;
    const cx = cw * (k % cols) + cw / 2 + ((cols - inRow) * cw) / 2,
      cy = ch * row + ch / 2;
    const R = Math.min(cw, ch) * 0.36 * Math.min(1, Math.sqrt(t.members.length / 12) + 0.25);
    const pts = spread(t.members.length, R);
    const nodes = t.members.map((m, i) => {
      const node = { x: r1(cx + pts[i][0]), y: r1(cy + pts[i][1]), lit: lit(m) };
      where.set(addressOf(t.name, m), { ...node, team: t.name });
      return node;
    });
    return { team: t.name, cx: r1(cx), cy: r1(cy), r: r1(R), nodes };
  });
  const edges = lines(pairs, where);
  const agents = clusters.reduce((s, c) => s + c.nodes.length, 0);
  return {
    agents,
    teams: n,
    working: clusters.reduce((s, c) => s + c.nodes.filter((x) => x.lit).length, 0),
    clusters,
    edges,
    width,
    height,
  };
}

/** Lines for the pairs whose two agents are both on the map: a gentle curve, marked when it crosses between teams. */
function lines(pairs, where) {
  const out = [];
  for (const p of Array.isArray(pairs) ? pairs : []) {
    const a = where.get(p?.a),
      b = where.get(p?.b);
    if (!a || !b) continue;
    const mx = (a.x + b.x) / 2,
      my = (a.y + b.y) / 2,
      dx = b.x - a.x,
      dy = b.y - a.y,
      len = Math.hypot(dx, dy) || 1;
    const bend = Math.min(60, len * 0.18);
    out.push({
      x1: a.x,
      y1: a.y,
      x2: b.x,
      y2: b.y,
      qx: r1(mx - (dy / len) * bend),
      qy: r1(my + (dx / len) * bend),
      across: a.team !== b.team,
    });
  }
  return out;
}

/** One team as a ring: its agents spread inside a large circle, the lines among them. Null when the team isn't running here. */
export function teamRing(teams, name, pairs = [], { size = 440 } = {}) {
  const t = drawnTeams(teams).find((x) => x.name === name);
  if (!t) return null;
  const c = size / 2,
    R = size * 0.36;
  const pts = spread(t.members.length, R);
  const where = new Map();
  const nodes = t.members.map((m, i) => {
    const node = { x: r1(c + pts[i][0]), y: r1(c + pts[i][1]), lit: lit(m) };
    where.set(addressOf(t.name, m), { ...node, team: t.name });
    return node;
  });
  return {
    team: t.name,
    size,
    r: r1(size * 0.46),
    nodes,
    edges: lines(pairs, where),
    agents: nodes.length,
    working: nodes.filter((x) => x.lit).length,
  };
}

const dot = (n, r) =>
  n.lit
    ? `<circle class="obs-star-glow" cx="${n.x}" cy="${n.y}" r="${r * 2.6}"/><circle class="obs-star lit" cx="${n.x}" cy="${n.y}" r="${r}"/>`
    : `<circle class="obs-star" cx="${n.x}" cy="${n.y}" r="${r * 0.85}"/>`;
const curve = (e) =>
  `<path class="obs-talk${e.across ? " across" : ""}" d="M${e.x1},${e.y1} Q${e.qx},${e.qy} ${e.x2},${e.y2}"/>`;

/** The live view as SVG: each team a group a person can open (data-team), its agents' dots, and the lines between talking agents. */
export function constellationSvg(m) {
  const out = [
    `<svg class="obs-sky" viewBox="0 0 ${m.width} ${m.height}" role="img" aria-label="${esc(`${m.agents} agents in ${m.teams} teams; ${m.working} working now; ${m.edges.length} pairs passing work between them`)}">`,
  ];
  for (const e of m.edges) out.push(curve(e));
  m.clusters.forEach((c, k) => {
    out.push(
      `<g class="obs-cluster" data-team="${esc(c.team)}" tabindex="0" role="button" aria-label="${esc(`Team ${k + 1}: ${c.nodes.length} agents, ${c.nodes.filter((x) => x.lit).length} working`)}"><circle class="obs-cluster-hit" cx="${c.cx}" cy="${c.cy}" r="${r1(c.r + 14)}"/>`,
    );
    for (const n of c.nodes) out.push(dot(n, 4));
    out.push("</g>");
  });
  out.push("</svg>");
  return out.join("");
}

/** One team's ring as SVG. */
export function ringSvg(g) {
  const c = g.size / 2;
  const out = [
    `<svg class="obs-sky obs-ring" viewBox="0 0 ${g.size} ${g.size}" role="img" aria-label="${esc(`One team: ${g.agents} agents, ${g.working} working now`)}">`,
    `<circle class="obs-ring-edge" cx="${c}" cy="${c}" r="${g.r}"/>`,
  ];
  for (const e of g.edges) out.push(curve(e));
  for (const n of g.nodes) out.push(dot(n, 11));
  out.push("</svg>");
  return out.join("");
}
