// What a change did: the numbers a proposal named, before it and after it, and the lessons the architect keeps from them.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// Deterministic and pure where it can be, so a person and the architect read the same facts:
// - summarize(signals, days): the run-signals reader's measures for a window, per day, so a 7-day window before a change and a 3-day
//   window after it compare fairly;
// - compare(watch, before, after): the one measure the proposal said it would change (a seat's wait or blocked time, or the rig's
//   handoffs), per day before and after, and whether it went the way the proposal meant;
// - effectLine(...): that comparison said plainly, for the card and the chat;
// - lessons(dir): a rig's LEARNED.md (and the architect's own, for what holds across rigs), one dated line per lesson.
import fs from "node:fs";
import path from "node:path";

export const MEASURES = Object.freeze(["waiting", "blocked", "handoffs"]);
/** How long after an accepted change its numbers are read again, and how long the architect watches it. */
export const AFTER_DAYS = Object.freeze([3, 7]);
export const WATCH_DAYS = 7;
const DAY = 86_400_000;

/** The reader's signals for a window, per day. -> { days, seats: { [seat]: { waiting, blocked, open } }, handoffs } (ms per day).
 *  It divides by the days the window really covered (the reader's coveredDays: a rig younger than the window asked for covers fewer),
 *  never by more than were asked for, so a young rig's "before" isn't spread over days it didn't run and read as a false rise after. */
export function summarize(signals, days) {
  const asked = Number(days) > 0 ? Number(days) : 1;
  const covered = Number(signals?.coveredDays);
  const d = Number.isFinite(covered) && covered > 0 ? Math.min(asked, covered) : asked;
  const perDay = (m) => Math.round((Number(m?.totalMs) || 0) / d);
  const seats = {};
  for (const s of Array.isArray(signals?.seats) ? signals.seats : []) {
    if (typeof s?.seat !== "string") continue;
    seats[s.seat] = {
      waiting: perDay(s.waiting),
      // Blocked time inside the window only (a row blocked since long before counts its days in the window, not its whole age), so a
      // 7-day "before" and a 3-day "after" compare fairly. An older reader without it gives the raw age.
      blocked: perDay({ totalMs: s.blocked?.inWindowMs ?? s.blocked?.totalMs }),
      open: Number(s.open) || 0,
      // A read cut at its row limit is partial: what it says can't be compared (compare).
      ...(s.capped ? { capped: true } : {}),
    };
  }
  return {
    days: d,
    seats,
    handoffs: perDay(signals?.team?.handoffs),
    // The team's handoffs come from every seat's read: any capped read leaves them partial.
    ...(signals?.capped ? { handoffsCapped: true } : {}),
  };
}

/** A proposal's `watch`, checked: { measure, seat? } with a seat for waiting and blocked, none for the rig's handoffs. Else null. */
export function cleanWatch(w, seats = []) {
  if (!w || typeof w !== "object" || !MEASURES.includes(w.measure)) return null;
  if (w.measure === "handoffs") return { measure: "handoffs" };
  const seat = typeof w.seat === "string" ? w.seat.trim() : "";
  return seat && seats.includes(seat) ? { measure: w.measure, seat } : null;
}

/** The watched measure per day before and after, and whether it went down (every measure here is time lost, so down is better). */
export function compare(watch, before, after) {
  if (!watch || !before || !after || before.missed || after.missed) return null;
  // A partial read on either side (cut at its row limit) can reverse the direction: no trend, rather than a false one.
  const partial = (s) =>
    watch.measure === "handoffs" ? s.handoffsCapped : s.seats?.[watch.seat]?.capped;
  if (partial(before) || partial(after)) return null;
  const read = (s) =>
    watch.measure === "handoffs" ? s.handoffs : s.seats?.[watch.seat]?.[watch.measure];
  const b = read(before),
    a = read(after);
  if (!Number.isFinite(b) || !Number.isFinite(a)) return null;
  // Within a tenth either way, or under a minute a day both times, it didn't move.
  const same = Math.abs(a - b) <= Math.max(b * 0.1, 60_000);
  return { ...watch, before: b, after: a, went: same ? "same" : a < b ? "down" : "up" };
}

/** A duration a day, as a person reads it: "3 h", "40 min", "under a minute". */
export function perDayWords(ms) {
  if (!(ms >= 60_000)) return "under a minute";
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = Math.round((ms / 3_600_000) * 10) / 10;
  return `${Number.isInteger(h) ? h : h.toFixed(1)} h`;
}

/** The comparison said plainly: "Since the change, the tester's wait went from 3 h a day to 40 min." `name` turns a seat into words. */
export function effectLine(c, name = (s) => s) {
  if (!c) return "";
  const what =
    c.measure === "handoffs"
      ? "handing work on"
      : c.measure === "waiting"
        ? `work waiting on ${name(c.seat)}`
        : `${name(c.seat)} blocked`;
  if (c.went === "same")
    return `Since the change, ${what} hasn't moved: about ${perDayWords(c.after)} a day.`;
  return `Since the change, ${what} went from ${perDayWords(c.before)} a day to ${perDayWords(c.after)}.`;
}

/** How long after its day a checkpoint can still be read as that day's: past this, it's missed, never filled from a later window. */
export const LATE_MS = DAY;
/** When the next read of a change is due, or null: 3 days after it, then 7. An undone change gets no new reads (its old ones stay).
 *  -> { days, missed } (missed: the checkpoint's day has passed by more than LATE_MS, so today's window isn't that day's) or null. */
export function dueRead(version, now) {
  if (version?.undone) return null;
  const at = Date.parse(version?.at) || 0;
  for (const d of AFTER_DAYS)
    if (!version?.[`after${d}`] && now - at >= d * DAY)
      return { days: d, missed: now - at > d * DAY + LATE_MS };
  return null;
}
export const watchingUntil = (version) =>
  new Date((Date.parse(version?.at) || 0) + WATCH_DAYS * DAY).toISOString();

/** A rig's lessons (its LEARNED.md beside its proposals), or the architect's own across rigs: one "- <date> <line>" a lesson. */
export function lessons(dir) {
  const file = path.join(dir, "LEARNED.md");
  const read = () => {
    try {
      return fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => l.startsWith("- "))
        .map((l) => l.slice(2));
    } catch {
      return [];
    }
  };
  return {
    file,
    all: read,
    /** One lesson, one line (line breaks become spaces; 400 characters at most). -> the stored line, or null when there's nothing. */
    add(line, at) {
      const text = String(line ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 400);
      if (!text) return null;
      const stored = `${String(at).slice(0, 10)} ${text}`;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const head = fs.existsSync(file) ? "" : "# What the architect learned here\n\n";
      fs.appendFileSync(file, `${head}- ${stored}\n`, { mode: 0o600 });
      return stored;
    },
  };
}
