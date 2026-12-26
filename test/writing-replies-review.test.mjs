// The whole review of the replies round (12-26): what a person approves, and who's told, must be exactly what happened. The shipped
// functions, with their I/O as fixtures. (Its browser probes ran against the page too.)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as P from "../apps/content/vendor/content/piece.js";

const html = fs.readFileSync(new URL("../apps/content/app/content.html", import.meta.url), "utf8");
const between = (from, to) => {
  const a = html.indexOf(from),
    b = html.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `page contains ${from}`);
  return html.slice(a, b);
};
const REPLY = (reply, header = "") =>
  `---\nwriting: reply\nid: r1\ntitle: A reply\nowner: writer@team\nplatform: youtube\nstatus: needs_approval\ntarget-url: https://www.youtube.com/watch?v=V&lc=C\n${header}---\n\n## Their message\nIs it free?\n\n## Reply\n${reply}\n\n## Feedback\n`;

test("blanks: placeholders in brackets, braces or angle brackets are held; indexes, task boxes, footnotes, links and tags aren't", () => {
  const blankOf = new Function(
    `${between("const BLANK_WORD =", "const holdOf =")}; return blankOf;`,
  )();
  for (const b of [
    "[X hours]",
    "[XX hours]",
    "[time]",
    "[about 30%]",
    "[your name]",
    "[Your Name]",
    "[link here]",
    "[company]",
    "[price]",
    "[$X]",
    "[add link]",
    "[TBD]",
    "{name}",
    "<your link>",
  ])
    assert.ok(blankOf(`Thanks, see ${b} for it.`), b);
  for (const ok of [
    "arr[n] works",
    "[x] done",
    "- [ ] to do",
    "As noted [1], it is.",
    'It was "teh" [sic].',
    "See [the plans page](https://example.com).",
    "Go to <https://example.com>.",
    "Mail <hi@example.com>.",
    "<br> tags",
  ])
    assert.equal(blankOf(ok), null, ok);
});

test("one write at a time: a second decision while one is written waits for it, and says so", async () => {
  const said = [];
  const sitting = { writing: false };
  const oneWrite = new Function(
    "sitting",
    "rqSaid",
    "document",
    "view",
    `${between("async function oneWrite(fn) {", "// A reply read again after a write.")}; return oneWrite;`,
  )(sitting, (t) => said.push(t), { querySelectorAll: () => [] }, "replies");
  let release,
    runs = 0;
  const first = oneWrite(() => {
    runs++;
    return new Promise((ok) => {
      release = ok;
    });
  });
  await oneWrite(() => {
    runs++;
  });
  assert.equal(runs, 1, "the second didn't run");
  assert.deepEqual(said, ["Still saving the last one…"]);
  release();
  await first;
  await oneWrite(() => {
    runs++;
  });
  assert.equal(runs, 2, "after the first lands, the next one runs");
  assert.match(
    html,
    /const decide = \(r, decision, extra = \{\}\) => oneWrite\(\(\) => decideNow\(r, decision, extra\)\);/,
  );
  assert.match(html, /const saveCard = \(r\) => oneWrite\(\(\) => saveNow\(r\)\);/);
  assert.match(html, /const undoLast = \(\) => oneWrite\(\(\) => undoNow\(\)\);/);
});

// batchDone, with the replies in the list and the chat as fixtures.
function done({ replies, firstReading = false, doneSent = [], tell = " writer was told." }) {
  const told = [],
    sitting = { pendingDone: null, doneSent: new Set(doneSent) };
  const pieces = replies.map(([path, header]) => ({
    path,
    kind: "reply",
    owner: "writer@team",
    piece: { header: { batch: "b1", ...header } },
  }));
  const f = new Function(
    "pieces",
    "sitting",
    "firstReading",
    "tellOwner",
    "batchOf",
    "isLater",
    "ownerOk",
    "P",
    `${between("async function batchDone(batch, me) {", "const undoLast = ")}; return batchDone;`,
  )(
    pieces,
    sitting,
    firstReading,
    async (r, text) => {
      told.push(text);
      return tell;
    },
    (r) => r.piece.header.batch ?? "",
    (r) => !!r.piece.header.later,
    (r) => /@/.test(r.owner ?? ""),
    P,
  );
  return { run: () => f("b1", "Avery"), told, sitting };
}

test("the batch's owner is told only when none of its replies waits or is out for a rewrite; Later ones don't hold it", async () => {
  const out = done({
    replies: [
      ["a", { status: "approved" }],
      ["b", { status: "draft", decision: "rewrite" }],
    ],
  });
  assert.equal(await out.run(), "");
  assert.equal(out.told.length, 0, "a reply out for a rewrite keeps the batch open");
  const later = done({
    replies: [
      ["a", { status: "approved" }],
      ["b", { status: "needs_approval", later: "2026-12-26T10:00Z", "deferred-in": "b1" }],
    ],
  });
  assert.match(await later.run(), /That was the last one in this batch\. writer was told\./);
  assert.match(
    later.told[0],
    /Avery has decided every reply in b1 \(or set it aside for later\)\. Ready for its card in Needs you\./,
  );
  const waiting = done({
    replies: [
      ["a", { status: "approved" }],
      ["b", { status: "needs_approval" }],
    ],
  });
  assert.equal(await waiting.run(), "");
});

test("not while the first read is filling the list (it's checked when the read ends); once per finished batch, not again after an undo and a decision again", async () => {
  const filling = done({ replies: [["a", { status: "approved" }]], firstReading: true });
  assert.equal(await filling.run(), "");
  assert.equal(filling.told.length, 0);
  assert.deepEqual(filling.sitting.pendingDone, { batch: "b1", me: "Avery" });
  assert.match(
    html,
    /if \(firstRead && sitting\.pendingDone\) \{ const \{ batch, me \} = sitting\.pendingDone; sitting\.pendingDone = null; batchDone\(batch, me\)/,
  );
  const again = done({ replies: [["a", { status: "approved" }]], doneSent: ["b1"] });
  assert.match(
    await again.run(),
    /That was the last one in this batch; writer was already told it's ready\./,
  );
  assert.equal(again.told.length, 0, "not told twice");
});

test("a batch-done send that didn't land is tried again at the next decision, never reported as told; one that may have arrived isn't resent", async () => {
  const notes =
    " writer wasn't told: this Studio can't pass notes to its agents yet; tell it the batch is ready for its card.";
  const failed = done({ replies: [["a", { status: "approved" }]], tell: notes });
  assert.equal(await failed.run(), ` That was the last one in this batch.${notes}`);
  assert.equal(failed.sitting.doneSent.has("b1"), false, "not marked as told");
  assert.doesNotMatch(await failed.run(), /already told/);
  assert.equal(failed.told.length, 2, "the next decision tries again");
  const unknown = done({
    replies: [["a", { status: "approved" }]],
    tell: " writer may not have been told: the Studio couldn't confirm it arrived, and didn't send it again; tell it the batch is ready for its card.",
  });
  await unknown.run();
  assert.equal(
    unknown.sitting.doneSent.has("b1"),
    true,
    "a send that may have arrived stays marked",
  );
  await unknown.run();
  assert.equal(unknown.told.length, 1, "not resent");
});

test("Rewrite or Send back with no agent to tell says so and writes nothing; unsaved words go with Later, Rewrite and Send back", () => {
  const calls = [],
    said = [];
  const ownerOkSrc = between("const ownerOk =", "// The words in the card's box");
  const withOwner = new Function(`${ownerOkSrc}; return ownerOk;`)();
  assert.equal(withOwner({ owner: "writer@team" }), true);
  assert.equal(withOwner({ owner: "writer" }), false);
  assert.equal(withOwner({}), false);
  // rqKey reads ownerOk from the page's scope; a fixture page with the real one:
  const page = new Function(
    "sitting",
    "rqSaid",
    "decide",
    "holdOf",
    "carried",
    "replyOf",
    "$",
    `${ownerOkSrc}\n${between("function rqKey(k, r) {", "const rqSaid = ")}; return rqKey;`,
  )(
    { writing: false },
    (t) => said.push(t),
    (...a) => calls.push(a),
    () => "No link.",
    () => null,
    () => "",
    () => null,
  );
  page("r", { key: "k", owner: "writer" });
  page("b", { key: "k", owner: "writer" });
  assert.equal(calls.length, 0, "nothing written");
  assert.match(
    said[0],
    /There's no agent to send it back to: "writer" isn't an agent's address, so nothing was sent\./,
  );
  // carried: the box's unsaved words saved into the reply for the decision that moves it on.
  const box = { value: "My words.", readOnly: false };
  const carried = new Function(
    "$",
    "sitting",
    "sameWords",
    "replyOf",
    "P",
    `${between("function carried(r) {", "// One write at a time:")}; return carried;`,
  )(
    () => box,
    { card: { key: "k" } },
    (a, b) => a.trim() === b.trim(),
    (r) => P.section(r.piece, "reply").text,
    P,
  );
  const r = { key: "k", text: REPLY("Agent words."), piece: P.parsePiece(REPLY("Agent words.")) };
  const base = carried(r);
  assert.equal(P.section(P.parsePiece(base), "reply").text, "My words.");
  assert.equal(P.section(P.parsePiece(base), "proposed").text, "Agent words.");
  box.value = "Agent words.";
  assert.equal(carried(r), null, "nothing unsaved: nothing carried");
  assert.match(
    html,
    /if \(sitting\.noting === "rewrite"\) \{ if \(v\) decide\(r, "rewrite", \{ note: v, \.\.\.keep \}\); \} else if \(sitting\.noting === "later"\) decide\(r, "later", \{ note: v \|\| null, \.\.\.keep \}\);/,
  );
});

test("a failed write leaves the card and its words as they were; Esc drops unsaved words only on a second press", () => {
  const saveNow = html.slice(
    html.indexOf("async function saveNow(r) {"),
    html.indexOf("\n}\n", html.indexOf("async function saveNow(r) {")),
  );
  assert.match(
    saveNow,
    /\} else rqSaid\(`\$\{notSaved\(w\)\} Your words are still in the box\.`, true\);/,
  );
  const decideNow = html.slice(
    html.indexOf("async function decideNow("),
    html.indexOf("\n}\n", html.indexOf("async function decideNow(")),
  );
  assert.match(
    decideNow,
    /if \(w\.status === 409\) \{ sitting\.noting = null; await rereadReply\(r\); setView\("replies"\); \}/,
    "only a refusal as changed reads it again",
  );
  assert.match(
    html,
    /if \(sameWords\(ed\.value, replyOf\(r\)\) \|\| Date\.now\(\) - sitting\.escAt < 4000\)/,
  );
  assert.match(html, /rqSaid\("Esc again to drop your changes\. They're kept until you do\."\)/);
});

test("an undo brings its reply back as the card, keeps the person's saved words after a rewrite, and tells whoever acted on the decision", () => {
  const undoNow = html.slice(
    html.indexOf("async function undoNow() {"),
    html.indexOf("\n}\n", html.indexOf("async function undoNow() {")),
  );
  assert.match(undoNow, /sitting\.last = null; sitting\.show = r\.key;/);
  assert.match(undoNow, /took back the rewrite of \$\{r\.path\}: leave that file as it is/);
  assert.doesNotMatch(
    undoNow,
    /took back a decision in/,
    "a batch's owner isn't told again on an undo",
  );
  assert.match(
    html,
    /\(sitting\.last \? `<div class="acts rqbar"><button type="button" class="btn" data-rq="u">Undo the last<\/button><\/div>` : ""\)/,
    "Undo after a batch's last card too",
  );
});

test("the first walk of round 3: a failure's reason said once; the rewrite line names the person's saved words; Undo warns a rewrite may still land", () => {
  const notSaved = new Function(
    `${between("const notSaved = ", "const saveCard = ")}; return notSaved;`,
  )();
  assert.equal(
    notSaved({ why: "machine didn't answer" }),
    "It couldn't be saved (machine didn't answer).",
  );
  assert.equal(
    notSaved({ error: "The file couldn't be saved: the disk is full." }),
    "The file couldn't be saved: the disk is full.",
    "not 'couldn't be saved' twice",
  );
  assert.equal(notSaved({ status: 500 }), "It couldn't be saved (answered 500).");
  assert.match(
    html,
    /rewriteLine\(r, me, extra\.note, !!extra\.carried \|\| savedEdit\(r\)\)/,
    "the Proposed rule whenever the reply carries the person's saved words",
  );
  const undoNow = html.slice(
    html.indexOf("async function undoNow() {"),
    html.indexOf("\n}\n", html.indexOf("async function undoNow() {")),
  );
  assert.match(
    undoNow,
    /was already rewriting it, its new words may still come in; the card shows them when they do\./,
  );
  assert.match(
    undoNow,
    /If you already saved a rewrite of it, that's fine: \$\{me\} will see your new words before approving\./,
  );
});

test("a reply decided again after its batch was reported ready: the owner is told once about that reply, with its new decision id", () => {
  const decideNow = html.slice(
    html.indexOf("async function decideNow("),
    html.indexOf("\n}\n", html.indexOf("async function decideNow(")),
  );
  assert.match(decideNow, /const reported = !!batch && sitting\.doneSent\.has\(batch\);/);
  assert.ok(
    decideNow.indexOf("const reported =") < decideNow.indexOf("await batchDone(batch, me)"),
    "read before this decision is counted",
  );
  assert.match(
    decideNow,
    /changed the decision on \$\{r\.path\} in \$\{batch\} after the batch was reported ready: it's now \$\{decision\}/,
  );
  assert.match(decideNow, /\(decision \$\{id\}\)/);
});
