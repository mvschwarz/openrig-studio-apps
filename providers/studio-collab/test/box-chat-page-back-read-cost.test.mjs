import test from "node:test";
import assert from "node:assert/strict";
import { readPageBack, messagesFromWindow, MAX_SUFFIX, EARLIER_WINDOW } from "../lib/box-chat.mjs";

const MiB = 1048576;
const line = (row) => Buffer.from(JSON.stringify(row) + "\n");
const say = (n, text = `message ${n}`) =>
  line({
    type: "assistant",
    uuid: `m${n}`,
    sessionId: "session",
    message: { role: "assistant", content: [{ type: "text", text }] },
  });
// A row that is not a message (tool output), about `size` bytes.
const tool = (size) =>
  line({
    type: "user",
    sessionId: "session",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tool", content: "t".repeat(size) }],
    },
  });
const fill = (bytes, row) => {
  const out = [];
  let n = 0;
  while (n < bytes) {
    const b = row(out.length);
    out.push(b);
    n += b.length;
  }
  return out;
};
const dense = (bytes) => Buffer.concat(fill(bytes, (n) => Buffer.concat([say(n), tool(20000)])));

// A Core over `record` that ships min(MAX_SUFFIX, total - since) from since and records what each read asked and cost. An older Core
// ("ignore") serves as if no untilBytes was asked and leaves the field out; "keep" ends at min(untilBytes, total) and says where.
// refuse(since) makes that read fail.
function core(record, { mode = "ignore", refuse = () => false } = {}) {
  const reads = [],
    shipped = [];
  const read = async (since, until) => {
    reads.push([since, until]);
    if (refuse(since)) return { refused: "unavailable" };
    const end =
        mode === "keep" && until !== undefined ? Math.min(until, record.length) : record.length,
      suffix = record.subarray(since, Math.min(end, since + MAX_SUFFIX));
    shipped.push(suffix.length);
    return {
      body: {
        suffix: suffix.toString("utf8"),
        totalBytes: record.length,
        truncated: since + suffix.length < end,
        ...(mode === "keep" && until !== undefined ? { untilBytes: since + suffix.length } : {}),
      },
    };
  };
  const parse = (suffix, start, before, body) =>
    messagesFromWindow(suffix, start, {
      end: before,
      total: body.totalBytes,
      truncated: body.truncated,
      runtime: "claude-code",
      sessionId: "session",
    });
  return { reads, shipped, since: () => reads.map((r) => r[0]), read, parse };
}
const page = (record, c, end, extra = {}) =>
  readPageBack({
    end,
    floor: 0,
    total: record.length,
    windowMessages: 12,
    read: c.read,
    parse: c.parse,
    ...extra,
  });

test("near the newest messages a page reads from end - 1 MiB, shipping far less than 8 MiB", async () => {
  const record = dense(12 * MiB),
    end = record.length - 512 * 1024,
    c = core(record);
  const got = await page(record, c, end);
  assert.deepEqual(c.reads, [[end - EARLIER_WINDOW, end]], "one read, just below the page end");
  assert.ok(c.shipped[0] <= 2 * MiB, `shipped ${c.shipped[0]} bytes, not ${MAX_SUFFIX}`);
  assert.ok(got.messages.length > 0);
  assert.ok(got.olderFrom < end && got.olderFrom >= end - EARLIER_WINDOW - 1);
});

test("deeper in the record a page keeps the one 8 MiB read, all of it usable", async () => {
  const record = dense(24 * MiB),
    end = 8 * MiB,
    c = core(record);
  const got = await page(record, c, end);
  assert.deepEqual(c.since(), [end - MAX_SUFFIX]);
  assert.ok(got.messages.length > 0);
});

test("a tool-only stretch near the newest messages goes on to the one 8 MiB read and finds the message before it", async () => {
  const head = dense(6 * MiB),
    record = Buffer.concat([head, ...fill(3 * MiB, () => tool(50000))]),
    end = record.length - 256 * 1024,
    c = core(record);
  const got = await page(record, c, end);
  assert.deepEqual(
    c.since(),
    [end - EARLIER_WINDOW, end - MAX_SUFFIX],
    "the near read, then the far one",
  );
  assert.ok(got.messages.length > 0, "the page reaches past the tool output to a message");
  assert.ok(got.messages.every((m) => m.from === "agent"));
});

test("without the record size (a caller that doesn't pass it) a page reads as before: one 8 MiB read", async () => {
  const record = dense(12 * MiB),
    end = record.length - 512 * 1024,
    c = core(record);
  await page(record, c, end, { total: undefined });
  assert.deepEqual(c.since(), [end - MAX_SUFFIX]);
});

test("a page whose near read starts inside one long line falls back to the one 8 MiB read and its notice", async () => {
  const before = dense(4 * MiB),
    long = say("long", "x".repeat(5 * MiB)),
    record = Buffer.concat([before, long, say("after")]),
    end = before.length + 4 * MiB,
    c = core(record);
  const got = await page(record, c, end);
  assert.deepEqual(c.since(), [end - EARLIER_WINDOW, end - MAX_SUFFIX]);
  assert.ok(
    got.messages.some((m) => m.skipped === "too_long"),
    "the long message shows as its bounded notice",
  );
});

test("a Core that keeps untilBytes serves only the near 1 MiB, and its answer teaches that it bounds reads", async () => {
  const record = dense(12 * MiB),
    end = record.length - 512 * 1024,
    c = core(record, { mode: "keep" }),
    bounds = {};
  const got = await page(record, c, end, { bounds });
  assert.deepEqual(c.reads, [[end - EARLIER_WINDOW, end]]);
  assert.equal(c.shipped[0], EARLIER_WINDOW, "exactly the 1 MiB that ends at the page's end");
  assert.ok(got.messages.length > 0);
  assert.equal(bounds.until, true, "a successful answer's untilBytes decides");
  // Deeper, where an unbounded read would ship 8 MiB, the page now asks for 1 MiB only.
  c.reads.length = 0;
  await page(record, c, 4 * MiB, { bounds });
  assert.deepEqual(c.reads, [[3 * MiB, 4 * MiB]]);
});

test("the near read keeps the bounds rule: only a successful answer's untilBytes decides", async () => {
  const record = dense(12 * MiB),
    end = record.length - 512 * 1024,
    near = end - EARLIER_WINDOW;
  // An older Core's answer has no untilBytes: not known to bound reads, and the near page is still used.
  const older = {},
    c = core(record);
  const got = await page(record, c, end, { bounds: older });
  assert.deepEqual(c.reads, [[near, end]]);
  assert.ok(got.messages.length > 0);
  assert.equal(older.until, false);
  // A refused near read is no evidence either way: what was known stays, and the refusal is the page's answer.
  for (const bounds of [{}, { until: false }]) {
    const was = bounds.until,
      r = core(record, { mode: "keep", refuse: (since) => since === near });
    const refused = await page(record, r, end, { bounds });
    assert.ok(refused.refused);
    assert.deepEqual(r.reads, [[near, end]]);
    assert.equal(bounds.until, was, `a refusal leaves ${was} as it was`);
  }
  // An untilBytes that isn't the end asked is not relied on: the one 8 MiB read follows, and it decides.
  const wrong = {},
    w = core(record, { mode: "keep" }),
    read = w.read;
  w.read = async (since, until) => {
    const got = await read(since, until);
    if (since === near && got.body) got.body.untilBytes -= 1;
    return got;
  };
  const after = await page(record, w, end, { bounds: wrong });
  assert.deepEqual(w.since(), [near, end - MAX_SUFFIX]);
  assert.ok(after.messages.length > 0);
  assert.equal(wrong.until, true, "the 8 MiB read's own untilBytes decides");
});
