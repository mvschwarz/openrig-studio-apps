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
 *  minutes don't stretch across the whole width; one with no known start is drawn over the last 24 hours, and says so
 *  (startUnknown). */
export function windowFor(key, now, startedAt = null) {
  const w = WINDOWS.find((x) => x.key === key) ?? WINDOWS[0];
  if (w.ms) return { key: w.key, since: now - w.ms, until: now, buckets: w.buckets };
  const known = Number.isFinite(startedAt);
  const s = known ? startedAt : now - DAY;
  const until = Math.max(now, s + HOUR);
  return { key: w.key, since: s, until, buckets: 24, ...(known ? {} : { startUnknown: true }) };
}

/** The line for a "since it started" span whose start couldn't be read. */
export const START_UNKNOWN =
  "The team's start couldn't be read, so this shows the last 24 hours instead of since it started.";

const mid = (b) => (Date.parse(b.from) + Date.parse(b.until)) / 2;

/** The work charts from a history answer: finished and handoffs, time to done, open work. */
export function workCharts(h) {
  if (!h?.ok || !Array.isArray(h.buckets) || !h.buckets.length) return [];
  const from = Date.parse(h.since),
    until = Date.parse(h.until);
  const pts = (f) =>
    h.buckets.map((b) =>
      b.future === true
        ? { t: mid(b), v: null, future: true }
        : { t: mid(b), v: f(b), partial: b.partial === true },
    );
  const partialNote =
    (h.buckets.some((b) => b.partial)
      ? " The point for the period still under way is drawn hollow, because it's still filling."
      : "") +
    (h.buckets.some((b) => b.future)
      ? " Time after now is left blank: nothing has happened there yet."
      : "");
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
        "Work asked of the team's agents and still open at the end of each period (waiting, taken up or blocked), as each piece of work's creation and its latest close show it. Work that was closed and later reopened counts as open across the time it was closed, so this can read high where work was reopened." +
        partialNote,
    },
  ];
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What the effort figures leave out, in words beside the chart: agents whose transcripts weren't read (and why), transcripts that
 *  couldn't be read, agents of which only some transcripts were read (OpenRig caps how many it reads), Codex's rough readings, and
 *  calls that carried no cost: a whole period of them (not drawn), or one agent's beside others' costed calls (left out of that
 *  period's shares). A terminal makes no model calls, so it's never counted as missing; an agent with no calls in the span is
 *  measured (it spent nothing). */
export function effortQualifications(ov) {
  if (!ov?.ok) return [];
  const seats = (Array.isArray(ov.seats) ? ov.seats : []).filter(
    (s) => s?.reason !== "runtime_not_measured",
  );
  const counted = seats.filter((s) => s.status === "measured" || s.status === "no_calls");
  const missing = seats.filter((s) => !counted.includes(s));
  const why = { transcript_unreadable: 0, no_transcript_recorded: 0, other: 0 };
  for (const s of missing) why[s.reason in why ? s.reason : "other"]++;
  const lines = [];
  if (missing.length) {
    const parts = [
      why.transcript_unreadable &&
        `${plural(why.transcript_unreadable, "agent")} whose transcripts couldn't be read`,
      why.no_transcript_recorded &&
        `${plural(why.no_transcript_recorded, "agent")} with no transcript saved yet`,
      why.other && `${plural(why.other, "agent")} not measured`,
    ].filter(Boolean);
    lines.push(
      `These shares are for ${counted.length} of ${plural(seats.length, "agent")}. Not in them: ${parts.join("; ")}.`,
    );
  }
  const unreadable = counted.reduce((n, s) => n + (Number(s.transcripts?.unreadable) || 0), 0);
  if (unreadable)
    lines.push(
      `${plural(unreadable, "transcript")} couldn't be read, so the calls in ${unreadable === 1 ? "it" : "them"} aren't counted.`,
    );
  const capped = counted.filter((s) => s.transcripts?.truncated === true).length;
  if (capped)
    lines.push(
      `${plural(capped, "agent")}: only some of ${capped === 1 ? "its" : "their"} transcripts were read (OpenRig caps how many it reads), so older calls aren't counted.`,
    );
  const rough = counted.filter((s) => s.rough).length;
  if (rough) lines.push(`${plural(rough, "agent")} on Codex: a rough reading.`);
  // Calls without a cost, per agent and period, before anything is added up: a period where every call had no cost isn't drawn; one
  // where some agent's calls had none beside others' costed calls is drawn without them.
  let costless = 0,
    partlyCostless = 0;
  (Array.isArray(ov.series) ? ov.series : []).forEach((_, i) => {
    let total = 0,
      noCost = false;
    for (const s of seats) {
      const b = s.series?.[i];
      if (!b) continue;
      const c = b.cost ?? {};
      const cost = (c.P ?? 0) + (c.C ?? 0) + (c.O ?? 0) + (c.H ?? 0);
      total += cost;
      if ((Number(b.calls) || 0) > 0 && !(cost > 0)) noCost = true;
    }
    if (noCost) total > 0 ? partlyCostless++ : costless++;
  });
  if (costless)
    lines.push(
      `In ${plural(costless, "period")}, model calls were read but carried no cost, so ${costless === 1 ? "it isn't" : "they aren't"} drawn.`,
    );
  if (partlyCostless)
    lines.push(
      `In ${plural(partlyCostless, "period")}, some agents' calls carried no cost, so those calls aren't in ${partlyCostless === 1 ? "that period's" : "those periods'"} shares.`,
    );
  return lines;
}

/** Where the effort goes over time, from the overhead reading's buckets: each period's share of the measured agents' model spend
 *  that went on coordinating, and on doing the work. A period with no model calls is "not measured", never 0%; one that hasn't
 *  begun is left blank. What the figures leave out goes beside the chart (effortQualifications). */
export function effortChart(ov) {
  if (!ov?.ok || !Array.isArray(ov.series) || !ov.series.length) return null;
  const seats = Array.isArray(ov.seats) ? ov.seats : [];
  const seen = Date.parse(ov.observedAt ?? "");
  const points = (key) =>
    ov.series.map((b, i) => {
      if (Number.isFinite(seen) && Date.parse(b.from) >= seen)
        return { t: mid(b), v: null, future: true };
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
    how: "From the agents' own transcripts: each period's model spend by the agents that could be measured, split by what the call was for (How it's measured, on the live view, gives the classes). A period with no model calls isn't drawn.",
    qualifications: effortQualifications(ov),
  };
}

/** What isn't charted, and why, in one line under the charts. */
export const NOT_YET =
  "Agents working or idle over time, and how full their context is over time: this OpenRig doesn't keep a history of those yet, so they aren't charted. The live view shows them now.";

/** A read that failed, in words, for the place its chart would be. A remote scope's overhead has its own words: the reading
 *  comes from transcripts on another machine, and this OpenRig can't reach them yet. */
export function unreadableWords(answer, what) {
  if (!answer) return `Reading ${what}…`;
  if (answer.ok) return "";
  if (answer.reason === "bad-request")
    return `This view asked for ${what} wrongly (${answer.detail ?? "a bad request"}).`;
  if (answer.reason === "cross-host-unavailable")
    return `${what[0].toUpperCase()}${what.slice(1)} isn't measurable on another host yet.`;
  if (answer.reason === "unsupported" || /update OpenRig/i.test(String(answer.detail ?? "")))
    return `This OpenRig can't give ${what} yet; update OpenRig.`;
  return `${what[0].toUpperCase()}${what.slice(1)} couldn't be read${answer.detail ? ` (${answer.detail})` : ""}.`;
}
