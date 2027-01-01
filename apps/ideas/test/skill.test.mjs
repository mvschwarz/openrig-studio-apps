// The Ideas skill's date rules, as the provider keeps them: an idea's day is the day it was said, never the day it was handled.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const skill = fs
  .readFileSync(new URL("../skills/ideas/SKILL.md", import.meta.url), "utf8")
  .replace(/\s+/g, " ");

test("an undated old note's idea goes with no saidAt: the board keeps it without a day", () => {
  assert.match(skill, /for a note with no date, send its idea without `saidAt`/);
});

test("a new card from a talk carries that talk's own `at` as its saidAt, never the day it was handled", () => {
  assert.doesNotMatch(skill, /today's words and day/);
  assert.match(skill, /its `saidAt` is the talk's `at`/);
});

test("each time it wakes for talk, the keeper first writes a lesson for any link the person dismissed since notes.md last did", () => {
  const talked = skill.slice(
    skill.indexOf("## When they've talked"),
    skill.indexOf("1. **Find the ideas in it.**"),
  );
  assert.match(talked, /dismissed/, "before the talk's ideas, the dismissed links");
  assert.match(talked, /notes\.md/);
});
