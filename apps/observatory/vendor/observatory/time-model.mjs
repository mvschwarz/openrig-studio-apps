// Observatory over time: pure functions from the provider's answers (/api/observatory/history and /overhead with buckets) to the
// charts the Time view draws. No DOM here, so tests check every chart's numbers and words.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.

const HOUR = 3_600_000,
  DAY = 24 * HOUR;

/** The spans a person can pick. "Since it started" follows the team's own start (from the overhead read's window). */
export const WINDOWS = Object.freeze([
  { key: "start", words: "Since the team started" },
  { key: "day", words: "Last 24 hours", ms: DAY, buckets: 24 },
  { key: "week", words: "Last 7 days", ms: 7 * DAY, buckets: 28 },
]);

/** The span and bucket count for a choice. A team that started under an hour ago is drawn over its first hour, so its first
 *  minutes don't stretch across the whole width; one with no known start is drawn over the last 24 hours. */
export function windowFor(key, now, startedAt = null) {
  const w = WINDOWS.find((x) => x.key === key) ?? WINDOWS[0];
  if (w.ms) return { key: w.key, since: now - w.ms, until: now, buckets: w.buckets };
  const s = Number.isFinite(startedAt) ? startedAt : now - DAY;
  const until = Math.max(now, s + HOUR);
  return { key: w.key, since: s, until, buckets: 24 };
}

const mid = (b) => (Date.parse(b.from) + Date.parse(b.until)) / 2;

/** The work charts from a history answer: finished and handoffs, time to done, open work. */
export function workCharts(h) {
  if (!h?.ok || !Array.isArray(h.buckets) || !h.buckets.length) return [];
  const from = Date.parse(h.since),
    until = Date.parse(h.until);
  const pts = (f) => h.buckets.map((b) => ({ t: mid(b), v: f(b), partial: b.partial === true }));
  const partialNote = h.buckets.some((b) => b.partial)
    ? " The last point is still filling, so it's drawn hollow."
    : "";
  return [
    {
      id: "finished",
      title: "Work finished",
      yLabel: "Pieces of work",
      unit: "count",
      from,
      until,
      series: [
        { label: "Finished", points: pts((b) => b.finished) },
        { label: "Handed on", points: pts((b) => b.handoffs) },
      ],
      how:
        "Finished: the team's work closed done with nothing following, one per task however many steps it took. Handed on: a step that passed the work to another agent (a review, a fix sent back)." +
        partialNote,
    },
    {
      id: "time-to-done",
      title: "Time to done",
      yLabel: "Hours (median)",
      unit: "hours",
      from,
      until,
      series: [{ label: "Median time to done", points: pts((b) => b.timeToDoneHours) }],
      how:
        "For the work finished in each period: the middle time from the task's first request to its finish, across every hand-on. A task begun well before the span may measure from a later step, so long tasks can read shorter here. No point where nothing finished." +
        partialNote,
    },
    {
      id: "open",
      title: "Open work",
      yLabel: "Open items",
      unit: "count",
      from,
      until,
      series: [{ label: "Open", points: pts((b) => b.open) }],
      how:
        "Work asked of the team's agents and not yet closed at the end of each period: waiting, taken up, or blocked." +
        partialNote,
    },
  ];
}

/** Where the effort goes over time, from the overhead reading's buckets: each period's share of the team's model spend that went on
 *  coordinating, and on doing the work. A period with no model calls is "not measured", never 0%. */
export function effortChart(ov) {
  if (!ov?.ok || !Array.isArray(ov.series) || !ov.series.length) return null;
  const seats = Array.isArray(ov.seats) ? ov.seats : [];
  const points = (key) =>
    ov.series.map((b, i) => {
      let total = 0,
        part = 0;
      for (const s of seats) {
        const c = s.series?.[i]?.cost;
        if (!c) continue;
        const sum = (c.P ?? 0) + (c.C ?? 0) + (c.O ?? 0) + (c.H ?? 0);
        total += sum;
        part += c[key] ?? 0;
      }
      return {
        t: mid(b),
        v: total > 0 ? part / total : null,
        partial: Date.parse(b.until) > Date.parse(ov.observedAt ?? b.until),
      };
    });
  return {
    id: "effort",
    title: "Where the effort goes",
    yLabel: "Share of model spend",
    unit: "percent",
    from: Date.parse(ov.series[0].from),
    until: Date.parse(ov.series.at(-1).until),
    series: [
      { label: "Coordinating", points: points("C") },
      { label: "Doing the work", points: points("P") },
    ],
    how: "From the agents' own transcripts: each period's model spend split by what the call was for (How it's measured, on the live view, gives the classes). A period with no model calls isn't drawn.",
  };
}

/** What isn't charted, and why, in one line under the charts. */
export const NOT_YET =
  "Agents working or idle over time, and how full their context is over time: this OpenRig doesn't keep a history of those yet, so they aren't charted. The live view shows them now.";

/** A read that failed, in words, for the place its chart would be. */
export function unreadableWords(answer, what) {
  if (!answer) return `Reading ${what}…`;
  if (answer.ok) return "";
  if (answer.reason === "bad-request")
    return `This view asked for ${what} wrongly (${answer.detail ?? "a bad request"}).`;
  if (answer.reason === "unsupported" || /update OpenRig/i.test(String(answer.detail ?? "")))
    return `This OpenRig can't give ${what} yet; update OpenRig.`;
  return `${what[0].toUpperCase()}${what.slice(1)} couldn't be read${answer.detail ? ` (${answer.detail})` : ""}.`;
}
