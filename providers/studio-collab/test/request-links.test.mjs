import { test } from "node:test";
import assert from "node:assert/strict";
import { requestMarker, linkRequestMessages } from "../lib/request-links.mjs";
const A = "qitem-20990101010101-0011223344556677",
  B = "qitem-20990101010102-8899aabbccddeeff";
const user = (text, turn = "t1", complete = true) => ({
  id: "u-" + text,
  from: "user",
  text,
  native: { turnId: turn, turnInputComplete: complete },
});
const reply = (id = "a", turn = "t1", complete = true) => ({
  id,
  from: "agent",
  text: "A useful reply",
  native: { turnId: turn, turnInputComplete: complete, phase: "final_answer" },
});
const input = (id = A) => `Request ${id} (new)\n\nThe person’s exact goal.`;
test("only the explicit first-line protocol binds an input; original text remains unchanged", () => {
  assert.deepEqual(requestMarker(input()), {
    id: A,
    kind: "new",
    text: "The person’s exact goal.",
  });
  for (const text of [
    "A quote: " + input(),
    "From: sender@demo\nTo: lead@demo\n---\n" + input(),
    input().toLowerCase(),
    "Request " + A + " (new)\n\n",
  ])
    assert.equal(requestMarker(text), null);
  const messages = [user(input()), reply("progress"), reply("final")],
    out = linkRequestMessages(messages);
  assert.deepEqual(
    out.map((m) => m.request?.id),
    [A, A, A],
  );
  assert.deepEqual(
    out.map((m) => m.id),
    messages.map((m) => m.id),
  );
  assert.deepEqual(
    out.map((m) => m.text),
    messages.map((m) => m.text),
  );
});
test("two request markers in one turn preserve both inputs but do not assign an assistant", () => {
  for (const second of [A, B]) {
    const out = linkRequestMessages([user(input()), user(input(second)), reply()]);
    assert.equal(out[0].request.id, A);
    assert.equal(out[1].request.id, second);
    assert.equal(out[2].request, undefined);
  }
});
test("other unlinked input in the turn prevents assistant attribution", () => {
  const out = linkRequestMessages([user(input()), user("Another shared input"), reply()]);
  assert.equal(out[2].request, undefined);
});
test("missing turn IDs or incomplete retained turn coverage never scope assistant text", () => {
  for (const rows of [
    [user(input(), null), reply("a", null)],
    [user(input(), "t1", false), reply()],
    [user(input()), reply("a", "t2")],
  ])
    assert.equal(linkRequestMessages(rows).at(-1).request, undefined);
  assert.equal(linkRequestMessages([user(input(), null)])[0].request.id, A);
});
test("a later ambiguous snapshot removes old inferred links without losing records", () => {
  const prior = linkRequestMessages([user(input()), reply()]);
  const later = linkRequestMessages([...prior, user("Unlinked input")]);
  assert.equal(later[1].request, undefined);
  assert.equal(later.length, 3);
});

test("an explicit per-message token reconciles the exact input without text comparison", () => {
  const text = `Request ${A} (follow-up)\nMessage message-00112233\n\nSame words`;
  assert.deepEqual(requestMarker(text), {
    id: A,
    kind: "follow-up",
    messageId: "message-00112233",
    text: "Same words",
  });
  assert.equal(linkRequestMessages([user(text)])[0].request.messageId, "message-00112233");
});

test("explicitly typed startup context is not person input or a request marker", () => {
  const setup = { ...user(input(), null), native: { kind: "context" } };
  const out = linkRequestMessages([setup, user(input()), reply()]);
  assert.equal(out[0].request, undefined);
  assert.equal(out[2].request.id, A);
});
