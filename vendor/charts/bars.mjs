// Observatory's bar charts for views made on request: stacked bars over time ("One team, week by week": each period's shares stacked to
// the whole, talking at the bottom) and one bar per agent over the whole span ("What each of them spent its tokens on"). SVG strings,
// pure, so tests read every bar. The axis starts at 0 and the talk share is written on each bar, so the size of a change is never
// exaggerated. A period still filling is drawn whole and marked as still filling; it never reads as a drop.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.

const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const pct = (v) => `${Math.round(v * 100)}%`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_WORDS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** The key: a small square and the line's words for each series, in the order they're named (top right on the chart). */
function legend(series, x, y) {
  let at = x;
  const out = [];
  // Laid out right to left so it ends at the chart's right edge.
  for (const s of [...series].reverse()) {
    const w = 18 + s.label.length * 7.2;
    at -= w + 14;
    out.unshift(
      `<g class="obs-key-item"><rect class="obs-bar${s.cls ? ` k-${s.cls}` : ""}" x="${+at.toFixed(1)}" y="${y - 10}" width="11" height="11" rx="2"/><text class="obs-legend-words" x="${+(at + 17).toFixed(1)}" y="${y}">${esc(s.label)}</text></g>`,
    );
  }
  return out.join("");
}

/**
 * Stacked bars over time, from viewChart's chart (kind "bars"): one bar per period, its series stacked bottom-up from the LAST named
 * (so "doing the work, keeping up with each other" draws keeping up at the bottom, as people read it). A period with no calls isn't measured and draws
 * no bar; one not begun draws nothing.
 * @param {any} c @param {{ narrow?: boolean, fresh?: boolean }} [o]
 */
export function barChart(c, { narrow = false, fresh = false } = {}) {
  const W = narrow ? 360 : 760,
    H = narrow ? 240 : 320,
    L = narrow ? 34 : 44,
    R = 12,
    T = 54,
    B = 30;
  const pw = W - L - R,
    ph = H - T - B;
  const periods = c.series[0].points.length;
  const slot = pw / Math.max(1, periods),
    bw = Math.max(3, slot * 0.72);
  const y = (v) => T + ph - v * ph;
  const xAt = (i) => L + i * slot + (slot - bw) / 2;
  const out = [
    `<svg class="obs-chart obs-bars${fresh ? " fresh" : ""}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`${c.title}: ${c.series.map((s) => s.label).join(" and ")}, a bar per period`)}">`,
    legend(c.series, W - R, 22),
  ];
  // The axis in words a person reads a share by: none, half, all. The half line is drawn over the bars, so where each crosses it shows.
  for (const [v, words] of [
    [0, "0"],
    [0.5, "half"],
    [1, "all"],
  ])
    out.push(
      `<text class="obs-tick" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${words}</text>`,
    );
  out.push(
    `<line class="obs-grid" x1="${L}" x2="${W - R}" y1="${y(1)}" y2="${y(1)}"/><line class="obs-grid base" x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}"/>`,
  );
  // Each bar's number sits inside its lower share, one level for all, below the half line (never on it).
  const valueY = (v) => Math.max(y(v) + 18, y(0.5) + 26);
  const order = [...c.series.keys()].reverse();
  // The time axis: a month's name under its first period over a long span; over a shorter one, a day (or an hour) under every few bars,
  // so no span is left without a readable axis.
  const spanMs = c.until - c.from;
  const step = Math.max(1, Math.ceil(periods / 8));
  const two = (n) => String(n).padStart(2, "0");
  const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  let lastMonth = -1;
  const timeLabel = (i, t) => {
    const d = new Date(t);
    if (spanMs > 62 * 86_400_000) {
      if (d.getMonth() === lastMonth) return null;
      lastMonth = d.getMonth();
      return narrow ? MONTHS[lastMonth] : MONTH_WORDS[lastMonth];
    }
    if (i % step) return null;
    if (spanMs > 2 * 86_400_000)
      return Math.abs(spanMs / periods - 86_400_000) < 3_600_000 && periods <= 8
        ? DAYS[d.getDay()]
        : `${d.getDate()} ${MONTHS[d.getMonth()]}`;
    return `${two(d.getHours())}:${two(d.getMinutes())}`;
  };
  for (let i = 0; i < periods; i++) {
    const p0 = c.series[0].points[i];
    const words = timeLabel(i, p0.t);
    if (words !== null)
      out.push(
        `<text class="obs-tick" x="${+(xAt(i) + bw / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle">${esc(words)}</text>`,
      );
    if (p0.future) continue;
    const vals = order.map((k) => c.series[k].points[i].v);
    if (vals.some((v) => v === null || v === undefined || !Number.isFinite(v))) {
      out.push(
        `<text class="obs-unmeasured" x="${+(xAt(i) + bw / 2).toFixed(1)}" y="${y(0) - 4}" text-anchor="middle">·</text>`,
      );
      continue;
    }
    const partial = c.series.some((s) => s.points[i].partial);
    let base = 0;
    order.forEach((k, j) => {
      const v = vals[j],
        s = c.series[k];
      out.push(
        `<rect class="obs-bar t${k}${s.cls ? ` k-${s.cls}` : ""}${partial ? " partial" : ""}" x="${+xAt(i).toFixed(1)}" y="${+y(base + v).toFixed(1)}" width="${+bw.toFixed(1)}" height="${+(v * ph).toFixed(1)}"><title>${esc(`${s.label} ${pct(v)}${partial ? " (still filling)" : ""}`)}</title></rect>`,
      );
      base += v;
    });
    // The bottom share, written on its bar: the number the chart is about. Narrow bars (half a year, week by week) take every other
    // label, counted back from the latest, so the latest always has one and no two touch.
    const v0 = vals[0];
    const lastMeasured = c.series[0].points.findLastIndex((p) => !p.future && Number.isFinite(p.v));
    // A label wider than its bar (a full "100%", or "so far", on a bar of half a year) would lose its edges in the bar's own colour
    // off the bar: it's drawn in the text colour with a halo instead (charts.css), so it reads on the bar and beside it.
    const wide = (words, size) => (words.length * size * 0.62 > bw - 2 ? " wide" : "");
    if (bw >= 22 || (bw >= 12 && (lastMeasured - i) % 2 === 0))
      out.push(
        `<text class="obs-bar-value${wide(pct(v0), 11)}" x="${+(xAt(i) + bw / 2).toFixed(1)}" y="${+valueY(v0).toFixed(1)}" text-anchor="middle">${pct(v0)}</text>`,
        // The period still filling says so under its number, so a lower bar there never reads as a drop.
        ...(partial
          ? [
              `<text class="obs-bar-sofar${wide("so far", 10)}" x="${+(xAt(i) + bw / 2).toFixed(1)}" y="${+(valueY(v0) + 14).toFixed(1)}" text-anchor="middle">so far</text>`,
            ]
          : []),
      );
  }
  out.push(`<line class="obs-half" x1="${L}" x2="${W - R}" y1="${y(0.5)}" y2="${y(0.5)}"/>`);
  // Marks: a dotted line at the moment, its words above.
  const from = c.from,
    span = c.until - c.from || 1;
  for (const m of c.marks ?? []) {
    if (!(m.at >= from && m.at <= c.until)) continue;
    const mx = +(L + ((m.at - from) / span) * pw).toFixed(1);
    out.push(
      `<line class="obs-mark" x1="${mx}" x2="${mx}" y1="${T - 6}" y2="${y(0)}"/><circle class="obs-mark-dot" cx="${mx}" cy="${T - 10}" r="4"/><text class="obs-mark-words" x="${mx - 8}" y="${T - 6}" text-anchor="end">${esc(m.words)}</text>`,
    );
  }
  out.push("</svg>");
  return out.join("");
}

/**
 * One bar per agent over the whole span (kind "seats"): each agent's spend split by the view's measures, left to right in the order
 * named, with the last measure's share written at the bar's end. An agent with no spend says so.
 * @param {any} c @param {{ name?: (row: any, i: number) => string, fresh?: boolean }} [o] a row's name (none: a dot only, names hidden)
 */
export function seatsChart(c, { name = null, fresh = false } = {}) {
  const rows = c.rows ?? [];
  const W = 760,
    rowH = 22,
    T = 40,
    L = name ? 150 : 34,
    R = 56,
    H = T + rows.length * rowH + 10;
  const pw = W - L - R;
  const out = [
    `<svg class="obs-chart obs-seats-chart${fresh ? " fresh" : ""}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`${c.title}: ${rows.length} agents, ${c.series.map((s) => s.label).join(" and ")}`)}">`,
    legend(c.series, W - R + 44, 18),
  ];
  rows.forEach((r, i) => {
    const yy = T + i * rowH;
    out.push(`<circle class="obs-seat-dot" cx="${L - 16}" cy="${yy + rowH / 2 - 2}" r="5"/>`);
    if (name)
      out.push(
        `<text class="obs-tick" x="${L - 28}" y="${yy + rowH / 2 + 2}" text-anchor="end">${esc(name(r, i))}</text>`,
      );
    if (!r.shares) {
      out.push(
        `<text class="obs-unmeasured" x="${L}" y="${yy + rowH / 2 + 2}">no spend in this span</text>`,
      );
      return;
    }
    let at = L;
    r.shares.forEach((v, k) => {
      const s = c.series[k],
        w = v * pw;
      out.push(
        `<rect class="obs-bar t${k}${s.cls ? ` k-${s.cls}` : ""}" x="${+at.toFixed(1)}" y="${yy}" width="${+w.toFixed(1)}" height="${rowH - 6}"><title>${esc(`${s.label} ${pct(v)}`)}</title></rect>`,
      );
      at += w;
    });
    out.push(
      `<text class="obs-bar-value end" x="${W - R + 8}" y="${yy + rowH / 2 + 2}">${pct(r.shares.at(-1))}</text>`,
    );
  });
  out.push("</svg>");
  return out.join("");
}
