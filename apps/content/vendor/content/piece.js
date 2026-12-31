// Copyright 2026 OpenRig contributors. Apache-2.0.
// A Writing piece: one Markdown file. A header (front matter between --- lines) says what kind of piece it is and how it stands; its
// "## " sections are the parts Writing shows (Summary, the writing, Context, Feedback). Sections are addressed the way OpenRig's context
// library addresses Markdown (name#H2-slug/H3-slug): one slug rule, H2 spans that hold their H3s, and headings inside fenced code or an
// HTML comment are text, not sections. Pure functions (text in, text out), shared by the page and the tests. Every byte outside what a
// function changes is kept exactly.

/** The one slug rule: lowercase; emphasis and code marks dropped; every run of other characters one hyphen; no hyphen at either end. */
export function slugify(title) {
  return String(title ?? "")
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// The kinds Writing knows: their names in the filters, the sections each shows in order (Summary first, Context and Feedback last;
// "self-reply-*" stands for Self-reply 1, 2, ...), and which sections are the publishable writing an approval covers.
export const KINDS = {
  "x-post": {
    name: "X posts",
    sections: ["Summary", "Post", "Self-reply *", "Context", "Feedback"],
    publish: ["post", "self-reply-*"],
  },
  blog: {
    name: "Blog posts",
    sections: ["Summary", "Title", "Body", "Context", "Feedback"],
    publish: ["title", "body"],
  },
  "video-script": {
    name: "Video scripts",
    sections: ["Summary", "Script", "Context", "Feedback"],
    publish: ["script"],
  },
  website: {
    name: "Website",
    sections: ["Summary", "Page", "Text", "Context", "Feedback"],
    publish: ["page", "text"],
  },
  message: {
    name: "Messages",
    sections: ["Summary", "To / Where", "Message", "Context", "Feedback"],
    publish: ["to-where", "message"],
  },
  reply: {
    name: "Replies",
    sections: ["Summary", "Their message", "Where", "Thread", "Reply", "Context", "Feedback"],
    publish: ["reply"],
  },
  other: { name: "Other", sections: ["Summary", "Text", "Context", "Feedback"], publish: ["text"] },
};
// The header fields that name where it goes: part of what an approval covers (a reply's target included).
export const TARGET = [
  "platform",
  "account",
  "target-url",
  "target-id",
  "parent-id",
  "container-url",
];
const matches = (pattern, slug) =>
  pattern.endsWith("-*")
    ? slug.startsWith(pattern.slice(0, -1)) && /^\d+$/.test(slug.slice(pattern.length - 1))
    : slug === pattern;
/** Is this section part of the publishable writing for this kind? */
export const publishable = (kind, slug) => !!KINDS[kind]?.publish.some((p) => matches(p, slug));

const lines = (text) => String(text ?? "").split("\n"); // a "\r" stays on its line and comes back on join

// The header: the first line "---", then lines up to the next "---". -> { start, end } line indexes (end is the closing line), or null.
function headerSpan(ls) {
  if (ls[0]?.replace(/\r$/, "") !== "---") return null;
  for (let i = 1; i < ls.length; i++)
    if (ls[i].replace(/\r$/, "") === "---") return { start: 0, end: i };
  return null;
}

// One header value: a quoted string, null, true or false, a number, an inline [a, b] list, else the text (a " #" comment dropped).
function headerValue(raw) {
  const v = raw.trim();
  const q = v.match(/^"((?:[^"\\]|\\.)*)"\s*(#.*)?$/) || v.match(/^'((?:[^']|'')*)'\s*(#.*)?$/);
  if (q) return v.startsWith('"') ? q[1].replace(/\\(.)/g, "$1") : q[1].replace(/''/g, "'");
  const t = v.replace(/\s+#.*$/, "").trim();
  if (t === "" || t === "null" || t === "~") return null;
  if (t === "true" || t === "false") return t === "true";
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (/^\[.*\]$/.test(t))
    return t
      .slice(1, -1)
      .split(",")
      .map((s) => headerValue(s))
      .filter((x) => x !== null && x !== "");
  return t;
}

// Where the headings are: { level, title, slug, line } for every ATX heading outside fenced code and HTML comments.
function headings(ls, from) {
  const out = [];
  let fence = null,
    comment = false;
  for (let i = from; i < ls.length; i++) {
    const line = ls[i].replace(/\r$/, "");
    if (comment) {
      if (line.includes("-->")) comment = false;
      continue;
    }
    if (!fence && /^ {0,3}<!--/.test(line)) {
      comment = !line.includes("-->");
      continue;
    }
    const f = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (f) {
      const marker = f[1][0],
        length = f[1].length;
      if (!fence) {
        if (!(marker === "`" && line.slice(f[0].length).includes("`"))) {
          fence = { marker, length };
          continue;
        }
      } else if (
        fence.marker === marker &&
        length >= fence.length &&
        /^[ \t]*$/.test(line.slice(f[0].length))
      ) {
        fence = null;
        continue;
      }
    }
    if (fence) continue;
    const h = line.match(/^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/);
    if (h)
      out.push({
        level: h[1].length,
        title: (h[2] ?? "").trim(),
        slug: slugify(h[2] ?? ""),
        line: i,
      });
  }
  return out;
}

/**
 * A piece's text -> { header, kind, sections, problems }.
 * header: { key: value } from the front matter (empty when there's none). kind: header.writing when Writing knows it, else null.
 * sections: each "## " section in order, { title, slug, line, bodyStart, end, text } (end is exclusive; text is its body, H3s included,
 * with \n line breaks and no empty lines at either end).
 */
export function parsePiece(text) {
  const ls = lines(text),
    span = headerSpan(ls),
    header = {},
    problems = [];
  if (span) {
    for (let i = 1; i < span.end; i++) {
      const line = ls[i].replace(/\r$/, "");
      if (!line.trim() || /^\s*#/.test(line)) continue;
      const m = line.match(/^([A-Za-z][\w-]*)\s*:(.*)$/);
      if (m) header[m[1]] = headerValue(m[2]);
      else problems.push(`header line ${i + 1} isn't "key: value"`);
    }
  } else if (ls[0]?.replace(/\r$/, "") === "---") problems.push("the header has no closing ---");
  const hs = headings(ls, span ? span.end + 1 : 0);
  const h2 = hs.filter((h) => h.level === 2);
  const sections = h2.map((h) => {
    const next = hs.find((x) => x.line > h.line && x.level <= 2);
    const end = next ? next.line : ls.length;
    return {
      title: h.title,
      slug: h.slug,
      line: h.line,
      bodyStart: h.line + 1,
      end,
      text: ls
        .slice(h.line + 1, end)
        .map((l) => l.replace(/\r$/, ""))
        .join("\n")
        .replace(/^\n+|\n+$/g, ""),
    };
  });
  const seen = new Set();
  for (const s of sections) {
    if (seen.has(s.slug)) problems.push(`two sections are named ${s.title}`);
    seen.add(s.slug);
  }
  const kind =
    typeof header.writing === "string" && Object.hasOwn(KINDS, header.writing)
      ? header.writing
      : null;
  if (span && !kind)
    problems.push(
      header.writing
        ? `Writing doesn't know the kind ${JSON.stringify(header.writing)}`
        : "the header doesn't say its kind (writing:)",
    );
  return { header, kind, sections, problems };
}

/** The section with this slug, or null. */
export const section = (piece, slug) => piece.sections.find((s) => s.slug === slug) ?? null;

/**
 * The piece's text with one section's body replaced; every other byte kept, including the blank lines the section had after its heading
 * and before the next (a new body gets one blank line before the next section when it had none and isn't last). A slug that isn't a
 * section is an error (never a guessed place).
 */
export function setSection(text, slug, body) {
  const ls = lines(text),
    p = parsePiece(text),
    s = section(p, slug);
  if (!s) throw new Error(`no section named ${slug}`);
  const cr = ls[s.line].endsWith("\r") ? "\r" : "";
  const blank = (l) => l.replace(/\r$/, "").trim() === "";
  const own = ls.slice(s.bodyStart, s.end);
  let lead = 0;
  while (lead < own.length && blank(own[lead])) lead++;
  let trail = 0;
  while (trail < own.length - lead && blank(own[own.length - 1 - trail])) trail++;
  const inner = String(body ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/^\n+|\n+$/g, "");
  const mid = inner === "" ? [] : inner.split("\n").map((l) => l + cr);
  const before = own.slice(0, lead),
    after = own.length ? own.slice(own.length - trail) : [];
  const gap = after.length === 0 && s.end < ls.length && mid.length ? [cr] : after;
  const out = [
    ...ls.slice(0, s.bodyStart),
    ...(own.length && lead === own.length ? [] : before),
    ...mid,
    ...gap,
    ...ls.slice(s.end),
  ].join("\n");
  // The last section of a file that ended with a line break still ends with one.
  return s.end >= ls.length && String(text).endsWith("\n") && !out.endsWith("\n")
    ? `${out}${cr}\n`
    : out;
}

// A header value as written: plain when it reads back the same, else double-quoted (an "@", a "#", a ":" or leading space would not).
const headerText = (v) => {
  const s = String(v);
  return /^[A-Za-z0-9._/+-][A-Za-z0-9._/+ -]*$/.test(s) && headerValue(s) === s
    ? s
    : JSON.stringify(s);
};
/**
 * The piece's text with header fields set ({ key: value }) or removed ({ key: null }); every other byte kept. A key already there is
 * changed on its own line; a new one goes last, before the closing ---. A piece without a header is an error (never a guessed one).
 */
export function setHeader(text, changes) {
  const ls = lines(text),
    span = headerSpan(ls);
  if (!span) throw new Error("the piece has no header");
  const cr = ls[0].endsWith("\r") ? "\r" : "";
  const out = [...ls],
    added = [];
  for (const [key, value] of Object.entries(changes)) {
    if (!/^[A-Za-z][\w-]*$/.test(key)) throw new Error(`not a header key: ${key}`);
    const at = out.findIndex(
      (l, i) => i > 0 && i < span.end && new RegExp(`^${key}\\s*:`).test(l.replace(/\r$/, "")),
    );
    if (value === null || value === undefined) {
      if (at >= 0) {
        out.splice(at, 1);
        span.end--;
      }
      continue;
    }
    const line = `${key}: ${headerText(value)}${cr}`;
    if (at >= 0) out[at] = line;
    else added.push(line);
  }
  out.splice(span.end, 0, ...added);
  return out.join("\n");
}

/** The piece's text without one section (its heading through the line before the next ## heading); every other byte kept. */
export function removeSection(text, slug) {
  const ls = lines(text),
    s = section(parsePiece(text), slug);
  if (!s) return text;
  ls.splice(s.line, s.end - s.line);
  return ls.join("\n");
}
// One line in a reply's "## Decisions" log (made last when there's none): for counting the rate, never as proof.
function logDecision(text, line) {
  const p = parsePiece(text),
    d = section(p, "decisions");
  if (d) return setSection(text, "decisions", `${d.text ? `${d.text}\n` : ""}${line}`);
  return `${String(text).replace(/\n*$/, "")}\n\n## Decisions\n\n${line}\n`;
}
const oneLine = (s) =>
  String(s ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim();

// The text with "## Proposed" (the reply's current words) just before Reply, and Reply set to `reply`.
/**
 * The mark of a person's saved words (`saved-edit: <mark>`): a short hash of the words, ignoring line endings and the ends' whitespace.
 * Not a secret: it only says which Reply the person saved, so their authorship holds while Reply is still exactly those words.
 */
export function wordsMark(text) {
  let h = 0x811c9dc5;
  for (const ch of String(text ?? "")
    .replace(/\r\n/g, "\n")
    .trim()) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `w${h.toString(16).padStart(8, "0")}`;
}
/**
 * The person's saved words still hold: a Proposed (the agent's words) and a saved-edit mark that matches the Reply as it is now. A writer
 * that replaced Reply (a rewrite) and left Proposed and saved-edit behind makes this false, so its words read as the agent's again, never
 * as the person's edit. (A plain `saved-edit: true`, from before marks, holds.)
 */
export function savedWordsHold(piece) {
  const v = piece?.header?.["saved-edit"],
    reply = section(piece, "reply");
  if (!reply || !section(piece, "proposed") || v == null || v === false || v === "false")
    return false;
  return v === true || v === "true" || (typeof v === "string" && v === wordsMark(reply.text));
}

function withProposed(text, reply) {
  const t = removeSection(text, "proposed");
  const q = parsePiece(t),
    r = section(q, "reply"),
    ls = lines(t),
    cr = ls[r.line].endsWith("\r") ? "\r" : "";
  ls.splice(r.line, 0, `## Proposed${cr}`, `${r.text.split("\n").join(`${cr}\n`)}${cr}`, cr);
  return setSection(ls.join("\n"), "reply", reply);
}

/**
 * The person's own words saved into a reply without deciding it (no decision, no log line). The agent's words move to "## Proposed" on
 * the first save of the round, and later saves keep them there, so Writing can show the person's words against the agent's.
 * `saved-edit: true` tells an undo of a later approval to keep these words. A save on an approved reply changes what was approved, so it
 * waits again at once (status needs_approval, its decision cleared). Words back to the agent's own drop Proposed and saved-edit (it's the
 * agent's reply again, approvable as written). Refused once a send has started.
 */
export function saveReply(text, words) {
  const p = parsePiece(text);
  if (p.kind !== "reply") throw new Error("not a reply");
  const current = section(p, "reply");
  if (!current) throw new Error("the reply has no Reply section");
  if (p.header.send) throw new Error("its send has started, so it can't be changed here");
  const w = String(words ?? "");
  if (!w.trim()) throw new Error("the reply is empty");
  const proposed = section(p, "proposed"),
    norm = (x) => String(x).replace(/\r\n/g, "\n").trim();
  if (norm(w) === norm(current.text)) return text;
  const reopen =
    p.header.status === "approved"
      ? { status: "needs_approval", decision: null, "decision-id": null, "decision-revision": null }
      : {};
  // A Proposed whose saved words no longer hold (the writer has replaced Reply since) is stale: the Reply now is the agent's, stashed afresh.
  const kept = proposed && savedWordsHold(p) ? proposed : null;
  if (kept && norm(w) === norm(kept.text))
    return setHeader(removeSection(setSection(text, "reply", kept.text), "proposed"), {
      "saved-edit": null,
      ...reopen,
    });
  const t = kept ? setSection(text, "reply", w) : withProposed(text, w);
  return setHeader(t, { "saved-edit": wordsMark(w), ...reopen });
}

/**
 * A reply decided in the queue, as one change of its text (one save, so one version authored by the Studio's person). That authorship
 * is an accident guard only: anything on the machine that can run git can write an author. What lets a reply go out is the person's
 * answer to the batch's Needs-you card, which lists the decision ids and revisions it approves. Every decision has a fresh id.
 *   approved: as written.            edited: with the new reply; "## Proposed" keeps this round's proposal (just before Reply).
 *   rewrite: sent back with a note (in Feedback); its decision and Proposed are cleared (the writer's next reply is the next proposal).
 *   deferred: skipped for this batch (deferred-in), still waiting.   undone: the last decision (undoes) superseded; a one-step edit's
 *   proposal goes back into Reply, while after a saved edit (saved-edit, saveReply) only the decision goes: the person's saved words stay.
 *   later: set aside with an optional note (in Feedback): `later: <at>`, which outlasts any batch, and deferred-in for this batch so the
 *   batch can close without it. Not a decision.   back: brought back from Later (later and deferred-in cleared). Not a decision.
 * approved and edited name the approval revision of the reply as decided. edited keeps a Proposed already there (the agent's words, from a
 * save before it). Each adds a line to "## Decisions" (later and back too; the rate counts only decisions).
 */
export function decideReply(
  text,
  {
    decision,
    id,
    at,
    who = null,
    reply = null,
    revision = null,
    note = null,
    batch = null,
    undoes = null,
  },
) {
  const p = parsePiece(text);
  if (p.kind !== "reply") throw new Error("not a reply");
  const current = section(p, "reply");
  if (!current) throw new Error("the reply has no Reply section");
  if (typeof id !== "string" || !/^[A-Za-z0-9-]{6,64}$/.test(id))
    throw new Error("a decision has its own id");
  const log = (t, extra = "") => logDecision(t, `- ${oneLine(at)} ${id} ${decision}${extra}`);
  if (decision === "approved" || decision === "edited") {
    if (typeof revision !== "string" || !/^[0-9a-f]{64}$/.test(revision))
      throw new Error("a decision names the exact revision it approves");
    let t = text;
    if (decision === "edited") {
      // A Proposed kept by the person's save before this decision is the agent's words: it stays (never the person's own). A stale one (its
      // saved words replaced since) gives way to the Reply as it is now.
      // The approved words are the person's now: the mark moves to them, so an undo of this decision keeps them (for any caller).
      t =
        section(p, "proposed") && savedWordsHold(p)
          ? setHeader(setSection(t, "reply", reply ?? ""), { "saved-edit": wordsMark(reply ?? "") })
          : withProposed(t, reply ?? "");
    } else if (section(p, "proposed") && !savedWordsHold(p)) {
      // Approved as written, with a stale Proposed left by a writer: it's the agent's words now, so the leftovers go.
      t = setHeader(removeSection(t, "proposed"), { "saved-edit": null });
    }
    return log(
      setHeader(t, {
        status: "approved",
        decision,
        "decision-id": id,
        "decision-revision": revision,
        "deferred-in": null,
      }),
    );
  }
  if (decision === "rewrite") {
    // The person's saved words and the agent's in Proposed stay as they are (an undo of this rewrite then comes back to exactly them, and
    // their approval stays theirs); the agent, rewriting, replaces Reply and drops Proposed and saved-edit itself (FORMAT.md says so).
    const t = setHeader(text, {
      status: "draft",
      decision: "rewrite",
      "decision-id": null,
      "decision-revision": null,
      later: null,
      "deferred-in": null,
    });
    return log(addFeedback(t, { at, who, on: "Reply", note }));
  }
  if (decision === "deferred") {
    if (!batch) throw new Error("a deferral names its batch");
    return log(setHeader(text, { "deferred-in": batch }), ` ${oneLine(batch)}`);
  }
  if (decision === "later") {
    const t = setHeader(text, { later: oneLine(at), ...(batch ? { "deferred-in": batch } : {}) });
    return log(
      typeof note === "string" && note.trim() ? addFeedback(t, { at, who, on: "Later", note }) : t,
      batch ? ` ${oneLine(batch)}` : "",
    );
  }
  if (decision === "back") return log(setHeader(text, { later: null, "deferred-in": null }));
  if (decision === "undone") {
    if (p.header.send) throw new Error("its send has started, so it can't be undone here");
    let t = text;
    const proposed = section(p, "proposed");
    // After a saved edit, the step before this decision is the person's saved words (with the agent's in Proposed): those stay.
    if (proposed && !savedWordsHold(p))
      t = removeSection(setSection(t, "reply", proposed.text), "proposed");
    t = setHeader(t, {
      status: "needs_approval",
      decision: null,
      "decision-id": null,
      "decision-revision": null,
      "deferred-in": null,
    });
    return log(t, undoes ? ` ${oneLine(undoes)}` : "");
  }
  throw new Error(`not a decision: ${decision}`);
}

/**
 * The approved-as-written numbers from the replies' "## Decisions" logs (an undone decision doesn't count; a deferral isn't a decision):
 * { approved, edited, rewrite, decided, asWritten } (asWritten is a share, or null). since (ISO) counts only lines from then on.
 */
export function replyRate(entries, { since = null } = {}) {
  const n = { approved: 0, edited: 0, rewrite: 0 };
  for (const e of entries) {
    const d = section(e?.piece ?? parsePiece(e?.text ?? ""), "decisions");
    if (!d) continue;
    const rows = d.text
      .split("\n")
      .map((l) => l.match(/^- (\S+) (\S+) (approved|edited|rewrite|deferred|undone)(?: (\S+))?/))
      .filter(Boolean);
    const undone = new Set(rows.filter((m) => m[3] === "undone" && m[4]).map((m) => m[4]));
    for (const [, when, id, kind] of rows)
      if (Object.hasOwn(n, kind) && !undone.has(id) && (!since || when >= since)) n[kind]++;
  }
  const decided = n.approved + n.edited + n.rewrite;
  return { ...n, decided, asWritten: decided ? n.approved / decided : null };
}

/** The piece's text with a Feedback entry added at the end of its Feedback section (made, last, when there's none). */
export function addFeedback(text, { at, who, on = null, note }) {
  const clean = (s) =>
    String(s ?? "")
      .replace(/[\r\n]+/g, " ")
      .trim();
  const line = `- ${clean(at)} ${clean(who)}${on ? ` (on ${clean(on)})` : ""}: ${clean(note)}`;
  const p = parsePiece(text),
    f = section(p, "feedback");
  if (f) return setSection(text, "feedback", `${f.text ? `${f.text}\n` : ""}${line}`);
  const base = String(text ?? "").replace(/\n*$/, "");
  return `${base}\n\n## Feedback\n\n${line}\n`;
}

/**
 * The approval identity of a piece: what an approval covers, separate from the saved version. One line per part, in this order:
 *   kind\0<kind>
 *   target\0<field>\0<value>            for each TARGET field the header sets, in TARGET's order
 *   section\0<slug>\0<sha256 of its text>  for each publishable section, in the file's order (its text trimmed of blank lines at either end)
 *   media\0<path>\0<sha256 of its bytes>   for each media file, in the header's order
 * joined with "\n"; the revision is the sha256 of that. A Feedback note, a Context or Summary edit, status or a proposed time changes the
 * saved version but not this. sha(text) -> hex is passed in (the page uses Web Crypto, the tests node's), media: [{ path, sha256 }].
 */
export async function approvalInput(piece, media, sha) {
  if (!piece.kind) return null;
  const out = [`kind\u0000${piece.kind}`];
  for (const f of TARGET)
    if (piece.header[f] != null && piece.header[f] !== "")
      out.push(`target\u0000${f}\u0000${String(piece.header[f])}`);
  // Line breaks are counted as \n, so a file saved with \r\n has the same revision as the same words with \n.
  for (const s of piece.sections)
    if (publishable(piece.kind, s.slug))
      out.push(
        `section\u0000${s.slug}\u0000${await sha(s.text.replace(/\r\n/g, "\n").replace(/\r$/, ""))}`,
      );
  for (const m of media) out.push(`media\u0000${m.path}\u0000${m.sha256}`);
  return out.join("\n");
}

const STATE_OF = {
  draft: "draft",
  held: "held",
  needs_approval: "needs_approval",
  approved: "approved",
  posted: "approved",
  rejected: "rejected",
};
const when = (v) =>
  typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null;
const str = (v) =>
  typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null;
const SEAT = /^[A-Za-z0-9._-]{1,80}@[A-Za-z0-9._-]{1,80}$/;
const CARD = /^[A-Za-z0-9._:-]{1,120}$/;

/**
 * A piece as the page's list, calendar and standing read it (the same fields Writing's earlier STATUS.json items have), from its file's
 * path and text. bad says why it can't be shown as a piece (no kind, a header that doesn't close).
 */
export function pieceEntry({ path, text, mtime = null }) {
  const piece = parsePiece(text),
    h = piece.header;
  const file = String(path).split("/").pop();
  const bad = !piece.kind
    ? piece.problems[0] || "the header doesn't say its kind (writing:)"
    : null;
  const status = typeof h.status === "string" ? h.status : null;
  return {
    key: `piece:${path}`,
    source: "piece",
    path,
    mtime,
    piece,
    kind: piece.kind,
    bad,
    problems: piece.problems,
    id: str(h.id) ?? file.replace(/\.(md|markdown)$/i, ""),
    title: str(h.title) ?? str(h.id) ?? file,
    state: status && Object.hasOwn(STATE_OF, status) ? STATE_OF[status] : null,
    rawState: status,
    active: h["set-aside"] !== true && status !== "rejected",
    owner: typeof h.owner === "string" && SEAT.test(h.owner) ? h.owner : null,
    platform: str(h.platform),
    destination: str(h.account),
    proposed_at: when(h.suggested),
    scheduled_at: when(h.scheduled),
    posted_at: when(h.posted),
    permalink:
      typeof h.permalink === "string" && /^https:\/\//.test(h.permalink) ? h.permalink : null,
    needsYou:
      typeof h["needs-you"] === "string" && CARD.test(h["needs-you"]) ? h["needs-you"] : null,
    media: Array.isArray(h.media)
      ? h.media.filter(
          (m) => typeof m === "string" && /^(?!\/)(?!.*\.\.)[A-Za-z0-9._/ -]{1,200}$/.test(m),
        )
      : [],
    // A post's approval names its revision in approval-revision; a reply approved in the Replies queue (decideReply) names it in
    // decision-revision, with decision approved or edited. Both are the same identity (approvalInput), so either one holds the approval.
    approval:
      typeof h["approval-revision"] === "string" && /^[0-9a-f]{64}$/.test(h["approval-revision"])
        ? {
            revision: h["approval-revision"],
            snapshot:
              typeof h["approval-snapshot"] === "string" &&
              /^[0-9a-f]{40}$/.test(h["approval-snapshot"])
                ? h["approval-snapshot"]
                : null,
          }
        : ["approved", "edited"].includes(h.decision) &&
            typeof h["decision-revision"] === "string" &&
            /^[0-9a-f]{64}$/.test(h["decision-revision"])
          ? { revision: h["decision-revision"], snapshot: null }
          : null,
  };
}

/** A piece's sections by role: its Summary, the writing (every other section in file order), Context and Feedback. */
export function rolesOf(piece) {
  const by = (slug) => section(piece, slug);
  return {
    summary: by("summary"),
    context: by("context"),
    feedback: by("feedback"),
    writing: piece.sections.filter((s) => !["summary", "context", "feedback"].includes(s.slug)),
  };
}

// A platform as people write it (the header keeps the plain id: x, youtube). Unknown ones are shown as written.
const PLATFORM_NAMES = {
  x: "X",
  twitter: "X",
  youtube: "YouTube",
  linkedin: "LinkedIn",
  github: "GitHub",
  bluesky: "Bluesky",
  reddit: "Reddit",
  threads: "Threads",
  instagram: "Instagram",
  tiktok: "TikTok",
  email: "Email",
  discord: "Discord",
  slack: "Slack",
};
/** The platform's name for people: "x" -> "X", "youtube" -> "YouTube"; anything else as written; null when there's none. */
export const platformName = (p) =>
  typeof p === "string" && p.trim() ? (PLATFORM_NAMES[p.trim().toLowerCase()] ?? p.trim()) : null;

/** An agent's short name for people: the part of its address before "@" (writer@team -> writer). */
export const shortName = (who) => (typeof who === "string" ? who.split("@")[0] : "");
// The machine's own team (the kernel rig) goes by the names Studio gives its agents everywhere else, never their seat addresses.
const KERNEL_NAMES = {
  "advisor-lead": "Advisor",
  "operator-agent": "Operator",
  "queue-worker": "Queue worker",
};
/** An agent's name for people: a kernel member by its Studio name (KERNEL_NAMES), any other agent by its short name. */
export const agentName = (who) => {
  if (typeof who !== "string") return "";
  const [seat, rig] = who.trim().split("@");
  return (rig === undefined || rig === "kernel") && Object.hasOwn(KERNEL_NAMES, seat)
    ? KERNEL_NAMES[seat]
    : shortName(who.trim());
};

/**
 * Markdown text (a Context section) as plain blocks to show, never HTML: { type: "h", level, text } for a heading, { type: "li", text }
 * for a list item ("- ", "* ", "1. "), { type: "code", text } for a fenced block, { type: "p", text } for a paragraph (its lines joined
 * with line breaks kept). The page escapes every text and links only web addresses.
 */
export function blocksOf(text) {
  const out = [];
  let para = null,
    code = null;
  const flush = () => {
    if (para) {
      out.push({ type: "p", text: para.join("\n") });
      para = null;
    }
  };
  for (const raw of String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")) {
    if (code) {
      if (/^\s{0,3}(`{3,}|~{3,})\s*$/.test(raw) && raw.trim()[0] === code.marker) {
        out.push({ type: "code", text: code.lines.join("\n") });
        code = null;
      } else code.lines.push(raw);
      continue;
    }
    const fence = raw.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fence) {
      flush();
      code = { marker: fence[1][0], lines: [] };
      continue;
    }
    const h = raw.match(/^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) {
      flush();
      out.push({ type: "h", level: h[1].length, text: h[2] });
      continue;
    }
    const li = raw.match(/^\s*(?:[-*+]|\d{1,3}[.)])\s+(.*)$/);
    if (li) {
      flush();
      out.push({ type: "li", text: li[1] });
      continue;
    }
    if (!raw.trim()) {
      flush();
      continue;
    }
    (para ??= []).push(raw.trim());
  }
  flush();
  if (code) out.push({ type: "code", text: code.lines.join("\n") });
  return out;
}

/** The Feedback log's entries: each "- " line, with the indented lines under it (the owner's "done: ..." answers). */
export function feedbackOf(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    if (/^- /.test(line)) out.push({ note: line.slice(2), answers: [] });
    else if (/^\s+- /.test(line) && out.length)
      out[out.length - 1].answers.push(line.replace(/^\s+- /, ""));
  }
  return out;
}
