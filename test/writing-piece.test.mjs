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
  // Rewrite: back to the writer with a note; decision and this round's proposal cleared.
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
  assert.equal(P.section(pr, "proposed"), null);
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
