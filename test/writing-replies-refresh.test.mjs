// With Replies open, replies that arrive or change join without a reload (each decision reads only its own reply, so a batch filed
// meanwhile, or a reply the writer rewrote after Rewrite, used to wait for the next whole read). The shipped refreshReplies, with the
// folder, the read and the redraw as fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const html = fs.readFileSync(new URL("../apps/content/app/content.html", import.meta.url), "utf8");
const between = (from, to) => {
  const a = html.indexOf(from),
    b = html.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `page contains ${from}`);
  return html.slice(a, b);
};
const block = between("const REPLIES_EVERY = 60000", 'window.addEventListener("focus"');

const reply = (path, status, mtime = 1, text = `text of ${path}`) => ({
  key: `piece:${path}`,
  path,
  kind: "reply",
  mtime,
  text,
  piece: { header: { status } },
});
function page({ listing, pieces, hidden = false, view = "replies", card = null, fresh = null }) {
  const reads = [],
    draws = [],
    said = [];
  const st = { view, pieces, hidden };
  const sitting = { card };
  const psrc = { list: async (rel) => (assert.equal(rel, "replies"), listing) };
  const make = new Function(
    "psrc",
    "st",
    "readPiece",
    "repliesView",
    "say",
    "join",
    "TZ",
    "sitting",
    `let pieces = st.pieces; const document = { get hidden() { return st.hidden; } }; let view = st.view; const loadedOnce = true, firstReading = false;
     ${block}; return { refreshReplies, pieces: () => pieces, setView: (v) => { view = v; }, ago: (ms) => { repliesCheckedAt = Date.now() - ms; } };`,
  );
  const p = make(
    psrc,
    st,
    async (ps, path) => {
      reads.push(path);
      return fresh ? fresh(path) : reply(path, "needs_approval", 9);
    },
    () => draws.push(1),
    (t) => said.push(t),
    (a, b) => (a ? `${a}/${b}` : b),
    "UTC",
    sitting,
  );
  return { ...p, reads, draws, said, st };
}

test("a reply filed meanwhile is read and joins; a waiting reply that hasn't changed isn't read again", async () => {
  const p = page({
    listing: [
      { name: "a.md" },
      { name: "new.md" },
      { name: ".hidden.md" },
      { name: "sub", dir: true },
    ],
    pieces: [reply("replies/a.md", "needs_approval")],
  });
  await p.refreshReplies();
  assert.deepEqual(p.reads, ["replies/new.md"]);
  assert.deepEqual(
    p.pieces().map((x) => x.path),
    ["replies/a.md", "replies/new.md"],
  );
  assert.equal(p.draws.length, 1, "Replies redraws with it");
  assert.match(p.said[0], /^Read /);
});

test("a reply sent back for a rewrite is read again until the writer saves it waiting; with a listed change time, only one that moved", async () => {
  const p = page({
    listing: [{ name: "a.md" }, { name: "b.md" }],
    pieces: [reply("replies/a.md", "needs_approval"), reply("replies/b.md", "rewrite")],
  });
  await p.refreshReplies();
  assert.deepEqual(p.reads, ["replies/b.md"]);
  assert.equal(
    p.pieces().find((x) => x.path === "replies/b.md").piece.header.status,
    "needs_approval",
    "back in the queue",
  );
  const t = page({
    listing: [
      { name: "a.md", mtime: 1 },
      { name: "b.md", mtime: 5 },
    ],
    pieces: [
      reply("replies/a.md", "needs_approval", 1),
      reply("replies/b.md", "needs_approval", 2),
    ],
  });
  await t.refreshReplies();
  assert.deepEqual(t.reads, ["replies/b.md"], "the listing's change time decides when it's given");
});

test("nothing new: no reads and no redraw; out of view, a hidden tab, or entering Replies again within 15 s: not even the listing", async () => {
  const p = page({
    listing: [{ name: "a.md" }],
    pieces: [reply("replies/a.md", "needs_approval")],
  });
  await p.refreshReplies();
  assert.equal(p.reads.length + p.draws.length, 0);
  const q = page({ listing: [{ name: "new.md" }], pieces: [] });
  q.st.hidden = true;
  await q.refreshReplies();
  assert.equal(q.reads.length, 0, "a hidden tab asks nothing");
  q.st.hidden = false;
  q.setView("list");
  await q.refreshReplies();
  assert.equal(q.reads.length, 0, "only while Replies is open");
  q.setView("replies");
  q.ago(5000);
  await q.refreshReplies({ soon: true });
  assert.equal(q.reads.length, 0, "entering Replies again within 15 s");
  q.ago(20000);
  await q.refreshReplies({ soon: true });
  assert.deepEqual(q.reads, ["replies/new.md"]);
});

test("it's asked when the tab comes back, every minute in view, and on entering Replies", () => {
  assert.match(html, /window\.addEventListener\("focus", \(\) => refreshReplies\(\)\);/);
  assert.match(
    html,
    /document\.addEventListener\("visibilitychange", \(\) => \{ if \(!document\.hidden\) refreshReplies\(\); \}\);/,
  );
  assert.match(html, /setInterval\(\(\) => refreshReplies\(\), REPLIES_EVERY\);/);
  assert.match(
    html,
    /function setView\(v\) \{[^\n]*if \(v === "replies"\) refreshReplies\(\{ soon: true \}\); \}/,
  );
});

test("a listing without change times (a Core Studio's): the card on screen is read every time, so a writer's correction shows by itself; unchanged, nothing redraws", async () => {
  const a = reply("replies/a.md", "needs_approval", 1, "It costs $5 a month.");
  const corrected = page({
    listing: [{ name: "a.md" }, { name: "c.md" }],
    pieces: [a, reply("replies/c.md", "needs_approval")],
    card: a,
    fresh: (path) => reply(path, "needs_approval", 2, "Correction: it is FREE."),
  });
  await corrected.refreshReplies();
  assert.deepEqual(
    corrected.reads,
    ["replies/a.md"],
    "only the card on screen (c waits unchanged and isn't on screen)",
  );
  assert.equal(corrected.pieces()[0].text, "Correction: it is FREE.");
  assert.equal(corrected.draws.length, 1);
  const same = page({ listing: [{ name: "a.md" }], pieces: [a], card: a, fresh: () => ({ ...a }) });
  await same.refreshReplies();
  assert.deepEqual(same.reads, ["replies/a.md"]);
  assert.equal(
    same.draws.length,
    0,
    "read, unchanged: no redraw, so the box and its focus are untouched",
  );
});
