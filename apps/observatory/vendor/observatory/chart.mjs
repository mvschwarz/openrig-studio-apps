// A line chart over time, as an SVG string: labelled axes with sensible scales, one line per series, gaps where nothing was measured.
// Pure (no DOM), so tests check what it draws.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.

const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

const MIN = 60_000,
  HOUR = 60 * MIN,
  DAY = 24 * HOUR;
/** The steps a time axis may tick at, smallest first. */
export const TIME_STEPS = Object.freeze([
  5 * MIN,
  10 * MIN,
  15 * MIN,
  30 * MIN,
  HOUR,
  2 * HOUR,
  3 * HOUR,
  6 * HOUR,
  12 * HOUR,
  DAY,
  2 * DAY,
  7 * DAY,
]);

/** A value axis: from 0 to a round top, in round steps (1, 2, 2.5 or 5 times a power of ten), about `ticks` of them. */
export function valueTicks(max, ticks = 4) {
  if (!(max > 0)) return { top: 1, step: 0.25, values: [0, 0.25, 0.5, 0.75, 1] };
  const raw = max / ticks,
    p = 10 ** Math.floor(Math.log10(raw)),
    f = raw / p;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
  const top = Math.ceil(max / step - 1e-9) * step;
  const values = [];
  for (let v = 0; v <= top + step / 2; v += step) values.push(+v.toPrecision(12));
  return { top, step, values };
}

/** A whole-number axis (counts): steps of 1, 2 or 5 times a power of ten, never a fraction of an item. */
export function countTicks(max, ticks = 4) {
  if (!(max > 0)) return { top: 1, step: 1, values: [0, 1] };
  const raw = Math.max(1, max / ticks),
    p = 10 ** Math.floor(Math.log10(raw)),
    f = raw / p;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  const top = Math.ceil(max / step) * step;
  return { top, step, values: Array.from({ length: top / step + 1 }, (_, i) => i * step) };
}

/** Where a time axis ticks: the smallest step that gives at most `most` ticks, on the reader's own clock (a 6 h step falls on
 *  00:00, 06:00...; a day step on midnight). A span longer than the largest step allows takes whole weeks, as many as keep
 *  the count within `most`. `tzOffsetMin` is the clock's offset (Date's getTimezoneOffset sign): a number for a fixed clock,
 *  or a function of the time, which is the default (the reader's own clock, so a tick after a daylight-saving change still
 *  lands on its hour or midnight). */
export function timeTicks(
  from,
  until,
  most = 6,
  tzOffsetMin = (t) => new Date(t).getTimezoneOffset(),
) {
  const span = Math.max(1, until - from);
  const step =
    TIME_STEPS.find((s) => span / s <= most) ?? Math.ceil(span / most / (7 * DAY)) * 7 * DAY;
  const shift = (t) => -(typeof tzOffsetMin === "function" ? tzOffsetMin(t) : tzOffsetMin) * MIN; // local = utc + shift
  // Week steps count from a Monday (the epoch was a Thursday, four days after one), so a week tick falls on Monday's midnight.
  const base = step % (7 * DAY) === 0 ? 4 * DAY : 0;
  const snap = (t, how, at = t) => how((t + shift(at) - base) / step) * step + base - shift(at);
  // Rounded on the clock at `t`, a tick past a clock change would keep the old offset and land an hour off, so a step over an
  // hour is snapped again on the clock at the tick itself until it holds still. An hour or less keeps the clock at `t`. Where
  // the clocks jump over midnight itself (Cairo, Chile), no instant holds still: the snaps alternate between the evening before
  // and the hour after, so the later one is kept, the first instant of that day.
  const align = (t, up) => {
    let c = snap(t, up ? Math.ceil : Math.round);
    const seen = [c];
    for (let i = 0; step > HOUR && i < 3; i++) {
      const again = snap(c, Math.round, c);
      if (again === c) break;
      if (seen.includes(again)) return Math.max(c, again);
      seen.push((c = again));
    }
    return c;
  };
  const out = [];
  for (let t = align(from, true); t <= until;) {
    if (t >= from && t !== out.at(-1)) out.push(t);
    const next = step < HOUR ? t + step : align(t + step, false); // whole hours and days keep their place on the local clock
    t = next > t ? next : t + step;
  }
  return { step, ticks: out };
}

const two = (n) => String(n).padStart(2, "0");
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A tick's words on the reader's clock: "14:00" under a day, "Mon 28" for day steps; the first tick and each midnight also
 *  say the day ("Mon 28 00:00"), so the axis never leaves which day it is to guessing. */
export function tickWords(t, step, { first = false } = {}) {
  const d = new Date(t);
  const day = `${DAYS[d.getDay()]} ${d.getDate()}`;
  if (step >= DAY) return step >= 7 * DAY ? `${d.getDate()} ${MONTHS[d.getMonth()]}` : day;
  const hm = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return first || (d.getHours() === 0 && d.getMinutes() === 0) ? `${day} ${hm}` : hm;
}

/** How a value reads in words, for a point's tip and the values table. */
export function valueWords(v, unit) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "not measured";
  if (unit === "percent") return `${Math.round(v * 100)}%`;
  if (unit === "hours") return v < 1 ? `${Math.round(v * 60)} min` : `${+v.toFixed(1)} h`;
  return String(Math.round(v * 10) / 10);
}

/** Decimals that tell one tick from the next: none for a whole step (1, 2, 5 points; whole hours), enough for a fractional one
 *  (a quarter point reads 0.25%, a thousandth of an hour 0.005), at most four. */
const placesFor = (step) => {
  for (let d = 0; d < 4; d++) if (Math.abs(step * 10 ** d - Math.round(step * 10 ** d)) < 1e-9) return d;
  return 4;
};
const tickValue = (v, unit, step) =>
  unit === "percent"
    ? `${+(v * 100).toFixed(placesFor(step * 100))}%`
    : unit === "hours"
      ? `${+v.toFixed(Math.max(placesFor(step), v < 10 && step < 10 ? 1 : 0))}`
      : String(+v.toFixed(2));

/**
 * One line chart.
 * @param {{ title: string, yLabel: string, xLabel?: string, unit?: "count" | "hours" | "percent", from: number, until: number,
 *   series: { label: string, points: { t: number, v: number | null, partial?: boolean, future?: boolean }[] }[] }} c
 * @param {{ narrow?: boolean, tzOffsetMin?: number }} [opts]
 * A point with v null is "not measured": it breaks the line (no line is drawn across it) and is marked on the baseline.
 * A partial point (a bucket still filling) is drawn hollow, so it never reads as a drop. A future point (a period that hasn't
 * begun) is left blank: no line, no point, no mark, because nothing has happened there to measure.
 */
export function lineChart(c, { narrow = false, tzOffsetMin } = {}) {
  const unit = c.unit ?? "count";
  // Drawn at about the size it shows at (a card in a two-column grid, or a phone), so its text stays its CSS size.
  const W = narrow ? 340 : 540,
    H = narrow ? 210 : 230,
    L = narrow ? 52 : 60,
    R = 14,
    T = 14,
    B = narrow ? 48 : 46;
  const pw = W - L - R,
    ph = H - T - B;
  const from = c.from,
    until = Math.max(c.until, c.from + 1);
  const x = (t) => L + ((t - from) / (until - from)) * pw;
  const vals = c.series.flatMap((s) => s.points.map((p) => p.v).filter((v) => Number.isFinite(v)));
  const max = Math.max(0, ...vals);
  const yt =
    unit === "count"
      ? countTicks(max)
      : unit === "percent"
        ? valueTicks(Math.min(1, Math.max(max, 0.01)))
        : valueTicks(max);
  const y = (v) => T + ph - (v / yt.top) * ph;
  const tt = timeTicks(from, until, narrow ? 4 : 6, tzOffsetMin);
  const out = [
    `<svg class="obs-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`${c.title}: ${c.yLabel} over time`)}">`,
  ];
  // The value axis: a grid line and its value at each tick, and the axis's own name along it.
  for (const v of yt.values)
    out.push(
      `<line class="obs-grid${v === 0 ? " base" : ""}" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="obs-tick" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${esc(tickValue(v, unit, yt.step))}</text>`,
    );
  out.push(
    `<text class="obs-axis-title" transform="translate(${narrow ? 12 : 14} ${T + ph / 2}) rotate(-90)" text-anchor="middle">${esc(c.yLabel)}</text>`,
  );
  // The time axis: a tick at each step on the reader's clock, and its name under it.
  tt.ticks.forEach((t, i) =>
    out.push(
      `<line class="obs-xtick" x1="${x(t)}" x2="${x(t)}" y1="${T + ph}" y2="${T + ph + 4}"/><text class="obs-tick" x="${x(t)}" y="${T + ph + 17}" text-anchor="middle">${esc(tickWords(t, tt.step, { first: i === 0 }))}</text>`,
    ),
  );
  out.push(
    `<text class="obs-axis-title" x="${L + pw / 2}" y="${H - 6}" text-anchor="middle">${esc(c.xLabel ?? "Time (your clock)")}</text>`,
  );
  c.series.forEach((s, si) => {
    let run = [];
    const flush = () => {
      if (run.length > 1)
        out.push(
          `<polyline class="obs-line t${si}" points="${run.map(([a, b]) => `${+a.toFixed(1)},${+b.toFixed(1)}`).join(" ")}"/>`,
        );
      run = [];
    };
    for (const p of s.points) {
      if (!p.future && Number.isFinite(p.v)) run.push([x(p.t), y(p.v)]);
      else flush();
    }
    flush();
    for (const p of s.points) {
      if (p.future) continue;
      const tip = `<title>${esc(`${s.label}, ${tickWords(p.t, tt.step < DAY ? MIN : DAY, { first: true })}: ${valueWords(p.v, unit)}${p.partial ? " (still filling)" : ""}`)}</title>`;
      if (Number.isFinite(p.v))
        out.push(
          `<circle class="obs-pt t${si}${p.partial ? " partial" : ""}" cx="${+x(p.t).toFixed(1)}" cy="${+y(p.v).toFixed(1)}" r="${narrow ? 3 : 3.5}">${tip}</circle>`,
        );
      else
        out.push(
          `<text class="obs-unmeasured" x="${+x(p.t).toFixed(1)}" y="${T + ph - 3}" text-anchor="middle">·${tip}</text>`,
        );
    }
  });
  out.push("</svg>");
  return out.join("");
}

/** The series' names, each in its line's colour, for a chart with more than one line. */
export const legend = (series) =>
  series.length > 1
    ? `<p class="obs-legend">${series.map((s, i) => `<span class="t${i}"><i aria-hidden="true"></i>${esc(s.label)}</span>`).join("")}</p>`
    : "";

/** The same numbers as a table, for anyone who'd rather read them (and screen readers). */
export function valuesTable(c) {
  const unit = c.unit ?? "count";
  const times = [...new Set(c.series.flatMap((s) => s.points.map((p) => p.t)))].sort(
    (a, b) => a - b,
  );
  const step = times.length > 1 ? times[1] - times[0] : HOUR;
  const head = `<tr><th>When</th>${c.series.map((s) => `<th>${esc(s.label)}</th>`).join("")}</tr>`;
  const rows = times
    .map((t) => {
      const at = c.series.map((s) => s.points.find((q) => q.t === t));
      // A period that hasn't begun has no row: there is nothing to read in it yet.
      if (at.every((p) => p?.future)) return "";
      const cells = at.map(
        (p) =>
          `<td>${esc(p?.future ? "not yet" : valueWords(p?.v ?? null, unit))}${p?.partial ? " (filling)" : ""}</td>`,
      );
      return `<tr><td>${esc(tickWords(t, step < DAY ? MIN : DAY, { first: true }))}</td>${cells.join("")}</tr>`;
    })
    .join("");
  return `<details class="obs-values"><summary>Values</summary><div class="obs-scroll"><table><thead>${head}</thead><tbody>${rows}</tbody></table></div></details>`;
}
