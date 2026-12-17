// Writing's word diff: what changed between two versions, as a person reads it (paragraphs, then words; a rewrite shown whole; long
// unchanged runs folded). The one rule that never bends: the ops reassemble both texts exactly. Invented texts only.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  wordDiff,
  changed,
  folded,
  stepsFor,
  tracePeakBytes,
} from "../apps/content/vendor/content/wordiff.js";

const side = (ops, keep) =>
  ops
    .filter(([t]) => t === "eq" || t === keep)
    .map(([, s]) => s)
    .join("");
const exact = (a, b) => {
  const ops = wordDiff(a, b);
  assert.equal(side(ops, "del"), a, "eq+del is the old text");
  assert.equal(side(ops, "ins"), b, "eq+ins is the new text");
  return ops;
};

test("the ops reassemble both versions exactly: paragraphs, line breaks, spaces, empty texts, unicode", () => {
  const cases = [
    ["", ""],
    ["", "new"],
    ["old", ""],
    ["same", "same"],
    ["They installed it in ten minutes.", "They installed it in under ten minutes, on a laptop."],
    ["One.\n\nTwo.\n\nThree.", "One.\n\nTwo, changed.\n\nThree.\n\nFour."],
    ["a  b\tc\n", "a b\tc\n\n"],
    ["Café — “quoted” 🙂 text", "Café — “quoted” 🙂 texts"],
    ["\r\nwin\r\nlines", "\r\nwin\r\nline"],
  ];
  for (const [a, b] of cases) exact(a, b);
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const W = ["the", "agent", "posts", "a", "reply", "\n\n", "fast", "and", "slow", ",", "."];
  for (let n = 0; n < 200; n++) {
    const text = () =>
      Array.from({ length: Math.floor(rnd() * 40) }, () => W[Math.floor(rnd() * W.length)]).join(
        rnd() < 0.5 ? " " : "",
      );
    exact(text(), text());
  }
});

test("a small edit reads as the changed words; an unchanged text has no change", () => {
  const ops = exact("They installed it in ten minutes.", "They installed it in eight minutes.");
  assert.deepEqual(
    ops.filter(([t]) => t !== "eq"),
    [
      ["del", "ten"],
      ["ins", "eight"],
    ],
  );
  assert.equal(changed(ops), true);
  assert.equal(changed(wordDiff("same words", "same words")), false);
  // A short unchanged fragment between two edits is absorbed, so it reads "old phrase → new phrase".
  const near = exact("We ship on Monday at noon", "We ship on Friday by noon");
  assert.deepEqual(
    near.filter(([t]) => t !== "eq"),
    [
      ["del", "Monday at"],
      ["ins", "Friday by"],
    ],
  );
});

test("a mostly rewritten paragraph is shown whole, old then new; the other paragraphs stay as they were", () => {
  const ops = exact(
    "Keep this.\n\nThe quick brown fox jumps over the lazy dog.",
    "Keep this.\n\nAn entirely different sentence about something else.",
  );
  assert.deepEqual(ops, [
    ["eq", "Keep this.\n\n"],
    ["del", "The quick brown fox jumps over the lazy dog."],
    ["ins", "An entirely different sentence about something else."],
  ]);
});

test("long unchanged runs fold to their edges, never before the first change or after the last; full shows everything", () => {
  const long = Array.from({ length: 200 }, (_, i) => `w${i}`).join(" ");
  const ops = exact(`start ${long} end`, `begin ${long} finish`);
  const f = folded(ops);
  const fold = f.find(([t]) => t === "fold");
  assert.ok(fold && fold[1] > 100, "the middle folds");
  assert.ok(
    f.filter(([t]) => t === "eq").every(([, s]) => s.split(/\s+/).filter(Boolean).length <= 40),
    "only its edges stay",
  );
  assert.deepEqual(folded(ops, { full: true }), ops);
  const lead = folded(wordDiff(`${long} end`, `${long} finish`));
  assert.equal(lead[0][0], "fold", "nothing kept before the first change");
  assert.deepEqual(
    folded(wordDiff("a b", "a c")),
    wordDiff("a b", "a c"),
    "short runs are never folded",
  );
});

test("a long rewrite costs bounded memory: the diff's trace stays near 32 MB, and the answer is the whole text out and in", () => {
  const words = (n, k) => Array.from({ length: n }, (_, i) => `w${(i * k) % 997}`).join(" ");
  for (const n of [3000, 20000]) {
    const a = words(n, 7),
      b = words(n, 13),
      ops = wordDiff(a, b);
    assert.deepEqual(
      ops,
      [
        ["del", a],
        ["ins", b],
      ],
      `${n} words rewritten: shown whole`,
    );
  }
  assert.ok(tracePeakBytes() <= 40e6, `trace peak ${Math.round(tracePeakBytes() / 1e6)} MB`);
  assert.equal(stepsFor(10), 4000, "a short text keeps every step");
  assert.ok(stepsFor(60000) < 100, "a long one gets few");
});
