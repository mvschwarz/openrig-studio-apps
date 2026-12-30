// @ts-check
// A route drawn as dots and lines: where an agent starts, the signs it follows, and the piece of knowledge it needs, or the place
// where the road stops. Pure: data in, an SVG string out, so a test can run it and another app can draw its own dots the same way.
//
// The look, shared with other apps that draw dots and lines: a piece is a small dot with a label (mono for a file's name, the sans
// stack with font: "sans" for an idea), never under 18 px; a group is a big soft circle with its title; a line is a curved path, grey
// and thin; the route being asked about is the accent colour and thick (or plain ink beside a broken one); a road that doesn't arrive is faint red dots all the way to
// what it couldn't reach, with a red x where it stops. No line runs through a word. A "why" is a <title>, shown on hover or focus.

/** Sizes, in SVG units at 100%. */
export const R = Object.freeze({
  dot: 7,
  trail: 14,
  lit: 3,
  dim: 1.5,
  x: 11,
  labelGap: 14,
  pillH: 40,
  pillPad: 18,
  mono: 18,
  sans: 18,
  sub: 16,
});

/** Colours, from the kit's tokens (tokens.css), so a page that sets them can override them. */
export const INK = Object.freeze({
  bg: "var(--bg, #111210)",
  panel: "var(--panel, #191b18)",
  ink: "var(--ink, #eeeae2)",
  muted: "var(--muted, #b1b3aa)",
  line: "var(--line, #34372f)",
  accent: "var(--accent, #ff943d)",
  stop: "var(--bad, #ee7b65)",
  dim: "#8d9088",
});

const MONO = "SFMono-Regular, ui-monospace, Menlo, Consolas, monospace";
const SANS = "Helvetica Neue, Helvetica, Arial, sans-serif";

const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c,
  );

/**
 * A soft curve from a to b that leaves and arrives level, like a road on a map.
 * @param {{x:number,y:number}} a @param {{x:number,y:number}} b
 */
export function curve(a, b) {
  const dx = Math.max(40, Math.abs(b.x - a.x) * 0.45);
  return `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`;
}

/**
 * The point where a line meets a node: the edge of a router's pill, or the dot itself.
 * @param {any} n @param {"in"|"out"} side
 */
function port(n, side) {
  if (n.kind === "router") return { x: n.x + (side === "out" ? n.w / 2 : -n.w / 2), y: n.y };
  // A line leaves a piece after its label, so it never runs over the words.
  if (side === "out" && n.kind === "piece" && (n.labelSide ?? "right") === "right")
    return { x: n.x + R.labelGap + textWidth(n.label, n.font) + 8, y: n.y };
  return { x: n.x, y: n.y };
}

/** About how wide a label is: mono, or the sans stack (narrower). @param {string} s @param {"mono"|"sans"} [font] */
export const textWidth = (s, font = "mono") =>
  Math.round(String(s).length * (font === "sans" ? R.sans * 0.52 : R.mono * 0.6));

/**
 * A road through waypoints: one soft curve per leg.
 * @param {{x:number,y:number}[]} pts
 */
export function road(pts) {
  return pts
    .slice(1)
    .map((b, i) => {
      const c = curve(pts[i], b);
      return i ? c.replace(/^M[^C]*/, "") : c;
    })
    .join(" ");
}

/** How wide a router's pill is for its label. @param {string} label */
export const pillWidth = (label) => Math.round(label.length * R.mono * 0.6 + R.pillPad * 2);

/**
 * Draw a route.
 * @param {{
 *   w: number, h: number, view?: [number, number, number, number],
 *   groups?: { id: string, title: string, cx: number, cy: number, r: number }[],
 *   nodes: { id: string, kind: "trailhead"|"router"|"piece", label: string, sub?: string, x: number, y: number, href?: string,
 *            labelSide?: "right"|"left"|"below", on?: boolean, bad?: boolean, why?: string, font?: "mono"|"sans" }[],
 *   edges: { from: string, to: string|null, state: "lit"|"plain"|"dim"|"broken", why?: string, via?: { x: number, y: number }[],
 *            stopAt?: { x: number, y: number, label: string }, vertical?: boolean }[],
 * }} map
 * @returns {string} an <svg> element
 */
export function routeSvg(map) {
  const nodes = new Map(
    map.nodes.map((n) => [n.id, n.kind === "router" ? { ...n, w: pillWidth(n.label) } : n]),
  );
  const out = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${(map.view ?? [0, 0, map.w, map.h]).join(" ")}" role="img" class="route">`,
  );
  for (const g of map.groups ?? []) {
    out.push(
      `<g class="group"><circle cx="${g.cx}" cy="${g.cy}" r="${g.r}" fill="${INK.panel}" stroke="${INK.dim}" stroke-width="1.5"/>`,
      `<text x="${g.cx}" y="${g.cy - g.r + 54}" text-anchor="middle" fill="${INK.ink}" font-size="30" font-weight="600" font-family="Helvetica Neue, Helvetica, Arial, sans-serif">${esc(g.title)}</text></g>`,
    );
  }
  // Lines under the dots: dim first, then the route being asked about on top.
  const order = { dim: 0, broken: 1, plain: 2, lit: 3 };
  for (const e of [...map.edges].sort((a, b) => order[a.state] - order[b.state])) {
    const a = nodes.get(e.from),
      b = e.to ? nodes.get(e.to) : null;
    if (!a || (!b && !e.stopAt)) continue;
    // A road that doesn't arrive still runs, as faint dots, all the way to what it couldn't reach; the x sits on it where it stops.
    // A vertical road (a phone's, labels to the right) runs straight down from dot to dot, clear of the words.
    const from = e.vertical ? { x: a.x, y: a.y } : port(a, "out");
    const to = b
      ? e.vertical
        ? { x: b.x, y: b.y }
        : port(/** @type {any} */ (b), "in")
      : /** @type {any} */ (e.stopAt);
    const d = e.vertical
      ? `M${from.x},${from.y} L${to.x},${to.y}`
      : road([from, ...(e.via ?? []), to]);
    const why = e.why ? `<title>${esc(e.why)}</title>` : "";
    if (e.state === "lit")
      out.push(
        `<path class="road lit" d="${d}" fill="none" stroke="${INK.accent}" stroke-width="${R.lit}" stroke-linecap="round">${why}</path>`,
      );
    else if (e.state === "plain")
      out.push(
        `<path class="road plain" d="${d}" fill="none" stroke="${INK.ink}" stroke-width="${R.lit - 0.5}" stroke-linecap="round" stroke-opacity="0.85">${why}</path>`,
      );
    else if (e.state === "dim")
      out.push(
        `<path class="road" d="${d}" fill="none" stroke="${INK.dim}" stroke-width="${R.dim}" stroke-opacity="0.75">${why}</path>`,
      );
    else {
      out.push(
        `<path class="road broken" d="${d}" fill="none" stroke="${INK.stop}" stroke-width="${R.lit}" stroke-opacity="0.55" stroke-dasharray="1 10" stroke-linecap="round">${why}</path>`,
      );
      if (e.stopAt) {
        const { x, y } = e.stopAt,
          k = R.x;
        out.push(
          `<g class="stop"><circle cx="${x}" cy="${y}" r="${k + 6}" fill="${INK.bg}"/><path d="M${x - k},${y - k} L${x + k},${y + k} M${x + k},${y - k} L${x - k},${y + k}" stroke="${INK.stop}" stroke-width="4" stroke-linecap="round"/>`,
          e.vertical
            ? `<text x="${x + k + 14}" y="${y + 6}" text-anchor="start" fill="${INK.stop}" font-size="${R.sans}" font-family="${SANS}">${esc(e.stopAt.label)}</text></g>`
            : `<text x="${x}" y="${y + 40}" text-anchor="middle" fill="${INK.stop}" font-size="${R.sans}" font-family="${SANS}">${esc(e.stopAt.label)}</text></g>`,
        );
      }
    }
  }
  for (const n of nodes.values()) {
    const lit = n.bad ? INK.stop : n.on ? INK.accent : INK.ink;
    const open = n.href ? `<a href="${esc(n.href)}">` : "",
      close = n.href ? "</a>" : "";
    const tip = n.why ? `<title>${esc(n.why)}</title>` : "";
    if (n.kind === "trailhead") {
      out.push(
        `<g class="node trailhead">${open}${tip}<circle cx="${n.x}" cy="${n.y}" r="${R.trail}" fill="${INK.ink}"/>`,
        `<text x="${n.x}" y="${n.y - 30}" text-anchor="middle" fill="${INK.ink}" font-size="26" font-weight="600" font-family="Helvetica Neue, Helvetica, Arial, sans-serif">${esc(n.label)}</text>`,
        n.sub
          ? `<text x="${n.x}" y="${n.y + 42}" text-anchor="middle" fill="${INK.muted}" font-size="${R.sans}" font-family="Helvetica Neue, Helvetica, Arial, sans-serif">${esc(n.sub)}</text>`
          : "",
        `${close}</g>`,
      );
    } else if (n.kind === "router") {
      const w = /** @type {number} */ (n.w);
      out.push(
        `<g class="node router">${open}${tip}<rect x="${n.x - w / 2}" y="${n.y - R.pillH / 2}" width="${w}" height="${R.pillH}" rx="${R.pillH / 2}" fill="${INK.bg}" stroke="${n.on ? INK.accent : INK.dim}" stroke-width="${n.on ? 3 : 1.5}"/>`,
        `<text x="${n.x}" y="${n.y + 5}" text-anchor="middle" fill="${lit}" font-size="${R.mono}" font-family="SFMono-Regular, ui-monospace, Menlo, Consolas, monospace">${esc(n.label)}</text>`,
        n.sub
          ? `<text x="${n.x}" y="${n.y + R.pillH / 2 + 24}" text-anchor="middle" fill="${INK.muted}" font-size="${R.sub}" font-family="${SANS}">${esc(n.sub)}</text>`
          : "",
        `${close}</g>`,
      );
    } else {
      const side = n.labelSide ?? "right";
      const tx = side === "left" ? n.x - R.labelGap : side === "below" ? n.x : n.x + R.labelGap;
      const ty = side === "below" ? n.y + 26 : n.y + 5;
      const anchor = side === "left" ? "end" : side === "below" ? "middle" : "start";
      const sans = n.font === "sans";
      out.push(
        `<g class="node piece${n.on ? " on" : ""}">${open}${tip}<circle cx="${n.x}" cy="${n.y}" r="${n.on ? R.dot + 2 : R.dot}" fill="${n.bad ? INK.stop : n.on ? INK.accent : INK.ink}"/>`,
        `<text x="${tx}" y="${ty}" text-anchor="${anchor}" fill="${lit}" font-size="${sans ? R.sans : R.mono}" font-family="${sans ? SANS : MONO}">${esc(n.label)}</text>`,
        n.sub
          ? `<text x="${tx}" y="${ty + 22}" text-anchor="${anchor}" fill="${INK.muted}" font-size="${R.sub}" font-family="${sans ? SANS : MONO}">${esc(n.sub)}</text>`
          : "",
        `${close}</g>`,
      );
    }
  }
  out.push("</svg>");
  return out.join("");
}

/**
 * The whole map pulled back: each folder a soft circle with its title and count, its files as dots inside (reached ones bright,
 * the rest dim), and the files on the road being asked about lit. Pure: layout and dots in, an SVG string out.
 * @param {{ w: number, h: number, circles: { area: string, reached: number, dark: number, cx: number, cy: number, r: number }[] }} layout
 * @param {{ file: string, area: string, step: number | null }[]} dots
 * @param {{ lit?: Set<string>, start?: Set<string>, title?: (area: string) => string }} [o]
 */
export function mapSvg(
  layout,
  dots,
  { lit = new Set(), start = new Set(), title = (a) => a.split("/").slice(-2).join("/") } = {},
) {
  const byArea = new Map();
  for (const d of dots) {
    if (!byArea.has(d.area)) byArea.set(d.area, []);
    byArea.get(d.area).push(d);
  }
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${layout.w} ${layout.h}" role="img" class="route map">`,
  ];
  for (const c of layout.circles) {
    out.push(
      `<g class="group"><circle cx="${c.cx}" cy="${c.cy}" r="${c.r}" fill="${INK.panel}" stroke="${INK.dim}" stroke-width="1.5"><title>${esc(c.area)}</title></circle>`,
      `<text x="${c.cx}" y="${c.cy + c.r + 24}" text-anchor="middle" fill="${INK.ink}" font-size="${R.mono}" font-family="SFMono-Regular, ui-monospace, Menlo, Consolas, monospace">${esc(title(c.area))}</text>`,
      `<text x="${c.cx}" y="${c.cy + c.r + 46}" text-anchor="middle" fill="${INK.muted}" font-size="${R.sub}" font-family="${SANS}">${c.reached} of ${c.reached + c.dark} reached</text>`,
    );
    // Dots on a sunflower spiral inside the circle: reached first (nearest the middle), then the dark ones.
    const ds = [...(byArea.get(c.area) ?? [])].sort(
      (a, b) => (a.step === null) - (b.step === null) || (a.step ?? 0) - (b.step ?? 0),
    );
    const n = Math.max(ds.length, 1);
    ds.forEach((d, i) => {
      const rr = (c.r - 10) * Math.sqrt((i + 0.5) / n),
        t = i * 2.39996;
      const x = Math.round(c.cx + rr * Math.cos(t)),
        y = Math.round(c.cy + rr * Math.sin(t));
      const on = lit.has(d.file),
        first = start.has(d.file);
      const fill = on ? INK.accent : d.step === null ? INK.dim : INK.ink;
      const op = d.step === null && !on ? 0.35 : 1;
      out.push(
        `<circle class="dot${on ? " on" : ""}${first ? " start" : ""}" cx="${x}" cy="${y}" r="${first ? R.dot + 4 : on ? R.dot : 4}" fill="${fill}" fill-opacity="${op}"><title>${esc(d.file)}</title></circle>`,
      );
    });
    out.push("</g>");
  }
  out.push("</svg>");
  return out.join("");
}

/**
 * One place on the map, in its own cell: a soft ring sized by how many files it holds, its files as dots inside (reached ones bright,
 * the rest faint, the road's own files lit). The page puts its name and count under it, in HTML. Pure: an SVG string out.
 * @param {{ area: string, reached: number, dark: number }} a @param {{ file: string, step: number | null }[]} dots
 * @param {{ lit?: Set<string>, start?: Set<string>, biggest?: number }} [o]
 */
export function areaSvg(a, dots, { lit = new Set(), start = new Set(), biggest = 1 } = {}) {
  const S = 180,
    c = S / 2;
  const r = Math.round(30 + 51 * Math.sqrt((a.reached + a.dark) / Math.max(1, biggest)));
  const ds = [...dots].sort(
    (x, y) => (x.step === null) - (y.step === null) || (x.step ?? 0) - (y.step ?? 0),
  );
  const n = Math.max(ds.length, 1);
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${S} ${S}" role="img" class="route area"><title>${esc(a.area)}</title>`,
    `<circle cx="${c}" cy="${c}" r="${r}" fill="${INK.panel}" stroke="${INK.dim}" stroke-width="1.5"/>`,
  ];
  ds.forEach((d, i) => {
    const rr = (r - 8) * Math.sqrt((i + 0.5) / n),
      t = i * 2.39996;
    const on = lit.has(d.file),
      first = start.has(d.file);
    const fill = on ? INK.accent : d.step === null ? INK.dim : INK.ink;
    out.push(
      `<circle class="dot${on ? " on" : ""}${first ? " start" : ""}" cx="${Math.round(c + rr * Math.cos(t))}" cy="${Math.round(c + rr * Math.sin(t))}" r="${first ? 5 : on ? 4 : 2.2}" fill="${fill}" fill-opacity="${d.step === null && !on ? 0.35 : 1}"><title>${esc(d.file)}</title></circle>`,
    );
  });
  out.push("</svg>");
  return out.join("");
}
