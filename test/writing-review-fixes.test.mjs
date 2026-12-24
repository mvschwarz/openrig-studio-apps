// Writing, two fixes from review: a Replies key acts on the reply on screen, never one refreshed since it was drawn; and a piece's unsaved
// words survive going back to Calendar, put back only when the piece is still at the version they were typed against.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import * as P from "../apps/content/vendor/content/piece.js";

const html = fs.readFileSync(new URL("../apps/content/app/content.html", import.meta.url), "utf8");
const between = (from, to) => {
  const a = html.indexOf(from),
    b = html.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `page contains ${from}`);
  return html.slice(a, b);
};

test("a Replies key acts on the card on screen, never a record refreshed since it was drawn", () => {
  assert.match(html, /sitting\.card = r \?\? null;/);
  assert.match(html, /rqKey\(ev\.key, sitting\.card\);/);
  assert.doesNotMatch(html, /\[0\];\n  rqKey\(ev\.key, r\);/, "no re-pick from refreshed records");
});

test("unsaved words are kept with the version they were typed against when Calendar takes the writing area", () => {
  const piece = P.parsePiece(
    "---\nwriting: blog\ntitle: Garden\n---\n## Title\nGarden\n\n## Body\nSaved words.\n",
  );
  const c = vm.createContext({
    P,
    current: "piece:blog/garden.md",
    editorsKey: "piece:blog/garden.md",
    editorsFrom: null,
    editors: new Map([
      ["title", { value: "Garden" }],
      ["body", { value: "My unsaved words." }],
    ]),
    allItems: () => [{ key: "piece:blog/garden.md", piece, mtime: 1 }],
    keyOf: (i) => i.key,
  });
  vm.runInContext(
    `${between("const keptDrafts = new Map();", "function calHtml(items) {")}\nthis.keepDraft = keepDraft; this.keptDrafts = keptDrafts;`,
    c,
  );
  c.keepDraft();
  assert.deepEqual(JSON.parse(JSON.stringify(Object.fromEntries(c.keptDrafts))), {
    "piece:blog/garden.md": { mtime: 1, d: { body: "My unsaved words." } },
  });
  assert.match(
    html,
    /function calHtml\(items\) \{\n  keepDraft\(\);/,
    "kept before Calendar draws over the piece",
  );
});

test("kept words go back only at the same version; saved since, they're shown read-only and never put into the editor", () => {
  const line = html.match(/const kept = keptDrafts\.get\(e\.key\);\n  let restore = [^\n]+/);
  assert.ok(line, "the restore rule");
  const at = (keptMtime, eMtime, canWrite = true) =>
    JSON.parse(
      JSON.stringify(
        new vm.Script(`${line[0]}\n({ restore, stale });`).runInNewContext({
          keptDrafts: new Map([["k", { mtime: keptMtime, d: { body: "mine" } }]]),
          e: { key: "k", mtime: eMtime },
          canWrite,
        }),
      ),
    );
  assert.deepEqual(
    at(1, 1),
    { restore: { body: "mine" }, stale: null },
    "same version: back in the editor",
  );
  assert.deepEqual(
    at(1, 2),
    { restore: null, stale: { body: "mine" } },
    "saved since: shown, not put back",
  );
  assert.deepEqual(
    at(null, null),
    { restore: null, stale: { body: "mine" } },
    "an unknown version is never assumed the same",
  );
  assert.match(
    html,
    /\(el, restore\?\.\[x\.slug\] \?\? x\.text, \{ readOnly: !canWrite, label: x\.title \}\)/,
    "only a restore goes into the editor",
  );
  assert.match(
    html,
    /This piece was saved since, so they weren't put back\.<\/summary><pre class="loose">\$\{esc\(stale\[x\.slug\]\)\}<\/pre>/,
    "shown, escaped",
  );
});
