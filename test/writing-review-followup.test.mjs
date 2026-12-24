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

// The page's own code for opening a piece, keeping unsaved words and adding a note, run in the order a browser runs it. The list's
// re-read is modelled on render's own last line (pinned below): a full re-read draws the open piece; a list-only one doesn't.
function notePage({ answer }) {
  const piece = (body, notes = "") =>
    `---\nwriting: blog\ntitle: Garden\n---\n## Title\nGarden\n\n## Body\n${body}\n${notes}`;
  const file = { text: piece("Saved words."), mtime: 1 };
  const detail = { innerHTML: "" },
    el = { detail, fbnote: { value: "Shorter, please." } };
  const c = vm.createContext({
    P,
    C,
    $: (id) => el[id] ?? null,
    document: {
      body: { classList: { add() {}, remove() {} } },
      querySelectorAll: (sel) =>
        sel === "#detail .mded[data-slug]"
          ? [...detail.innerHTML.matchAll(/data-slug="([^"]+)"/g)].map((m) => ({
              dataset: { slug: m[1] },
            }))
          : [],
    },
    esc: (t) => String(t ?? "").replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`),
    editorReady: Promise.resolve({ createEditor: (_el, text) => ({ value: text, destroy() {} }) }),
    api: async () => ({ person: { name: "Sam" } }),
    setTimeout,
    file,
    detail,
    answer,
  });
  vm.runInContext(
    [
      "var pieces = [], current = null, shownKey = null, view = 'list', mounts = 0, editorsKey = null, editors = new Map(), told = [];",
      "const headerSave = () => {}, waitingHtml = () => '', whenWords = () => '', short = (x) => x, versionsInto = () => {};",
      "const wordsHtml = () => '', blocksHtml = () => '', needsA = () => '', needsLink = () => ({}), plainEditor = null;",
      "const said = (t) => told.push(t), headerSaid = () => {}, ownsView = () => true, draftState = () => null;",
      "const keyOf = (i) => i.key, allItems = () => pieces;",
      "const afterWrite = async () => false, tellOwner = async () => '';",
      "const entry = () => ({ key: 'piece:blog/garden.md', source: 'piece', piece: P.parsePiece(file.text), text: file.text, mtime: file.mtime,",
      "  path: 'blog/garden.md', title: 'Garden', kind: 'blog', owner: null, revision: 'r', standing: { tone: '', label: 'Draft' },",
      "  src: { canWrite: true, write: async (path, text) => { editors.get('body').value = 'Typed, and more while the note was written.';",
      "    file.text = text; const a = answer(); if (a.mtime) file.mtime = a.mtime; return a; } } });",
      "const render = ({ listOnly = false } = {}) => { if (view === 'cal') return; else if (current && !listOnly) open(current); };",
      "const load = async ({ listOnly = false } = {}) => { await null; pieces = [entry()]; render({ listOnly }); };",
      between("const keptDrafts = new Map();", "function calHtml(items) {"),
      between("async function open(key) {", "// Where a piece's Needs-you card"),
      between("const NO_KIND", "async function actPiece"),
      between("async function addNote(e) {", "// A roster that lists agents"),
      between("async function reloadKeep(", "async function talkTo"),
      "this.run = async () => { pieces = [entry()]; await open('piece:blog/garden.md'); editors.get('body').value = 'Typed.';",
      "  const before = mounts; await addNote(pieces[0]); await new Promise((r) => setTimeout(r, 0));",
      "  return { body: editors.get('body').value, kept: keptDrafts.size, told, draws: mounts - before }; };",
    ].join("\n"),
    c,
  );
  return c;
}

test("adding a note keeps unsaved words, typing while the note is written included, with the piece drawn once", async () => {
  assert.match(
    html,
    /else if \(current && !listOnly\) open\(current\);\n\}/,
    "render draws the open piece on a full re-read only",
  );
  const c = notePage({ answer: () => ({ status: 200, mtime: 2 }) });
  const out = JSON.parse(JSON.stringify(await c.run()));
  assert.equal(
    out.body,
    "Typed, and more while the note was written.",
    "back in the editor at the note's version",
  );
  assert.equal(out.kept, 0, "put back, so nothing is left kept");
  assert.equal(
    out.draws,
    1,
    "the piece is drawn once: a second draw would mount the saved text over the words just put back",
  );
  assert.deepEqual(out.told, ["Note added."]);
  assert.match(c.file.text, /Shorter, please\./, "the note is in the file");
  assert.doesNotMatch(
    c.file.text,
    /Typed/,
    "the note is written onto the saved text, never the editors' words",
  );
});

test("adding a note whose write doesn't say its version keeps the words read-only beside the saved ones", async () => {
  const c = notePage({ answer: () => ({ status: 200 }) });
  const out = JSON.parse(JSON.stringify(await c.run()));
  assert.equal(out.body, "Saved words.", "never put back at an unknown version");
  assert.match(
    c.detail.innerHTML,
    /This piece was saved since, so they weren't put back\.<\/summary><pre class="loose">Typed, and more while the note was written\.<\/pre>/,
  );
});

test("unsaved words are taken only from the editors of the piece they belong to; nothing unsaved clears what was kept", () => {
  const piece = P.parsePiece(
    "---\nwriting: blog\ntitle: B\n---\n## Title\nB\n\n## Body\nB's words.\n",
  );
  const c = vm.createContext({
    P,
    current: "b",
    editorsKey: "a",
    editors: new Map([["body", { value: "A's unsaved words." }]]),
    allItems: () => [{ key: "b", piece, mtime: 1 }],
    keyOf: (i) => i.key,
  });
  vm.runInContext(
    `${between("const keptDrafts = new Map();", "function calHtml(items) {")}\nthis.keepDraft = keepDraft; this.keptDrafts = keptDrafts;`,
    c,
  );
  c.keptDrafts.set("b", { mtime: 1, d: { body: "B's kept words." } });
  c.keepDraft();
  assert.equal(
    c.keptDrafts.get("b").d.body,
    "B's kept words.",
    "A's words never go under B, and B's stay",
  );
  c.editorsKey = "b";
  c.editors.get("body").value = "B's words.";
  c.keepDraft();
  assert.equal(
    c.keptDrafts.has("b"),
    false,
    "B's editors match its saved text: nothing from before to show",
  );
});

test("an edited approval covers the reply's media", () => {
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
