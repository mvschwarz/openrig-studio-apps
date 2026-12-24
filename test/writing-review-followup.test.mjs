// Writing, the follow-up fixes from review: a partial list says so; an emptied edit isn't approved; adding a note keeps unsaved words;
// an edited approval covers the reply's media; FORMAT.md says what Writing lists and where a section ends.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import * as P from "../apps/content/vendor/content/piece.js";
import * as C from "../apps/content/vendor/content/content.js";

const html = fs.readFileSync(new URL("../apps/content/app/content.html", import.meta.url), "utf8");
const format = fs.readFileSync(new URL("../apps/content/setup/FORMAT.md", import.meta.url), "utf8");
const between = (from, to) => {
  const a = html.indexOf(from),
    b = html.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `page contains ${from}`);
  return html.slice(a, b);
};

test("a list that may be missing pieces says so: over 50 loose at the top, or a top that couldn't be read", async () => {
  const c = vm.createContext({
    P,
    C,
    crypto: webcrypto,
    TextEncoder,
    Promise,
    fetch: async () => ({ ok: false }),
  });
  vm.runInContext(
    [
      "const join = (a, b) => (a ? `${a}/${b}` : b);",
      "const enc = new TextEncoder();",
      "const sha = async (buf) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)), (b) => b.toString(16).padStart(2, '0')).join('');",
      between("// Pieces: each Markdown file", "// One opted-in folder:"),
      "this.readPieces = readPieces;",
    ].join("\n"),
    c,
  );
  const src = (top) => ({
    list: async (rel) => (rel === "" ? top : []),
    read: async () => ({ text: "# A note\n", mtime: 1 }),
    raw: (r) => r,
  });
  const more = async (top) => JSON.parse(JSON.stringify(await c.readPieces(src(top)))).more;
  assert.equal(
    await more(Array.from({ length: 51 }, (_, n) => ({ name: `n-${n}.md` }))),
    true,
    "51 loose",
  );
  assert.equal(await more(null), true, "a top that couldn't be read");
  assert.equal(await more([]), false, "an empty top is a whole read");
});

test("an emptied edit isn't approved; an unchanged one is approved as written", () => {
  const calls = [],
    el = { rqedit: { value: "  " } };
  const c = vm.createContext({
    P: { section: () => ({ text: "Open at 9." }) },
    $: (id) => el[id] ?? null,
    sitting: { editing: "k", noting: false, skipped: new Set() },
    holdOf: () => "",
    undoLast() {},
    repliesView() {},
    decide: (r, d) => calls.push(d),
    rqSaid: (t) => calls.push(`said: ${t}`),
  });
  vm.runInContext(
    `${between("// An edit whose words are the reply's own", "const rqSaid =")}\nthis.rqKey = rqKey;`,
    c,
  );
  c.rqKey("y", { key: "k", piece: {} });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^said: The reply is empty, so it wasn't approved\./);
  el.rqedit.value = "Open at 9.\n";
  c.rqKey("y", { key: "k", piece: {} });
  assert.equal(calls[1], "approved");
});

test("adding a note keeps unsaved words, and an edited approval covers the reply's media", () => {
  assert.match(
    html,
    /const unsaved = unsavedOf\(e\);\n  const r = await e\.src\.write\(e\.path, text, e\.mtime\);/,
  );
  assert.match(html, /keptDrafts\.set\(e\.key, \{ mtime: r\.mtime, d: unsaved \}\);/);
  assert.match(html, /e\.mediaHashes = media;/);
  assert.doesNotMatch(
    html,
    /P\.setSection\(r\.text, "reply", extra\.reply\)\), \[\],/,
    "never an empty media list",
  );
});

test("FORMAT.md says what Writing lists and where a section ends, as the code does", () => {
  assert.match(
    format,
    /listed apart, as "Not in a kind folder",\nuntil it has its header and is moved into one/,
  );
  assert.match(
    format,
    /the next `#` or `##` heading \(a heading inside a fenced code block or an HTML comment doesn't count; `###`\n   and deeper headings stay inside the section\)/,
  );
});
