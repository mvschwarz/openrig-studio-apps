// Writing: adding a note never drops unsaved words. The list is read again, the piece is drawn once, and the words typed by then
// (while the note was written too) go back at the note's version, or show read-only beside the saved words when that isn't known.
// Unsaved words come only from the editors of the piece they belong to.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import * as P from "../apps/content/vendor/content/piece.js";
import * as C from "../apps/content/vendor/content/content.js";

const html = fs.readFileSync(new URL("../apps/content/app/content.html", import.meta.url), "utf8");
const between = (from, to) => {
  const a = html.indexOf(from),
    b = html.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `page contains ${from}`);
  return html.slice(a, b);
};

// The page's own code for opening a piece, keeping unsaved words and adding a note, run in the order a browser runs it. The list's
// re-read is modelled on render's own last line (pinned below): a full re-read draws the open piece; a list-only one doesn't.
function notePage({ answer, hooks = {} }) {
  const piece = (body, notes = "") =>
    `---\nwriting: blog\ntitle: Garden\n---\n## Title\nGarden\n\n## Body\n${body}\n${notes}`;
  const file = { text: piece("Saved words."), mtime: 1 };
  const detail = { innerHTML: "" },
    el = {
      detail,
      fbnote: { value: "Shorter, please." },
      said: { innerHTML: "", insertAdjacentHTML() {} },
    };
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
    hooks,
  });
  vm.runInContext(
    [
      "var pieces = [], current = null, shownKey = null, view = 'list', mounts = 0, editorsKey = null, editorsFrom = null, editors = new Map(), told = [];",
      "const headerSave = () => {}, waitingHtml = () => '', whenWords = () => '', short = (x) => x, versionsInto = () => {}, mediaInto = () => {}, noteHtml = (x) => x;",
      "const wordsHtml = () => '', blocksHtml = () => '', needsA = () => '', needsLink = () => ({}), plainEditor = null;",
      "let draftMark = null; const said = (t) => told.push(t), headerSaid = () => {}, ownsView = () => true, draftState = () => draftMark, diffHtml = () => '';",
      "const keyOf = (i) => i.key, allItems = () => pieces;",
      "const tellOwner = async () => '', writeView = (item) => ({ item, key: keyOf(item), title: item.title, node: null, draft: null });",
      "const entry = () => ({ key: 'piece:blog/garden.md', source: 'piece', piece: P.parsePiece(file.text), text: file.text, mtime: file.mtime,",
      "  path: 'blog/garden.md', title: 'Garden', kind: 'blog', owner: null, revision: 'r', standing: { tone: '', label: 'Draft', stale: !!hooks.stale },",
      "  approval: hooks.stale ? { snapshot: 'a'.repeat(40) } : null,",
      "  src: { canWrite: true, readRev: async () => { await null; hooks.onReadRev?.(editors); return file.text; },",
      "    write: async (path, text) => { if (hooks.onWrite) hooks.onWrite({ editors, keep: () => keepDraft(), set: (k, v) => { if (k === 'current') current = v; if (k === 'editorsKey') editorsKey = v; if (k === 'draft') draftMark = v; } });",
      "    else editors.get('body').value = 'Typed, and more while the note was written.';",
      "    file.text = text; const a = answer(); if (a.mtime) file.mtime = a.mtime;",
      "    if (hooks.afterWrite) await hooks.afterWrite({ file, reread: () => { pieces = [entry()]; }, open: (k) => open(k) }); return a; } } });",
      "const render = ({ listOnly = false } = {}) => { if (view === 'cal') return; else if (current && !listOnly) open(current); };",
      "const load = async ({ listOnly = false } = {}) => { await null; pieces = [entry()]; render({ listOnly }); };",
      between("const keptDrafts = new Map();", "function calHtml(items) {"),
      between("async function open(key) {", "// Where a piece's Needs-you card"),
      between("const NO_KIND", "async function actPiece"),
      between("async function savePiece(e) {", "async function addNote(e) {"),
      between("async function addNote(e) {", "// A roster that lists agents"),
      between("async function reloadKeep(", "async function talkTo"),
      "this.run = async () => { pieces = [entry()]; await open('piece:blog/garden.md'); editors.get('body').value = 'Typed.';",
      "  const before = mounts; await addNote(pieces[0]); await new Promise((r) => setTimeout(r, 0));",
      "  return { body: editors.get('body').value, kept: keptDrafts.size, keptWords: Object.fromEntries([...keptDrafts].map(([k, v]) => [k, v])), told, draws: mounts - before, detail: detail.innerHTML }; };",
      "this.ctx = { get editors() { return editors; }, set current(v) { current = v; }, get pieces() { return pieces; }, set pieces(v) { pieces = v; }, unsavedOf: (i) => unsavedOf(i), open: (k) => open(k), seed: () => { pieces = [entry()]; }, save: () => savePiece(pieces[0]), keep: () => keepDraft(), reread: () => { pieces = [entry()]; } };",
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
    editorsFrom: null,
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

test("a note added while another piece is open keeps this piece's words, at the note's version", async () => {
  const c = notePage({
    answer: () => ({ status: 200, mtime: 2 }),
    hooks: {
      onWrite: ({ set }) => {
        set("current", "piece:blog/other.md");
        set("editorsKey", "piece:blog/other.md");
      },
    },
  });
  const out = JSON.parse(JSON.stringify(await c.run()));
  assert.equal(out.draws, 0, "the other piece is open, so this one isn't drawn over it");
  assert.deepEqual(out.keptWords, { "piece:blog/garden.md": { mtime: 2, d: { body: "Typed." } } });
});

test("words typed while a piece changed since approval reads its approved version are kept by that draw", async () => {
  const c = notePage({
    answer: () => ({ status: 200, mtime: 2 }),
    hooks: {
      stale: true,
      onWrite: ({ editors }) => {
        editors.get("body").value = "Typed, then more.";
      },
      onReadRev: (editors) => {
        editors.get("body").value = "Typed, then more, while the version was read.";
      },
    },
  });
  const out = JSON.parse(JSON.stringify(await c.run()));
  assert.equal(out.body, "Typed, then more, while the version was read.");
  assert.equal(out.kept, 0);
});

test("a newer save the list has read isn't taken for unsaved words: only what was typed counts", async () => {
  const c = notePage({ answer: () => ({ status: 200, mtime: 2 }) });
  c.ctx.seed();
  await c.ctx.open("piece:blog/garden.md");
  c.file.text = c.file.text.replace("Saved words.", "Someone else's newer words.");
  c.file.mtime = 3;
  const newer = {
    ...c.ctx.pieces[0],
    piece: P.parsePiece(c.file.text),
    text: c.file.text,
    mtime: 3,
  };
  assert.deepEqual(
    JSON.parse(JSON.stringify(c.ctx.unsavedOf(newer))),
    {},
    "the editors still hold what they were opened with",
  );
  c.ctx.editors.get("body").value = "Typed.";
  assert.deepEqual(JSON.parse(JSON.stringify(c.ctx.unsavedOf(newer))), { body: "Typed." });
});

for (const typed of ["My new words.", "My new words.\n"]) {
  test(`saving the open piece never shows the words just saved as unsaved (${JSON.stringify(typed)})`, async () => {
    const c = notePage({ answer: () => ({ status: 200, mtime: 2 }), hooks: { onWrite: () => {} } });
    c.ctx.seed();
    await c.ctx.open("piece:blog/garden.md");
    c.ctx.editors.get("body").value = typed;
    await c.ctx.save();
    assert.match(c.file.text, /## Body\nMy new words\.\n/, "saved");
    assert.doesNotMatch(
      c.detail.innerHTML,
      /Your unsaved words from before/,
      "no read-only box for saved words",
    );
    assert.equal(
      c.ctx.editors.get("body").value,
      "My new words.",
      "the editor holds the saved words",
    );
  });
}

test("a note finishing after newer typing was kept (Calendar, then another piece) keeps the newer words, at the note's version", async () => {
  const c = notePage({
    answer: () => ({ status: 200, mtime: 2 }),
    hooks: {
      onWrite: ({ editors, keep, set }) => {
        editors.get("body").value = "Typed, then more before Calendar.";
        keep();
        set("current", "piece:blog/other.md");
        set("editorsKey", "piece:blog/other.md");
      },
    },
  });
  const out = JSON.parse(JSON.stringify(await c.run()));
  assert.deepEqual(out.keptWords, {
    "piece:blog/garden.md": { mtime: 2, d: { body: "Typed, then more before Calendar." } },
  });
});

test("a save answered after a newer version was opened leaves the editors' baseline at that newer version", async () => {
  const c = notePage({
    answer: () => ({ status: 200, mtime: 2 }),
    hooks: {
      onWrite: () => {},
      afterWrite: async ({ file, reread, open }) => {
        file.text = file.text.replace(
          /## Body\n[^\n]*\n/,
          "## Body\nSomeone else's newer words.\n",
        );
        file.mtime = 3;
        reread();
        await open("piece:blog/garden.md");
      },
    },
  });
  c.ctx.seed();
  await c.ctx.open("piece:blog/garden.md");
  c.ctx.editors.get("body").value = "My new words.";
  await c.ctx.save();
  assert.equal(c.ctx.editors.get("body").value, "Someone else's newer words.");
  assert.deepEqual(
    JSON.parse(JSON.stringify(c.ctx.unsavedOf(c.ctx.pieces[0]))),
    {},
    "untouched newer text isn't typing",
  );
  assert.doesNotMatch(c.detail.innerHTML, /Your unsaved words from before/);
});

test("saving again over a conflict moves the baseline, so words typed during that save go back in the editor", async () => {
  const theirs = (t) => t.replace(/## Body\n[^\n]*\n/, "## Body\nTheir words.\n");
  const answers = [
    (c) => {
      c.file.text = theirs(c.file.text);
      c.file.mtime = 3;
      return { status: 409, text: c.file.text, mtime: 3 };
    },
    () => ({ status: 200, mtime: 4 }),
  ];
  let n = 0,
    c = null;
  c = notePage({
    answer: () => answers[n++](c),
    hooks: {
      onWrite: ({ editors, set }) => {
        if (n === 1) {
          editors.get("body").value = "Mine, and more.";
          set("draft", "typed during the save");
        }
      },
    },
  });
  c.ctx.seed();
  await c.ctx.open("piece:blog/garden.md");
  const e = c.ctx.pieces[0];
  c.ctx.editors.get("body").value = "Mine.";
  await c.ctx.save();
  assert.equal(e.mtime, 3, "the conflict shows their version");
  await c.ctx.save();
  assert.match(c.file.text, /## Body\nMine\.\n/, "saved over it");
  c.ctx.keep();
  c.ctx.reread();
  await c.ctx.open("piece:blog/garden.md");
  assert.equal(c.ctx.editors.get("body").value, "Mine, and more.", "back in the editor");
  assert.doesNotMatch(c.detail.innerHTML, /Your unsaved words from before/);
});
