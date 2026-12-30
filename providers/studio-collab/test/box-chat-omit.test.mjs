import test from "node:test";
import assert from "node:assert/strict";
import {
  readPageBack,
  messagesFromWindow,
  padOmitted,
  MAX_SUFFIX,
  OMIT_CLAUDE,
} from "../lib/box-chat.mjs";
import { omitServe } from "./omit-serve.mjs";

const line = (row) => JSON.stringify(row) + "\n";
const say = (n) =>
  line({
    type: n % 2 ? "assistant" : "user",
    uuid: `m${n}`,
    sessionId: "s",
    message:
      n % 2
        ? {
            role: "assistant",
            content: [{ type: "text", text: `message ${n} ${"é".repeat((n % 7) * 300)}` }],
          }
        : { role: "user", content: `message ${n}` },
  });
const snap = (n) =>
  line({
    type: "file-history-snapshot",
    messageId: `f${n}`,
    snapshot: { files: "x".repeat(150000 + ((n * 7919) % 90000)) },
  });
const queued = (n) =>
  line({
    type: "attachment",
    sessionId: "s",
    uuid: `q${n}`,
    attachment: { type: "queued_command", humanTurn: true, prompt: `queued ${n}` },
  });
const types = new Set(OMIT_CLAUDE.split(","));

test("padOmitted gives back the record's byte length line for line, and leaves a suffix without markers as it is", () => {
  const record = Buffer.from(say(0) + snap(1) + say(2) + snap(3) + say(4));
  const served = omitServe(record, true, new Set(["file-history-snapshot"]));
  assert.ok(Buffer.byteLength(served) < record.length / 10, "far fewer bytes cross");
  const back = padOmitted(served);
  assert.equal(Buffer.byteLength(back), record.length);
  const a = back.split("\n"),
    b = record.toString("utf8").split("\n");
  assert.equal(a.length, b.length);
  a.forEach((l, i) =>
    assert.equal(Buffer.byteLength(l), Buffer.byteLength(b[i]), `line ${i} keeps its length`),
  );
  assert.equal(JSON.parse(a[1]).type, "openrig.omitted");
  const plain = say(0) + say(2);
  assert.equal(padOmitted(plain), plain);
});

test("the Conversation never asks to leave out attachment lines: a mid-turn message is recorded as one", () => {
  assert.ok(!OMIT_CLAUDE.split(",").includes("attachment"));
  assert.ok(OMIT_CLAUDE.split(",").includes("file-history-snapshot"));
});

// Every page back from the record's end, from a Core that serves `record` (omitting when `omit`), keeping untilBytes when `keep`.
async function pagesBack(record, { omit, keep }) {
  const reads = [],
    shipped = [],
    bounds = {};
  const read = async (since, until) => {
    reads.push([since, until]);
    const end = keep && until !== undefined ? Math.min(until, record.length) : record.length,
      raw = record.subarray(since, Math.min(end, since + MAX_SUFFIX)),
      served = omit ? omitServe(raw, since === 0, types) : raw.toString("utf8");
    shipped.push(Buffer.byteLength(served));
    // The caller's read pads before readPageBack sees the answer (box-chat's record reads do the same).
    return {
      body: {
        suffix: padOmitted(served),
        totalBytes: record.length,
        truncated: since + raw.length < end,
        ...(keep && until !== undefined ? { untilBytes: since + raw.length } : {}),
      },
    };
  };
  const parse = (suffix, start, before, body) =>
    messagesFromWindow(suffix, start, {
      end: before,
      total: body.totalBytes,
      truncated: body.truncated,
      runtime: "claude-code",
      sessionId: "s",
    });
  const pages = [];
  let end = record.length;
  for (let n = 0; n < 200 && end !== undefined && end > 0; n++) {
    reads.length = 0;
    const p = await readPageBack({
      end,
      floor: 0,
      total: record.length,
      windowMessages: 12,
      read,
      parse,
      bounds,
    });
    pages.push({ texts: p.messages.map((m) => m.text), olderFrom: p.olderFrom, reads: [...reads] });
    end = p.olderFrom;
  }
  return { pages, shipped: shipped.reduce((a, b) => a + b, 0), bounds };
}

test("a Core that leaves snapshots out gives exactly the pages a Core that serves them does, all the way back, bounded or not", async () => {
  const parts = [];
  for (let i = 0; i < 400; i++) {
    parts.push(say(i));
    if (i % 3 === 1) parts.push(snap(i));
    if (i % 50 === 7) parts.push(queued(i));
  }
  const record = Buffer.from(parts.join(""));
  for (const keep of [false, true]) {
    const plain = await pagesBack(record, { omit: false, keep }),
      omitted = await pagesBack(record, { omit: true, keep });
    assert.deepEqual(
      omitted.pages,
      plain.pages,
      `the same reads, messages and olderFrom on every page (${keep ? "bounded" : "unbounded"} reads)`,
    );
    assert.equal(omitted.bounds.until, keep, "untilBytes is still checked in record bytes");
    assert.ok(
      plain.pages.flatMap((p) => p.texts).some((t) => t.includes("queued 7")),
      "a queued message (an attachment line) is still shown",
    );
    assert.ok(
      omitted.shipped < plain.shipped / 3,
      `shipped ${omitted.shipped} bytes, not ${plain.shipped}`,
    );
  }
});
