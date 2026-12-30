import test from "node:test";
import assert from "node:assert/strict";
import { readPageBack, messagesFromWindow, MAX_SUFFIX } from "../lib/box-chat.mjs";

for (const [name, text] of [
  ["ASCII", "x".repeat(9 * 1048576)],
  ["UTF-8", "🦉".repeat(2400000)],
]) {
  test(`a page ending inside a long ${name} message uses its exact one-read prefix and shows one bounded notice`, async () => {
    const prefix = Buffer.from(
      JSON.stringify({
        type: "user",
        sessionId: "session",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tool", content: "p".repeat(4 * 1048576) }],
        },
      }) + "\n",
    );
    const message = Buffer.from(
      JSON.stringify({
        type: "assistant",
        uuid: "long-message",
        sessionId: "session",
        message: { role: "assistant", content: [{ type: "text", text }] },
      }) + "\n",
    );
    const record = Buffer.concat([
      prefix,
      message,
      Buffer.from(
        JSON.stringify({
          type: "user",
          sessionId: "session",
          message: { role: "user", content: "Later input" },
        }) + "\n",
      ),
    ]);
    let end = prefix.length + 6 * 1048576;
    // The window ends between characters, but well inside the message's JSON line.
    while ((record[end] & 0xc0) === 0x80) end++;
    const reads = [];
    const read = async (start) => {
      reads.push(start);
      const suffix = record.subarray(start, start + MAX_SUFFIX);
      return {
        body: {
          suffix: suffix.toString("utf8"),
          totalBytes: record.length,
          truncated: start + suffix.length < record.length,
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
    const result = await readPageBack({ end, floor: 0, windowMessages: 200, read, parse });
    assert.deepEqual(
      reads,
      [end - MAX_SUFFIX],
      "an exactly covered prefix needs no extra Core transfer",
    );
    assert.equal(result.messages.length, 1);
    assert.equal(result.messages[0].from, "agent");
    assert.equal(result.messages[0].skipped, "too_long");
    assert.equal(result.messages[0].text, "");
    assert.ok(
      result.olderFrom <= prefix.length,
      "the next page ends before the notice, so it is not repeated",
    );
  });
}
