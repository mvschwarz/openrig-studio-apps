// Writing's pieces: one Markdown file per piece, a header and addressable "## " sections (the context library's rules), edits that keep
// every other byte, a Feedback log, and an approval identity that covers the publishable writing and where it goes, not the whole file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as P from "../apps/content/vendor/content/piece.js";

const sha = async (t) => createHash("sha256").update(String(t), "utf8").digest("hex");
const PIECE = `---
writing: x-post
id: install-review
title: An installation review
owner: writer@team
by: writer@team
platform: x
account: "@example"   # where it goes
status: needs_approval
suggested: 2026-12-16T18:00:00Z
media: [cover.png]
set-aside: false
---
<!-- Writing reads the ## sections below.
## Not a section (inside a comment)
-->

## Summary
A short review post.

## Post
They installed it in ten minutes.

## Self-reply 1
Here is how.

\`\`\`
## Not a section (inside code)
\`\`\`

## Self-reply 2
And why it matters.

## Context
### Research
Notes.

## Feedback
`;

test("the slug rule is the context library's: lowercase, marks dropped, runs of other characters one hyphen", () => {
  assert.equal(P.slugify("Self-reply 1"), "self-reply-1");
  assert.equal(P.slugify("To / Where"), "to-where");
  assert.equal(P.slugify("  **Their** message!  "), "their-message");
  assert.equal(P.slugify("`Code` _thing_"), "code-thing");
});

test("a piece: its header values and its ## sections in order; headings in a comment or code aren't sections; H3s stay inside", () => {
  const p = P.parsePiece(PIECE);
  assert.equal(p.kind, "x-post");
  assert.deepEqual(
    [p.header.title, p.header.account, p.header.media, p.header["set-aside"], p.header.suggested],
    ["An installation review", "@example", ["cover.png"], false, "2026-12-16T18:00:00Z"],
  );
  assert.deepEqual(
    p.sections.map((s) => s.slug),
    ["summary", "post", "self-reply-1", "self-reply-2", "context", "feedback"],
  );
  assert.equal(
    P.section(p, "self-reply-1").text,
    "Here is how.\n\n```\n## Not a section (inside code)\n```",
  );
  assert.equal(P.section(p, "context").text, "### Research\nNotes.");
  assert.deepEqual(p.problems, []);
  assert.deepEqual(P.parsePiece("---\nwriting: poem\n---\n## Text\nx").problems, [
    'Writing doesn\'t know the kind "poem"',
  ]);
  assert.ok(
    P.parsePiece("---\nwriting: blog\n## Title").problems.includes("the header has no closing ---"),
  );
  assert.ok(
    P.parsePiece("---\nwriting: blog\n---\n## Body\na\n## Body\nb").problems.includes(
      "two sections are named Body",
    ),
  );
});

test("editing one section keeps every other byte; a missing section is an error, never a guess", () => {
  const out = P.setSection(PIECE, "post", "They installed it in eight minutes.");
  assert.equal(P.section(P.parsePiece(out), "post").text, "They installed it in eight minutes.");
  assert.equal(out.replace("eight", "ten"), PIECE, "only the post changed");
  const crlf = PIECE.replace(/\n/g, "\r\n");
  const outCrlf = P.setSection(crlf, "post", "Line one\nLine two");
  assert.ok(!/[^\r]\n/.test(outCrlf), "a CRLF file stays CRLF");
  assert.throws(() => P.setSection(PIECE, "nope", "x"), /no section named nope/);
});

test("feedback is appended to the Feedback log, one line each, with who, when and the section; made when there's none", () => {
  let t = P.addFeedback(PIECE, {
    at: "2026-12-15 14:02",
    who: "Avery",
    on: "Post",
    note: "too formal\nplease",
  });
  t = P.addFeedback(t, { at: "2026-12-15 14:05", who: "Avery", note: "shorter" });
  assert.equal(
    P.section(P.parsePiece(t), "feedback").text,
    "- 2026-12-15 14:02 Avery (on Post): too formal please\n- 2026-12-15 14:05 Avery: shorter",
  );
  const none = P.addFeedback("---\nwriting: other\n---\n## Text\nhi\n", {
    at: "now",
    who: "Avery",
    note: "ok",
  });
  assert.equal(P.section(P.parsePiece(none), "feedback").text, "- now Avery: ok");
  const last = P.addFeedback("---\nwriting: other\n---\n## Text\nhi\n\n## Feedback\n", {
    at: "now",
    who: "Avery",
    note: "ok",
  });
  assert.ok(last.endsWith("- now Avery: ok\n"), "a file that ended with a line break still does");
  assert.equal(P.setSection("## Text\nold\n", "text", "new"), "## Text\nnew\n");
});

test("approval covers the publishable writing, where it goes and the media; not feedback, context, summary, status or time", async () => {
  const media = [{ path: "cover.png", sha256: "aa" }];
  const id = async (t, m = media) => P.approvalInput(P.parsePiece(t), m, sha);
  const base = await id(PIECE);
  assert.equal(base.split("\n")[0], "kind\u0000x-post");
  assert.deepEqual(
    base
      .split("\n")
      .filter((l) => l.startsWith("section"))
      .map((l) => l.split("\u0000")[1]),
    ["post", "self-reply-1", "self-reply-2"],
  );
  for (const [why, t] of [
    ["feedback", P.addFeedback(PIECE, { at: "x", who: "Avery", note: "hm" })],
    ["context", P.setSection(PIECE, "context", "More research.")],
    ["summary", P.setSection(PIECE, "summary", "Other words.")],
    ["status", PIECE.replace("status: needs_approval", "status: approved")],
    ["suggested time", PIECE.replace("2026-12-16T18", "2026-12-17T18")],
    ["who saved", PIECE.replace("by: writer@team", "by: other@team")],
  ])
    assert.equal(await id(t), base, `${why} keeps approval`);
  for (const [why, t, m] of [
    ["the post", P.setSection(PIECE, "post", "Different."), media],
    ["a self-reply", P.setSection(PIECE, "self-reply-2", "x"), media],
    ["the account", PIECE.replace('"@example"', '"@other"'), media],
    ["the media", PIECE, [{ path: "cover.png", sha256: "bb" }]],
    ["no media", PIECE, []],
  ])
    assert.notEqual(await id(t, m), base, `${why} invalidates approval`);
  assert.equal(
    await P.approvalInput(P.parsePiece("## Post\nx"), [], sha),
    null,
    "no kind, no approval identity",
  );
  assert.equal(
    await id(PIECE.replace(/\n/g, "\r\n")),
    base,
    "the same words with \\r\\n line breaks have the same revision",
  );
});

test("a piece as the list reads it: kind, title, standing fields, owner and its Needs-you card; posted is approved and posted; set-aside and rejected are off the plan", () => {
  const e = P.pieceEntry({ path: "x/install-review.md", text: PIECE, mtime: 5 });
  assert.deepEqual(
    [
      e.key,
      e.kind,
      e.id,
      e.title,
      e.state,
      e.active,
      e.owner,
      e.platform,
      e.destination,
      e.proposed_at,
      e.media,
      e.bad,
    ],
    [
      "piece:x/install-review.md",
      "x-post",
      "install-review",
      "An installation review",
      "needs_approval",
      true,
      "writer@team",
      "x",
      "@example",
      "2026-12-16T18:00:00.000Z",
      ["cover.png"],
      null,
    ],
  );
  const posted = P.pieceEntry({
    path: "x/a.md",
    text: PIECE.replace(
      "status: needs_approval",
      "status: posted\nposted: 2026-12-17T18:00:00Z\npermalink: https://x.com/a/1\napproval-revision: " +
        "a".repeat(64),
    ),
  });
  assert.deepEqual(
    [posted.state, posted.posted_at, posted.permalink, posted.approval],
    [
      "approved",
      "2026-12-17T18:00:00.000Z",
      "https://x.com/a/1",
      { revision: "a".repeat(64), snapshot: null },
    ],
  );
  assert.equal(
    P.pieceEntry({ path: "x/b.md", text: PIECE.replace("set-aside: false", "set-aside: true") })
      .active,
    false,
  );
  assert.ok(
    P.pieceEntry({ path: "x/c.md", text: "## Post\nno header" }).bad,
    "no kind: can't be shown as a piece",
  );
  assert.deepEqual(
    P.pieceEntry({
      path: "x/d.md",
      text: PIECE.replace(
        "media: [cover.png]",
        "media: [../../etc/passwd, /abs.png, assets/ok.png]",
      ),
    }).media,
    ["assets/ok.png"],
    "only paths inside the repo",
  );
  assert.equal(
    P.pieceEntry({ path: "x/e.md", text: PIECE.replace("owner: writer@team", "owner: not a seat") })
      .owner,
    null,
  );
});

test("roles and feedback: Summary, the writing in file order, Context, and the Feedback log with the owner's answers", () => {
  const r = P.rolesOf(P.parsePiece(PIECE));
  assert.deepEqual(
    [r.summary.slug, r.writing.map((s) => s.slug), r.context.slug, r.feedback.slug],
    ["summary", ["post", "self-reply-1", "self-reply-2"], "context", "feedback"],
  );
  assert.deepEqual(
    P.feedbackOf(
      "- 2026-12-15 14:02 Avery (on Post): too formal\n  - done: warmer\n- 2026-12-15 14:05 Avery: shorter\nstray",
    ),
    [
      { note: "2026-12-15 14:02 Avery (on Post): too formal", answers: ["done: warmer"] },
      { note: "2026-12-15 14:05 Avery: shorter", answers: [] },
    ],
  );
});

test("what people read: a platform's own name, an agent's short name, and Context as plain blocks (headings, lists, code, paragraphs)", () => {
  assert.equal(P.platformName("x"), "X");
  assert.equal(P.platformName("YouTube"), "YouTube");
  assert.equal(P.platformName("youtube"), "YouTube");
  assert.equal(P.platformName("mastodon"), "mastodon");
  assert.equal(P.platformName(""), null);
  assert.equal(P.shortName("writer@team"), "writer");
  assert.equal(P.shortName("writer"), "writer");
  const ctx =
    "### Sources\n- https://example.com/review\n* second\n1. third\n\n### Known / inferred / unknown\nKnown: the time.\nUnknown: the OS.\n\n```\n## not a heading\n<b>kept as text</b>\n```\nlast";
  assert.deepEqual(P.blocksOf(ctx), [
    { type: "h", level: 3, text: "Sources" },
    { type: "li", text: "https://example.com/review" },
    { type: "li", text: "second" },
    { type: "li", text: "third" },
    { type: "h", level: 3, text: "Known / inferred / unknown" },
    { type: "p", text: "Known: the time.\nUnknown: the OS." },
    { type: "code", text: "## not a heading\n<b>kept as text</b>" },
    { type: "p", text: "last" },
  ]);
  assert.deepEqual(P.blocksOf("a\r\nb\r\n\r\n- c"), [
    { type: "p", text: "a\nb" },
    { type: "li", text: "c" },
  ]);
  assert.deepEqual(P.blocksOf("```\nunclosed"), [{ type: "code", text: "unclosed" }]);
});

const REPLY = `---
writing: reply
id: yt-reply-1
title: A reply
owner: writer@team
platform: youtube
account: "@channel"
status: needs_approval
target-url: https://www.youtube.com/watch?v=VIDEO&lc=C1
---

## Summary
A viewer asks about the free plan.

## Their message
Is the free plan enough?

## Reply
Yes, it covers ten agents.

## Context
Pricing page.

## Feedback
`;

test("header fields set, added or removed on their own lines; every other byte kept; values read back as written", () => {
  const t = P.setHeader(REPLY, {
    status: "approved",
    decision: "approved",
    account: "@other",
    title: null,
  });
  const h = P.parsePiece(t).header;
  assert.equal(h.status, "approved");
  assert.equal(h.decision, "approved");
  assert.equal(h.account, "@other");
  assert.equal(h.title, undefined);
  assert.match(t, /\naccount: "@other"\n/, "a value with @ is quoted, so it reads back");
  assert.equal(
    t.split("\n---\n")[1],
    REPLY.split("\n---\n")[1],
    "the body is byte for byte the same",
  );
  const crlf = REPLY.replace(/\n/g, "\r\n"),
    t2 = P.setHeader(crlf, { decision: "approved" });
  assert.ok(!/[^\r]\n/.test(t2), "a \\r\\n file stays \\r\\n");
  assert.throws(() => P.setHeader("## Reply\nx\n", { status: "approved" }), /no header/);
  assert.throws(() => P.setHeader(REPLY, { "bad key": 1 }), /not a header key/);
});

test("a reply decided in the queue: each decision has its own id; approve keeps the revision; an edit keeps this round's proposal; rewrite and undo clear the decision", async () => {
  const rev = async (t) => sha(await P.approvalInput(P.parsePiece(t), [], sha));
  const at = "2026-12-15T22:50Z",
    h = (t) => P.parsePiece(t).header;
  const r0 = await rev(REPLY);
  const ok = P.decideReply(REPLY, { decision: "approved", id: "d-aaaaaa", at, revision: r0 });
  assert.equal(await rev(ok), r0, "approving changes the header and the log, not what's approved");
  assert.deepEqual(
    [h(ok).status, h(ok).decision, h(ok)["decision-id"], h(ok)["decision-revision"]],
    ["approved", "approved", "d-aaaaaa", r0],
  );
  assert.equal(P.section(P.parsePiece(ok), "proposed"), null, "as written: no Proposed");
  assert.match(
    P.section(P.parsePiece(ok), "decisions").text,
    /^- 2026-12-15T22:50Z d-aaaaaa approved$/m,
  );
  // An edit: this round's proposal kept just before Reply; a second edit in the same round replaces it with that round's text, never two.
  const r1 = await rev(REPLY.replace("Yes, it covers ten agents.", "Yes: ten agents, free."));
  const ed = P.decideReply(REPLY, {
    decision: "edited",
    id: "d-bbbbbb",
    at,
    reply: "Yes: ten agents, free.",
    revision: r1,
  });
  const pe = P.parsePiece(ed);
  assert.equal(P.section(pe, "proposed").text, "Yes, it covers ten agents.");
  assert.equal(P.section(pe, "reply").text, "Yes: ten agents, free.");
  assert.equal(await rev(ed), r1);
  assert.deepEqual(
    pe.sections.map((x) => x.slug),
    ["summary", "their-message", "proposed", "reply", "context", "feedback", "decisions"],
  );
  // Undo: the edit's proposal back in Reply, the decision gone (so its id can't be revived), still waiting.
  const un = P.decideReply(ed, { decision: "undone", id: "d-cccccc", at, undoes: "d-bbbbbb" });
  assert.equal(P.section(P.parsePiece(un), "reply").text, "Yes, it covers ten agents.");
  assert.equal(P.section(P.parsePiece(un), "proposed"), null);
  assert.deepEqual(
    [h(un).status, h(un).decision, h(un)["decision-id"], h(un)["decision-revision"]],
    ["needs_approval", undefined, undefined, undefined],
  );
  assert.equal(await rev(un), r0, "back to the proposal exactly");
  assert.throws(
    () =>
      P.decideReply(P.setHeader(ok, { send: "sending" }), {
        decision: "undone",
        id: "d-dddddd",
        at,
      }),
    /send has started/,
  );
  // Rewrite: back to the writer with a note; the decision cleared. Proposed stays (the agent drops it when it saves its rewrite).
  const rw = P.decideReply(ed, {
    decision: "rewrite",
    id: "d-eeeeee",
    at,
    who: "avery",
    note: "Shorter, and link the plans page.",
  });
  const pr = P.parsePiece(rw);
  assert.deepEqual(
    [
      pr.header.status,
      pr.header.decision,
      pr.header["decision-id"],
      pr.header["decision-revision"],
    ],
    ["draft", "rewrite", undefined, undefined],
  );
  assert.equal(P.section(pr, "proposed").text, P.section(P.parsePiece(ed), "proposed").text);
  assert.match(
    P.section(pr, "feedback").text,
    /- 2026-12-15T22:50Z avery \(on Reply\): Shorter, and link the plans page\./,
  );
  // Deferred: not a decision; it names the batch and stays waiting.
  const df = P.decideReply(REPLY, {
    decision: "deferred",
    id: "d-ffffff",
    at,
    batch: "replies-x-acct-20261215T223700Z",
  });
  assert.deepEqual(
    [h(df).status, h(df)["deferred-in"], h(df)["decision-id"]],
    ["needs_approval", "replies-x-acct-20261215T223700Z", undefined],
  );
  for (const [why, args, re] of [
    ["no revision", { decision: "approved", id: "d-gggggg", at }, /exact revision/],
    ["no id", { decision: "approved", at, revision: r0 }, /own id/],
    ["no batch", { decision: "deferred", id: "d-hhhhhh", at }, /batch/],
    ["not a decision", { decision: "maybe", id: "d-iiiiii", at }, /not a decision/],
  ])
    assert.throws(() => P.decideReply(REPLY, args), re, why);
  assert.throws(
    () => P.decideReply(PIECE, { decision: "approved", id: "d-jjjjjj", at, revision: r0 }),
    /not a reply/,
  );
  // The rate counts decisions from the logs: an undone one doesn't count, a deferral isn't one.
  assert.deepEqual(
    P.replyRate([ok, un, rw, df].map((t) => ({ piece: P.parsePiece(t) }))),
    { approved: 1, edited: 1, rewrite: 1, decided: 3, asWritten: 1 / 3 },
    "ok: approved; un: edited then undone (0); rw: edited then rewrite (edited 1 + rewrite 1); df: deferred (0)",
  );
});

test("an agent's name for people: the machine's own team by the names Studio shows, any other agent by its short name", () => {
  assert.equal(P.agentName("advisor-lead@kernel"), "Advisor");
  assert.equal(P.agentName("advisor-lead"), "Advisor");
  assert.equal(P.agentName("operator-agent@kernel"), "Operator");
  assert.equal(P.agentName("queue-worker@kernel"), "Queue worker");
  assert.equal(
    P.agentName("advisor-lead@team"),
    "advisor-lead",
    "another rig's seat of that name keeps its own name",
  );
  assert.equal(P.agentName("writer@team"), "writer");
  assert.equal(P.agentName("toString"), "toString");
  assert.equal(P.agentName(null), "");
});

// A reply approved in the Replies queue stays approved in the list and on its page: the decision's own write (status, the Decisions
// log, decision-revision) is not an edit after approval. Approving there used to read "Changed since approval" at once.
test("a reply approved or fixed-and-approved in the queue reads Approved; a later edit to its Reply reads Changed since approval", async () => {
  const C = await import("../apps/content/vendor/content/content.js");
  const rev = async (t) => sha(await P.approvalInput(P.parsePiece(t), [], sha));
  const at = "2026-12-24T08:52Z",
    stand = async (t) => {
      const e = P.pieceEntry({ path: "replies/r.md", text: t });
      return C.standing(e, await rev(t));
    };
  const ok = P.decideReply(REPLY, {
    decision: "approved",
    id: "d-aaaaaa",
    at,
    revision: await rev(REPLY),
  });
  assert.deepEqual([(await stand(ok)).label, (await stand(ok)).holds], ["Approved", true]);
  const fixed = "Yes: ten agents, free.",
    r1 = await rev(REPLY.replace("Yes, it covers ten agents.", fixed));
  const ed = P.decideReply(REPLY, {
    decision: "edited",
    id: "d-bbbbbb",
    at,
    reply: fixed,
    revision: r1,
  });
  assert.deepEqual(
    [(await stand(ed)).label, (await stand(ed)).holds],
    ["Approved", true],
    "fix and approve",
  );
  const noted = P.setSection(ok, "feedback", "- a later note");
  assert.equal((await stand(noted)).label, "Approved", "a note isn't an edit to what was approved");
  const changed = P.setSection(ok, "reply", "Something else entirely.");
  assert.equal(
    (await stand(changed)).label,
    "Changed since approval",
    "an edit to the Reply after approval still says so",
  );
  const un = P.decideReply(ok, { decision: "undone", id: "d-cccccc", at, undoes: "d-aaaaaa" });
  assert.notEqual((await stand(un)).label, "Approved", "undone: no longer approved");
});

test("a reply saved without deciding: the agent's words kept in Proposed once, the person's in Reply, no decision; an approved reply waits again", async () => {
  const h = (t) => P.parsePiece(t).header,
    sec = (t, s) => P.section(P.parsePiece(t), s)?.text ?? null,
    at = "2026-12-26T10:10Z";
  const s1 = P.saveReply(REPLY, "Yes: ten agents, free.");
  assert.equal(sec(s1, "proposed"), "Yes, it covers ten agents.");
  assert.equal(sec(s1, "reply"), "Yes: ten agents, free.");
  assert.deepEqual([h(s1).status, h(s1).decision], ["needs_approval", undefined]);
  assert.equal(
    h(s1)["saved-edit"],
    P.wordsMark("Yes: ten agents, free."),
    "marked with the person's saved words",
  );
  assert.equal(P.savedWordsHold(P.parsePiece(s1)), true);
  assert.equal(sec(s1, "decisions"), null, "a save isn't a decision: no log line");
  // A second save keeps the agent's words in Proposed, never the person's first save.
  const s2 = P.saveReply(s1, "Yes: ten agents, and it's free.");
  assert.equal(sec(s2, "proposed"), "Yes, it covers ten agents.");
  assert.equal(sec(s2, "reply"), "Yes: ten agents, and it's free.");
  // Unchanged words are no save; the agent's own words back drop Proposed and the mark.
  assert.equal(P.saveReply(s2, "Yes: ten agents, and it's free."), s2);
  const back = P.saveReply(s2, "Yes, it covers ten agents.");
  assert.equal(sec(back, "proposed"), null);
  assert.equal(h(back)["saved-edit"], undefined);
  assert.equal(sec(back, "reply"), "Yes, it covers ten agents.");
  // On an approved reply: it waits again at once, its decision cleared (no stuck "Changed since approval").
  const ok = P.decideReply(REPLY, {
    decision: "approved",
    id: "d-aaaaaa",
    at,
    revision: "a".repeat(64),
  });
  const reopened = P.saveReply(ok, "Yes: ten agents, free.");
  assert.deepEqual(
    [
      h(reopened).status,
      h(reopened).decision,
      h(reopened)["decision-id"],
      h(reopened)["decision-revision"],
    ],
    ["needs_approval", undefined, undefined, undefined],
  );
  assert.throws(
    () => P.saveReply(P.setHeader(REPLY, { send: "sending" }), "x"),
    /send has started/,
  );
  assert.throws(() => P.saveReply(REPLY, "   "), /empty/);
  assert.throws(() => P.saveReply(PIECE, "x"), /not a reply/);
});

test("approving after a save keeps the agent's words in Proposed; its undo keeps the person's saved words, a one-step edit's undo restores the agent's", async () => {
  const sec = (t, s) => P.section(P.parsePiece(t), s)?.text ?? null,
    h = (t) => P.parsePiece(t).header,
    at = "2026-12-26T10:12Z",
    rv = "b".repeat(64);
  const saved = P.saveReply(REPLY, "Yes: ten agents, free.");
  const ed = P.decideReply(saved, {
    decision: "edited",
    id: "d-bbbbbb",
    at,
    reply: "Yes: ten agents, free.",
    revision: rv,
  });
  assert.equal(
    sec(ed, "proposed"),
    "Yes, it covers ten agents.",
    "the agent's words, not the person's saved ones",
  );
  assert.equal(sec(ed, "reply"), "Yes: ten agents, free.");
  const un = P.decideReply(ed, { decision: "undone", id: "d-cccccc", at, undoes: "d-bbbbbb" });
  assert.equal(sec(un, "reply"), "Yes: ten agents, free.", "the saved words stay");
  assert.equal(sec(un, "proposed"), "Yes, it covers ten agents.");
  assert.deepEqual(
    [h(un).status, h(un).decision, h(un)["decision-id"]],
    ["needs_approval", undefined, undefined],
  );
  // A one-step edit (no save before it) undoes back to the agent's words, as before.
  const one = P.decideReply(REPLY, {
    decision: "edited",
    id: "d-dddddd",
    at,
    reply: "Yes: ten agents, free.",
    revision: rv,
  });
  const un1 = P.decideReply(one, { decision: "undone", id: "d-eeeeee", at, undoes: "d-dddddd" });
  assert.equal(sec(un1, "reply"), "Yes, it covers ten agents.");
  assert.equal(sec(un1, "proposed"), null);
  // A rewrite keeps the person's saved words and the agent's in Proposed (the agent drops Proposed and saved-edit when it saves its
  // rewrite), so an undo of the rewrite comes back to exactly the saved round, and approving it then is still the person's edit.
  const rw = P.decideReply(P.setHeader(saved, { later: at }), {
    decision: "rewrite",
    id: "d-ffffff",
    at,
    who: "avery",
    note: "Shorter.",
  });
  assert.equal(sec(rw, "proposed"), sec(saved, "proposed"));
  assert.equal(sec(rw, "reply"), sec(saved, "reply"));
  assert.equal(h(rw)["saved-edit"], h(saved)["saved-edit"]);
  assert.equal(h(rw).later, undefined, "a Later mark is cleared");
  const back = P.decideReply(rw, { decision: "undone", id: "d-ffffxx", at, undoes: "d-ffffff" });
  assert.equal(sec(back, "reply"), sec(saved, "reply"));
  assert.equal(sec(back, "proposed"), sec(saved, "proposed"));
  assert.equal(h(back).status, "needs_approval");
});

test("a writer that rewrites Reply but leaves Proposed and saved-edit behind: its words are the agent's again, never approved as the person's edit", () => {
  const sec = (t, s) => P.section(P.parsePiece(t), s)?.text ?? null,
    h = (t) => P.parsePiece(t).header,
    at = "2026-12-26T13:50Z",
    rv = "c".repeat(64);
  const saved = P.saveReply(REPLY, "Yes: ten agents, free.");
  // The writer saves its rewrite into Reply and forgets the rest (status back to waiting, Proposed and saved-edit left as they were).
  const left = P.setHeader(
    P.setSection(
      P.decideReply(saved, {
        decision: "rewrite",
        id: "d-rwrwrw",
        at,
        who: "avery",
        note: "Shorter.",
      }),
      "reply",
      "Free for ten agents.",
    ),
    { status: "needs_approval" },
  );
  assert.equal(P.savedWordsHold(P.parsePiece(left)), false, "the saved words no longer hold");
  // Approved as written: the agent's words, and the leftovers go.
  const ok = P.decideReply(left, { decision: "approved", id: "d-okokok", at, revision: rv });
  assert.equal(sec(ok, "reply"), "Free for ten agents.");
  assert.equal(sec(ok, "proposed"), null);
  assert.equal(h(ok)["saved-edit"], undefined);
  // Edited: Proposed is the writer's new words (stashed afresh), never the stale ones.
  const ed = P.decideReply(left, {
    decision: "edited",
    id: "d-edited",
    at,
    reply: "Free, for up to ten agents.",
    revision: rv,
  });
  assert.equal(sec(ed, "proposed"), "Free for ten agents.");
  assert.equal(sec(ed, "reply"), "Free, for up to ten agents.");
  // A new save stashes the writer's new words too, marked with the person's.
  const s2 = P.saveReply(left, "Free, for up to ten agents.");
  assert.equal(sec(s2, "proposed"), "Free for ten agents.");
  assert.equal(h(s2)["saved-edit"], P.wordsMark("Free, for up to ten agents."));
  // The old plain mark still holds; a mark of other words doesn't; line endings and the ends' spaces don't change a mark.
  assert.equal(P.savedWordsHold(P.parsePiece(P.setHeader(saved, { "saved-edit": true }))), true);
  assert.equal(P.wordsMark("a\r\nb  "), P.wordsMark("a\nb"));
  assert.notEqual(P.wordsMark("Yes."), P.wordsMark("No."));
});

test("Later: set aside with a note, outlasting the batch (later) and letting this batch close (deferred-in); Bring back clears both; neither is a decision", () => {
  const sec = (t, s) => P.section(P.parsePiece(t), s)?.text ?? null,
    h = (t) => P.parsePiece(t).header,
    at = "2026-12-26T10:15Z";
  const batch = "replies-youtube-channel-20261226T100000Z";
  const lt = P.decideReply(REPLY, {
    decision: "later",
    id: "d-gggggg",
    at,
    who: "avery",
    note: "Check the pricing page first.",
    batch,
  });
  assert.deepEqual(
    [h(lt).status, h(lt).later, h(lt)["deferred-in"], h(lt)["decision-id"]],
    ["needs_approval", at, batch, undefined],
  );
  assert.match(
    sec(lt, "feedback"),
    /- 2026-12-26T10:15Z avery \(on Later\): Check the pricing page first\./,
  );
  // Not in a batch: later only. No note: no Feedback line.
  const solo = P.decideReply(REPLY, { decision: "later", id: "d-hhhhhh", at });
  assert.deepEqual([h(solo).later, h(solo)["deferred-in"]], [at, undefined]);
  assert.equal(sec(solo, "feedback"), "");
  const bk = P.decideReply(lt, { decision: "back", id: "d-iiiiii", at });
  assert.deepEqual(
    [h(bk).later, h(bk)["deferred-in"], h(bk).status],
    [undefined, undefined, "needs_approval"],
  );
  assert.deepEqual(P.replyRate([lt, solo, bk].map((t) => ({ piece: P.parsePiece(t) }))), {
    approved: 0,
    edited: 0,
    rewrite: 0,
    decided: 0,
    asWritten: null,
  });
});

test("save W1, approve an edit W2, undo: W2 stays (the mark moves to the approved words), for any caller of piece.js", () => {
  const sec = (t, x) => P.section(P.parsePiece(t), x)?.text ?? null,
    h = (t) => P.parsePiece(t).header,
    at = "2026-12-26T14:55Z";
  const w1 = P.saveReply(REPLY, "Person W1.");
  const w2 = P.decideReply(w1, {
    decision: "edited",
    id: "d-w2w2w2",
    at,
    reply: "Person W2.",
    revision: "d".repeat(64),
  });
  assert.equal(h(w2)["saved-edit"], P.wordsMark("Person W2."));
  assert.equal(sec(w2, "proposed"), "Yes, it covers ten agents.");
  const un = P.decideReply(w2, { decision: "undone", id: "d-unw2w2", at, undoes: "d-w2w2w2" });
  assert.equal(sec(un, "reply"), "Person W2.");
  assert.equal(sec(un, "proposed"), "Yes, it covers ten agents.");
  assert.equal(h(un).status, "needs_approval");
});
