// On a slow machine the Writing list fills as pieces are read (the videos first), instead of after the whole folder; an open piece is
// never redrawn by that first read, and a note added while it fills re-reads only its piece.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import * as P from "../apps/content/vendor/content/piece.js";
import * as C from "../apps/content/vendor/content/content.js";

const html = fs.readFileSync(new URL("../apps/content/app/content.html", import.meta.url), "utf8");
const between = (from, to) => {
  const a = html.indexOf(from),
    b = html.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `page contains ${from}`);
  return html.slice(a, b);
};
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const piece = (kind, id) =>
  `---\nwriting: ${kind}\nid: ${id}\ntitle: ${id}\nstatus: draft\n---\n## Post\nWords.\n`;

test("the shipped readPieces reads video/ and its pieces before the other folders' lists, and hands each piece over as it's read", async () => {
  const files = {
    "x/garden.md": piece("x-post", "garden"),
    "video/clip.md": piece("video-script", "clip"),
    "video/short.md": piece("video-script", "short"),
    "loose.md": "# Loose\n",
  };
  const log = [];
  const ps = {
    list: async (rel) => {
      log.push(`list ${rel || "(top)"}`);
      return rel === ""
        ? [{ name: "loose.md" }, { name: "x", dir: true }, { name: "video", dir: true }]
        : Object.keys(files)
            .filter((p) => p.startsWith(`${rel}/`))
            .map((p) => ({ name: p.slice(rel.length + 1) }));
    },
    read: async (rel) => {
      log.push(`read ${rel}`);
      return rel in files ? { text: files[rel], mtime: 1 } : { why: "missing" };
    },
    raw: (rel) => `raw:${rel}`,
  };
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
      "this.f = { readPieces };",
    ].join("\n"),
    c,
  );
  const handed = [];
  const r = await c.f.readPieces(ps, (e) => handed.push(e));
  const at = (line) => log.indexOf(line);
  assert.ok(at("read video/clip.md") >= 0 && at("read video/short.md") >= 0);
  assert.ok(
    at("read video/clip.md") < at("list x") && at("read video/short.md") < at("list x"),
    `video's pieces are asked for before the other lists: ${log.join(", ")}`,
  );
  assert.ok(at("list video") < at("read video/clip.md"));
  assert.deepEqual(JSON.parse(JSON.stringify(r.entries.map((e) => e.path))), [
    "video/clip.md",
    "video/short.md",
    "x/garden.md",
    "loose.md",
  ]);
  assert.equal(handed.length, 4, "every piece, the loose one too, is handed over");
  assert.ok(
    r.entries.every((e) => handed.includes(e)),
    "the same entries, so what's drawn is what the list keeps",
  );
  assert.equal(
    handed.find((e) => e.path === "loose.md").standing.label,
    C.LOOSE.label,
    "a loose piece is marked before it's handed over",
  );
  assert.equal(r.more, false);
  // Without a callback it reads the same way.
  assert.deepEqual(
    JSON.parse(JSON.stringify((await c.f.readPieces(ps)).entries.map((e) => e.path))),
    ["video/clip.md", "video/short.md", "x/garden.md", "loose.md"],
  );
});

test("the shipped readPieces still caps filed pieces at 500 across folders and says the read is partial", async () => {
  const ps = {
    list: async (rel) =>
      rel === ""
        ? []
        : rel === "video"
          ? Array.from({ length: 300 }, (_, n) => ({ name: `v${n}.md` }))
          : rel === "x"
            ? Array.from({ length: 250 }, (_, n) => ({ name: `x${n}.md` }))
            : [],
    read: async () => ({ text: piece("x-post", "a"), mtime: 1 }),
    raw: (rel) => `raw:${rel}`,
  };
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
      "const sha = async () => 'h';",
      between("// Pieces: each Markdown file", "// One opted-in folder:"),
      "this.f = { readPieces };",
    ].join("\n"),
    c,
  );
  const r = await c.f.readPieces(ps);
  assert.equal(r.entries.length, 500);
  assert.equal(
    r.entries.filter((e) => e.path.startsWith("video/")).length,
    300,
    "every video is kept",
  );
  assert.equal(r.more, true);
});

function page({ current = null } = {}) {
  const el = {};
  const $ = (id) =>
    (el[id] ??= {
      id,
      innerHTML: "",
      textContent: "",
      value: "",
      insertAdjacentHTML(_, h) {
        this.innerHTML += h;
      },
    });
  const a = {
    key: "piece:video/clip.md",
    source: "piece",
    path: "video/clip.md",
    title: "Clip",
    mtime: 1,
  };
  const b = {
    key: "piece:x/garden.md",
    source: "piece",
    path: "x/garden.md",
    title: "Garden",
    mtime: 1,
  };
  const renders = [],
    gate = deferred(),
    handedTwo = deferred(),
    reads = [];
  const c = vm.createContext({
    URLSearchParams,
    location: { search: "" },
    Date,
    TZ: "UTC",
    Promise,
    setTimeout,
    clearTimeout,
    P,
    loadedOnce: false,
    firstReading: false,
    view: "list",
    current,
    pieces: [],
    folders: [],
    src: null,
    psrc: null,
    probes: null,
    readsAtOnce: 6,
    READS_AT_ONCE: 6, // the page's read queue and machine probes, which a whole read starts afresh
    sitting: { pendingDone: null },
    batchDone: async () => "",
    rqSaid() {},
    $,
    esc: (t) => String(t),
    say() {},
    side() {},
    footLine() {},
    waitingHtml: (t) => `<wait>${t}</wait>`,
    openSource: async (want) =>
      want === "writing" ? { canWrite: true, machine: null } : { none: true },
    readDoors: async () => {},
    readPiece: async (ps, path, first) => {
      reads.push({ path, first });
      return { ...(path === a.path ? a : b), fresh: true };
    },
    readPieces: async (ps, onPiece) => {
      onPiece?.(a);
      onPiece?.(b);
      handedTwo.resolve();
      await gate.promise;
      return { entries: [a, b], more: false };
    },
    render: (o = {}) => {
      renders.push({ listOnly: !!o.listOnly, n: c.pieces.length });
      $("wlist").innerHTML = "LIST";
    },
  });
  vm.runInContext(
    [between("async function load(", "// Pieces:"), "this.f = { load };"].join("\n"),
    c,
  );
  return { c, el, $, a, b, renders, gate, handedTwo, reads };
}

test("the first read draws the list while it reads, says the rest is coming, and never redraws a piece opened meanwhile", async () => {
  const p = page();
  const done = p.c.f.load();
  await p.handedTwo.promise;
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(
    p.renders,
    [{ listOnly: true, n: 2 }],
    "one list-only draw for both pieces (throttled), before the folder is done",
  );
  assert.match(p.el.wlist.innerHTML, /Still reading the folder: 2 read so far/);
  assert.match(
    p.el.detail.innerHTML,
    /Pick a piece/,
    "the writing area stops waiting once there's something to pick",
  );
  p.c.current = p.a.key; // the person opens the Short while the rest is read
  p.el.detail.innerHTML = "THE OPEN SHORT";
  p.gate.resolve();
  await done;
  assert.ok(
    p.renders.every((r) => r.listOnly),
    "the open piece (its player, anything typed) isn't redrawn",
  );
  assert.equal(p.el.detail.innerHTML, "THE OPEN SHORT");
  assert.equal(p.c.loadedOnce, true);
  assert.equal(p.c.firstReading, false);
  assert.deepEqual(JSON.parse(JSON.stringify(p.c.pieces.map((e) => e.path))), [
    "video/clip.md",
    "x/garden.md",
  ]);
});

test("a note added while the list fills re-reads only that piece, and the first read keeps the newer read", async () => {
  const p = page();
  const done = p.c.f.load();
  await p.handedTwo.promise;
  assert.equal(p.c.firstReading, true);
  await p.c.f.load({ listOnly: true, only: p.a.path });
  assert.deepEqual(
    p.reads,
    [{ path: p.a.path, first: true }],
    "just that piece, first in line, not a second whole read",
  );
  p.gate.resolve();
  await done;
  assert.equal(
    p.c.pieces.find((e) => e.path === p.a.path).fresh,
    true,
    "the note's re-read isn't replaced by the older first read",
  );
});

test("a later whole read (not the first) still keeps what's shown until everything is read", async () => {
  const p = page();
  p.c.loadedOnce = true;
  p.c.pieces = [p.a, p.b];
  const done = p.c.f.load();
  await p.handedTwo.promise.catch(() => {});
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(p.renders.length, 0, "no draw until the read is done");
  p.gate.resolve();
  await done;
  assert.deepEqual(p.renders, [{ listOnly: false, n: 2 }]);
});

function replies() {
  const el = {};
  const box = (id, html) => {
    const m = new RegExp(`<textarea id="${id}"[^>]*>([^<]*)</textarea>`).exec(html);
    return m ? { id, value: m[1], readOnly: false } : null;
  };
  const detail = {
    set innerHTML(h) {
      this.h = h;
      el.rqedit = box("rqedit", h);
      el.rqnote = box("rqnote", h);
    },
    get innerHTML() {
      return this.h;
    },
  };
  const $ = (id) =>
    id === "detail" ? detail : id in el ? el[id] : (el[id] = { innerHTML: "", className: "" });
  const r1 = {
    key: "piece:replies/a.md",
    kind: "reply",
    path: "replies/a.md",
    reply: "Saved reply A.",
    piece: { header: {} },
  };
  const r2 = {
    key: "piece:replies/b.md",
    kind: "reply",
    path: "replies/b.md",
    reply: "Saved reply B.",
    piece: { header: {} },
  };
  const c = vm.createContext({
    $,
    Date,
    Set,
    Map,
    P: { replyRate: () => ({ asWritten: null, decided: 0 }) },
    esc: (t) => String(t),
    side() {},
    digestHtml: () => "",
    wireCard() {},
    needsA: () => "",
    needsLink: () => "",
    batchOf: () => "",
    isLater: () => false,
    document: { querySelector: () => null, querySelectorAll: () => [], activeElement: null },
    sitting: {
      batch: null,
      last: null,
      noting: null,
      showLater: false,
      card: null,
      stay: null,
      drafts: new Map(),
      drawn: null,
      show: null,
    },
    pieces: [r1, r2],
    waitingReplies: () => c.pieces,
    replyOf: (r) => r.reply,
    sameWords: (a, b) => String(a ?? "").trim() === String(b ?? "").trim(),
    // The reply is an edit box on every card; a note box while noting; the notice when the saved reply changed under a typed edit.
    replyCard: (r, under) =>
      `<textarea id="rqedit">${r.reply}</textarea>` +
      (c.sitting.noting ? `<textarea id="rqnote"></textarea>` : "") +
      (under != null ? `<under>${under}</under>` : ""),
  });
  vm.runInContext(
    [
      between(
        "function keepReplyDraft() {",
        "// The words typed and not saved in the card, saved into",
      ),
      between("function repliesView(", "function replyCard("),
      "this.f = { repliesView };",
    ].join("\n"),
    c,
  );
  return { c, el, r1, r2, detail };
}

test("words typed in a reply's box or its note survive the redraw when the folder's first read finishes", () => {
  const { c, el } = replies();
  c.f.repliesView();
  assert.equal(el.rqedit.value, "Saved reply A.");
  el.rqedit.value = "My better reply, typed while the folder finished.";
  c.f.repliesView({ sticky: true }); // the read's end redraws Replies
  assert.equal(el.rqedit.value, "My better reply, typed while the folder finished.");
  c.sitting.noting = "rewrite";
  c.f.repliesView();
  el.rqnote.value = "Shorter, please.";
  c.f.repliesView({ sticky: true });
  assert.equal(el.rqnote.value, "Shorter, please.");
});

test("another card starts from its own words, and a card shown again keeps what was typed in it (never another card's)", () => {
  const { c, el, r1, r2 } = replies();
  c.f.repliesView();
  el.rqedit.value = "Typed for A.";
  c.pieces = [r2];
  c.f.repliesView();
  assert.equal(el.rqedit.value, "Saved reply B.", "B's box isn't filled with A's words");
  c.pieces = [r1, r2];
  c.f.repliesView();
  assert.equal(
    el.rqedit.value,
    "Typed for A.",
    "A again after B: what was typed in A is still there",
  );
});

test("a redraw after the writer changed the saved reply: nothing typed, the box shows the new words (never the old words to approve); a typed edit stays, with theirs shown", () => {
  const { c, el, r1, detail } = replies();
  c.f.repliesView();
  r1.reply = "Correction: it is FREE."; // the writer saved a correction; the card on screen still shows "Saved reply A."
  c.f.repliesView({ sticky: true });
  assert.equal(
    el.rqedit.value,
    "Correction: it is FREE.",
    "untouched words aren't kept over the correction",
  );
  assert.doesNotMatch(detail.innerHTML, /<under>/);
  el.rqedit.value = "My own words.";
  r1.reply = "Correction two.";
  c.f.repliesView({ sticky: true });
  assert.equal(el.rqedit.value, "My own words.", "a real edit stays");
  assert.match(
    detail.innerHTML,
    /<under>Correction two\.<\/under>/,
    "with the writer's new words shown next to it",
  );
});
