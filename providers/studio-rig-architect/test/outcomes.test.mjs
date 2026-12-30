// What a change did: the numbers before and after, said plainly, and the lessons kept.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  summarize,
  cleanWatch,
  compare,
  effectLine,
  perDayWords,
  dueRead,
  watchingUntil,
  lessons,
} from "../outcomes.mjs";

const H = 3_600_000,
  DAY = 86_400_000;
const signals = (wait, handoffs = 0) => ({
  seats: [
    { seat: "dev-qa@crew", open: 2, waiting: { totalMs: wait }, blocked: { totalMs: 0 } },
    { seat: "dev-lead@crew", open: 0, waiting: { totalMs: 0 }, blocked: { totalMs: 0 } },
  ],
  team: { handoffs: { totalMs: handoffs } },
});

test("a window's numbers per day, so 7 days before and 3 after compare fairly", () => {
  const s = summarize(signals(21 * H, 7 * H), 7);
  assert.equal(s.days, 7);
  assert.equal(s.seats["dev-qa@crew"].waiting, 3 * H);
  assert.equal(s.handoffs, H);
  assert.deepEqual(summarize(null, 3), { days: 3, seats: {}, handoffs: 0 });
});

test("what a proposal says it will move: a seat's wait or blocked time (a seat of the rig), or the rig's handoffs", () => {
  const seats = ["dev-qa@crew"];
  assert.deepEqual(cleanWatch({ measure: "waiting", seat: "dev-qa@crew" }, seats), {
    measure: "waiting",
    seat: "dev-qa@crew",
  });
  assert.deepEqual(cleanWatch({ measure: "handoffs", seat: "x" }, seats), { measure: "handoffs" });
  assert.equal(
    cleanWatch({ measure: "waiting", seat: "nobody@crew" }, seats),
    null,
    "not a seat of this rig",
  );
  assert.equal(cleanWatch({ measure: "waiting" }, seats), null, "a seat's measure names the seat");
  assert.equal(cleanWatch({ measure: "vibes" }, seats), null);
  assert.equal(cleanWatch(null, seats), null);
});

test("before and after, per day, and which way it went (time lost, so down is better; a tenth either way is no change)", () => {
  const watch = { measure: "waiting", seat: "dev-qa@crew" };
  const before = summarize(signals(21 * H), 7);
  const down = compare(watch, before, summarize(signals(2 * H), 3));
  assert.equal(down.went, "down");
  assert.equal(
    effectLine(down, () => "tester"),
    "Since the change, work waiting on tester went from 3 h a day to 40 min.",
  );
  assert.equal(compare(watch, before, summarize(signals(9.5 * H), 3)).went, "same");
  assert.match(
    effectLine(compare(watch, before, summarize(signals(9.5 * H), 3)), () => "tester"),
    /hasn't moved: about 3.2 h a day/,
  );
  assert.equal(compare(watch, before, summarize(signals(15 * H), 3)).went, "up");
  assert.equal(
    compare({ measure: "handoffs" }, summarize(signals(0, 7 * H), 7), summarize(signals(0, 0), 3))
      .went,
    "down",
  );
  // Nothing to compare yet: no line, never a guess.
  assert.equal(compare(watch, before, null), null);
  assert.equal(effectLine(null), "");
  assert.equal(compare({ measure: "waiting", seat: "gone@crew" }, before, before), null);
});

test("a duration a day in words", () => {
  assert.equal(perDayWords(30_000), "under a minute");
  assert.equal(perDayWords(40 * 60_000), "40 min");
  assert.equal(perDayWords(3 * H), "3 h");
  assert.equal(perDayWords(1.5 * H), "1.5 h");
});

test("a change's reads come due 3 and then 7 days after it, and it's watched for 7 days", () => {
  const at = "2027-01-01T00:00:00.000Z",
    t = Date.parse(at);
  assert.equal(dueRead({ at }, t + 2 * DAY), null);
  assert.equal(dueRead({ at }, t + 3 * DAY), 3);
  assert.equal(dueRead({ at, after3: {} }, t + 5 * DAY), null);
  assert.equal(dueRead({ at, after3: {} }, t + 7 * DAY), 7);
  assert.equal(dueRead({ at, after3: {}, after7: {} }, t + 30 * DAY), null);
  assert.equal(watchingUntil({ at }), "2027-01-08T00:00:00.000Z");
});

test("lessons: one dated line each in the rig's LEARNED.md, read back in order", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ra-lessons-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const l = lessons(path.join(dir, "crew"));
  assert.deepEqual(l.all(), []);
  assert.equal(
    l.add("Second tester: the wait went\\nfrom 3 h to 40 min.", "2027-01-08T09:00:00Z"),
    "2027-01-08 Second tester: the wait went\\nfrom 3 h to 40 min.",
  );
  l.add("  One   line\n only. ", "2027-01-09T09:00:00Z");
  assert.deepEqual(l.all(), [
    "2027-01-08 Second tester: the wait went\\nfrom 3 h to 40 min.",
    "2027-01-09 One line only.",
  ]);
  assert.equal(l.add("   ", "2027-01-09T09:00:00Z"), null);
  assert.match(
    fs.readFileSync(l.file, "utf8"),
    /^# What the architect learned here\n\n- 2027-01-08 /,
  );
});

test("a rig younger than the window divides by the days it ran, so an unchanged rig reads no false rise", () => {
  // Two days old when the change was accepted: 4 h of waiting a day, before and after.
  const before = summarize({ ...signals(8 * H), coveredDays: 2 }, 7);
  assert.equal(before.days, 2);
  assert.equal(before.seats["dev-qa@crew"].waiting, 4 * H);
  const after = summarize({ ...signals(12 * H), coveredDays: 3 }, 3);
  assert.equal(compare({ measure: "waiting", seat: "dev-qa@crew" }, before, after).went, "same");
  // Spread over the 7 days asked for, the same rig read as a rise: the bug.
  const spread = summarize(signals(8 * H), 7);
  assert.equal(compare({ measure: "waiting", seat: "dev-qa@crew" }, spread, after).went, "up");
  // Never more days than were asked for, and no coveredDays (an older reader) keeps the window asked for.
  assert.equal(summarize({ ...signals(8 * H), coveredDays: 30 }, 7).days, 7);
  assert.equal(summarize(signals(8 * H), 7).days, 7);
});
