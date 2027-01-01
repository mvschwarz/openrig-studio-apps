// Contacts' view: pure (no DOM), so the page and its tests share it. Who's going quiet, the words for how long it's been, the bar, the
// one line worth knowing about each person, and the count line.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.

const DAY = 86_400_000;
/** A person goes quiet past their own gap: the one they set (cadenceDays), else 1.5 times their usual gap between talks, never under
 *  two weeks. With fewer than two talks noted, the usual gap is unknown: four weeks. */
export const QUIET_FLOOR_DAYS = 14;
export const QUIET_DEFAULT_DAYS = 28;

/** Their usual gap in days, from their talks (the median gap), or null with fewer than two. @param {any} p */
export function usualGap(p) {
  const at = (p?.talks ?? [])
    .map((t) => Date.parse(t.at))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  if (at.length < 2) return null;
  const gaps = at
    .slice(1)
    .map((t, i) => (t - at[i]) / DAY)
    .sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}

/** How many days until they count as quiet. @param {any} p */
export function quietAfter(p) {
  if (Number.isFinite(p?.cadenceDays) && p.cadenceDays >= 1) return p.cadenceDays;
  const g = usualGap(p);
  return g === null ? QUIET_DEFAULT_DAYS : Math.max(QUIET_FLOOR_DAYS, Math.round(1.5 * g));
}

/** Days since they last talked, or null when never noted. @param {any} p @param {number} now */
export const daysSince = (p, now) =>
  p?.lastTalked && Number.isFinite(Date.parse(p.lastTalked))
    ? Math.max(0, Math.floor((now - Date.parse(p.lastTalked)) / DAY))
    : null;

/** Whether they've gone quiet: past their gap, or never talked to since they were added more than that long ago. */
export function isQuiet(p, now) {
  const d = daysSince(p, now) ?? (p?.addedAt ? Math.floor((now - Date.parse(p.addedAt)) / DAY) : 0);
  return d > quietAfter(p);
}

/** The bar: how warm it still is, full just after they talked and draining over twice their gap (a sliver stays), and its tone
 *  ("quiet" past the gap, "warn" past half of it, else "ok"). */
export function barOf(p, now) {
  const d = daysSince(p, now);
  if (d === null) return { fill: 0, tone: "none" };
  const gap = quietAfter(p);
  return {
    fill: Math.max(0.06, Math.min(1, 1 - d / (2 * gap))),
    tone: d > gap ? "quiet" : d > gap / 2 ? "warn" : "ok",
  };
}

/** How long it's been, in words: "Today", "Yesterday", "5 days", "11 weeks", "4 months", "Over a year"; "" with no talk yet (the row's
 *  line under the name already says "Nothing noted yet."). */
export function sinceWords(p, now) {
  const d = daysSince(p, now);
  if (d === null) return "";
  if (d === 0) return "Today";
  if (d === 1) return "Yesterday";
  if (d < 14) return `${d} days`;
  if (d < 91) return `${Math.floor(d / 7)} weeks`;
  if (d < 365) return `${Math.floor(d / 30)} months`;
  return "Over a year";
}

/** The one line worth knowing now: the next remembered date coming up, else the newest note, else the last thing said. "" with none. */
export function lineOf(p, now) {
  const notes = p?.notes ?? [];
  const soon = notes
    .filter((n) => n.on && Date.parse(n.on) >= now - DAY)
    .sort((a, b) => Date.parse(a.on) - Date.parse(b.on))[0];
  if (soon) return soon.text;
  const newest = [...notes].sort((a, b) => String(b.at).localeCompare(String(a.at)))[0];
  const said = [...(p?.talks ?? [])]
    .filter((t) => t.said)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))[0];
  // What they said last time wins over an older note: "He likes the new job" after "Started a new job".
  if (said && (!newest || String(said.at) > String(newest.at))) return said.said;
  return newest ? newest.text : "";
}

/** Initials for the disc: "Priya Nair" -> "PN"; one name -> its first two letters. */
export function initials(name) {
  const w = String(name ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!w.length) return "?";
  return (w.length === 1 ? w[0].slice(0, 2) : w[0][0] + w[w.length - 1][0]).toUpperCase();
}

/** The rows for a view: "quiet" (going quiet, the longest past their gap first) or "all" (everyone, A to Z). */
export function rowsOf(list, view, now) {
  const people = list?.people ?? [];
  if (view === "quiet")
    return people
      .filter((p) => isQuiet(p, now))
      .sort(
        (a, b) =>
          (daysSince(b, now) ?? 0) / quietAfter(b) - (daysSince(a, now) ?? 0) / quietAfter(a),
      );
  return [...people].sort((a, b) => a.name.localeCompare(b.name));
}

/** The line under the title: "148 people · 3 going quiet"; "1 person"; "No one yet". */
export function countLine(list, now) {
  const people = list?.people ?? [];
  if (!people.length) return "No one yet";
  const q = people.filter((p) => isQuiet(p, now)).length;
  return `${people.length} ${people.length === 1 ? "person" : "people"}${q ? ` · ${q} going quiet` : ""}`;
}
