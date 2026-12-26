// An app's chat and terminal address the same existing native conversation.
// Reads and sends use this box's existing Core APIs; there is no chat store or launch path.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { linkRequestMessages, requestMarker, REQUEST_ID } from "./request-links.mjs";

const hash = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const SEAT = /^[a-z0-9][a-z0-9._-]{0,79}@[a-z0-9][a-z0-9-]{0,79}$/;
const runtimes = new Set(["codex", "claude-code", "pi"]);
const boundRuntimes = new Set(["codex", "claude-code"]);
const sameIdentity = (got, wanted) =>
  got && Object.keys(got).length === 4 && Object.keys(wanted).every((k) => got[k] === wanted[k]);
const checked = (body, identity) =>
  body?.identityContract === 1 && sameIdentity(body.checkedIdentity, identity);
const CONTINUITY = new Set(["resumed", "fresh", "forked", "rebuilt", "failed"]);
// Conversation continuity: an agent's native sessions (Core's native-sessions read,
// newest first, no tokens) and one earlier session's record (generation-record-session), read on request and kept apart from the current
// thread. Only Core's own facts pass: an outcome word Core names (adopted included), a recap Core confirmed, times, readable.
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const REMOTE_HOST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SESSION_CONTINUITY = new Set([...CONTINUITY, "adopted"]);
const isoOrNull = (v) =>
  typeof v === "string" && Number.isFinite(Date.parse(v))
    ? new Date(Date.parse(v)).toISOString()
    : null;
export function sessionOf(s) {
  if (!s || typeof s.id !== "string" || !SESSION_ID.test(s.id)) return null;
  return {
    id: s.id,
    startedAt: isoOrNull(s.startedAt),
    endedAt: isoOrNull(s.endedAt),
    endedAtDerived: s.endedAtDerived === true,
    current: s.current === true,
    runtime: typeof s.runtime === "string" ? s.runtime.slice(0, 40) : null,
    continuity: SESSION_CONTINUITY.has(s.continuity) ? s.continuity : null,
    // Core's evidence that a predecessor summary reached the session: consumed (seen leaving the input
    // box), accepted (submitted where the box isn't read), unconfirmed, none; anything else (older rows) is unknown.
    recap: ["consumed", "accepted", "unconfirmed", "none"].includes(s.recap) ? s.recap : "unknown",
    // Core's null is "can't tell" (no native id recorded, a runtime it doesn't read, an unreadable home), never false.
    readable: typeof s.readable === "boolean" ? s.readable : null,
  };
}
// An earlier session's read: its newest 256 KiB first, widened to at most 1 MiB only when that window holds no person input or too few
// messages (the person can open its terminal record for more). The offset that sufficed is kept per session and generation, so the next
// read of the same record (a paired agent's current session, read on every Conversation poll) goes straight to it.
export const EARLIER_WINDOW = 1024 * 1024,
  EARLIER_STEPS = [256 * 1024, EARLIER_WINDOW];
// Paging back: a read with `before` (a record offset an earlier answer's olderFrom gave) shows the window that ends there, by the same
// steps, chosen here from Core's answer (readPageBack). Each answer says olderFrom, the offset of its first whole message line, while the record
// goes further back, so successive pages meet at a line boundary: nothing is read twice and no line falls between two pages. A line longer
// than the whole window can't be shown.
/** A record window's whole lines. Core serves the bytes from `start` decoded as UTF-8, so a window that starts inside a character opens with
 *  one U+FFFD per orphan byte (3 bytes each when encoded again, 1 in the record). Past the window's first newline the text maps back to the
 *  record's bytes exactly; only where that first whole line starts needs working out, from the one fact that pins it: `end` (a line start
 *  the page met before) lands just after a newline, or, for the newest window, the text runs to the record's end.
 *  -> { text, from }: the whole lines (cut at `end` when given) and the record offset of their first byte; null when no line starts here. */
export function recordLines(suffix, start, { end, total, truncated = false } = {}) {
  if (start === 0)
    return {
      text:
        end === undefined ? suffix : Buffer.from(suffix, "utf8").subarray(0, end).toString("utf8"),
      from: 0,
    };
  const nl = suffix.indexOf("\n");
  if (nl < 0) return null;
  const rest = Buffer.from(suffix.slice(nl + 1), "utf8"),
    head = Buffer.byteLength(suffix.slice(0, nl + 1));
  let odd = 0;
  while (odd < 3 && suffix.charCodeAt(odd) === 0xfffd) odd++;
  // Each leading U+FFFD is an orphan byte (the first whole line starts 2 bytes earlier in the record) or a real one: most orphans first.
  const froms = Array.from({ length: odd + 1 }, (_, j) => start + head - 2 * (odd - j));
  const fits =
    end !== undefined
      ? (f) => end >= f && end - f <= rest.length && (end === f || rest[end - f - 1] === 0x0a)
      : !truncated && Number.isSafeInteger(total)
        ? (f) => f + rest.length === total
        : () => false;
  const from = froms.find(fits) ?? froms[0];
  if (end === undefined) return { text: suffix.slice(nl + 1), from };
  return { text: end <= from ? "" : rest.subarray(0, end - from).toString("utf8"), from };
}
/** Where the next page back ends, for a window read from `start` (never below `floor`, the line a page stops at) with recordLines' `lines`
 *  and nativeMessages' `rows`, of which the last `kept` made messages: the window's first whole line; the first kept message's line when
 *  the window held more messages than a read keeps (its oldest are the next page's); the window's start when no line starts in it (one line
 *  longer than the window). undefined at the record's start (or at floor). */
export function olderFromOf({ lines, rows, kept, start, floor = 0, before }) {
  const whole =
    lines && (before !== undefined ? lines.from < before : lines.text.length > 0)
      ? lines.from
      : null;
  let olderFrom = start > floor ? (whole ?? start) : undefined;
  const dropped = rows.length - kept;
  if (dropped > 0) {
    const parts = lines.text.split("\n");
    olderFrom = lines.from;
    for (let n = 0; n < rows[dropped]; n++) olderFrom += Buffer.byteLength(parts[n]) + 1;
  }
  return olderFrom;
}
/** A page back's place, as box-chat takes it: before (a record offset an answer's olderFrom gave), after (a line start the caller already
 *  has, at most before; only with before). -> an error answer when either isn't a whole offset, else null. */
const pageRefusal = ({ before, after }) => {
  const offset = (x) => Number.isSafeInteger(x) && x >= 0;
  return (before !== undefined && !offset(before)) ||
    (after !== undefined && !(before !== undefined && offset(after) && after <= before))
    ? [
        400,
        {
          result: "unavailable",
          reason: "That place in the conversation isn't one this machine can read.",
          error: "invalid_before",
        },
      ]
    : null;
};
// Core's record routes (generation-record and its variants) serve at most this many bytes from sinceBytes per read: the answer runs from
// sinceBytes to min(totalBytes, sinceBytes + MAX_SUFFIX), or, from a Core that takes untilBytes, to min(untilBytes, totalBytes) under the
// same cap. Mirrors Core's own cap, so a page back can ask for exactly the bytes that end where it ends.
export const MAX_SUFFIX = 8 * 1024 * 1024;
// How long box-chat waits for Core: CALL_TIMEOUT_MS for a call, RECORD_READ_TIMEOUT_MS for a conversation record read. Core forwards a paired
// machine's record read with its own 30 s deadline (READ_THROUGH_RECORD_TIMEOUT_MS; a paired machine over a slow link, ~0.92 MB/s,
// measured), so a record read waits past it: Core's answer, or its refusal, arrives before box-chat gives up.
export const CALL_TIMEOUT_MS = 15_000,
  RECORD_READ_TIMEOUT_MS = 35_000;
// Claude Code record lines a Conversation never reads, asked to be left out of a read beside sinceBytes (Core's omit): file snapshots and
// request logs can be most of a long record's bytes. Never "attachment": a message that reached Claude Code mid-turn is recorded only as
// one. Core's untilBytes and the window from sinceBytes stay in record bytes with omit.
export const OMIT_CLAUDE = "file-history-snapshot,api-request,api-request-blob,data-flow-records";
const OMITTED = '{"type":"openrig.omitted"';
/** A suffix served with omit has each left-out line as {"type":"openrig.omitted",...,"bytes":n}; pad each back to n bytes (a line no
 *  window reads), so every record offset this module computes, and every check of a served length against one, stays exact. A suffix
 *  without markers (an older Core) comes back as it is. */
export function padOmitted(suffix) {
  if (!suffix.includes(OMITTED)) return suffix;
  return suffix
    .split("\n")
    .map((line) => {
      if (!line.startsWith(OMITTED)) return line;
      let n;
      try {
        n = JSON.parse(line).bytes;
      } catch {
        return line;
      }
      return Number.isSafeInteger(n) && n >= OMITTED.length + 1
        ? OMITTED + "}" + " ".repeat(n - OMITTED.length - 1)
        : line;
    })
    .join("\n");
}
const inputsOf = (messages) =>
  messages.filter((m) => m.from === "user" && m.native?.kind !== "context").length;
/** Whether a successful answer to a read asked with untilBytes kept to that bound. A Core that takes untilBytes says where the bytes it
 *  served end (untilBytes: the bound, or the record's end or Core's cap when either comes first); an older Core leaves the field out.
 *  -> true (bounded), false (no field: an older Core, which served up to MAX_SUFFIX from since), null (a field that isn't that end). */
const untilKept = (body, since, until) =>
  !("untilBytes" in body)
    ? false
    : body.untilBytes === Math.min(until, body.totalBytes, since + MAX_SUFFIX)
      ? true
      : null;
/** A page back the old way: a Core read per step (256 KiB, then EARLIER_WINDOW), each cut at end. Each read ships up to MAX_SUFFIX
 *  and uses at most EARLIER_WINDOW of it, so it is kept only for an answer readPageBack can't use. No untilBytes: a line that crosses end
 *  is recovered (or measured for its notice) from the bytes past it. Arguments and answer as readPageBack's. */
async function steppedPageBack({ end, floor, windowMessages, read, parse }) {
  let limit = EARLIER_STEPS[0],
    start,
    got,
    w;
  for (;;) {
    start = Math.max(floor, end - limit);
    got = await read(start);
    if (got.refused) return got;
    w = parse(got.body.suffix, start, end, got.body);
    if (
      start === floor ||
      limit >= EARLIER_WINDOW ||
      (inputsOf(w.messages) > 0 && w.messages.length >= windowMessages)
    )
      break;
    limit = EARLIER_STEPS.find((x) => x > limit) ?? EARLIER_WINDOW;
  }
  return {
    body: got.body,
    start,
    ...w,
    olderFrom: olderFromOf({ ...w, kept: w.messages.length, start, floor, before: end }),
  };
}
/** The page that ends at `end`, chosen from one Core answer served from `since` that holds [since, end) whole, exactly as a Core read per
 *  step would choose it (256 KiB, then at most EARLIER_WINDOW of record, the same stopping rules; recordLines and messagesFromWindow see
 *  what Core would have served from that start). A window that holds no message at all (tool output, metadata) is passed over and the
 *  window that ends at its olderFrom is tried next, within the same answer, until one holds a message, the floor is reached, or the
 *  answer's first whole line is; olderFrom is then the start of what was examined, so the next page goes on from there. Only the chosen
 *  window's text makes messages. -> readPageBack's answer and `first` (the answer's first whole line), or null when the answer doesn't
 *  hold [since, end) whole (a Core serving less, a record cut since, or no usable line boundary). A byte-exact answer may end inside a
 *  long JSON line: messagesFromWindow already turns a cut visible message into a bounded notice. */
function pageFromAnswer({ since, body, end, floor, windowMessages, parse }) {
  const all =
    Number.isSafeInteger(body.totalBytes) && body.totalBytes >= end
      ? recordLines(body.suffix, since, { end })
      : null;
  if (!all || Buffer.byteLength(all.text) !== end - all.from) return null;
  // [first, end) as exact record bytes, starting at a line boundary; its last line may be cut. Before first, only the cut first line.
  const first = all.from,
    bytes = Buffer.from(all.text, "utf8"),
    head = since === 0 ? "" : body.suffix.slice(0, body.suffix.indexOf("\n") + 1);
  // What Core would serve from s, up to the end of the line that crosses e (bytes past e only matter to recover a line cut at e).
  const serve = (s, e) => {
    const at = e - first,
      cut = bytes[at - 1] === 0x0a ? at : bytes.indexOf(0x0a, at) + 1 || bytes.length;
    // Keep the known newline before a line that starts exactly at s. Without it recordLines drops that first line as a cut prefix; a
    // message longer than every selected window could then be passed over without its notice ever being shown.
    if (s <= first) return [head + bytes.subarray(0, cut).toString("utf8"), since];
    const from = bytes[s - first - 1] === 0x0a ? s - 1 : s;
    return [bytes.subarray(from - first, cut).toString("utf8"), from];
  };
  let e = end,
    limit = EARLIER_STEPS[0];
  for (;;) {
    const s = Math.max(since, e - limit),
      [suffix, start] = serve(s, e),
      w = parse(suffix, start, e, body);
    if (!(
      s === since ||
      limit >= EARLIER_WINDOW ||
      (inputsOf(w.messages) > 0 && w.messages.length >= windowMessages)
    )) {
      limit = EARLIER_STEPS.find((x) => x > limit) ?? EARLIER_WINDOW;
      continue;
    }
    const olderFrom = olderFromOf({ ...w, kept: w.messages.length, start, floor, before: e });
    if (w.messages.length || olderFrom === undefined || (olderFrom <= first && since > floor))
      return { body, start, ...w, olderFrom, first };
    e = olderFrom;
    limit = EARLIER_STEPS[0];
  }
}
/** A page back from ONE Core read of up to MAX_SUFFIX: asked from end - MAX_SUFFIX (with untilBytes end), Core answers [since, end),
 *  all of it usable, where a read from just below end would ship up to MAX_SUFFIX past it only to be cut. An answer that doesn't hold it
 *  whole is read the old way instead (steppedPageBack). Arguments and answer as readPageBack's. */
async function wholePageBack(o) {
  const { end, floor, read, bounds } = o,
    since = Math.max(floor, end - MAX_SUFFIX),
    got = await read(since, end > since ? end : undefined);
  if (got.refused) return got;
  if (end > since) bounds.until = untilKept(got.body, since, end) === true;
  return pageFromAnswer({ ...o, since, body: got.body }) ?? steppedPageBack(o);
}
/** A page back near the record's end while its Core isn't known to keep untilBytes. Core ships min(MAX_SUFFIX, total - since) bytes
 *  for a read from since, so what one costs depends on how far since is from the record's end, not from `end`. When a read from
 *  end - EARLIER_WINDOW ships less than MAX_SUFFIX it is asked first: it holds every window the steps can choose, and it asks untilBytes
 *  end like every read whose window is chosen here, so a Core that keeps to the bound serves only that 1 MiB and its answer decides
 *  `bounds.until` as any successful answer does (an untilBytes that isn't the end asked is not relied on). Its page is used only when it
 *  holds a message; otherwise (a tool-only stretch, a line that starts before the read, an answer that isn't exact) the one read from
 *  end - MAX_SUFFIX follows (wholePageBack). Deeper in the record every read ships MAX_SUFFIX, so the near read isn't made; nor without
 *  `total` (a caller that doesn't know the record's size). -> { refused } | readPageBack's page | null (go on to wholePageBack) */
async function nearPageBack(o) {
  const { end, floor, total, read, bounds } = o,
    since = end - EARLIER_WINDOW;
  if (!Number.isSafeInteger(total) || since <= floor || total - since >= MAX_SUFFIX) return null;
  const got = await read(since, end);
  if (got.refused) return got;
  const kept = untilKept(got.body, since, end);
  bounds.until = kept === true;
  if (kept === null) return null;
  const page = pageFromAnswer({ ...o, since, body: got.body });
  return page?.messages.length ? page : null;
}
/** A page back: the newest whole lines ending at `end` (an olderFrom an earlier answer gave), never below `floor`. A read whose window
 *  is chosen here asks untilBytes, and `bounds.until` keeps whether the Core that serves this record kept to it in its last answer (only
 *  a successful answer's untilBytes decides; a refusal never does). Not known to keep it: near the record's end, the 1 MiB that ends at
 *  end when that costs less (nearPageBack); otherwise, or when that gives no message, one read of up to MAX_SUFFIX ending at end
 *  (wholePageBack), the window chosen here (pageFromAnswer). Known to: only the bytes the page needs, first [end - EARLIER_WINDOW, end),
 *  which holds every window the steps can choose; only when that holds no message at all, one more bounded read of what lies below it
 *  within MAX_SUFFIX of end, passed over the same way. An answer without the field (an older Core now) is used as served, and an
 *  untilBytes that isn't the end asked is not relied on (wholePageBack).
 *  read(since, until) -> { body } | { refused }: one Core read, checked by the caller (body.suffix, body.totalBytes, body.truncated),
 *  with untilBytes when `until` is given. parse(suffix, start, end, body) -> messagesFromWindow's { lines, rows, messages } for a suffix
 *  served from start, cut at end; throws when the record can't be read. total: the record's size from the identity read, so a read's
 *  cost is known before it is made. bounds: { until } kept per Core by the caller.
 *  -> { refused } | { body, start, lines, rows, messages, olderFrom } */
export async function readPageBack({
  end,
  floor,
  total,
  windowMessages,
  read,
  parse,
  bounds = {},
}) {
  const o = { end, floor, total, windowMessages, read, parse, bounds },
    since = Math.max(floor, end - EARLIER_WINDOW);
  if (bounds.until !== true || since >= end) return (await nearPageBack(o)) ?? wholePageBack(o);
  const got = await read(since, end);
  if (got.refused) return got;
  const kept = untilKept(got.body, since, end);
  bounds.until = kept === true;
  if (kept === null) return wholePageBack(o);
  const page = pageFromAnswer({ ...o, since, body: got.body });
  if (!page) return steppedPageBack(o);
  if (!kept || page.messages.length || page.olderFrom === undefined) return page;
  // Bounded and no message in reach: what lies below, within MAX_SUFFIX of end, in one more bounded read that ends at a line start (where
  // the examined lines began; or end, when the whole answer is one line's tail), so the line that crosses the first answer's start is
  // read whole.
  const below = Math.max(floor, end - MAX_SUFFIX),
    to = page.olderFrom >= page.first ? page.olderFrom : page.first < end ? page.first : end;
  if (below >= to) return page;
  const more = await read(below, to);
  if (more.refused) return more;
  const next =
    untilKept(more.body, below, to) === true &&
    pageFromAnswer({ ...o, since: below, body: more.body, end: to });
  if (!next) return to < end ? { ...page, olderFrom: to } : page;
  // Nothing there either: the next page goes on from that answer's first whole line, a line start, so it can be bounded too.
  return !next.messages.length && next.olderFrom !== undefined && next.olderFrom < next.first
    ? { ...next, olderFrom: next.first }
    : next;
}
// Core can't confirm a seat's native conversation yet (e.g. a live Codex process whose logs gave no thread id). Not slowness, not a change.
const identityPending = (x) =>
  x?.status === 409 &&
  ["expected_identity_unavailable", "record_identity_unverified"].includes(x.body?.error);
// Words: when OpenRig can't confirm the seat's conversation, say what still works; `terminal: true` lets a page offer its Terminal link.
const identityPendingAnswer = () => [
  409,
  {
    result: "unavailable",
    terminal: true,
    reason:
      "OpenRig can't confirm this agent's conversation right now, so it isn't shown. You can still send it a message, and its Terminal shows what it's doing.",
  },
];
// error: Core's own code when it gave one (a short word only), or box-chat's for a page back, so Studio can tell a change from a passing failure.
const recordError = (
  status,
  g = null,
  error = typeof g?.body?.error === "string" && /^[a-z_]{1,40}$/.test(g.body.error)
    ? g.body.error
    : null,
) => [
  status === 400 || status === 409 ? status : 503,
  {
    result: "unavailable",
    reason:
      status === 409
        ? "The original conversation changed or couldn't be confirmed. Existing work is kept."
        : "This machine can't confirm the original conversation with its current OpenRig. Existing work is kept.",
    ...(error ? { error } : {}),
  },
];
function claudeTurns(records, sessionId) {
  const byId = new Map();
  for (const row of records)
    if (typeof row.uuid === "string" && row.uuid)
      byId.set(row.uuid, byId.has(row.uuid) ? null : row);
  const primary = (row) =>
    row &&
    row.sessionId === sessionId &&
    row.isSidechain !== true &&
    row.isMeta !== true &&
    byId.get(row.uuid) === row;
  const hasToolResult = (row) =>
    Array.isArray(row.message?.content) &&
    row.message.content.some((c) => c?.type === "tool_result");
  const rootOf = (row) => {
    const seen = new Set();
    let promptId;
    for (let current = row; current; current = byId.get(current.parentUuid)) {
      if (!primary(current) || seen.has(current.uuid)) return null;
      seen.add(current.uuid);
      if (current.type === "user") {
        if (
          typeof current.promptId !== "string" ||
          !current.promptId ||
          (promptId && promptId !== current.promptId)
        )
          return null;
        promptId = current.promptId;
        if (!hasToolResult(current)) return current;
      }
    }
    return null;
  };
  return (row) => {
    const root = rootOf(row);
    return {
      kind: row.isMeta === true ? "context" : row.type === "user" ? "input" : "message",
      ...(primary(row) ? { messageId: row.uuid } : {}),
      ...(root
        ? {
            turnId: "claude-prompt:" + root.promptId,
            turnInputComplete: true,
            turnProof: "claude-parent-chain",
          }
        : {}),
      ...(row.type === "assistant" && ["end_turn", "tool_use"].includes(row.message?.stop_reason)
        ? { phase: row.message.stop_reason === "end_turn" ? "final_answer" : "commentary" }
        : {}),
    };
  };
}
// Core error text can include native/account material. Project only known reason codes and response facts.
const sendReasons = {
  typing_guard_enabled: "The agent's input is held.",
  guard_target_unknown: "The target conversation could not be confirmed.",
  guard_target_changed: "The target conversation changed while this send was checked.",
  expected_identity_mismatch: "The original conversation no longer matches.",
  expected_identity_unavailable: "The original conversation could not be confirmed.",
  invalid_expected_identity: "The expected conversation identity was invalid.",
  caller_cancelled: "The caller cancelled the send.",
  delivery_identity_conflict: "The delivery identity does not match this target.",
  session_missing: "The target session was not found.",
  draft_input_busy: "The target has unfinished input.",
  draft_input_unknown: "The target's input could not be read.",
  draft_input_changed: "The target's input changed during the send check.",
  draft_hold_expired: "The input hold expired before delivery completed.",
  draft_wake_superseded: "This wake was superseded by a newer one.",
  override_input_present: "Input is already present at the target.",
  override_input_unknown: "The target's input could not be confirmed.",
  target_needs_input: "The target is waiting for input.",
  target_activity_unknown: "The target's activity could not be confirmed.",
  target_runtime_not_running: "The target runtime is not running.",
  target_runtime_unverified: "The target runtime could not be verified.",
  target_runtime_conflict: "The target runtime has a conflicting identity.",
  transport_unavailable: "The send transport is unavailable.",
  tmux_unavailable: "The terminal transport is unavailable.",
  retained_quota_full: "The retained-message limit is full.",
  mid_work: "The target is busy.",
  invalid_wait_for_idle: "The wait-for-idle request was invalid.",
  invalid_dangerously_interact: "The input override request was invalid.",
  dangerously_interact_requires_reason: "The input override request was missing its reason.",
  wait_for_idle_timeout: "The wait for the target to become idle timed out.",
  prompt_override_audit_unavailable: "The input override could not be recorded.",
  invalid_submit_only: "The submit-only request was invalid.",
  staged_mismatch: "The staged input no longer matches.",
  pane_in_mode: "The target terminal is in a mode that prevents input.",
  delivery_indeterminate: "OpenRig could not determine whether delivery completed.",
  delivery_already_attempted: "OpenRig reports an earlier delivery attempt.",
  delivery_in_progress: "OpenRig reports delivery still in progress.",
  submit_failed: "OpenRig could not confirm the input submission.",
  send_failed: "OpenRig could not confirm the send.",
};
// Why Core held a message (outcome 'retained'), for a person: the target's input or runtime guard, never a cross-rig rule.
const heldWhy = {
  draft_input_busy: "it has unsent text in its input",
  draft_input_changed: "it has unsent text in its input",
  override_input_present: "it has unsent text in its input",
  target_needs_input: "it's waiting on a question",
  wait_for_idle_timeout: "it stayed busy",
  draft_input_unknown: "OpenRig couldn't confirm its input is free",
  override_input_unknown: "OpenRig couldn't confirm its input is free",
  target_activity_unknown: "OpenRig couldn't confirm its input is free",
  target_runtime_unverified: "OpenRig couldn't confirm its input is free",
  target_runtime_not_running: "it isn't running",
  target_runtime_conflict: "its runtime didn't match",
  session_missing: "its session wasn't found",
  tmux_unavailable: "its terminal isn't reachable",
};
function sendResponse(sent) {
  const code =
    typeof sent.body?.reason === "string" && Object.hasOwn(sendReasons, sent.body.reason)
      ? sent.body.reason
      : null;
  const httpStatus = sent.received ? sent.responseStatus : null;
  const statusWord =
    { 401: " (unauthorized)", 403: " (forbidden)", 404: " (not found)", 409: " (conflict)" }[
      httpStatus
    ] || "";
  return {
    facts: {
      httpStatus,
      reasonCode: code,
      reportedSent: typeof sent.body?.sent === "boolean" ? sent.body.sent : null,
    },
    summary:
      (code ? sendReasons[code] : "A safe specific reason is not available.") +
      " " +
      (httpStatus
        ? `OpenRig returned HTTP ${httpStatus}${statusWord}.`
        : "No readable send response was received."),
  };
}
// A Claude Code paste envelope around exactly one whole request (its marker with a message id): the request's own text, else null.
// Quoted, partial or nested envelopes stay as they are, so they never carry a request identity.
function pastedRequest(content) {
  const pasted =
    /^\s*<pasted_content id="([0-9]+)">\r?\n([\s\S]*)\r?\n<\/pasted_content(?: id="\1")?>\s*$/.exec(
      content,
    );
  return pasted && !/<\/?pasted_content\b/.test(pasted[2]) && requestMarker(pasted[2])?.messageId
    ? pasted[2]
    : null;
}
// rows, when given, receives each message's line (its index in the window's lines after a cut first line), in the order they're made.
// base, when given, is the record offset of the first line read: a message with no native id is then named by its line's place in the
// record, so the same message keeps its id whichever window reads it (a window's index would change as the window moves).
function nativeMessages(suffix, runtime, fromStart, sessionId, focusRequest, legacy, rows, base) {
  const lines = suffix.split("\n");
  if (!fromStart) lines.shift(); // a byte window may start inside a UTF-8/JSON record
  const offsets = Number.isSafeInteger(base) ? [] : null;
  if (offsets) {
    let o = base;
    for (const l of lines) {
      offsets.push(o);
      o += Buffer.byteLength(l) + 1;
    }
  }
  const unnamed = (i, role, text) => (offsets ? [runtime, sessionId, offsets[i]] : [i, role, text]);
  const messages = [],
    startedTurns = new Set(),
    records = [];
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      if (i === lines.length - 1 && !suffix.endsWith("\n")) break;
      throw Error("record unreadable");
    }
    records.push({ row, i });
  }
  const claude =
    runtime === "claude-code"
      ? claudeTurns(
          records.map((r) => r.row),
          sessionId,
        )
      : null;
  for (const { row, i } of records) {
    if (
      legacy &&
      runtime === "claude-code" &&
      ["user", "assistant"].includes(row.type) &&
      row.sessionId !== sessionId
    )
      throw Error("record identity mismatch");
    if (
      runtime === "codex" &&
      row.type === "event_msg" &&
      row.payload?.type === "task_started" &&
      typeof row.payload.turn_id === "string"
    )
      startedTurns.add(row.payload.turn_id);
    // A message that reached Claude Code while a turn was running is recorded ONLY as a queued_command attachment (Claude Code 2.1.314):
    // {type:"attachment", attachment:{type:"queued_command", prompt, humanTurn, ...}}, and folded into
    // that turn; there is no user text entry for it, though the agent answers it. So it's the person's turn here, read from the
    // attachment only (its queue-operation rows carry the same text and are never read), and only a human one on this conversation.
    if (runtime === "claude-code" && row.type === "attachment") {
      const a = row.attachment;
      if (
        a?.type !== "queued_command" ||
        a.humanTurn !== true ||
        typeof a.prompt !== "string" ||
        !a.prompt.trim() ||
        row.isSidechain === true
      )
        continue;
      if (sessionId && row.sessionId !== sessionId) continue;
      const at = [a.timestamp, row.timestamp].find(
        (t) => typeof t === "string" && Number.isFinite(Date.parse(t)),
      );
      const uuid = typeof row.uuid === "string" && row.uuid ? row.uuid : null;
      // It belongs to the turn its own parent chain proves (the running prompt it was folded into): it then
      // counts in that turn's markers or unlinked inputs, so the answer covering it is never linked to the earlier request alone.
      const proven = claude(row),
        turn =
          proven.turnProof === "claude-parent-chain"
            ? {
                turnId: proven.turnId,
                turnInputComplete: proven.turnInputComplete,
                turnProof: proven.turnProof,
              }
            : {};
      // A long send delivered mid-turn is a paste too: the same conservative envelope rule as a typed turn's, only on a proven turn.
      const unwrapped = turn.turnProof ? pastedRequest(a.prompt) : null;
      const message = {
        id: "m-" + hash(uuid ? [runtime, uuid] : unnamed(i, "user", a.prompt)).slice(0, 24),
        from: "user",
        text: stripVTControlCharacters(unwrapped ?? a.prompt),
        ...(at ? { at } : {}),
        native: {
          kind: "input",
          ...(uuid ? { messageId: uuid } : {}),
          queued: true,
          ...turn,
          ...(unwrapped !== null ? { inputWrapper: "claude-pasted-content" } : {}),
        },
      };
      if (Buffer.byteLength(message.text) > EARLIER_WINDOW)
        Object.assign(message, {
          skipped: "too_long",
          bytes: Buffer.byteLength(message.text),
          text: "",
        });
      messages.push(message);
      rows?.push(i);
      continue;
    }
    const m =
      runtime === "codex" && row.type === "response_item" && row.payload?.type === "message"
        ? row.payload
        : runtime === "claude-code" && ["user", "assistant"].includes(row.type)
          ? row.message
          : null;
    const role = m?.role ?? (runtime === "claude-code" ? row.type : null);
    if (!m || !["user", "assistant"].includes(role)) continue;
    let content =
      typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content
              .filter(
                (x) =>
                  ["text", "input_text", "output_text"].includes(x?.type) &&
                  typeof x.text === "string",
              )
              .map((x) => x.text)
              .join("\n")
          : "";
    if (content) {
      const metadata = m.internal_chat_message_metadata_passthrough;
      const kinds = metadata?.content_item_kinds;
      // Only explicit native context kinds establish context. user.text also carries
      // OpenRig startup input, so it does not establish a human request's origin.
      const context =
        role === "user" &&
        Array.isArray(kinds) &&
        kinds.length > 0 &&
        kinds.every((k) =>
          ["agents_md.instructions", "environments.environment_context"].includes(k),
        );
      const native =
        runtime === "codex"
          ? {
              kind: context ? "context" : role === "user" ? "input" : "message",
              ...(typeof m.id === "string" ? { messageId: m.id } : {}),
              ...(typeof metadata?.turn_id === "string"
                ? {
                    turnId: metadata.turn_id,
                    turnInputComplete: fromStart || startedTurns.has(metadata.turn_id),
                  }
                : {}),
              ...(["commentary", "final_answer"].includes(m.phase) ? { phase: m.phase } : {}),
            }
          : claude
            ? claude(row)
            : null;
      if (
        runtime === "claude-code" &&
        role === "user" &&
        native?.turnProof === "claude-parent-chain"
      ) {
        const unwrapped = pastedRequest(content);
        if (unwrapped !== null) {
          content = unwrapped;
          native.inputWrapper = "claude-pasted-content";
        }
      }
      const message = {
        id:
          "m-" +
          hash(native?.messageId ? [runtime, native.messageId] : unnamed(i, role, content)).slice(
            0,
            24,
          ),
        from: role === "user" ? "user" : "agent",
        text: stripVTControlCharacters(content),
        ...(typeof row.timestamp === "string" && Number.isFinite(Date.parse(row.timestamp))
          ? { at: row.timestamp }
          : {}),
        ...(native ? { native } : {}),
      };
      if (Buffer.byteLength(message.text) > EARLIER_WINDOW)
        Object.assign(message, {
          skipped: "too_long",
          bytes: Buffer.byteLength(message.text),
          text: "",
        });
      messages.push(message);
      rows?.push(i);
    }
  }
  // Absorbed queued inputs and ordinary user turns are separate transcript paths. source_uuid and delivery_id identify queue
  // operations, not plain user rows. Keep each attachment's own message id; equal text can be a later, independent answer.
  const linked = linkRequestMessages(messages),
    recent = new Set(linked.slice(-200));
  if (focusRequest)
    for (const message of linked.filter((m) => m.request?.id === focusRequest).slice(-200))
      recent.add(message);
  return linked.filter((m) => recent.has(m));
}
/** Read a bounded record window. A long JSON line can straddle several windows without ever being whole in one of them. Once its
 * beginning enters a page, use Core's already bounded suffix (at most 8 MiB) to identify it; an oversized visible message becomes one
 * small marker at that position. Tool results and metadata still make no chat row. Nothing from the large body is retained in the marker. */
export function messagesFromWindow(
  suffix,
  start,
  { end, total, truncated = false, runtime, sessionId, focus = null, legacy = false } = {},
) {
  const lines = recordLines(suffix, start, { end, total, truncated }),
    rows = [];
  let messages = nativeMessages(
    start === 0 ? lines.text : "\n" + (lines?.text ?? ""),
    runtime,
    start === 0,
    sessionId,
    focus,
    legacy,
    rows,
    lines?.from,
  );
  if (!lines?.text || lines.text.endsWith("\n")) return { lines, rows, messages };
  const at = lines.text.lastIndexOf("\n") + 1,
    raw = start === 0 ? suffix : suffix.slice(suffix.indexOf("\n") + 1),
    lineAt = lines.from + Buffer.byteLength(lines.text.slice(0, at));
  const tail = raw.slice(at),
    nl = tail.indexOf("\n"),
    line = nl < 0 ? tail : tail.slice(0, nl);
  // Only recover a line cut by this page's end, not a whole final line nativeMessages already read.
  if (line.length <= lines.text.length - at || Buffer.byteLength(line) <= EARLIER_WINDOW)
    return { lines, rows, messages };
  let recovered = [];
  if (nl >= 0 || !truncated) {
    try {
      recovered = nativeMessages(
        line + "\n",
        runtime,
        true,
        sessionId,
        null,
        legacy,
        undefined,
        lineAt,
      );
    } catch {
      /* a still incomplete write */
    }
  }
  // A single visible text field can itself exceed Core's 8 MiB response. Its ordinary native header still identifies it cheaply.
  // Do not mistake a tool_result, tool_use, thinking or progress body for a chat message.
  if (!recovered.length && nl < 0 && truncated) {
    const head = line.slice(0, 4096),
      role = /"role"\s*:\s*"(user|assistant)"/.exec(head)?.[1];
    const content = /"content"\s*:\s*([\s\S]*)/.exec(head)?.[1] ?? "";
    const visible = /^(?:"|\[\s*\{\s*"type"\s*:\s*"(?:text|input_text|output_text)")/.test(content);
    if (role && visible)
      recovered = [
        {
          id: "m-" + hash([runtime, sessionId, lineAt]).slice(0, 24),
          from: role === "user" ? "user" : "agent",
          text: "",
          skipped: "too_long",
          bytesAtLeast: Math.max(EARLIER_WINDOW + 1, Buffer.byteLength(line) - 3),
        },
      ];
  }
  if (recovered.length) {
    messages = [...messages, ...recovered].slice(-200);
    const index = lines.text.slice(0, at).split("\n").length - 1;
    rows.push(...recovered.map(() => index));
  }
  return { lines, rows, messages };
}
/** Who sent what from Studio, so a read can label a person's own message. Core's send adds no author to the typed text, so a Studio send
 * lands as a plain user turn. Each entry is { by, conv, sha, at }: the verified sender, the conversation it went to, a sha256 of the trimmed
 * text, and the time taken just BEFORE the send. Kept per seat, newest 200 for 7 days (also cut on read). With a folder it survives
 * restarts (one 0600 JSON file per seat); without one it lives in memory. The text itself is never kept. */
export function createSendLog(
  dir = null,
  { keep = 200, keepMs = 7 * 86400_000, now = Date.now } = {},
) {
  const mem = new Map();
  const file = (seat) => path.join(dir, `${hash([seat]).slice(0, 32)}.json`);
  const load = (seat) => {
    let v = mem.get(seat) || [];
    if (dir)
      try {
        v = JSON.parse(readFileSync(file(seat), "utf8"));
      } catch {
        v = [];
      }
    const cutoff = now() - keepMs;
    return Array.isArray(v) ? v.filter((e) => Date.parse(e?.at) >= cutoff) : [];
  };
  return {
    list: load,
    record(seat, entry) {
      const list = [
        ...load(seat),
        { by: entry.by, conv: entry.conv, sha: textSha(entry.text), at: entry.at },
      ].slice(-keep);
      if (!dir) return void mem.set(seat, list);
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const t = `${file(seat)}.${process.pid}.tmp`;
        writeFileSync(t, JSON.stringify(list), { mode: 0o600 });
        renameSync(t, file(seat));
      } catch {}
    },
  };
}
const textSha = (text) => createHash("sha256").update(String(text).trim()).digest("hex");
// A send shows up in the record seconds after it's typed, or later when the agent is busy and the input waits its turn. Past this window an
// entry the read never consumed (it scrolled out, or the send never arrived) expires, so it can't claim a later identical message.
export const OWN_SEND_WINDOW_MS = 30 * 60_000;
// A conversation read's window: widened in these steps until it holds the person's latest input and this many messages (8 MiB is the
// record APIs' cap per read).
export const WINDOW_STEPS = [256 * 1024, 1024 * 1024, 4 * 1024 * 1024, 8 * 1024 * 1024],
  MAX_WINDOW = 8 * 1024 * 1024,
  WINDOW_MESSAGES = 12;
// A long send reaches a Claude Code seat as a paste, which its record wraps in whole-line <pasted_content> tags. The person's text is the
// same, so a turn is also compared with those whole-line tags removed (a tag inside a line, a person quoting one, stays).
const PASTE_TAG_LINE = /^[ \t]*<\/?pasted_content(?: id="[^"\n]{1,64}")?>[ \t]*\r?(?:\n|$)/gm;
const unwrapPaste = (text) => String(text).replace(PASTE_TAG_LINE, "");
/** Marks a user turn { by } when its exact (trimmed) text matches a send logged to THIS conversation and the turn was recorded at or after
 * the send began and within OWN_SEND_WINDOW_MS of it. Each send marks one turn at most, the earliest that fits. A turn typed before the
 * send, in another conversation, or without a time stays unattributed: no guessing. A first send, made before the agent had any
 * conversation (conv null), belongs to the conversation it started, under the same text, time and window rules. */
export function markOwnSends(messages, sends, conversation, windowMs = OWN_SEND_WINDOW_MS) {
  const open = sends
    .filter((e) => (e.conv === conversation || e.conv === null) && typeof e.by === "string")
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  for (const m of messages) {
    if (m.from !== "user" || m.kind === "context" || typeof m.at !== "string") continue;
    const sha = textSha(m.text),
      bare = textSha(unwrapPaste(m.text)),
      t = Date.parse(m.at);
    const i = open.findIndex(
      (e) =>
        (e.sha === sha || e.sha === bare) &&
        Date.parse(e.at) <= t &&
        t - Date.parse(e.at) <= windowMs,
    );
    if (i >= 0) {
      m.by = open[i].by;
      open.splice(i, 1);
    }
  }
  return messages;
}

export function createBoxChat({
  daemon,
  gate,
  settings,
  bearer = "",
  writes = false,
  fetchImpl = fetch,
  onAccepted,
  sendLog = createSendLog(),
  // Bounded so a Core serving many rigs isn't flooded: three reads at a time; a cold roster waits up to 12 s, a warm one 1.5 s, and the
  // discovery roster is shared for 20 s, so background reads keep well under half of the Core's time.
  rosterWarmWaitMs = 1500,
  rosterColdWaitMs = 12000,
  rosterShareMs = 20000,
  rigKeepMs = 10 * 60_000,
  rigReads = 3,
  // Single-rig: a conversation READ may reuse the roster this long (0 = never). See singleRigRead below.
  readReuseMs = 5000,
  // A conversation read widens its window until it holds the person's latest input and this many messages (see WINDOW_STEPS).
  windowMessages = WINDOW_MESSAGES,
  // A paired machine's agent, once found (which rig on that machine holds the seat), is kept this long, so a Conversation's session list,
  // its record and every poll after them don't scan that machine's rigs again. Core still checks the node on each history read.
  remoteNodeKeepMs = 60_000,
}) {
  // A send that was accepted: the host's own hook when it passes one; nothing more here.
  const accepted = onAccepted || (() => {});
  async function call(path, init = {}, timeoutMs = CALL_TIMEOUT_MS) {
    try {
      const r = await fetchImpl(daemon + path, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "content-type": "application/json",
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          ...init.headers,
        },
      });
      let body;
      try {
        body = await r.json();
      } catch {
        return { status: 503, body: null, received: true, responseStatus: r.status };
      }
      return { status: r.status, body, received: true, responseStatus: r.status };
    } catch {
      return { status: 503, body: null, received: false };
    }
  }
  // A rig's agents, as box-chat lists them; null when its nodes can't be read.
  async function rigAgents(rigId, timeoutMs) {
    const got = await call(`/api/rigs/${encodeURIComponent(rigId)}/nodes`, {}, timeoutMs);
    if (got.status !== 200 || !Array.isArray(got.body)) return null;
    return got.body.filter(
      (n) =>
        n.rigId === rigId &&
        runtimes.has(n.runtime) &&
        SEAT.test(n.canonicalSessionName || "") &&
        typeof n.nodeId === "string",
    );
  }
  // settings().agentRigs === "all" (off by default): the roster also lists every other rig this box's Core serves, one group per rig
  // after the lead's. The lead stays the default; keys stay hash(nodeId), unique across rigs. Another rig that can't be read is its own
  // group with why, never a failure of the lead's. A fresh identity re-check (find, with the agent's own rig) reads the lead's rig and, only
  // when the agent isn't there, that one rig: never every rig.
  let leadKeys = new Set(); // the lead rig's keys at the last roster read
  // The last full all-rigs discovery (roster below), for the host process only; and the settings it was read under, so a settings change
  // (another lead, all-rigs off) never serves the old one.
  let lastDiscovery = null;
  const settingsKey = (config) =>
    JSON.stringify([daemon, config?.lead ?? null, config?.agentRigs ?? null]);
  let swept = false; // a full all-rigs roster has completed once (only that first sweep may wait cold)
  // Other rigs' background reads: one per rig at a time, at most rigReads across rigs (the lead's reads never wait on these).
  const rigCache = new Map(); // rigId -> { nodes, at, failed, flight }
  const rigEntry = (id) => {
    let c = rigCache.get(id);
    if (!c) rigCache.set(id, (c = { nodes: null, at: 0, failed: false, flight: null }));
    return c;
  };
  let running = 0;
  const waiting = [];
  const slot = () =>
    new Promise((ok) => {
      if (running < rigReads) {
        running++;
        ok();
      } else waiting.push(ok);
    });
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else running--;
  };
  function rigRead(id) {
    const c = rigEntry(id);
    return (c.flight ??= (async () => {
      await slot();
      try {
        const nodes = await rigAgents(id);
        if (nodes) {
          c.nodes = nodes;
          c.at = Date.now();
          c.failed = false;
        } else c.failed = true;
      } finally {
        release();
        c.flight = null;
      }
    })());
  }
  async function roster(find, ownRig) {
    const config = settings();
    if (!config || !SEAT.test(config.lead || ""))
      throw new Error("This app's agent isn't configured yet.");
    const rigName = config.lead.split("@")[1],
      rigs = await call("/api/rigs");
    const list = Array.isArray(rigs.body) ? rigs.body : rigs.body?.rigs;
    const matches = list?.filter((r) => r.name === rigName);
    if (rigs.status !== 200 || !matches || matches.length !== 1)
      throw new Error("The Studio's team couldn't be read.");
    const rigId = matches[0].id,
      leadNodes = await rigAgents(rigId);
    if (!leadNodes && config.agentRigs !== "all")
      throw new Error("The Studio's agents couldn't be read.");
    const lead = leadNodes ?? [];
    const keyOf = (n) => "agent-" + hash(n.nodeId).slice(0, 24);
    leadKeys = new Set(lead.map(keyOf));
    const want =
      config.agentRigs === "all" && !(find && leadKeys.has(find))
        ? list
            .filter(
              (r) =>
                r &&
                r.id !== rigId &&
                typeof r.id === "string" &&
                r.id &&
                typeof r.name === "string" &&
                r.name &&
                (!find || !ownRig || r.name === ownRig),
            )
            .sort((a, b) => a.name.localeCompare(b.name))
        : [];
    // A hard per-rig wait would leave many rigs 'couldn't be read' on a loaded Core, and the re-reads would starve the lead's own
    // tiles. So every other rig has ONE background /nodes read at a time (the ordinary call timeout),
    // at most rigReads across rigs and never queued with the lead's own reads, and keeps its last good nodes. A roster waits briefly for
    // this round (longer only while some rig was never read) and serves what it has: fresh, else the rig's last good (stale), else a group
    // with why, never absent. A late read fills that rig in on the next roster. A scoped identity re-check (find) reads its rig fresh.
    const startedAt = Date.now();
    let settledOthers;
    if (find) {
      settledOthers = await Promise.all(
        want.map(async (r) => {
          const nodes = await rigAgents(r.id);
          if (nodes) {
            const c = rigEntry(r.id);
            c.nodes = nodes;
            c.at = Date.now();
            c.failed = false;
          }
          return { rig: r.name, nodes, why: nodes ? null : "This rig's agents couldn't be read." };
        }),
      );
    } else {
      const reads = want.map((r) => rigRead(r.id));
      // Only the FIRST full sweep waits up to rosterColdWaitMs for rigs it has never read. After it, a
      // never-read rig (a Core can have stopped or hung rigs) shows 'still being read' at once while the others serve; it never slows a load.
      const cold = !swept && want.some((r) => !rigEntry(r.id).nodes);
      let timer;
      await Promise.race([
        Promise.all(reads),
        new Promise((ok) => {
          timer = setTimeout(ok, cold ? rosterColdWaitMs : rosterWarmWaitMs);
        }),
      ]).finally(() => clearTimeout(timer));
      settledOthers = want.map((r) => {
        const c = rigEntry(r.id),
          fresh = c.nodes && c.at >= startedAt,
          kept = c.nodes && Date.now() - c.at < rigKeepMs;
        if (fresh || kept)
          return {
            rig: r.name,
            nodes: c.nodes,
            ...(fresh ? {} : { stale: true, readAt: new Date(c.at).toISOString() }),
          };
        // A rig whose last read failed (including a hang that hit the call timeout) says so while its retry runs.
        return {
          rig: r.name,
          nodes: null,
          why: c.failed
            ? "This rig's agents couldn't be read."
            : "This rig's agents are still being read.",
        };
      });
      swept = true;
    }
    // The full all-rigs discovery just read, kept for the host process (discovery() below): only what this roster already holds, the
    // lead's nodes and each other rig's as served (fresh, or its last good with its read time, or none with failed). A scoped identity
    // re-check (find) is never recorded: it reads one rig, not the inventory.
    if (!find && config.agentRigs === "all") {
      const at = Date.now();
      lastDiscovery = {
        key: settingsKey(config),
        at,
        rigs: [
          {
            rigId,
            rigName,
            nodes: leadNodes,
            at: leadNodes ? at : null,
            stale: false,
            failed: !leadNodes,
          },
          ...want.map((r, i) => {
            const o = settledOthers[i],
              c = rigEntry(r.id);
            return {
              rigId: r.id,
              rigName: r.name,
              nodes: o.nodes,
              at: o.nodes ? c.at : null,
              stale: !!o.stale,
              failed: !o.nodes,
            };
          }),
        ],
      };
    }
    const nodes = [...lead, ...settledOthers.flatMap((o) => o.nodes ?? [])];
    const expected = new Map(
      nodes
        .filter(
          (n) => boundRuntimes.has(n.runtime) && typeof n.resumeToken === "string" && n.resumeToken,
        )
        .map((n) => [
          keyOf(n),
          {
            nodeId: n.nodeId,
            sessionName: n.canonicalSessionName,
            runtime: n.runtime,
            nativeId: n.resumeToken,
          },
        ]),
    );
    const agentOf = (n) => ({
      key: keyOf(n),
      seat: n.canonicalSessionName,
      nodeId: n.nodeId,
      logicalId: n.logicalId,
      rigId: n.rigId,
      // The seat's pod as Core records it (null: in no pod), passed through only when Core says, so Studio never reads a pod out of a name.
      ...(Object.prototype.hasOwnProperty.call(n, "podNamespace")
        ? { pod: typeof n.podNamespace === "string" && n.podNamespace ? n.podNamespace : null }
        : {}),
      runtime: n.runtime,
      state: n.sessionStatus,
      // A resume handle is native conversation identity, not a provider credential. Never return its raw value.
      conversation:
        typeof n.resumeToken === "string" && n.resumeToken
          ? hash([n.nodeId, n.runtime, n.canonicalSessionName, n.resumeType, n.resumeToken])
          : null,
      available:
        n.sessionStatus === "running" &&
        !["mismatch", "missing", "ambiguous"].includes(n.identityVerdict?.verdict),
      // Core's outcome for the CURRENT occupant's start (resumed, fresh, forked, rebuilt, failed), so a changed conversation can say what
      // happened. Only a known word passes; anything else is null and the panel keeps its generic line.
      continuity: CONTINUITY.has(n.continuityOutcome) ? n.continuityOutcome : null,
      // All-rigs discovery already read these Core fields. Keep activity fresh without repeating slow About inventory reads.
      ...(config.agentRigs === "all"
        ? {
            activity: {
              state: ["working", "idle", "needs-input", "unknown"].includes(
                n.activityState?.display,
              )
                ? n.activityState.display
                : null,
              at: n.lastActivity ?? n.lastActivityAt ?? null,
            },
          }
        : {}),
    });
    const agents = nodes.map(agentOf);
    const groups =
      config.agentRigs === "all"
        ? [
            {
              group: "Your team",
              rig: rigName,
              agents: lead.map(agentOf),
              ...(leadNodes ? {} : { why: "This rig's agents couldn't be read." }),
            },
            ...settledOthers.map((o) => ({
              group: o.rig,
              rig: o.rig,
              agents: (o.nodes ?? []).map(agentOf),
              ...(o.nodes ? (o.stale ? { stale: true, readAt: o.readAt } : {}) : { why: o.why }),
            })),
          ]
        : [{ group: "Your team", agents }];
    const defaults = {},
      unavailableDefaults = {};
    for (const [app, seat] of Object.entries({ "*": config.lead, ...config.appAgents })) {
      const found = agents.filter((a) => a.seat === seat);
      if (found.length === 1) defaults[app] = found[0].key;
      else unavailableDefaults[app] = "This app's default agent isn't available on this machine.";
    }
    return { config, agents, groups, defaults, unavailableDefaults, expected };
  }
  // A Core serving many rigs makes an all-rigs roster many Core calls. The LEADING roster of a
  // request is shared: one read in flight at a time, reused for rosterShareMs after it lands. Outside that window a lead-rig agent's
  // conversation reads /api/rigs and the lead's /nodes only, as before. The identity re-checks after a read and before a send stay fresh.
  // Single-rig settings read fresh every time, as before.
  // All-rigs: the discovery roster is shared for rosterShareMs (identity is re-checked fresh by every read and send, scoped to its rig).
  let sharedRoster = null,
    lastRoster = null; // lastRoster: the newest full snapshot that completed (its entry, so recoveries patch it too)
  function leadingRoster(find) {
    if (settings()?.agentRigs !== "all") return roster();
    if (sharedRoster && !sharedRoster.pending && Date.now() - sharedRoster.at < rosterShareMs)
      return sharedRoster.p;
    // A lead-rig conversation never waits on a cold full read in flight; it takes its own 2-call path.
    if (find && leadKeys.has(find)) return roster(find);
    if (sharedRoster?.pending) return sharedRoster.p;
    const entry = { at: 0, pending: true, p: null };
    entry.p = roster().finally(() => {
      entry.pending = false;
      entry.at = Date.now();
    });
    entry.p.then(
      () => {
        lastRoster = entry;
      },
      () => {
        if (sharedRoster === entry) sharedRoster = null;
      },
    ); // a failure is never shared after it lands
    sharedRoster = entry;
    return entry.p;
  }
  // Single-rig settings: a conversation READ reuses the roster for readReuseMs. The roster is discovery only for a read: the read's own
  // generation-record-expected check (expected node, runtime and native id) confirms who it is, as in the all-rigs reuse above. A polled
  // conversation otherwise costs /api/rigs + the lead's /nodes on every read (about half of each read).
  // Sends, the roster, other agents and Terminal stay fresh. A read made from a reused roster that isn't a plain 200 (an agent that
  // stopped, a changed conversation, an identity Core can't confirm) is answered again from a fresh roster, so no refusal comes from it.
  // This leans on Core: its generation-record-expected route itself refuses an occupant that stopped or can't be verified (Core's
  // expected-conversation check), so a reused roster's stale 'available' becomes a refusal here and the read is redone fresh.
  // Known: for up to readReuseMs after studio.json changes, a read's 'You' address uses the reused roster's customer.
  let singleRead = null;
  const windowFrom = new Map(); // seat + generation -> { start: the offset whose window sufficed, input: whether it held a person's input } (newest 200)
  const earlierFrom = new Map(); // machine + node + session + generation -> the offset whose earlier-session window sufficed (newest 200)
  // machine -> { until }: whether that machine's Core kept to untilBytes in its last page-back answer (readPageBack's bounds)
  const recordBounds = new Map();
  const boundsOf = (machine) => {
    if (!recordBounds.has(machine)) recordBounds.set(machine, {});
    return recordBounds.get(machine);
  };
  const remoteNodes = new Map(); // machine + seat -> { at, node }: where a paired machine's seat was found (remoteNodeKeepMs)
  function singleRigRead() {
    if (singleRead && (singleRead.pending || Date.now() - singleRead.at < readReuseMs))
      return singleRead.p;
    const entry = { at: 0, pending: true, p: null };
    entry.p = roster().finally(() => {
      entry.pending = false;
      entry.at = Date.now();
    });
    entry.p.catch(() => {
      if (singleRead === entry) singleRead = null;
    }); // a failure is never reused
    singleRead = entry;
    return entry.p;
  }
  async function handle(req, verb, body, options = {}) {
    const read =
      readReuseMs > 0 &&
      req.method === "GET" &&
      settings()?.agentRigs !== "all" &&
      verb !== "roster" &&
      verb !== "others" &&
      !verb.includes("/");
    if (!read) return handleOnce(req, verb, body, options, false);
    // An attempt that already re-checked identity from a fresh roster (the legacy record path) has the authoritative answer: kept as is.
    const state = { fresh: false },
      first = await handleOnce(req, verb, body, options, true, state);
    return first[0] === 200 || first[0] === 403 || state.fresh
      ? first
      : handleOnce(req, verb, body, options, false);
  }
  // A Core without a route answers its generic not-found: a JSON 404 {"error": "not_found", "path": …} (seen on Core 0.7.24 and 0.7.26),
  // or, from something in front of it, a 404 that isn't JSON. Only that is "not supported". Core's own 404s from a read it has carry their
  // own code (node_not_found, record_gone, …): those, and anything else that fails, are unreadable and say supported: true, so Studio tells
  // the person instead of showing nothing.
  const routeMissing = (g) =>
    (g.status === 404 || g.responseStatus === 404) &&
    (g.body === null || typeof g.body !== "object" || g.body.error === "not_found");
  // A home Core whose read-through doesn't forward a path answers 403 read_through_path_not_allowed: for that machine's agents, the same
  // "not supported" as a missing route (a Core can forward /api/ps and the nodes list but not the history reads).
  const notForwarded = (g) => g.status === 403 && g.body?.error === "read_through_path_not_allowed";
  const unsupported = (g) => routeMissing(g) || notForwarded(g);
  /** One agent's native sessions ("sessions") or one earlier session's messages ("earlier", by an id from that list), for a node this
   *  machine's Core serves or, with node.host, one a paired machine serves (home's read-through). An older Core: not supported. */
  async function historyRead(node, what, id, identity, who, page = {}) {
    const hostQ = node.host ? `host=${encodeURIComponent(node.host)}` : "";
    const unreadable = (reason, extra = {}) => [
      503,
      { ...identity, ...extra, supported: true, result: "unavailable", reason },
    ];
    if (what === "sessions") {
      if (typeof node.rigId !== "string" || typeof node.logicalId !== "string")
        return unreadable("This agent's earlier sessions couldn't be read. Existing work is kept.");
      const got = await call(
        `/api/rigs/${encodeURIComponent(node.rigId)}/nodes/${encodeURIComponent(node.logicalId)}/native-sessions${hostQ ? `?${hostQ}` : ""}`,
      );
      // Core answers { nodeId, sessions: [...] } for this node; an older Core has no such route (404).
      const list =
        Array.isArray(got.body?.sessions) && got.body.nodeId === node.nodeId
          ? got.body.sessions
          : null;
      if (unsupported(got)) return [200, { ...identity, supported: false, sessions: null }];
      if (got.status !== 200 || !list)
        return unreadable("This agent's earlier sessions couldn't be read. Existing work is kept.");
      return [
        200,
        {
          ...identity,
          supported: true,
          sessions: list.slice(0, 10).map(sessionOf).filter(Boolean),
        },
      ];
    }
    // One earlier session's messages, by an id from that list; Core refuses an id that isn't this node's.
    if (!SESSION_ID.test(id || ""))
      return [404, { result: "unavailable", reason: "That earlier session isn't this agent's." }];
    // Core's own code passes on every refusal (a short word only), so Studio can tell a refusal a retry can't change from one worth a Try again.
    const coreCode = (g) =>
      typeof g?.body?.error === "string" && /^[a-z_]{1,40}$/.test(g.body.error)
        ? { error: g.body.error }
        : {};
    const cantRead = (g, extra = {}) =>
      unreadable("This agent's earlier session couldn't be read. Existing work is kept.", {
        session: id,
        ...extra,
        ...coreCode(g),
      });
    // after (only with before): a line start the page already has, so the page stops there (it fills a gap that opened under the newest window).
    const before = page.before,
      after = page.after;
    const refused = pageRefusal(page);
    if (refused) return refused;
    const base = `/api/sessions/${encodeURIComponent(node.seat)}/generation-record-session?`,
      q = new URLSearchParams({
        nodeId: node.nodeId,
        session: id,
        ...(node.host ? { host: node.host } : {}),
      });
    const meta = await call(base + q, {}, RECORD_READ_TIMEOUT_MS);
    if (meta.status === 404 && meta.body?.error === "record_gone")
      return [200, { ...identity, session: id, gone: true, messages: [] }];
    if (unsupported(meta))
      return [200, { ...identity, session: id, supported: false, messages: [] }];
    if (meta.status === 409) {
      const code = coreCode(meta);
      return [
        404,
        {
          result: "unavailable",
          reason:
            code.error === "session_not_for_node"
              ? "That earlier session isn't this agent's."
              : code.error === "unsupported_runtime"
                ? "No record of that earlier session was kept."
                : "This agent's earlier session couldn't be read. Existing work is kept.",
          ...code,
        },
      ];
    }
    const ok = (b) =>
      b &&
      typeof b.generationId === "string" &&
      b.generationId &&
      Number.isSafeInteger(b.totalBytes) &&
      b.totalBytes >= 0 &&
      boundRuntimes.has(b.runtime) &&
      typeof b.sessionId === "string" &&
      b.sessionId;
    if (meta.status !== 200 || !ok(meta.body)) return cantRead(meta);
    // The record's generation, as a short token: a page that pages back names the one it started on, and a record replaced since is said.
    const total = meta.body.totalBytes,
      generation = hash(meta.body.generationId).slice(0, 16);
    if (page.generation !== undefined && page.generation !== generation)
      return cantRead(null, { error: "record_changed" });
    if (before !== undefined && before > total)
      return cantRead(null, { error: "record_truncated" });
    const end = before ?? total,
      winKey = `${node.host ?? ""}\n${node.nodeId}\n${id}\n${meta.body.generationId}`,
      kept = before === undefined ? earlierFrom.get(winKey) : undefined;
    // A window stopped by after starts one byte before it, so its first newline is that line's own boundary (a line start: nothing dropped).
    const floor = after > 0 ? after - 1 : 0;
    const read = async (since, until) => {
      q.set("sinceBytes", String(since));
      if (until === undefined) q.delete("untilBytes");
      else q.set("untilBytes", String(until));
      if (meta.body.runtime === "claude-code") q.set("omit", OMIT_CLAUDE);
      const got = await call(base + q, {}, RECORD_READ_TIMEOUT_MS);
      // Padded here, before any check of the served length against a record offset (readPageBack's).
      return got.status !== 200 ||
        !ok(got.body) ||
        got.body.generationId !== meta.body.generationId ||
        got.body.sessionId !== meta.body.sessionId ||
        typeof got.body.suffix !== "string"
        ? { refused: cantRead(got.status !== 200 ? got : null) }
        : { body: { ...got.body, suffix: padOmitted(got.body.suffix) } };
    };
    // Only bytes [start, end) for a page back: Core serves up to MAX_SUFFIX from start, and a page back stops where the newer one began.
    const parse = (suffix, start, end, body) =>
      messagesFromWindow(suffix, start, {
        end,
        total: body.totalBytes,
        truncated: body.truncated === true,
        runtime: meta.body.runtime,
        sessionId: meta.body.sessionId,
      });
    let start, body, messages, lines, rows, olderFrom;
    if (before !== undefined) {
      let got;
      try {
        got = await readPageBack({
          end,
          floor,
          total,
          windowMessages,
          read,
          parse,
          bounds: boundsOf(node.host ?? ""),
        });
      } catch {
        return cantRead(null);
      }
      if (got.refused) return got.refused;
      ({ body, messages, olderFrom } = got);
    } else {
      let limit =
        kept !== undefined && total - kept <= EARLIER_WINDOW
          ? Math.max(EARLIER_STEPS[0], total - kept)
          : EARLIER_STEPS[0];
      for (;;) {
        start = Math.max(floor, end - limit);
        const got = await read(start);
        if (got.refused) return got.refused;
        body = got.body;
        try {
          ({ lines, rows, messages } = parse(body.suffix, start, undefined, body));
        } catch {
          return cantRead(null);
        }
        if (
          start === floor ||
          limit >= EARLIER_WINDOW ||
          (inputsOf(messages) > 0 && messages.length >= windowMessages)
        )
          break;
        limit = EARLIER_STEPS.find((x) => x > limit) ?? EARLIER_WINDOW;
      }
      earlierFrom.delete(winKey);
      earlierFrom.set(winKey, start);
      if (earlierFrom.size > 200) earlierFrom.delete(earlierFrom.keys().next().value);
      olderFrom = olderFromOf({ lines, rows, kept: messages.length, start, floor });
    }
    return [
      200,
      {
        ...identity,
        viewer: who,
        session: id,
        generation,
        windowed: olderFrom !== undefined || (before === undefined && body.truncated === true),
        ...(olderFrom !== undefined ? { olderFrom } : {}),
        messages,
      },
    ];
  }
  /** A paired machine's node for a seat, through home's read-through: { host, rigId, logicalId, nodeId, seat }; false when that machine
   *  doesn't list the seat; undefined when home's Core has no read-through for it (older); null when it can't be read now. */
  async function remoteNode(host, seat) {
    const hq = `host=${encodeURIComponent(host)}`;
    const ps = await call(`/api/ps?${hq}`);
    if (unsupported(ps)) return undefined;
    if (ps.status !== 200 || !Array.isArray(ps.body)) return null;
    const rigs = ps.body.filter((e) => e && typeof e.rigId === "string" && e.rigId).slice(0, 20);
    let unread = false;
    // Each relayed read crosses to that machine and back, so rigReads of them go at once (the same bound the local roster keeps on a Core),
    // and the first rig in that machine's order that holds the seat answers.
    for (let i = 0; i < rigs.length; i += rigReads) {
      const batch = rigs.slice(i, i + rigReads);
      const reads = await Promise.all(
        batch.map((rig) => call(`/api/rigs/${encodeURIComponent(rig.rigId)}/nodes?${hq}`)),
      );
      for (const [j, got] of reads.entries()) {
        if (got.status !== 200 || !Array.isArray(got.body)) {
          unread = true;
          continue;
        }
        const n = got.body.find(
          (x) => x && x.canonicalSessionName === seat && typeof x.nodeId === "string",
        );
        if (n)
          return { host, rigId: batch[j].rigId, logicalId: n.logicalId, nodeId: n.nodeId, seat };
      }
    }
    return unread ? null : false;
  }
  /** remoteNode, kept remoteNodeKeepMs once found. -> { node, kept: whether it came from what was kept } */
  async function remoteNodeKept(host, seat) {
    const key = `${host}\n${seat}`,
      hit = remoteNodes.get(key);
    if (hit && Date.now() - hit.at < remoteNodeKeepMs) {
      // The kept node answers at once. The first time it's used, its rig's nodes are read once in the background: a seat whose name moved
      // to another node while the old one still answers is forgotten then, so the next read finds it again (stale for one read at most).
      if (!hit.checked) {
        hit.checked = true;
        call(
          `/api/rigs/${encodeURIComponent(hit.node.rigId)}/nodes?host=${encodeURIComponent(host)}`,
        ).then(
          (got) => {
            if (got.status !== 200 || !Array.isArray(got.body)) return;
            if (
              !got.body.some(
                (x) => x && x.canonicalSessionName === seat && x.nodeId === hit.node.nodeId,
              ) &&
              remoteNodes.get(key) === hit
            )
              remoteNodes.delete(key);
          },
          () => {},
        );
      }
      return { node: hit.node, kept: true };
    }
    const node = await remoteNode(host, seat);
    if (node) {
      remoteNodes.delete(key);
      remoteNodes.set(key, { at: Date.now(), node });
      if (remoteNodes.size > 200) remoteNodes.delete(remoteNodes.keys().next().value);
    } else remoteNodes.delete(key);
    return { node, kept: false };
  }
  async function handleOnce(req, verb, body, options, reused, state = {}) {
    const viewer = await gate(req).catch(() => ({ owner: false }));
    // Anyone who can open this Studio (a person, or an agent on this machine) uses the agent conversations; owner is never a permission.
    if (!(viewer.admitted || viewer.owner))
      return [
        403,
        {
          result: "refused",
          reason: "Only people signed in to this machine can use its agent conversations.",
        },
      ];
    let r;
    const [key, action, sub] = verb.split("/");
    // A page back through an earlier record (or a paired agent's current one): options.before, a record offset an earlier answer's olderFrom
    // gave; options.after, a line start where that page stops; options.generation, the token that answer carried.
    const page = {
      before: options.before,
      after: options.after,
      generation: typeof options.generation === "string" ? options.generation : undefined,
    };
    // Another machine's agent (one home's Core is paired with): its native sessions and earlier records through home's read-through
    // (Core forwards both reads with ?host=), parsed exactly as this machine's. Read-only, and never a local roster read.
    if (key === "remote") {
      const [, host, seat, what, id] = verb.split("/");
      if (
        req.method !== "GET" ||
        !REMOTE_HOST.test(host || "") ||
        !SEAT.test(seat || "") ||
        (what !== "sessions" && what !== "earlier")
      )
        return [
          404,
          { result: "unavailable", reason: "That agent isn't one this machine can read." },
        ];
      const read = async ({ node }) => {
        if (node === null)
          return [
            503,
            {
              supported: true,
              result: "unavailable",
              reason: "That machine's agents couldn't be read just now.",
            },
          ];
        if (node === undefined) return [200, { supported: false, sessions: null, messages: [] }];
        if (!node)
          return [404, { result: "unavailable", reason: "That agent isn't on that machine now." }];
        return historyRead(
          node,
          what,
          id,
          { host, nodeId: node.nodeId, session: seat },
          { is_owner: true, owner_label: "you" },
          page,
        );
      };
      const found = await remoteNodeKept(host, seat),
        first = await read(found);
      // A kept node that no longer answers (the seat moved, restarted as another node, or its rig went): forget it and find it again, once.
      if (!found.kept || first[0] === 200) return first;
      remoteNodes.delete(`${host}\n${seat}`);
      return read(await remoteNodeKept(host, seat));
    }
    const lookup =
      settings()?.agentRigs === "all" &&
      verb === "roster" &&
      req.method === "GET" &&
      typeof options.rosterLookup?.key === "string" &&
      SEAT.test(options.rosterLookup?.seat || "")
        ? options.rosterLookup
        : null;
    const named =
      settings()?.agentRigs === "all" &&
      verb !== "roster" &&
      options.rosterLookup?.key === key &&
      SEAT.test(options.rosterLookup?.seat || "")
        ? options.rosterLookup
        : null;
    // A named seat must not join (or start) a full discovery flight when that snapshot isn't ready. Its own rig is sufficient.
    const scoped =
      named &&
      (!sharedRoster || sharedRoster.pending || Date.now() - sharedRoster.at >= rosterShareMs);
    // Under load, a READ named by the wall reuses the newest completed snapshot (up to rigKeepMs) instead of a scoped lookup per tile
    // while the shared one is pending or expired. It's discovery only: the read's own generation-record-expected check (or the legacy path's
    // fresh scoped re-check) still confirms identity, and a key the snapshot lacks gets the scoped lookup below. Sends and Terminal stay fresh.
    // Only a conversation READ reuses an older snapshot (its own record check confirms identity); Terminal never does.
    const reuse =
      scoped &&
      req.method === "GET" &&
      !action &&
      lastRoster &&
      !lastRoster.pending &&
      Date.now() - lastRoster.at < rigKeepMs
        ? lastRoster
        : null;
    // Internal host recovery: fresh discovery of the lead and selected rig only; never publish this scoped answer as a full roster.
    try {
      r = lookup
        ? await roster(lookup.key, lookup.seat.split("@")[1])
        : reuse
          ? await reuse.p
          : scoped
            ? await roster(key, named.seat.split("@")[1])
            : reused
              ? await singleRigRead()
              : await leadingRoster(verb === "roster" || verb === "others" ? undefined : key);
    } catch (e) {
      return [503, { result: "unavailable", reason: e.message }];
    }
    if (lookup && sharedRoster) {
      // Refresh the recorded rig groups inside the existing full snapshot, so the retry and next Send do not rejoin its old binding.
      // Keep its original age: recovering one rig must not extend the cache lifetime of every other rig.
      const entry = sharedRoster,
        fresh = r;
      entry.p = entry.p.then((old) => {
        const updates = new Map(fresh.groups.filter((g) => !g.why).map((g) => [g.rig, g]));
        const groups = old.groups.map((g) => updates.get(g.rig) ?? g),
          agents = groups.flatMap((g) => g.agents);
        const expected = new Map(old.expected);
        for (const a of old.agents) if (updates.has(a.seat.split("@")[1])) expected.delete(a.key);
        for (const a of fresh.agents)
          if (updates.has(a.seat.split("@")[1]) && fresh.expected.has(a.key))
            expected.set(a.key, fresh.expected.get(a.key));
        const defaults = {},
          unavailableDefaults = {};
        for (const [app, seat] of Object.entries({
          "*": old.config.lead,
          ...old.config.appAgents,
        })) {
          const found = agents.filter((a) => a.seat === seat);
          if (found.length === 1) defaults[app] = found[0].key;
          else
            unavailableDefaults[app] = "This app's default agent isn't available on this machine.";
        }
        return { ...old, groups, agents, expected, defaults, unavailableDefaults };
      });
      entry.p.catch(() => {
        if (sharedRoster === entry) sharedRoster = null;
      });
    }
    // address: who this viewer's sends are made as, the same value a read's messages[].by carries, so the page can say "You". Only a
    // verified person (the workspace's human bindings) or the trusted local page (the configured caller) has one; anyone else gets none,
    // so a shared caller's sends are never "You" to every viewer.
    const sendsAs =
      typeof viewer.agent === "string"
        ? viewer.agent
        : viewer.human?.address
          ? viewer.human.address
          : viewer.localPrimary === true
            ? r?.config?.customer
            : null;
    const who = {
      is_owner: true,
      owner_label: "you",
      can: ["curtain", "terminal", ...(writes ? ["send"] : [])],
      ...(viewer.human ? { human: viewer.human } : {}),
      ...(SEAT.test(sendsAs || "") ? { address: sendsAs } : {}),
    };
    if (verb === "roster" && req.method === "GET")
      return [
        200,
        {
          contextual: true,
          groups: r.groups,
          defaults: r.defaults,
          unavailableDefaults: r.unavailableDefaults,
          viewer: who,
        },
      ];
    if (verb === "others" && req.method === "GET") return [200, { agents: [], viewer: who }];
    let agent = r.agents.find((a) => a.key === key);
    // a send is never blocked by a read: when the shared roster doesn't have this key (its rig is still being read, or
    // was stale), the host's named seat gets one fresh scoped lookup (the lead rig plus that seat's rig) before anything is refused.
    // A reused snapshot's 'not running' or 'no conversation' is old news too: it gets the same fresh scoped lookup before any refusal.
    if (
      (!agent || (reuse && (!agent.available || !agent.conversation))) &&
      settings()?.agentRigs === "all" &&
      verb !== "roster" &&
      named?.key === key &&
      SEAT.test(named?.seat || "")
    ) {
      try {
        r = await roster(key, named.seat.split("@")[1]);
        agent = r.agents.find((a) => a.key === key);
      } catch {}
    }
    // With every rig listed, an agent missing while some rig couldn't be read may be in that rig: unknown, not gone.
    if (!agent && r.groups.some((g) => g.why))
      return [
        503,
        {
          result: "unavailable",
          reason: "Some of the Studio's agents couldn't be read. Existing work is kept.",
        },
      ];
    if (!agent)
      return [
        404,
        {
          result: "unavailable",
          reason: "This original agent is no longer available on this machine.",
        },
      ];
    // This agent's native sessions and earlier records: read before the running/conversation check, so a stopped agent's history still
    // shows (historyRead below).
    if (req.method === "GET" && (action === "sessions" || action === "earlier")) {
      return historyRead(
        { rigId: agent.rigId, logicalId: agent.logicalId, nodeId: agent.nodeId, seat: agent.seat },
        action,
        sub,
        { nodeId: agent.nodeId, session: agent.seat, conversation: agent.conversation },
        who,
        page,
      );
    }
    // An available agent with no conversation yet (a seat before its first turn: no native resume token) takes only a first send, which
    // starts its conversation; reads, Terminal and Curtain still need a confirmed conversation.
    const firstSend = req.method === "POST" && !action && agent.available && !agent.conversation;
    if (!agent.available || (!agent.conversation && !firstSend))
      return [
        409,
        {
          result: "unavailable",
          reason: !agent.available
            ? "This agent isn't running. Its existing conversation is kept."
            : "This agent's original conversation couldn't be confirmed.",
        },
      ];
    const identity = {
      nodeId: agent.nodeId,
      session: agent.seat,
      conversation: agent.conversation,
    };
    if (req.method === "GET" && action === "terminal")
      return [200, { ...identity, terminalSession: agent.seat, viewer: who }];
    if (req.method === "GET" && !action) {
      const selected = req.headers?.["x-openrig-conversation"];
      if (selected !== agent.conversation)
        return [
          409,
          {
            result: "unavailable",
            reason:
              "The selected original conversation changed or wasn't supplied. Choose the agent again before reading; your work is kept.",
          },
        ];
      const expectedIdentity = r.expected.get(agent.key);
      if (!expectedIdentity) return recordError(503);
      const query = new URLSearchParams({
        expectedNodeId: expectedIdentity.nodeId,
        expectedRuntime: expectedIdentity.runtime,
        expectedNativeId: expectedIdentity.nativeId,
      });
      let endpoint = `/api/sessions/${encodeURIComponent(agent.seat)}/generation-record-expected?`;
      let meta = await call(endpoint + query, {}, RECORD_READ_TIMEOUT_MS),
        legacy = false;
      // Core 0.7.2 exposes the original record contract. Only a missing newer route
      // selects it; identity refusals and unreadable records never trigger a fallback.
      if (meta.status === 404) {
        legacy = true;
        endpoint = `/api/sessions/${encodeURIComponent(agent.seat)}/generation-record?`;
        for (const key of [...query.keys()]) query.delete(key);
        meta = await call(endpoint, {}, RECORD_READ_TIMEOUT_MS);
      }
      // Core answers 409 record_identity_unverified for a seat whose native conversation it can't confirm
      // yet (e.g. a Codex process whose logs gave no thread id). Say that plainly; it isn't slowness, and the Terminal still works.
      // On this route Core's code is expected_identity_unavailable; the plain record route says
      // record_identity_unverified. Either reads the same, on the first or the second record read.
      if (identityPending(meta)) return identityPendingAnswer();
      if (meta.status !== 200) return recordError(meta.status, meta);
      const bound = (data) =>
        data?.sessionId === expectedIdentity.nativeId &&
        data.runtime === expectedIdentity.runtime &&
        typeof data.generationId === "string" &&
        data.generationId &&
        Number.isSafeInteger(data.totalBytes) &&
        data.totalBytes >= 0;
      if ((!legacy && !checked(meta.body, expectedIdentity)) || !bound(meta.body))
        return recordError(503);
      const focus = REQUEST_ID.test(options.requestId || "") ? options.requestId : null;
      // A selected request may precede the ordinary live tail, on either runtime. Both
      // supported record APIs cap a read at 8 MiB; keep unrelated chat reads on the tail.
      // The window is sized by MESSAGES, not bytes. One reply that runs tools writes hundreds of KB after the person's message,
      // so a fixed 256 KiB tail showed the reply without the message it answered, or nothing at all. A
      // read widens 256 KiB -> 1 -> 4 -> 8 MiB (both record APIs cap a read at 8 MiB) until the window holds the person's latest input and
      // WINDOW_MESSAGES messages, or reaches the record's start. The offset that sufficed is kept per seat and generation, so the next poll
      // reads once from there instead of widening again.
      // A record with no person input at all (an agent nobody has written to yet) would otherwise read 8 MiB on every poll: once a read
      // has widened all the way and found none, the next polls stay on the plain tail until a new input shows up in it. Only while all that
      // was added since fits in that tail: a record that grew past it (a message, then large rows that aren't messages, such as file
      // snapshots, while nobody was reading) may hold an input the tail no longer reaches, so the read widens again.
      // Paging back (options.before, options.after, options.generation): the window ending at before, by the earlier-session steps (256 KiB
      // to 1 MiB) chosen here from Core's answer (readPageBack), stopped at after; the generation token names the record the first page came
      // from. The newest read answers olderFrom and generation too, so a page can go back from it (historyRead's contract, for this
      // machine's agent's current conversation).
      const refused = pageRefusal(page);
      if (refused) return refused;
      const total = meta.body.totalBytes,
        generation = hash(meta.body.generationId).slice(0, 16),
        before = focus ? undefined : page.before;
      if (before !== undefined && page.generation !== undefined && page.generation !== generation)
        return recordError(409, null, "record_changed");
      if (before !== undefined && before > total) return recordError(409, null, "record_truncated");
      const floor = before !== undefined && page.after > 0 ? page.after - 1 : 0,
        end = before ?? total;
      const winKey = `${agent.seat}\n${meta.body.generationId}`,
        kept = windowFrom.get(winKey),
        quiet =
          before === undefined &&
          kept?.input === false &&
          total - (kept.total ?? 0) <= WINDOW_STEPS[0];
      const read = async (since, until) => {
        query.set("sinceBytes", String(since));
        if (until === undefined) query.delete("untilBytes");
        else query.set("untilBytes", String(until));
        if (expectedIdentity.runtime === "claude-code") query.set("omit", OMIT_CLAUDE);
        const got = await call(endpoint + query, {}, RECORD_READ_TIMEOUT_MS);
        if (identityPending(got)) return { refused: identityPendingAnswer() };
        if (got.status !== 200) return { refused: recordError(got.status, got) };
        if (
          (!legacy && !checked(got.body, expectedIdentity)) ||
          !bound(got.body) ||
          got.body.generationId !== meta.body.generationId ||
          got.body.totalBytes < meta.body.totalBytes ||
          typeof got.body.suffix !== "string"
        )
          return { refused: recordError(503) };
        // Padded here, before any check of the served length against a record offset (readPageBack's).
        return { body: { ...got.body, suffix: padOmitted(got.body.suffix) } };
      };
      // Only bytes [start, end) for a page back: it stops where the newer one began (recordLines; the same cut historyRead makes).
      const parse = (suffix, start, end, body) =>
        messagesFromWindow(suffix, start, {
          end,
          total: body.totalBytes,
          truncated: body.truncated === true,
          runtime: expectedIdentity.runtime,
          sessionId: expectedIdentity.nativeId,
          focus,
          legacy,
        });
      let start, body, messages, lines, rows, olderFrom;
      if (before !== undefined) {
        let got;
        try {
          got = await readPageBack({
            end,
            floor,
            total,
            windowMessages,
            read,
            parse,
            bounds: boundsOf(""),
          });
        } catch {
          return recordError(503);
        }
        if (got.refused) return got.refused;
        ({ start, body, messages, olderFrom } = got);
      } else {
        let limit = focus
            ? MAX_WINDOW
            : kept?.input && total - kept.start <= MAX_WINDOW
              ? Math.max(WINDOW_STEPS[0], total - kept.start)
              : WINDOW_STEPS[0],
          inputs;
        for (;;) {
          start = Math.max(floor, end - limit);
          const got = await read(start);
          if (got.refused) return got.refused;
          body = got.body;
          try {
            ({ lines, rows, messages } = parse(body.suffix, start, undefined, body));
          } catch {
            return recordError(503);
          }
          inputs = inputsOf(messages);
          if (
            focus ||
            start === floor ||
            limit >= MAX_WINDOW ||
            (inputs > 0 && messages.length >= windowMessages) ||
            (quiet && inputs === 0)
          )
            break;
          limit = WINDOW_STEPS.find((x) => x > limit) ?? MAX_WINDOW;
        }
        if (!focus) {
          windowFrom.delete(winKey);
          windowFrom.set(winKey, { start, input: inputs > 0, total });
          if (windowFrom.size > 200) windowFrom.delete(windowFrom.keys().next().value);
        }
        // A selected request's read keeps messages beyond the newest 200, so it says no olderFrom (only the page pages back).
        olderFrom = focus
          ? undefined
          : olderFromOf({ lines, rows, kept: messages.length, start, floor });
      }
      if (legacy) {
        let after;
        try {
          after = await roster(agent.key, agent.seat.split("@")[1]);
        } catch {
          return recordError(503);
        }
        state.fresh = true; // identity re-checked from a fresh roster: this answer stands
        if (
          !sameIdentity(after.expected.get(agent.key), expectedIdentity) ||
          !after.agents.some(
            (a) => a.key === agent.key && a.available && a.conversation === agent.conversation,
          )
        )
          return recordError(409);
      }
      try {
        markOwnSends(messages, sendLog.list(agent.seat), agent.conversation);
      } catch {}
      return [
        200,
        {
          ...identity,
          viewer: who,
          history: {
            kind: "native-record-window",
            windowed: start > 0 || body.truncated === true,
            bytes: Buffer.byteLength(body.suffix),
          },
          generation,
          ...(olderFrom !== undefined ? { olderFrom } : {}),
          messages,
          next: null,
        },
      ];
    }
    // Raw terminal output stays available only through an explicit terminal choice.
    if (req.method === "GET" && action === "curtain") {
      const got = await call(`/api/transcripts/${encodeURIComponent(agent.seat)}/tail?lines=200`);
      if (got.status !== 200 || typeof got.body?.content !== "string")
        return [
          503,
          {
            ...identity,
            result: "unavailable",
            reason: "This agent's terminal output couldn't be read. Existing work is kept.",
          },
        ];
      return [200, { ...identity, viewer: who, text: stripVTControlCharacters(got.body.content) }];
    }
    if (req.method !== "POST" || action)
      return [405, { result: "refused", reason: "This action isn't supported." }];
    if (!writes)
      return [
        403,
        { result: "refused", reason: "Sending to agents isn't enabled on this machine yet." },
      ];
    if (
      !body ||
      Object.keys(body).some((k) => !["text", "request_id", "conversation"].includes(k)) ||
      typeof body.text !== "string" ||
      !body.text.trim() ||
      body.text.length > 4000 ||
      // eslint-disable-next-line no-control-regex -- control characters are exactly what this refuses
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body.text) ||
      !/^[A-Za-z0-9_-]{8,80}$/.test(body.request_id || "")
    )
      return [400, { result: "refused", reason: "Not a valid message." }];
    // A first send names no conversation explicitly (conversation: null); a missing key, or one that appeared meanwhile, is a change.
    if (!("conversation" in body) || body.conversation !== agent.conversation)
      return [
        409,
        {
          result: "refused",
          reason: "The agent's conversation changed. Refresh before sending; your text is kept.",
        },
      ];
    // An agent on this box sends as itself; a linked person as their own registered person; anyone else as the configured caller.
    // A person not linked yet still sends (attribution never refuses anyone inside): as the configured caller.
    const author =
      typeof viewer.agent === "string"
        ? viewer.agent
        : viewer.human?.address
          ? viewer.human.address
          : r.config.customer;
    if (!SEAT.test(author || ""))
      return [
        409,
        {
          result: "refused",
          reason:
            viewer.human?.reason || "The Studio couldn't confirm who's sending. Your text is kept.",
        },
      ];
    // Requests records its row only after these same send checks. Ordinary chat
    // supplies no callback. A record is not evidence that transport ran.
    if (options.beforeSend) {
      const refused = await options.beforeSend(agent);
      if (refused) return refused;
    }
    // A shared leading roster is discovery, never the final identity check for a write. Ordinary Chat needs the same fresh check as Requests.
    if (r.config.agentRigs === "all" || options.beforeSend) {
      let after;
      try {
        after = await roster(agent.key, agent.seat.split("@")[1]);
      } catch {}
      if (
        !after?.agents.some(
          (a) => a.key === agent.key && a.available && a.conversation === agent.conversation,
        )
      )
        return [
          409,
          {
            result: "refused",
            reason: options.beforeSend
              ? "The original conversation changed or couldn't be confirmed after recording the request. Nothing was sent. Your draft is kept."
              : "The original conversation changed or couldn't be confirmed. Nothing was sent. Your draft is kept.",
          },
        ];
    }
    const deliveryId = "studio-chat-" + hash([author, agent.nodeId, body.request_id]).slice(0, 32);
    const sendAt = new Date().toISOString(); // before the send, so only a turn recorded after it can be this send
    const sent = await call("/api/transport/send", {
      method: "POST",
      headers: { "x-openrig-session": author },
      body: JSON.stringify({ session: agent.seat, text: body.text, deliveryId, verify: true }),
    });
    // Only known reason codes and response facts reach the page, never Core's own text. An answer that says it was sent while also
    // reporting an error is unknown, not refused: calling it refused would invite a second Send of a message that may have arrived.
    const response = sendResponse(sent);
    // Logged whenever the text may have reached the agent (accepted, or delivery not confirmed), never when it was refused or held.
    const unsure =
      !sent.body ||
      sent.status >= 500 ||
      ((sent.status >= 400 || sent.body.ok !== true) && sent.body.sent === true) ||
      ["delivery_indeterminate", "delivery_already_attempted", "delivery_in_progress"].includes(
        sent.body.reason,
      );
    const refusedOrHeld =
      !unsure &&
      (sent.status >= 400 ||
        sent.body.ok === false ||
        (sent.body.ok === true && sent.body.outcome === "retained"));
    // Only a verified sender is logged (a person bound to the workspace, or the trusted local page's configured caller), never a shared
    // caller standing in for whoever is signed in.
    const verified =
      viewer.human?.address === author || viewer.agent === author || viewer.localPrimary === true;
    // Someone signed in but not linked to a person yet sends as the configured caller; their send is recorded as THEIR signed-in e-mail,
    // so a read never labels it as the caller's person (attribution: who did it, never a refusal).
    const unlinked =
      !verified && typeof (viewer.email || viewer.human?.email) === "string"
        ? String(viewer.email || viewer.human.email).toLowerCase()
        : null;
    if (!refusedOrHeld && (verified || unlinked))
      try {
        sendLog.record(agent.seat, {
          by: verified ? author : unlinked,
          conv: agent.conversation,
          text: body.text,
          at: sendAt,
        });
      } catch {}
    if (
      !sent.body ||
      sent.status >= 500 ||
      ((sent.status >= 400 || sent.body.ok !== true) && sent.body.sent === true) ||
      ["delivery_indeterminate", "delivery_already_attempted", "delivery_in_progress"].includes(
        sent.body.reason,
      )
    )
      return [
        503,
        {
          result: "unknown",
          request_id: body.request_id,
          sendResponse: response.facts,
          reason: "Delivery isn't confirmed. Check the same conversation before sending again.",
        },
      ];
    if (sent.status >= 400 || sent.body.ok === false)
      return [
        409,
        {
          result: "refused",
          request_id: body.request_id,
          sendResponse: response.facts,
          reason: `${response.summary} Your text is kept.`,
        },
      ];
    if (sent.body.ok !== true)
      return [
        503,
        {
          result: "unknown",
          request_id: body.request_id,
          sendResponse: response.facts,
          reason: `The Studio didn't confirm this send. ${response.summary} Check the conversation before trying again.`,
        },
      ];
    // For a seat on another rig, Core can answer ok:true with outcome 'retained' when it HOLDS a message at a
    // pre-input refusal. Nothing was typed and nothing replays it. That's not delivered: say so, with the reason in plain words, and keep
    // the text, never 'accepted'.
    if (sent.body.outcome === "retained") {
      const why = heldWhy[sent.body.reason] ?? "OpenRig couldn't confirm its input is free";
      return [
        409,
        {
          result: "held",
          request_id: body.request_id,
          sendResponse: response.facts,
          reason: `OpenRig held it because ${why}. Nothing was typed into its terminal. Send again when it's free; your text is kept.`,
        },
      ];
    }
    // Observation is independent of transport and the customer's response. Never pass the message or native identity to it.
    try {
      Promise.resolve(accepted(req, viewer)).catch(() => {});
    } catch {}
    return [
      200,
      {
        ...identity,
        viewer: who,
        request_id: body.request_id,
        result: "accepted",
        delivery: sent.body.outcome ?? "unknown",
        response: "An answer has not been confirmed.",
      },
    ];
  }
  /**
   * The host process's About enrichment reads every rig's nodes too. Rather than start a second fanout, it may reuse what this roster
   * already read: the last full all-rigs discovery for the CURRENT settings, per rig (rigId, rigName, the raw Core nodes, when they were
   * read, stale, failed), and the shared discovery in flight, if one is (it settles on failure too). Never a Core read of its own, never
   * sent to a browser (the raw nodes carry resume handles), and never a substitute for the fresh identity re-checks before a read or send.
   * null when all-rigs is off. Host code must treat a missing method (an older Apps) as "read on your own".
   * @returns {{ key: string, at: number | null, rigs: { rigId: string, rigName: string, nodes: object[] | null, at: number | null, stale: boolean, failed: boolean }[], inflight: Promise<void> | null } | null}
   */
  function discovery() {
    const config = settings();
    if (!config || config.agentRigs !== "all") return null;
    const key = settingsKey(config),
      d = lastDiscovery?.key === key ? lastDiscovery : null;
    const inflight = sharedRoster?.pending
      ? sharedRoster.p.then(
          () => {},
          () => {},
        )
      : null;
    return { key, at: d?.at ?? null, rigs: d ? d.rigs.map((r) => ({ ...r })) : [], inflight };
  }
  return { handle, discovery };
}
