// Ideas' view, pure: the board's columns, a card's words, the line that says what an idea goes with, and the map's dots and lines.
// Data in, plain values out, so a test runs it without a browser. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import { routeSvg } from "./route-svg.mjs";

/** The ideas a person sees: merged and dropped ones are kept in the file but not shown. */
export const shown = (board) =>
  (board?.ideas ?? []).filter((i) => i.state !== "merged" && i.state !== "dropped");

const dateOnly = (t) => typeof t === "string" && /^\d{4}-\d{2}-\d{2}$/.test(t);
// Calendar days from old notes have no time zone or clock time. Timed talk still follows the viewer's local time.
const dateOf = (t) => new Date(dateOnly(t) ? `${t}T12:00:00` : t);
const day = (t) => {
  const d = dateOf(t);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
};
export const isToday = (iso, now) => day(iso) === day(now);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** When it was said: "Today, 10:12", "27 Dec", or "3 Mar 2025" in another year. */
export function saidWords(iso, now) {
  const d = dateOf(iso);
  if (Number.isNaN(d.getTime())) return "";
  if (isToday(iso, now) && dateOnly(iso)) return "Today";
  if (isToday(iso, now))
    return `Today, ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const base = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === new Date(now).getFullYear() ? base : `${base} ${d.getFullYear()}`;
}

/** The connections a person sees: ones they kept, and ones the agent is sure enough of; never a dismissed one. */
export function drawn(board) {
  const at = Number(board?.drawAt ?? 0.7);
  const ids = new Set(shown(board).map((i) => i.id));
  return (board?.connections ?? []).filter(
    (c) =>
      ids.has(c.from) &&
      ids.has(c.to) &&
      (c.state === "kept" || (c.state === "proposed" && Number(c.sure) >= at)),
  );
}

/**
 * The board's columns: each group, oldest group first; then "Not sorted" for older ideas in no group, when there are any; then
 * "New today", next to the agent, for today's ideas that aren't in a group yet. Each column's ideas newest first.
 */
export function columnsOf(board, now) {
  const ideas = shown(board);
  // Newest first; an idea with no day (an undated old note) after every dated one.
  const newest = (a, b) =>
    !a.saidAt || !b.saidAt
      ? Number(!a.saidAt) - Number(!b.saidAt)
      : String(b.saidAt).localeCompare(String(a.saidAt));
  const groups = (board?.groups ?? []).map((g) => ({
    id: g.id,
    title: g.title,
    ideas: ideas.filter((i) => i.group === g.id).sort(newest),
  }));
  const loose = ideas.filter((i) => !i.group || !groups.some((g) => g.id === i.group));
  const older = loose.filter((i) => !isToday(i.saidAt, now)).sort(newest);
  const today = loose.filter((i) => isToday(i.saidAt, now)).sort(newest);
  return [
    ...groups,
    ...(older.length ? [{ id: "", title: "Not sorted", ideas: older }] : []),
    ...(today.length || !ideas.length
      ? [{ id: "", title: "New today", today: true, ideas: today }]
      : []),
  ];
}

/** The line under the title: how many ideas, and how many from today. "73 ideas · 4 from today"; "1 idea"; "No ideas yet". */
export function countLine(board, now) {
  const ideas = shown(board);
  if (!ideas.length) return "No ideas yet";
  const today = ideas.filter((i) => isToday(i.saidAt, now)).length;
  return `${ideas.length} ${ideas.length === 1 ? "idea" : "ideas"}${today ? ` · ${today} from today` : ""}`;
}

/**
 * What a card says it goes with: the other idea by name (not just its date), the strongest drawn connection first, and whether the
 * person still has to keep or dismiss it. null when it goes with nothing drawn.
 */
export function goesWith(board, ideaId, now) {
  const byId = new Map(shown(board).map((i) => [i.id, i]));
  const mine = drawn(board)
    .filter((c) => c.from === ideaId || c.to === ideaId)
    .sort((a, b) => (b.state === "kept") - (a.state === "kept") || Number(b.sure) - Number(a.sure));
  if (!mine.length) return null;
  const c = mine[0];
  const other = byId.get(c.from === ideaId ? c.to : c.from);
  const today = isToday(other.saidAt, now);
  return {
    link: c.id,
    idea: other.id,
    words: today ? `Goes with today's “${other.title}”` : `Goes with “${other.title}”`,
    why: c.why,
    open: c.state === "proposed",
    more: mine.length - 1,
  };
}

/** The ideas joined by the one connection worth looking at first: the selected idea's strongest, else the newest the agent is sure of. */
export function litLink(board, selected) {
  const list = drawn(board);
  const order = (a, b) =>
    (b.state === "kept") - (a.state === "kept") ||
    Number(b.sure) - Number(a.sure) ||
    String(b.at).localeCompare(String(a.at));
  // The picked idea's strongest; when it has none, the board's, so the map always shows the one line worth looking at first.
  const mine = selected ? list.filter((c) => c.from === selected || c.to === selected) : [];
  return ([...mine].sort(order)[0] ?? [...list].sort(order)[0])?.id ?? null;
}

/**
 * The map, laid out: each group a soft circle in a row, its ideas inside it one under another, labels to the right so no line runs through
 * a word; ideas in no group in a column after the circles. Lines are the drawn connections, grey, and the one lit link orange.
 * Returns routeSvg's input, so the look is Context Architect's.
 */
export function mapOf(board, { now, selected = null, width = 1400 } = {}) {
  const ideas = shown(board);
  const lit = litLink(board, selected);
  const groups = (board?.groups ?? []).filter((g) => ideas.some((i) => i.group === g.id));
  const GAP = 56,
    ROW = 52,
    PAD = 40,
    CH = 9.5,
    MAXCH = 36,
    INCH = 26;
  // On the map a long title is cut short ("…"), shorter inside a group's circle so a big group still fits the screen; the card and the
  // dot's hover carry it whole.
  const short = (t, max = MAXCH) => (t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t);
  // An idea in no group is named at most as wide as the map allows (a phone's box is narrower than a long name).
  const LOOSE_MAX = Math.max(12, Math.min(MAXCH, Math.floor((width - 2 * PAD - 40) / CH)));
  // The keeper's few words for it when it gave them ("Two cooks"), else its title cut short.
  const labelOf = (i) =>
    i.short
      ? short(i.short, MAXCH)
      : short(i.title, i.group && groups.some((g) => g.id === i.group) ? INCH : LOOSE_MAX);
  // The map names the ideas that matter now: the picked one, the ones a drawn line joins, today's; the rest are quiet
  // dots in their group. A small board (12 or fewer) names them all.
  const linked = new Set(drawn(board).flatMap((c) => [c.from, c.to]));
  const named = (i) =>
    ideas.length <= 12 || i.id === selected || linked.has(i.id) || isToday(i.saidAt, now);
  const dots = [];
  const nodes = [],
    circles = [];
  // Groups in rows that wrap at the width the map has (the page passes its box's), so many ideas make it taller, not a sideways scroll;
  // a group with more than five ideas lists them in two columns, so one circle never outgrows the screen (it was once 4812 px wide, then one
  // circle taller than the screen). Ideas in no group go under the rows, in columns of ten.
  const WRAP = Math.max(640, width - PAD);
  let x = PAD,
    top = PAD,
    rowH = 0;
  for (const g of groups) {
    const all = ideas.filter((i) => i.group === g.id),
      mine = all.filter(named),
      quiet = all.filter((i) => !named(i));
    const cols = mine.length > 5 ? 2 : 1,
      rows = Math.ceil(mine.length / cols);
    const colW = Math.max(160, ...mine.map((i) => labelOf(i).length * CH + 30));
    const inner = mine.length ? cols * colW + (cols - 1) * 24 : 0;
    // Room for its quiet dots too: a ring inside the edge holds about one every 22 px.
    // Wide enough for the group's name where the heading sits (30 px, ~16 px a letter, ~50 px below the top of the ring), up to a
    // 260 px radius; a longer name is cut short ("…") to the ring.
    const half = (g.title.length * 16) / 2 + 16;
    const r = Math.max(
      mine.length ? 150 : 110,
      Math.min(260, Math.ceil((half * half + 2500) / 100)),
      Math.round(
        Math.max(inner / 2 + 30, (rows * ROW + 120) / 2, (quiet.length * 22) / (2 * Math.PI) + 30),
      ),
    );
    if (x > PAD && x + 2 * r > WRAP) {
      x = PAD;
      top += rowH + GAP;
      rowH = 0;
    }
    const cx = x + r,
      cy = top + r;
    const fits = Math.floor((2 * Math.sqrt(r * r - (r - 50) ** 2) - 32) / 16);
    circles.push({
      id: g.id,
      title: g.title.length > fits ? `${g.title.slice(0, fits - 1).trimEnd()}…` : g.title,
      cx,
      cy,
      r,
    });
    mine.forEach((i, k) =>
      nodes.push({
        id: i.id,
        x: cx - inner / 2 + Math.floor(k / rows) * (colW + 24),
        y: cy - ((rows - 1) * ROW) / 2 + (k % rows) * ROW + 24,
        i,
      }),
    );
    // The quiet ones on a ring just inside the edge, leaving the top clear for the group's title.
    quiet.forEach((i, k) => {
      const a =
        -Math.PI / 2 + Math.PI / 5 + (k + 0.5) * ((2 * Math.PI - (2 * Math.PI) / 5) / quiet.length);
      dots.push({
        id: i.id,
        x: Math.round(cx + (r - 18) * Math.cos(a)),
        y: Math.round(cy + (r - 18) * Math.sin(a)),
        title: i.title,
      });
    });
    x = cx + r + GAP;
    rowH = Math.max(rowH, 2 * r);
  }
  const looseAll = ideas.filter((i) => !groups.some((g) => g.id === i.group)),
    loose = looseAll.filter(named);
  const looseTop = circles.length ? top + rowH + GAP : PAD + 40;
  const looseW = Math.max(
    Math.min(240, width - 2 * PAD),
    ...loose.map((i) => labelOf(i).length * CH + 60),
  );
  // Columns of ten, as many as the width holds; on a phone one longer column, so every name stays on the screen.
  const looseCols = Math.max(1, Math.floor((width - PAD - 20) / looseW));
  const PER = Math.max(10, Math.ceil(loose.length / looseCols));
  loose.forEach((i, k) =>
    nodes.push({
      id: i.id,
      x: PAD + 20 + Math.floor(k / PER) * looseW,
      y: looseTop + (k % PER) * ROW,
      i,
    }),
  );
  // Loose quiet ones: a row of dots under the loose names.
  const dotTop = looseTop + Math.min(PER, loose.length) * ROW + (loose.length ? 10 : 0);
  looseAll
    .filter((i) => !named(i))
    .forEach((i, k) =>
      dots.push({
        id: i.id,
        x: PAD + 20 + (k % 40) * 18,
        y: dotTop + Math.floor(k / 40) * 18,
        title: i.title,
      }),
    );
  const tallest = Math.max(
    320,
    ...circles.map((c) => c.cy + c.r + PAD),
    ...nodes.map((n) => n.y + 60),
    ...dots.map((d) => d.y + PAD),
  );
  const widest = Math.max(
    Math.min(480, width),
    ...circles.map((c) => c.cx + c.r + PAD),
    ...nodes.map((n) => n.x + labelOf(n.i).length * CH + 40),
  );
  const litIds = new Set();
  // A connection has no direction on the map: route-svg draws a road left to right, leaving a dot after its label, so each line starts
  // at the idea further left. Drawn the other way it loops back across the map and through the words.
  const at = new Map(nodes.map((n) => [n.id, n]));
  // Only between named ideas (a quiet dot has no line); two in one column go top to bottom, straight from dot to dot (route-svg's vertical
  // road), so the line never doubles back through their words.
  const edges = drawn(board)
    .filter((c) => at.has(c.from) && at.has(c.to))
    .map((c) => {
      if (c.id === lit) [c.from, c.to].forEach((k) => litIds.add(k));
      const a = at.get(c.from),
        b = at.get(c.to);
      if (Math.abs(a.x - b.x) < 40) {
        const [from, to] = a.y <= b.y ? [c.from, c.to] : [c.to, c.from];
        return { from, to, state: c.id === lit ? "lit" : "dim", why: c.why, vertical: true };
      }
      const [from, to] = a.x <= b.x ? [c.from, c.to] : [c.to, c.from];
      return { from, to, state: c.id === lit ? "lit" : "dim", why: c.why };
    });
  return {
    w: widest,
    h: tallest,
    groups: circles,
    nodes: nodes.map((n) => ({
      id: n.id,
      href: `#idea:${encodeURIComponent(n.id)}`,
      kind: "piece",
      font: "sans",
      label: labelOf(n.i),
      sub: isToday(n.i.saidAt, now) ? "today" : saidWords(n.i.saidAt, now),
      x: Math.round(n.x),
      y: Math.round(n.y),
      on: litIds.has(n.id) || n.id === selected,
      why:
        [
          labelOf(n.i) !== n.i.title ? n.i.title : "",
          n.i.source?.excerpt ? `“${n.i.source.excerpt}”` : "",
        ]
          .filter(Boolean)
          .join("\n") || undefined,
    })),
    edges,
    dots,
  };
}

const escAttr = (v) =>
  String(v ?? "").replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );
/** The map as SVG: route-svg draws the named ideas and their lines (Context Architect's look); the quiet ones go on as small dim dots,
 *  each with its title on hover. */
export function mapSvg(board, o) {
  const m = mapOf(board, o);
  const quiet = m.dots
    .map(
      (d) =>
        `<a href="#idea:${encodeURIComponent(d.id)}" aria-label="${escAttr(d.title)}"><circle class="quiet" cx="${d.x}" cy="${d.y}" r="3" fill="#8d9088" fill-opacity="0.55"><title>${escAttr(d.title)}</title></circle></a>`,
    )
    .join("");
  return routeSvg(m).replace(/<\/svg>$/, `<g class="dots">${quiet}</g></svg>`);
}
