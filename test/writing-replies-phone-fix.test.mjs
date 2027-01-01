// Writing's replies: the words on every card are an edit box. Approve approves the words ON SCREEN (a phone has no ⌘Enter, and a phone's
// Approve once approved the original and dropped the edit). Save keeps them without deciding, so the person's words show against the
// agent's; Later sets one aside with a note; Rewrite asks the agent to do it now; possible blanks are advice, with one tap to
// send the reply back. The shipped functions, with their I/O as fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import * as Piece from "../apps/content/vendor/content/piece.js";

const html = fs.readFileSync(new URL("../apps/content/app/content.html", import.meta.url), "utf8");
const between = (from, to) => {
  const a = html.indexOf(from),
    b = html.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `page contains ${from}`);
  return html.slice(a, b);
};
const REPLY = (reply, { proposed = null, header = "" } = {}) =>
  `---\nwriting: reply\nid: r1\ntitle: A reply\nowner: writer@team\nplatform: youtube\nstatus: needs_approval\ntarget-url: https://www.youtube.com/watch?v=V&lc=C\n${header}---\n\n## Their message\nIs it free?\n\n${proposed !== null ? `## Proposed\n${proposed}\n\n` : ""}## Reply\n${reply}\n\n## Feedback\n`;
// The helpers above repliesView and approveCard, with decide and the edit box as fixtures.
const helpers = between("const BLANK_WORD =", "// sticky: a redraw nobody asked for");
function run(text, onScreen) {
  const calls = [],
    el = { rqedit: onScreen == null ? null : { value: onScreen } };
  const c = vm.createContext({
    P: Piece,
    $: (id) => el[id] ?? null,
    decide: (r, d, extra = {}) => calls.push([d, extra.reply ?? null, extra.base ? "base" : null]),
    rqSaid: (t, bad) => calls.push(["said", t, !!bad]),
  });
  vm.runInContext(
    `${helpers}\n${between("function approveCard(r) {", "const saveCard = ")}\nthis.approveCard = approveCard; this.holdOf = holdOf;`,
    c,
  );
  c.approveCard({
    key: "piece:replies/a.md",
    text,
    piece: Piece.parsePiece(text),
    owner: "writer@team",
  });
  return { calls: JSON.parse(JSON.stringify(calls)), c };
}

test("Approve approves the words on screen: unchanged as written; changed in one step as an edit; after a save, as an edit against the agent's words", () => {
  const plain = REPLY("Yes, ten agents.");
  assert.deepEqual(run(plain, "Yes, ten agents.").calls, [["approved", null, null]], "as written");
  assert.deepEqual(
    run(plain, "  Yes, ten agents.\n").calls,
    [["approved", null, null]],
    "whitespace only is as written",
  );
  assert.deepEqual(
    run(plain, "Yes: ten agents, free.").calls,
    [["edited", "Yes: ten agents, free.", null]],
    "a one-step edit",
  );
  const saved = REPLY("Yes: ten agents, free.", {
    proposed: "Yes, ten agents.",
    header: "saved-edit: true\n",
  });
  assert.deepEqual(
    run(saved, "Yes: ten agents, free.").calls,
    [["edited", "Yes: ten agents, free.", null]],
    "the saved words, against the agent's in Proposed",
  );
  assert.deepEqual(
    run(saved, "Yes: ten agents, and free.").calls,
    [["edited", "Yes: ten agents, and free.", "base"]],
    "changed again after a save: saved first in the same write",
  );
  const empty = run(plain, "   \n").calls;
  assert.equal(empty.length, 1);
  assert.equal(empty[0][0], "said");
  assert.match(empty[0][1], /empty, so it wasn't approved/);
});

test("possible blanks are advice: the person can approve; no target or empty words still stop approval", () => {
  const { c } = run(REPLY("ok"), "ok");
  const r = (reply) => ({ piece: Piece.parsePiece(REPLY(reply)), owner: "writer@team" });
  for (const blank of ["[X hours]", "[time]", "[about 30%]", "[TBD]", "[link]"]) {
    assert.equal(
      c.holdOf(r(`See ${blank} soon.`)),
      null,
      "a possible blank does not refuse the person's approval",
    );
    assert.equal(c.blankOf(`See ${blank} soon.`), blank, "detection stays available as advice");
  }
  for (const ok of [
    "See [the plans page](https://example.com/plans).",
    "As noted [1], it is.",
    'It was "teh" [sic] in the post.',
  ])
    assert.equal(c.blankOf(ok), null, ok);
  assert.match(
    c.holdOf({ piece: Piece.parsePiece(REPLY("Yes.").replace(/target-url:.*\n/, "")) }),
    /No link to what it answers/,
  );
  assert.match(c.holdOf(r("Yes."), "   "), /empty/);
  assert.deepEqual(run(REPLY("about [X hours]"), "about [X hours]").calls, [
    ["approved", null, null],
  ]);
  assert.deepEqual(run(REPLY("about 5 hours"), "about [X hours]").calls, [
    ["edited", "about [X hours]", null],
  ]);
  Object.assign(c, {
    esc: (v) => String(v ?? ""),
    fmt: () => "",
    sitting: { noting: null, last: null },
    replyDiffHtml: () => "",
  });
  vm.runInContext(
    between("function replyCard(r, under = null) {", "function replyDiffHtml(r, words) {"),
    c,
  );
  const card = c.replyCard(r("about [X hours]"));
  assert.match(card, /id="rqadvice"[^>]*>[^<]*\[X hours\]/, "the possible blank is visible advice");
  assert.match(card, /data-rq="y">Approve/, "Approve remains enabled");
});

test("the card: an edit box, the person's words against the agent's, Save, Later, Rewrite, and a held card's Send back; keys for each", () => {
  assert.match(html, /<textarea id="rqedit" aria-label="The reply"/);
  assert.match(
    html,
    /Your words against \$\{esc\(P\.agentName\(r\.owner \|\| "the writer"\)\)\}'s:/,
  );
  assert.match(html, /data-rq="save" disabled>Save<\/button>/);
  assert.match(html, /data-rq="l"[^>]*>Later<\/button>/);
  assert.match(html, /data-rq="r"[^>]*>Rewrite<\/button>/);
  assert.match(html, /data-rq="b">Send back to \$\{agent\}<\/button>/);
  assert.match(
    html,
    /if \(ev\.key === "Enter" && \(ev\.metaKey \|\| ev\.ctrlKey\)\) \{ ev\.preventDefault\(\); approveCard\(r\); \}/,
  );
  assert.match(
    html,
    /else if \(ev\.key === "s" && \(ev\.metaKey \|\| ev\.ctrlKey\)\) \{ ev\.preventDefault\(\); saveCard\(r\); \}/,
  );
  assert.match(html, /\["y", "e", "l", "s", "r", "u"\]\.includes\(ev\.key\)/);
});

test("Rewrite's line is an instruction the agent acts on without asking first, naming the file and quoting the note; the person sees it go at once", () => {
  const c = vm.createContext({});
  vm.runInContext(
    `${between("const rewriteLine =", "const decide = ")}\nthis.rewriteLine = rewriteLine;`,
    c,
  );
  const line = c.rewriteLine(
    { path: "replies/yt-1.md" },
    "Avery",
    "Shorter, and link the plans page.",
  );
  assert.match(line, /Rewrite the reply in replies\/yt-1\.md now/);
  assert.match(line, /status: needs_approval/);
  assert.match(line, /don't ask first: no need to confirm/);
  assert.match(line, /Avery's note: "Shorter, and link the plans page\."/);
  assert.doesNotMatch(line, /Proposed/, "nothing about the person's edits when none went with it");
  const withEdits = c.rewriteLine({ path: "replies/yt-1.md" }, "Avery", "Shorter.", true);
  assert.match(
    withEdits,
    /Its Reply section now has Avery's own edits \(your earlier words are in Proposed\): start from those, and when you save, delete the Proposed section and the saved-edit line\./,
  );
  assert.match(html, /if \(decision === "rewrite"\) rqSaid\(`Sending it back to \$\{agent\}…`\);/);
  assert.match(html, / Sent back to \$\{agent\}; it was told to rewrite it\./);
});

test("Later: out of the batch and the queue (later outlasts re-batching), listed with its note and Bring back; the batch closes without it", () => {
  assert.match(
    html,
    /const later = waiting\.filter\(isLater\), active = waiting\.filter\(\(r\) => !isLater\(r\)\);/,
  );
  assert.match(
    html,
    /h\(x\)\.status === "needs_approval" && !isLater\(x\) && h\(x\)\["deferred-in"\] !== batch/,
    "a later reply doesn't hold its batch open",
  );
  assert.match(html, /data-rqback="\$\{esc\(r\.key\)\}">Bring back<\/button>/);
  assert.match(
    html,
    /decide\(r, "later", \{ note: v \|\| null, \.\.\.keep \}\)/,
    "with any unsaved words going with it",
  );
  assert.match(
    html,
    /batch: batchOf\(r\) \|\| null/,
    "Later in a batch records deferred-in for that batch; unbatched, later only",
  );
});

test("on a phone the card's actions are pinned at the bottom and the sidebar's block is one line; keyboard hints hide on touch", () => {
  const phone = between(
    "@media (max-width: 700px), (max-height: 500px) and (pointer: coarse) {",
    "@media (hover: none), (pointer: coarse)",
  );
  assert.match(
    phone,
    /main\.replies \.rqbar \{ position:sticky; bottom:0;[^}]*env\(safe-area-inset-bottom\)/,
  );
  assert.match(
    phone,
    /main\.replies #side \.rqmore, main\.replies #side \.rqtitle \{ display:none; \}/,
  );
  assert.match(
    html,
    /@media \(hover: none\), \(pointer: coarse\) \{ \.keys \{ display:none; \} \}/,
  );
});

test("a reply's words saved from the piece view go the way Replies saves them: the agent's kept, an approved reply waits again", () => {
  assert.match(
    html,
    /if \(was && now && was\.text !== now\.text\) \{\n    try \{ text = P\.saveReply\(P\.setSection\(text, "reply", was\.text\), now\.text\); \}/,
  );
});

// The phone bar, the held notice, Send back's words, and the end of a batch.
test("on a phone the action bar wraps to a second row when Undo or Send back joins it, never wider than the screen", () => {
  const rule = html.match(/main\.replies \.rqbar \{ position:sticky;[^}]*\}/)[0];
  assert.match(rule, /flex-wrap:wrap/);
  assert.doesNotMatch(rule, /overflow-x:auto|flex-wrap:nowrap/, "no sideways-scrolling bar");
  assert.match(
    html,
    /main\.replies \.rqbar \.btn \{ flex:1 1 auto; \}/,
    "the buttons share each row",
  );
});

test("the held notice hides when clear; Send back distinguishes a required correction from possible-blank advice", () => {
  assert.match(
    html,
    /if \(h\) \{ h\.textContent = hold \? `Held: \$\{hold\}` : ""; h\.hidden = !hold; \}/,
  );
  const { c } = run(REPLY("ok"), "ok");
  const noteFor = (hold) =>
    html.match(/decide\(r, "rewrite", \{ note: `([^`]*)`, \.\.\./)[1].replace("${hold}", hold);
  const noTarget = { piece: Piece.parsePiece(REPLY("Yes.").replace(/target-url:.*\n/, "")) };
  for (const hold of [c.holdOf(noTarget)]) {
    const note = noteFor(hold);
    assert.equal(note.match(/can't be approved/g)?.length, 1, note);
    assert.match(note, /Please fix it\.$/);
  }
  const advice = vm.runInContext('adviceOf("Open in [X hours].")', c);
  const note = noteFor(advice);
  assert.match(note, /possible blank \[X hours\]/);
  assert.doesNotMatch(note, /can't be approved/);
  assert.match(note, /Please fix it\.$/);
});

test("a finished batch: its owner is told from the decided reply's own batch, and it stays on screen with the next batch one tap away", () => {
  const decide = html.match(/async function decideNow\(r, decision, extra\) \{[^]*?\n\}/)[0];
  const at = (s) => decide.indexOf(s);
  assert.ok(
    at("const batch = batchOf(r); sitting.stay = batch;") >= 0,
    "read from the reply itself",
  );
  assert.ok(
    at("const batch = batchOf(r); sitting.stay = batch;") <
      at(
        'await rereadReply(r, { text, mtime: w.mtime }); setView("replies");\n  const done = decision === "back" ? "" : await batchDone(batch, me);',
      ),
    "before the redraw moves the sitting on",
  );
  assert.doesNotMatch(decide, /const batch = sitting\.batch/);
  const view = html.match(/function repliesView\(\{ sticky = false \} = \{\}\) \{[^]*?\n\}/)[0];
  assert.match(
    view,
    /if \(sitting\.batch === null \|\| \(!batches\.includes\(sitting\.batch\) && sitting\.batch !== sitting\.stay\)\) sitting\.batch = batches\[0\] \?\? "";/,
  );
  assert.match(view, /data-rqnext>Next: \$\{esc\(nameOf\(next\)\)\} \(\$\{nextN\} to review\)/);
  assert.match(
    view,
    /nb\.onclick = \(\) => \{ sitting\.batch = next; sitting\.stay = null; repliesView\(\); \}/,
  );
});

test("after a save, a decision or an undo in Replies, only that reply is read again, never the whole folder (each card waited for it)", () => {
  for (const name of [
    "async function saveNow(r) {",
    "async function decideNow(r, decision, extra) {",
    "async function undoNow() {",
  ]) {
    const body = html.slice(html.indexOf(name), html.indexOf("\n}\n", html.indexOf(name)));
    assert.doesNotMatch(body, /await load\(/, `${name} reads the folder itself`);
    assert.match(body, /await rereadReply\(r[^)]*\); setView\("replies"\);/, name);
  }
  assert.match(
    html,
    /async function rereadReply\(r, wrote = null\) \{\n  await load\(\{ listOnly: true, only: r\.path \}\);/,
  );
});
