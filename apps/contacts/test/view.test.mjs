// Contacts' view: who's going quiet, the words, the bar, the one line and the count.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import {
  usualGap,
  quietAfter,
  isQuiet,
  barOf,
  sinceWords,
  lineOf,
  initials,
  rowsOf,
  countLine,
  QUIET_DEFAULT_DAYS,
} from "../vendor/contacts/view.mjs";

const NOW = Date.UTC(2026, 11, 31, 9);
const ago = (d) => new Date(NOW - d * 86_400_000).toISOString();

test("the quiet rule: their own gap, else 1.5 times their usual one (two weeks at least), else four weeks", () => {
  assert.equal(quietAfter({ cadenceDays: 10 }), 10);
  assert.equal(usualGap({ talks: [{ at: ago(30) }, { at: ago(20) }, { at: ago(10) }] }), 10);
  assert.equal(quietAfter({ talks: [{ at: ago(30) }, { at: ago(20) }, { at: ago(10) }] }), 15);
  assert.equal(
    quietAfter({ talks: [{ at: ago(3) }, { at: ago(2) }] }),
    14,
    "never under two weeks",
  );
  assert.equal(quietAfter({}), QUIET_DEFAULT_DAYS);
  assert.equal(isQuiet({ lastTalked: ago(77) }, NOW), true, "Priya: 11 weeks");
  assert.equal(isQuiet({ lastTalked: ago(1) }, NOW), false, "Sam: yesterday");
  assert.equal(
    isQuiet({ addedAt: ago(40) }, NOW),
    true,
    "never talked to since they were added, past the gap",
  );
});

test("the bar and its words", () => {
  assert.deepEqual(
    barOf({ lastTalked: ago(77), cadenceDays: 30 }, NOW),
    { fill: 0.06, tone: "quiet" },
    "a sliver stays",
  );
  assert.deepEqual(barOf({ lastTalked: ago(49), cadenceDays: 28 }, NOW), {
    fill: 0.125,
    tone: "quiet",
  });
  assert.deepEqual(barOf({ lastTalked: ago(14), cadenceDays: 21 }, NOW).tone, "warn");
  assert.ok(barOf({ lastTalked: ago(1), cadenceDays: 28 }, NOW).fill > 0.95);
  assert.deepEqual(barOf({ lastTalked: ago(1) }, NOW).tone, "ok");
  assert.deepEqual(barOf({}, NOW), { fill: 0, tone: "none" });
  assert.deepEqual(
    [0, 1, 5, 14, 49, 77, 120, 400].map((d) => sinceWords({ lastTalked: ago(d) }, NOW)),
    ["Today", "Yesterday", "5 days", "2 weeks", "7 weeks", "11 weeks", "4 months", "Over a year"],
  );
  // Nothing noted yet is said once, on the line under the name: beside the bar there's no time until there's a talk.
  assert.equal(sinceWords({}, NOW), "");
});

test("the one line: a date coming up first, else the newest note, else the last thing said", () => {
  const p = {
    notes: [
      { text: "Moved to Lisbon.", at: ago(10) },
      {
        text: "Her show opens on Saturday.",
        at: ago(20),
        on: new Date(NOW + 2 * 86_400_000).toISOString(),
      },
    ],
    talks: [{ at: ago(15), said: "Talked about the kiln" }],
  };
  assert.equal(lineOf(p, NOW), "Her show opens on Saturday.");
  assert.equal(lineOf({ ...p, notes: [p.notes[0]] }, NOW), "Moved to Lisbon.");
  assert.equal(lineOf({ talks: p.talks }, NOW), "Talked about the kiln");
  assert.equal(
    lineOf(
      {
        notes: [{ text: "Started a new job last month.", at: ago(30) }],
        talks: [{ at: ago(1), said: "He likes the new job." }],
      },
      NOW,
    ),
    "He likes the new job.",
    "a newer talk wins over an older note",
  );
  assert.equal(lineOf({}, NOW), "");
});

test("rows, initials and the count", () => {
  const list = {
    people: [
      { id: "s", name: "Sam Reyes", lastTalked: ago(1) },
      { id: "p", name: "Priya Nair", lastTalked: ago(77) },
      { id: "t", name: "Tom Alder", lastTalked: ago(49) },
    ],
  };
  assert.deepEqual(
    rowsOf(list, "quiet", NOW).map((p) => p.id),
    ["p", "t"],
    "longest past their gap first",
  );
  assert.deepEqual(
    rowsOf(list, "all", NOW).map((p) => p.id),
    ["p", "s", "t"],
  );
  assert.deepEqual(["Priya Nair", "June Ada Okafor", "Cher", ""].map(initials), [
    "PN",
    "JO",
    "CH",
    "?",
  ]);
  assert.equal(countLine(list, NOW), "3 people · 2 going quiet");
  assert.equal(countLine({ people: [list.people[0]] }, NOW), "1 person");
  assert.equal(countLine({ people: [] }, NOW), "No one yet");
});
