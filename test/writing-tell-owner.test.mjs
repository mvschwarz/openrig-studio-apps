// Writing tells a piece's owner (a note, a Rewrite, Send back, a batch done) through the agents' chat. That chat (studio-collab's
// box-chat) refuses a send whose body doesn't name the agent's current conversation, so every Rewrite on such a Studio was refused
// before the agent saw it. The shipped tellOwner, against a fake chat that keeps the same rule.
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
const block = between(
  "// A roster that lists agents but shows none of their addresses",
  "// The changed words between two texts",
);
const chatRule = fs.readFileSync(
  new URL("../providers/studio-collab/lib/box-chat.mjs", import.meta.url),
  "utf8",
);

// conversations: what the roster shows on each read; current: what the chat holds when each send arrives.
function chat({ rosterStatus = 200, conversations = ["c1"], current = ["c1"], agent = true } = {}) {
  const sends = [],
    rosters = [];
  const api = async (u, opts) => {
    if (u === "/api/collab/chat/roster") {
      const conv = conversations[Math.min(rosters.length, conversations.length - 1)];
      rosters.push(conv);
      if (rosterStatus !== 200) return { status: rosterStatus };
      const a = {
        key: "k-writer",
        seat: "writer@team",
        session: "writer@team",
        ...(conv === undefined ? {} : { conversation: conv }),
      };
      return {
        status: 200,
        groups: [
          { agents: agent ? [a] : [{ key: "k-other", seat: "other@team", session: "other@team" }] },
        ],
      };
    }
    const body = JSON.parse(opts.body),
      now = current[Math.min(sends.length, current.length - 1)];
    sends.push(body);
    // box-chat's rule: only these keys, and the conversation named must be the agent's now (a first send names null).
    if (Object.keys(body).some((k) => !["text", "request_id", "conversation"].includes(k)))
      return { status: 400 };
    if (!("conversation" in body) || body.conversation !== now)
      return {
        status: 409,
        result: "refused",
        reason: "The agent's conversation changed. Refresh before sending; your text is kept.",
      };
    return { status: 200, result: "delivered" };
  };
  const tellOwner = new Function("api", "P", "crypto", `${block}; return tellOwner;`)(api, P, {
    randomUUID: () => `rid-${sends.length}-${rosters.length}`,
  });
  return {
    tell: (text = "Rewrite it.") => tellOwner({ owner: "writer@team" }, text),
    sends,
    rosters,
  };
}

test("the chat's own rule is the one this test keeps (a send must name the agent's conversation)", () => {
  assert.match(
    chatRule,
    /if \(!\("conversation" in body\) \|\| body\.conversation !== agent\.conversation\)\s*return \[\s*409/,
  );
  assert.match(chatRule, /\["text", "request_id", "conversation"\]\.includes\(k\)/);
});

test("a send names the conversation the roster shows, and the owner is told", async () => {
  const c = chat();
  assert.equal(await c.tell(), " writer was told.");
  assert.equal(c.sends.length, 1);
  assert.deepEqual(Object.keys(c.sends[0]).sort(), ["conversation", "request_id", "text"]);
  assert.equal(c.sends[0].conversation, "c1");
});

test("an agent with no conversation yet: the send names null, as a first send must", async () => {
  const c = chat({ conversations: [undefined], current: [null] });
  assert.equal(await c.tell(), " writer was told.");
  assert.equal(c.sends[0].conversation, null);
});

test("the conversation changed meanwhile: the roster is read again and the send tried once more, with the same request id", async () => {
  const c = chat({ conversations: ["c1", "c2"], current: ["c2", "c2"] });
  assert.equal(await c.tell(), " writer was told.");
  assert.equal(c.sends.length, 2);
  assert.deepEqual(
    c.sends.map((s) => s.conversation),
    ["c1", "c2"],
  );
  assert.equal(c.sends[0].request_id, c.sends[1].request_id, "one message, never two copies");
});

test("still refused after one more try: said plainly, never 'was told', and not tried a third time", async () => {
  const c = chat({ conversations: ["c1", "c2"], current: ["c9"] });
  const said = await c.tell();
  assert.match(
    said,
    /^ writer couldn't be told: its conversation kept changing while this was sent; the note is in the piece\.$/,
  );
  assert.equal(c.sends.length, 2);
});

test("no agents' chat here, or the owner not listed: said as before, nothing sent", async () => {
  const none = chat({ rosterStatus: 404 });
  assert.match(await none.tell(), /can't pass notes to its agents yet/);
  assert.equal(none.sends.length, 0);
  const missing = chat({ agent: false });
  assert.match(await missing.tell(), /isn't in this Studio's agent list/);
  assert.equal(missing.sends.length, 0);
});

test("refused for anything but a changed conversation: its reason said plainly, not tried again; 'may have arrived' (503 unknown) isn't called a failure", async () => {
  const make = (answer) => {
    const sends = [];
    const api = async (u, opts) =>
      u === "/api/collab/chat/roster"
        ? {
            status: 200,
            groups: [
              {
                agents: [
                  { key: "k", seat: "writer@team", session: "writer@team", conversation: "c1" },
                ],
              },
            ],
          }
        : (sends.push(opts), answer);
    return {
      tell: () =>
        new Function("api", "P", "crypto", `${block}; return tellOwner;`)(api, P, {
          randomUUID: () => "rid",
        })({ owner: "writer@team" }, "x"),
      sends,
    };
  };
  const prompt = make({
    status: 409,
    result: "refused",
    reason: "The agent is at a prompt. Your text is kept.",
  });
  assert.equal(
    await prompt.tell(),
    " writer couldn't be told (The agent is at a prompt); the note is in the piece.",
  );
  assert.equal(prompt.sends.length, 1, "not retried");
  const unknown = make({ status: 503, result: "unknown" });
  assert.equal(
    await unknown.tell(),
    " writer may not have been told: the Studio couldn't confirm it arrived, and didn't send it again; the note is in the piece.",
  );
  assert.equal(unknown.sends.length, 1);
});
