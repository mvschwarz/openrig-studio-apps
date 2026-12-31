// Observatory's views, shared in vendor/charts so any app draws the same views the same way (its schema is observatory-view.v1).
// Views made on request: a chart Observatory didn't have, made because someone asked a question its agent could answer from the team's
// own record. A view is data, never code: a title, the question it answers, a span, and up to four series, each a measure from the
// vocabulary below for the whole team or one agent. Pure (no DOM), so tests check every view's numbers and words.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.

export const VIEW_SCHEMA = "openrig.observatory-view.v1";

const HOUR = 3_600_000,
  DAY = 24 * HOUR;

/** The spans a view may cover: the last hour, the last day, the last week, the last 30 days, or since the team started. */
export const VIEW_WINDOWS = Object.freeze({
  hour: { words: "the last hour", ms: HOUR, buckets: 60 },
  day: { words: "the last 24 hours", ms: DAY, buckets: 24 },
  week: { words: "the last 7 days", ms: 7 * DAY, buckets: 28 },
  month: { words: "the last 30 days", ms: 30 * DAY, buckets: 30 },
  half: { words: "the last 26 weeks, week by week", ms: 26 * 7 * DAY, buckets: 26 },
  start: { words: "since the team started", buckets: 24 },
});

/**
 * What a view can draw, each read from the team's own record:
 * - share:P|C|O|H: the share of the agents' model spend that went on working, talking to each other, reading in, or talking with a
 *   person (the overhead read's buckets; a period with no calls isn't measured, never 0%);
 * - calls: how many model calls the agents made;
 * - finished, handoffs: work the team finished, and work handed on to another agent (the history read; the whole team only).
 */
export const MEASURES = Object.freeze({
  "share:P": { words: "Working", unit: "percent", from: "overhead", cls: "P" },
  "share:C": { words: "Talking to each other", unit: "percent", from: "overhead", cls: "C" },
  "share:O": { words: "Reading in", unit: "percent", from: "overhead", cls: "O" },
  "share:H": { words: "With a person", unit: "percent", from: "overhead", cls: "H" },
  // The method's headline pair, which make the whole: talking to each other about the work (coordinating and reading in: Core's own
  // "overhead"), and doing the work (everything else).
  "share:T": {
    words: "Keeping up with each other",
    unit: "percent",
    from: "overhead",
    cls: "T",
    parts: ["C", "O"],
  },
  "share:W": {
    words: "Doing the work",
    unit: "percent",
    from: "overhead",
    cls: "W",
    parts: ["P", "H"],
  },
  calls: { words: "Model calls", unit: "count", from: "overhead" },
  finished: { words: "Work finished", unit: "count", from: "history", teamOnly: true },
  handoffs: { words: "Handed on", unit: "count", from: "history", teamOnly: true },
});

const Y_LABEL = Object.freeze({ percent: "Share of model spend", count: "How many" });

/** How a view draws: lines over time; bars over time, each period's shares stacked; or one bar per agent over the whole span. */
export const VIEW_KINDS = Object.freeze({
  line: "lines over time",
  bars: "stacked bars over time",
  seats: "one bar per agent",
});
const MAX_MARKS = 4;
const SEAT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const VIEW_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const TEAM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const text = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

/**
 * A view as an agent sends it, checked: { ok: true, view } with every field in its known shape, or { ok: false, why } in words the page
 * can show. Anything not in the vocabulary is refused by name, so the agent learns what it can ask for.
 */
export function checkView(v) {
  if (!v || typeof v !== "object")
    return { ok: false, why: "A view needs a title, a question and what to draw." };
  const title = text(v.title, 80);
  if (!title) return { ok: false, why: "A view needs a title." };
  const window =
    typeof v.window === "string" && Object.hasOwn(VIEW_WINDOWS, v.window) ? v.window : null;
  if (!window)
    return { ok: false, why: `A view's span is one of: ${Object.keys(VIEW_WINDOWS).join(", ")}.` };
  if (!Array.isArray(v.series) || v.series.length < 1 || v.series.length > 4)
    return { ok: false, why: "A view draws one to four lines." };
  const series = [];
  for (const s of v.series) {
    const m =
      typeof s?.measure === "string" && Object.hasOwn(MEASURES, s.measure)
        ? MEASURES[s.measure]
        : null;
    if (!m)
      return {
        ok: false,
        why: `Observatory can't measure "${text(s?.measure, 40)}". It can draw: ${Object.keys(MEASURES).join(", ")}.`,
      };
    const seat =
      s.seat === undefined || s.seat === null
        ? null
        : SEAT.test(String(s.seat))
          ? String(s.seat)
          : undefined;
    if (seat === undefined)
      return { ok: false, why: "A line's agent is named by its id in the team." };
    if (seat && m.teamOnly)
      return { ok: false, why: `${m.words} is counted for the whole team, not one agent.` };
    series.push({ measure: s.measure, seat, label: text(s.label, 40) || m.words });
  }
  const units = new Set(series.map((s) => MEASURES[s.measure].unit));
  if (units.size > 1)
    return { ok: false, why: "One view draws one kind of number: shares, or counts, not both." };
  const kind =
    v.kind === undefined || v.kind === null
      ? "line"
      : Object.hasOwn(VIEW_KINDS, v.kind)
        ? v.kind
        : null;
  if (!kind)
    return { ok: false, why: `A view draws as one of: ${Object.keys(VIEW_KINDS).join(", ")}.` };
  if (kind !== "line" && !units.has("percent"))
    return { ok: false, why: "Bars stack shares of the agents' spend; counts draw as lines." };
  // A stack adds its lines up to the whole, so no two may count the same part (keeping up already holds coordinating and reading in).
  if (kind !== "line") {
    const seen = new Map();
    for (const s of series)
      for (const part of MEASURES[s.measure].parts ?? [MEASURES[s.measure].cls]) {
        if (seen.has(part))
          return {
            ok: false,
            why: `${MEASURES[s.measure].words} and ${seen.get(part)} both count the same spend, so they can't be stacked. Draw them as lines, or stack parts that don't overlap.`,
          };
        seen.set(part, MEASURES[s.measure].words);
      }
  }
  if (kind === "seats" && series.some((s) => s.seat))
    return {
      ok: false,
      why: "One bar per agent already shows every agent; name no agent on its lines.",
    };
  // Marks: a moment worth pointing at ("I stepped in"), drawn as a dotted line with its words.
  const marks = [];
  for (const m of Array.isArray(v.marks) ? v.marks.slice(0, MAX_MARKS) : []) {
    const at = Date.parse(String(m?.at ?? ""));
    const words = text(m?.words, 40);
    if (!Number.isFinite(at) || !words)
      return { ok: false, why: "A mark needs a time (at) and a few words." };
    marks.push({ at: new Date(at).toISOString(), words });
  }
  // A view about one named team ("The website team, week by week") names it, and always draws that team; one without a team draws the
  // team that's open.
  if (v.team != null && (typeof v.team !== "string" || !TEAM.test(v.team)))
    return { ok: false, why: "A view's team is a team's name on this machine." };
  const id = typeof v.id === "string" && VIEW_ID.test(v.id) ? v.id : null;
  return {
    ok: true,
    view: {
      schema: VIEW_SCHEMA,
      ...(id ? { id } : {}),
      ...(v.team ? { team: v.team } : {}),
      title,
      question: text(v.question, 300),
      window,
      kind,
      series,
      ...(marks.length ? { marks } : {}),
      by: text(v.by, 80) || null,
    },
  };
}

/** The span a view reads, from its window and the time now; "since the team started" needs the team's start, else the last 24 hours. */
export function viewWindow(view, now, startedAt = null) {
  const w = VIEW_WINDOWS[view.window] ?? VIEW_WINDOWS.day;
  if (w.ms) return { since: now - w.ms, until: now, buckets: w.buckets };
  const known = Number.isFinite(startedAt);
  return {
    since: known ? startedAt : now - DAY,
    until: Math.max(now, (known ? startedAt : now - DAY) + HOUR),
    buckets: w.buckets,
    ...(known ? {} : { startUnknown: true }),
  };
}

const mid = (b) => (Date.parse(b.from) + Date.parse(b.until)) / 2;
const sum = (c) => (c?.P ?? 0) + (c?.C ?? 0) + (c?.O ?? 0) + (c?.H ?? 0);

/**
 * The chart for a checked view, from the overhead read (with buckets) and, when it asks for work, the history read:
 * { chart } in lineChart's shape, or { why } when what it needs couldn't be read. An agent the reading doesn't know is said, never drawn
 * as zero. A period that hasn't begun is left blank; one still filling is marked partial.
 */
export function viewChart(view, ov, hist = null) {
  const needsOverhead = view.series.some((s) => MEASURES[s.measure].from === "overhead");
  const needsHistory = view.series.some((s) => MEASURES[s.measure].from === "history");
  if (needsOverhead && (!ov?.ok || !Array.isArray(ov.series) || !ov.series.length))
    return { why: "The team's effort over time couldn't be read." };
  if (needsHistory && (!hist?.ok || !Array.isArray(hist.buckets) || !hist.buckets.length))
    return { why: "The team's work over time couldn't be read." };
  const seats = Array.isArray(ov?.seats) ? ov.seats : [];
  for (const s of view.series)
    if (s.seat && !seats.some((x) => x.logicalId === s.seat || x.sessionName === s.seat))
      return { why: `No agent called "${s.seat}" in this team's reading.` };
  const seen = Date.parse(ov?.observedAt ?? hist?.until ?? "");
  const base = needsOverhead ? ov.series : hist.buckets;
  const series = view.series.map((s) => {
    const m = MEASURES[s.measure];
    const pick = s.seat
      ? seats.filter((x) => x.logicalId === s.seat || x.sessionName === s.seat)
      : seats;
    const points =
      m.from === "history"
        ? hist.buckets.map((b) =>
            b.future
              ? { t: mid(b), v: null, future: true }
              : { t: mid(b), v: Number(b[s.measure]) || 0, partial: b.partial === true },
          )
        : ov.series.map((b, i) => {
            if (Number.isFinite(seen) && Date.parse(b.from) >= seen)
              return { t: mid(b), v: null, future: true };
            let total = 0,
              part = 0,
              calls = 0;
            for (const x of pick) {
              const at = x.series?.[i];
              if (!at) continue;
              calls += Number(at.calls) || 0;
              total += sum(at.cost);
              if (m.cls) part += (m.parts ?? [m.cls]).reduce((n, k) => n + (at.cost?.[k] ?? 0), 0);
            }
            const v = m.cls ? (total > 0 ? part / total : null) : calls;
            return { t: mid(b), v, partial: Number.isFinite(seen) && Date.parse(b.until) > seen };
          });
    return { label: s.label, ...(m.cls ? { cls: m.cls } : {}), points };
  });
  const unit = MEASURES[view.series[0].measure].unit;
  // Nothing measured in the whole span (no model calls read for it): said in words, never drawn as an empty axis or a flat 0%.
  if (unit === "percent" && series.every((s) => s.points.every((p) => p.v === null)))
    return {
      why: "Nothing measured in this span yet: no model calls were read for it. It fills in as the team works.",
    };
  // One bar per agent: each measured agent's share of its own spend over the whole span, by line.
  const rows =
    view.kind === "seats"
      ? seats
          .filter((x) => x.status === "measured")
          .map((x) => {
            let total = 0;
            const part = view.series.map(() => 0);
            (x.series ?? []).forEach((at) => {
              if (!at) return;
              total += sum(at.cost);
              view.series.forEach((s, k) => {
                const m = MEASURES[s.measure];
                part[k] += (m.parts ?? [m.cls]).reduce((n, c) => n + (at.cost?.[c] ?? 0), 0);
              });
            });
            return {
              id: String(x.logicalId ?? x.sessionName ?? ""),
              shares: total > 0 ? part.map((p) => p / total) : null,
            };
          })
      : null;
  if (rows && !rows.some((r) => r.shares))
    return {
      why: "No agent's spend was measured in this span yet. It fills in as the team works.",
    };
  return {
    chart: {
      kind: view.kind ?? "line",
      ...(rows ? { rows } : {}),
      ...(view.marks
        ? { marks: view.marks.map((m) => ({ at: Date.parse(m.at), words: m.words })) }
        : {}),
      title: view.title,
      // A history read that stopped at its row limit may count short: said, never drawn as if complete.
      ...(needsHistory && hist?.complete === false
        ? {
            note: "Counted from the newest work in this span; the record holds more than one read takes, so it may count short.",
          }
        : {}),
      yLabel: Y_LABEL[unit],
      unit,
      from: Date.parse(base[0].from),
      until: Date.parse(base.at(-1).until),
      series,
    },
  };
}

/** Each measure's colour as Observatory draws it (charts.css, with Observatory's own class colours from observatory.css), in a word the
 *  agent can say ("Blue is them keeping up with each other"). An app that restyles the charts says its own colours. */
export const VIEW_COLOURS = Object.freeze({
  T: "blue",
  W: "grey",
  P: "darker blue",
  C: "orange",
  O: "light orange",
  H: "grey",
});

/** What the open chart shows, for the agent beside the page to read back (rig studio context): each line's first and latest measured value,
 *  its lowest and highest, and how many periods were measured; or why it couldn't be drawn. Pure, so tests read it. */
export function chartSummary(chart, why = "") {
  if (!chart) return why ? { why } : null;
  const r = (v) => (v === null ? null : Math.round(v * 1000) / 1000);
  const lines = (chart.series ?? []).map((s) => {
    const got = (s.points ?? []).filter((p) => p.v !== null && !p.future);
    const vals = got.map((p) => p.v);
    return {
      label: s.label,
      ...(s.cls && VIEW_COLOURS[s.cls] ? { colour: VIEW_COLOURS[s.cls] } : {}),
      measured: got.length,
      of: (s.points ?? []).filter((p) => !p.future).length,
      first: got.length ? { at: new Date(got[0].t).toISOString(), v: r(got[0].v) } : null,
      latest: got.length
        ? {
            at: new Date(got.at(-1).t).toISOString(),
            v: r(got.at(-1).v),
            partial: got.at(-1).partial === true,
          }
        : null,
      low: vals.length ? r(Math.min(...vals)) : null,
      high: vals.length ? r(Math.max(...vals)) : null,
    };
  });
  return {
    kind: chart.kind,
    unit: chart.unit,
    from: new Date(chart.from).toISOString(),
    until: new Date(chart.until).toISOString(),
    lines,
    ...(Array.isArray(chart.rows) ? { agents: chart.rows.filter((x) => x.shares).length } : {}),
  };
}
