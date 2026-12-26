import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  createBoxChat,
  createSendLog,
  markOwnSends,
  recordLines,
  messagesFromWindow,
  EARLIER_WINDOW,
  MAX_SUFFIX,
  OMIT_CLAUDE,
  CALL_TIMEOUT_MS,
  RECORD_READ_TIMEOUT_MS,
} from "../lib/box-chat.mjs";
import { omitServe } from "./omit-serve.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// readPageBack's reads for a page ending at before, never below floor, while its Core isn't known to bound a read: from 1 MiB below
// before when Core would ship less than 8 MiB from there, followed by the one 8 MiB read only when that near read gives no page;
// deeper in the record, the one read from 8 MiB below before.
const pageBackReads = (before, total, floor = 0) => {
  const near = before - EARLIER_WINDOW,
    far = Math.max(floor, before - MAX_SUFFIX);
  return near > floor && total - near < MAX_SUFFIX ? [[near], [near, far]] : [[far]];
};
const assertPageBackReads = (got, before, total, msg, floor = 0) =>
  assert.ok(
    pageBackReads(before, total, floor).some((w) => JSON.stringify(w) === JSON.stringify(got)),
    `${msg}: read ${JSON.stringify(got)} for before ${before}, total ${total}`,
  );

function fixture(onAccepted, options = {}) {
  const nodes = ["lead", "build"].map((name, i) => ({
    nodeId: "original-" + name,
    rigId: "rig-1",
    runtime: i ? "claude-code" : "codex",
    logicalId: "workshop." + name,
    canonicalSessionName: "workshop-" + name + "@fixture",
    sessionStatus: "running",
    resumeType: "native",
    resumeToken: "original-conversation-" + name,
  }));
  nodes.push({
    nodeId: "caller",
    rigId: "rig-1",
    runtime: "terminal",
    canonicalSessionName: "caller@fixture",
  });
  const config = {
    lead: nodes[0].canonicalSessionName,
    customer: "caller@fixture",
    appAgents: { files: nodes[1].canonicalSessionName },
  };
  let owner = true,
    unreachable = false,
    sendUnknown = false,
    recordStatus = 200,
    badIdentity = false;
  const calls = [],
    sent = [];
  const records = Object.fromEntries(
    nodes
      .filter((n) => n.resumeToken)
      .map((n) => [
        n.canonicalSessionName,
        [
          n.runtime === "codex"
            ? {
                type: "response_item",
                payload: {
                  type: "message",
                  role: "user",
                  content: [{ type: "input_text", text: "Earlier request" }],
                },
              }
            : { type: "user", message: { role: "user", content: "Earlier request" } },
          n.runtime === "codex"
            ? {
                type: "response_item",
                payload: {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "Retained answer" }],
                },
              }
            : {
                type: "assistant",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "Retained answer" }],
                },
              },
        ]
          .map((x) => JSON.stringify(x))
          .join("\n") + "\n",
      ]),
  );
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET" });
    const u = new URL(url),
      p = u.pathname;
    if (unreachable) throw new Error("fixture not available");
    let body,
      status = 200;
    if (p === "/api/rigs") body = [{ id: "rig-1", name: "fixture" }];
    else if (p === "/api/rigs/rig-1/nodes") body = structuredClone(nodes);
    else if (p.startsWith("/api/transcripts/"))
      body = {
        session: decodeURIComponent(p.split("/")[3]),
        content: "Native quota/model modal. This is terminal output.",
        ingestHealth: { state: "live" },
      };
    else if (p.endsWith("/generation-record-expected") && options.legacy)
      return new Response('{"error":"not_found"}', { status: 404 });
    else if (p.endsWith("/generation-record-expected") || p.endsWith("/generation-record")) {
      const seat = decodeURIComponent(p.split("/")[3]),
        n = nodes.find((n) => n.canonicalSessionName === seat),
        text = records[seat];
      const expected = {
        nodeId: n.nodeId,
        sessionName: seat,
        runtime: n.runtime,
        nativeId: n.resumeToken,
      };
      if (p.endsWith("/generation-record-expected")) {
        assert.equal(u.searchParams.get("expectedNodeId"), n.nodeId);
        assert.equal(u.searchParams.get("expectedRuntime"), n.runtime);
        assert.equal(u.searchParams.get("expectedNativeId"), n.resumeToken);
      }
      body = {
        ...(!options.legacy
          ? {
              identityContract: 1,
              checkedIdentity: badIdentity ? { ...expected, nativeId: "changed" } : expected,
            }
          : {}),
        sessionId: n.resumeToken,
        runtime: n.runtime,
        generationId: "original-file-" + seat,
        totalBytes: Buffer.byteLength(text),
        ...(u.searchParams.has("sinceBytes")
          ? {
              suffix: Buffer.from(text)
                .subarray(Number(u.searchParams.get("sinceBytes")))
                .toString(),
              truncated: false,
            }
          : {}),
      };
      status = recordStatus;
      options.mutateRead?.({ body, u, n, nodes });
    } else if (p === "/api/transport/send") {
      sent.push({ body: JSON.parse(init.body), headers: init.headers });
      if (sendUnknown) throw new Error("lost answer");
      body = { ok: true, outcome: "dispatched" };
    } else if (options.extraApi) {
      const x = options.extraApi(p, u, nodes);
      if (x instanceof Response) return x;
      if (x === undefined) throw new Error("Unexpected API " + p);
      body = x;
    } else throw new Error("Unexpected API " + p);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  const api = createBoxChat({
    daemon: "http://127.0.0.1:1",
    gate: options.gate || (async () => ({ owner, email: "reviewer@example.invalid" })),
    settings: () => config,
    writes: true,
    fetchImpl,
    onAccepted,
    ...(options.boxChat || {}),
  });
  const req = { method: "GET", headers: {} },
    post = { method: "POST" };
  return {
    api,
    nodes,
    config,
    calls,
    sent,
    req,
    post,
    setOwner: (x) => (owner = x),
    setUnreachable: (x) => (unreachable = x),
    setUnknown: (x) => (sendUnknown = x),
    records,
    setRecordStatus: (x) => (recordStatus = x),
    setBadIdentity: (x) => (badIdentity = x),
    read: (a, options) =>
      api.handle(
        { method: "GET", headers: { "x-openrig-conversation": a.conversation } },
        a.key,
        undefined,
        options,
      ),
  };
}

function claudeRows(session) {
  const A = "qitem-20990101010101-0011223344556677";
  const user = (uuid, promptId, text, parentUuid = null) => ({
    type: "user",
    uuid,
    parentUuid,
    promptId,
    sessionId: session,
    isSidechain: false,
    message: { role: "user", content: text },
  });
  const reply = (uuid, parentUuid, text) => ({
    type: "assistant",
    uuid,
    parentUuid,
    sessionId: session,
    isSidechain: false,
    message: {
      id: "api-" + uuid,
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text }],
    },
  });
  return {
    A,
    user,
    reply,
    rows: [
      user(
        "input-a",
        "prompt-a",
        `\n\n<pasted_content id="5513">\nRequest ${A} (new)\nMessage receipt-original\n\nOriginal question\n</pasted_content id="5513">`,
      ),
      {
        type: "attachment",
        uuid: "attachment-a",
        parentUuid: "input-a",
        sessionId: session,
        isSidechain: false,
      },
      {
        type: "user",
        uuid: "tool-a",
        parentUuid: "attachment-a",
        promptId: "prompt-a",
        sessionId: session,
        isSidechain: false,
        message: { role: "user", content: [{ type: "tool_result", content: [] }] },
      },
      reply("answer-a", "tool-a", "Original answer"),
      user("peer", "prompt-peer", "Unrelated peer input", "answer-a"),
      reply("peer-answer", "peer", "Peer reply"),
      user(
        "input-b",
        "prompt-b",
        `\n\n<pasted_content id="5513">\nRequest ${A} (follow-up)\nMessage receipt-followup\n\nFollow-up question\n</pasted_content id="5513">`,
        "peer-answer",
      ),
      reply("answer-b", "input-b", "Current answer"),
    ],
  };
}
test("Claude native paste normalization does not assign quoted or incomplete protocol text", async () => {
  for (const change of [
    (s) => "A quote:\n" + s,
    (s) => s + "\nMore input",
    (s) => s.replace("Message receipt-original\n", ""),
    (s) => s.replace("Request ", "Quoted request "),
    (s) => s.replace('</pasted_content id="5513">', ""),
    (s) => s.replace('</pasted_content id="5513">', '</pasted_content id="9999">'),
    (s) => s + "\n" + s.replace("0011223344556677", "8899aabbccddeeff"),
    (s) =>
      (
        s +
        "\n" +
        s.replace("5513", "5514").replace("0011223344556677", "8899aabbccddeeff")
      ).replaceAll(/<\/pasted_content id="[0-9]+">/g, "</pasted_content>"),
  ]) {
    const f = fixture(),
      n = f.nodes[1],
      { rows } = claudeRows(n.resumeToken);
    rows.splice(4);
    rows[0].message.content = change(rows[0].message.content);
    f.records[n.canonicalSessionName] = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    const roster = (await f.api.handle(f.req, "roster"))[1],
      agent = roster.groups[0].agents.find((a) => a.seat === n.canonicalSessionName),
      [, out] = await f.read(agent);
    assert.ok(out.messages.every((m) => !m.request));
    assert.equal(f.sent.length, 0);
  }
});
test("Claude exact parent/prompt turns link the request and follow-up but not intervening peer replies, also in a byte window", async () => {
  for (const windowed of [false, true]) {
    const f = fixture(undefined, { boxChat: { windowMessages: 1 } }),
      n = f.nodes[1],
      { A, rows } = claudeRows(n.resumeToken);
    rows.unshift({
      type: "user",
      uuid: "older-unknown",
      sessionId: n.resumeToken,
      message: { role: "user", content: "Older input outside this parent chain" },
    });
    f.records[n.canonicalSessionName] =
      (windowed ? JSON.stringify({ type: "padding", text: "x".repeat(300000) }) + "\n" : "") +
      rows.map((r) => JSON.stringify(r)).join("\n") +
      "\n";
    const roster = (await f.api.handle(f.req, "roster"))[1],
      agent = roster.groups[0].agents.find((a) => a.seat === n.canonicalSessionName),
      [code, out] = await f.read(agent);
    assert.equal(code, 200);
    assert.deepEqual(
      out.messages
        .filter((m) => m.from === "agent" && m.request)
        .map((m) => [m.text, m.request.id, m.native.phase]),
      [
        ["Original answer", A, "final_answer"],
        ["Current answer", A, "final_answer"],
      ],
    );
    assert.equal(out.messages.find((m) => m.text === "Peer reply").request, undefined);
    assert.equal(out.history.windowed, windowed);
    assert.equal(f.sent.length, 0);
    assert.equal(
      out.messages.find((m) => m.text === "Current answer").native.messageId,
      "answer-b",
    );
  }
});
test("Claude incomplete, conflicting, foreign and sidechain parent evidence never assigns a reply", async () => {
  const variants = [
    (rows) => {
      rows[3].parentUuid = "absent";
    },
    (rows) => {
      rows[2].parentUuid = "tool-a";
    },
    (rows) => {
      rows[1].sessionId = "other";
    },
    (rows) => {
      rows[3].isSidechain = true;
    },
    (rows) => {
      rows[0].isMeta = true;
    },
    (rows) => {
      delete rows[0].promptId;
    },
    (rows) => {
      rows.push({ ...rows[1] });
    },
    (rows) => {
      rows.splice(3, 0, {
        ...rows[0],
        uuid: "second-input",
        message: { role: "user", content: "Another input in that same prompt" },
      });
    },
  ];
  for (const mutate of variants) {
    const f = fixture(),
      n = f.nodes[1],
      { rows } = claudeRows(n.resumeToken);
    rows.splice(4);
    mutate(rows);
    f.records[n.canonicalSessionName] = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    const roster = (await f.api.handle(f.req, "roster"))[1],
      agent = roster.groups[0].agents.find((a) => a.seat === n.canonicalSessionName),
      [code, out] = await f.read(agent);
    assert.equal(code, 200);
    assert.equal(out.messages.filter((m) => m.from === "agent" && m.request).length, 0);
    assert.equal(f.sent.length, 0);
  }
});
test("selected Claude requests retain older linked answers beyond the ordinary byte and message caps on both record contracts", async () => {
  for (const legacy of [false, true]) {
    const f = fixture(undefined, { legacy }),
      n = f.nodes[1],
      { A, rows, user, reply } = claudeRows(n.resumeToken),
      busy = [];
    for (let i = 0; i < 220; i++)
      busy.push(
        user("busy-" + i, "busy-prompt-" + i, "Unrelated input"),
        reply("busy-answer-" + i, "busy-" + i, "Unrelated answer"),
      );
    rows.splice(4, 0, { type: "padding", text: "x".repeat(400000) }, ...busy);
    f.records[n.canonicalSessionName] = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    const roster = (await f.api.handle(f.req, "roster"))[1],
      agent = roster.groups[0].agents.find((a) => a.seat === n.canonicalSessionName),
      ordinary = (await f.read(agent))[1];
    assert.ok(!ordinary.messages.some((m) => m.text === "Original answer"));
    const [code, selected] = await f.read(agent, { requestId: A });
    assert.equal(code, 200);
    assert.ok(selected.messages.length <= 400);
    assert.deepEqual(
      selected.messages.filter((m) => m.from === "agent" && m.request?.id === A).map((m) => m.text),
      ["Original answer", "Current answer"],
    );
    assert.equal(f.sent.length, 0);
  }
});
test("selected Codex requests retain older linked answers beyond the ordinary tail on both record contracts", async () => {
  const A = "qitem-20990101010101-0011223344556677";
  const say = (key, role, turn, text) => ({
    timestamp: "2099-01-01T00:00:00.000Z",
    type: "response_item",
    payload: {
      id: key,
      type: "message",
      role,
      ...(role === "assistant" ? { phase: "final_answer" } : {}),
      content: [{ type: role === "user" ? "input_text" : "output_text", text }],
      internal_chat_message_metadata_passthrough: {
        turn_id: turn,
        content_item_kinds: ["user.text"],
      },
    },
  });
  const started = (turn) => ({
    type: "event_msg",
    payload: { type: "task_started", turn_id: turn },
  });
  for (const legacy of [false, true]) {
    const f = fixture(undefined, { legacy, boxChat: { windowMessages: 1 } }),
      n = f.nodes[0]; // a tail that already holds an input and a message stays the tail
    f.records[n.canonicalSessionName] =
      [
        started("turn-a"),
        say(
          "input-a",
          "user",
          "turn-a",
          `Request ${A} (new)\nMessage receipt-original\n\nOriginal question`,
        ),
        say("answer-a", "assistant", "turn-a", "Original answer"),
        { type: "padding", text: "x".repeat(400000) },
        started("turn-b"),
        say("input-b", "user", "turn-b", "Unrelated input"),
        say("answer-b", "assistant", "turn-b", "Unrelated answer"),
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n";
    const roster = (await f.api.handle(f.req, "roster"))[1],
      agent = roster.groups[0].agents.find((a) => a.seat === n.canonicalSessionName),
      ordinary = (await f.read(agent))[1];
    assert.ok(
      !ordinary.messages.some((m) => m.text === "Original answer"),
      "an ordinary read stays on the tail",
    );
    const [code, selected] = await f.read(agent, { requestId: A });
    assert.equal(code, 200);
    assert.deepEqual(
      selected.messages.filter((m) => m.request?.id === A).map((m) => m.text),
      [`Request ${A} (new)\nMessage receipt-original\n\nOriginal question`, "Original answer"],
    );
    assert.equal(f.sent.length, 0);
  }
});
test("legacy record compatibility checks native, roster and generation and never substitutes for a newer identity refusal", async () => {
  const mutations = [
    ({ body }) => (body.sessionId = "replacement"),
    ({ body }) => (body.runtime = "codex"),
    ({ body, u }) => {
      if (u.searchParams.has("sinceBytes")) body.generationId = "replacement";
    },
    ({ body, u, n }) => {
      if (u.searchParams.has("sinceBytes"))
        body.suffix = body.suffix.replaceAll(n.resumeToken, "foreign-native");
    },
    ({ u, n }) => {
      if (u.searchParams.has("sinceBytes")) n.nodeId = "replacement-node";
    },
  ];
  for (const mutateRead of mutations) {
    const f = fixture(undefined, { legacy: true, mutateRead }),
      n = f.nodes[1],
      { rows } = claudeRows(n.resumeToken);
    f.records[n.canonicalSessionName] = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    const roster = (await f.api.handle(f.req, "roster"))[1],
      agent = roster.groups[0].agents.find((a) => a.seat === n.canonicalSessionName),
      [code, out] = await f.read(agent);
    assert.ok([409, 503].includes(code));
    assert.equal(out.messages, undefined);
    assert.equal(f.sent.length, 0);
  }
  const f = fixture();
  f.setRecordStatus(409);
  const roster = (await f.api.handle(f.req, "roster"))[1];
  assert.equal((await f.read(roster.groups[0].agents[0]))[0], 409);
  assert.ok(!f.calls.some((c) => new URL(c.url).pathname.endsWith("/generation-record")));
});
test("accepted-message observation runs only after a confirmed send and receives no message body", async () => {
  const seen = [],
    f = fixture((...args) => seen.push(args)),
    r = (await f.api.handle(f.req, "roster"))[1],
    a = r.groups[0].agents[0];
  const body = {
    text: "Retained private draft",
    request_id: "fixture-alert-0001",
    conversation: a.conversation,
  };
  await f.read(a);
  assert.equal(seen.length, 0);
  f.setOwner(false);
  assert.equal((await f.api.handle(f.post, a.key, body))[0], 403);
  assert.equal(seen.length, 0);
  f.setOwner(true);
  assert.equal((await f.api.handle(f.post, a.key, { ...body, conversation: "stale" }))[0], 409);
  assert.equal(seen.length, 0);
  f.setUnknown(true);
  assert.equal((await f.api.handle(f.post, a.key, body))[1].result, "unknown");
  assert.equal(seen.length, 0);
  f.setUnknown(false);
  assert.equal((await f.api.handle(f.post, a.key, body))[1].result, "accepted");
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], f.post);
  assert.equal(seen[0][1].email, "reviewer@example.invalid");
  assert.equal(seen[0].length, 2);
  assert.ok(!JSON.stringify(seen).includes(body.text));
});
test("throwing, rejecting and pending observers do not change or delay the accepted customer response", async () => {
  for (const observer of [
    () => {
      throw Error("observer");
    },
    () => Promise.reject(Error("observer")),
    () => new Promise(() => {}),
  ]) {
    const f = fixture(observer),
      r = (await f.api.handle(f.req, "roster"))[1],
      a = r.groups[0].agents[0];
    const result = await Promise.race([
      f.api.handle(f.post, a.key, {
        text: "Useful request",
        request_id: "fixture-alert-0002",
        conversation: a.conversation,
      }),
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 100)),
    ]);
    assert.notEqual(result, "blocked");
    assert.equal(result[0], 200);
    assert.equal(result[1].result, "accepted");
    assert.equal(f.sent.length, 1);
  }
});
test("app defaults and explicit choices use original node keys; no terminal caller or raw resume handles leak", async () => {
  const f = fixture(),
    [code, r] = await f.api.handle(f.req, "roster");
  assert.equal(code, 200);
  assert.equal(r.groups[0].agents.length, 2);
  assert.notEqual(r.defaults["*"], r.defaults.files);
  assert.equal(
    r.groups[0].agents.find((a) => a.key === r.defaults.files).seat,
    "workshop-build@fixture",
  );
  assert.ok(!JSON.stringify(r).includes("original-conversation-"));
});
test("chat and terminal return the exact same original conversation handle and retained output without a write", async () => {
  const f = fixture(),
    r = (await f.api.handle(f.req, "roster"))[1],
    key = r.defaults["*"];
  const chat = (await f.read(r.groups[0].agents.find((a) => a.key === key)))[1],
    term = (await f.api.handle(f.req, key + "/terminal"))[1];
  assert.equal(chat.conversation, term.conversation);
  assert.equal(chat.nodeId, term.nodeId);
  assert.equal(chat.session, term.terminalSession);
  assert.deepEqual(
    chat.messages.map((m) => [m.from, m.text]),
    [
      ["user", "Earlier request"],
      ["agent", "Retained answer"],
    ],
  );
  assert.equal(chat.history.kind, "native-record-window");
  assert.equal(f.sent.length, 0);
  assert.ok(f.calls.every((c) => c.method === "GET"));
});
test("send targets that original canonical session, uses Core deliveryId and customer actor, never force/launch/chatroom", async () => {
  const f = fixture(),
    r = (await f.api.handle(f.req, "roster"))[1],
    a = r.groups[0].agents[0];
  const body = {
    text: "Revise the retained work",
    request_id: "fixture-message-0001",
    conversation: a.conversation,
  };
  const [code, out] = await f.api.handle(f.post, a.key, body);
  assert.equal(code, 200);
  assert.equal(out.result, "accepted");
  assert.match(out.response, /not been confirmed/);
  assert.equal(f.sent[0].body.session, a.seat);
  assert.equal(f.sent[0].headers["x-openrig-session"], "caller@fixture");
  assert.equal(f.sent[0].body.verify, true);
  assert.equal(f.sent[0].body.force, undefined);
  await f.api.handle(f.post, a.key, body);
  assert.equal(f.sent[0].body.deliveryId, f.sent[1].body.deliveryId);
  assert.ok(
    f.calls.filter((c) => c.method === "POST").every((c) => c.url.endsWith("/api/transport/send")),
  );
});
test("same seat with another native conversation refuses the stale send before transport", async () => {
  const f = fixture(),
    r = (await f.api.handle(f.req, "roster"))[1],
    a = r.groups[0].agents[0];
  f.nodes[0].resumeToken = "different-native-conversation";
  const [code, out] = await f.api.handle(f.post, a.key, {
    text: "Old draft",
    request_id: "fixture-message-0002",
    conversation: a.conversation,
  });
  assert.equal(code, 409);
  assert.match(out.reason, /conversation changed/);
  assert.equal(f.sent.length, 0);
});
test("node replacement never rebinds an old key by matching its human label", async () => {
  const f = fixture(),
    r = (await f.api.handle(f.req, "roster"))[1],
    key = r.defaults["*"];
  f.nodes[0].nodeId = "replacement-node";
  assert.equal((await f.api.handle(f.req, key))[0], 404);
  assert.equal(f.sent.length, 0);
});
test("unknown native identity and stopped original stay unavailable, no fallback agent", async () => {
  const f = fixture(),
    r = (await f.api.handle(f.req, "roster"))[1],
    key = r.defaults["*"];
  f.nodes[0].resumeToken = null;
  assert.equal((await f.api.handle(f.req, key + "/terminal"))[0], 409);
  f.nodes[0].sessionStatus = "exited";
  assert.equal((await f.api.handle(f.req, key))[0], 409);
  const roster = (await f.api.handle(f.req, "roster"))[1];
  assert.equal(roster.defaults["*"], key);
  assert.equal(f.sent.length, 0);
});
test("non-owner refuses before inventory, unavailable inventory never becomes an empty team", async () => {
  const f = fixture();
  f.setOwner(false);
  assert.equal((await f.api.handle(f.req, "roster"))[0], 403);
  assert.equal(f.calls.length, 0);
  f.setOwner(true);
  f.setUnreachable(true);
  assert.equal((await f.api.handle(f.req, "roster"))[0], 503);
});
test("malformed/custom fields cannot choose a command/recipient, lost send answer stays unknown without retry", async () => {
  const f = fixture(),
    r = (await f.api.handle(f.req, "roster"))[1],
    a = r.groups[0].agents[0],
    body = { text: "Hello", request_id: "fixture-message-0003", conversation: a.conversation };
  assert.equal((await f.api.handle(f.post, a.key, { ...body, session: "other@fixture" }))[0], 400);
  assert.equal(f.sent.length, 0);
  f.setUnknown(true);
  const [code, out] = await f.api.handle(f.post, a.key, body);
  assert.equal(code, 503);
  assert.equal(out.result, "unknown");
  assert.equal(f.sent.length, 1);
});

test("ordinary Codex and Claude chat reads native user/assistant messages; raw terminal stays explicit", async () => {
  for (const index of [0, 1]) {
    const f = fixture(),
      r = (await f.api.handle(f.req, "roster"))[1],
      a = r.groups[0].agents[index];
    const [code, chat] = await f.read(a);
    assert.equal(code, 200);
    assert.deepEqual(
      chat.messages.map((m) => [m.from, m.text]),
      [
        ["user", "Earlier request"],
        ["agent", "Retained answer"],
      ],
    );
    assert.ok(!JSON.stringify(chat).includes("quota/model"));
    assert.ok(!f.calls.some((c) => c.url.includes("/api/transcripts/")));
    const [curtainCode, curtain] = await f.api.handle(f.req, a.key + "/curtain");
    assert.equal(curtainCode, 200);
    assert.match(curtain.text, /quota\/model/);
    assert.equal(f.sent.length, 0);
  }
});
test("held read selection is checked before native metadata; mismatch, missing API and unreadable records never fall back to terminal", async () => {
  for (const mode of [
    "absent",
    "stale",
    "changed-roster",
    "bad-receipt",
    "missing-api",
    "bad-record",
  ]) {
    const f = fixture(),
      r = (await f.api.handle(f.req, "roster"))[1],
      a = r.groups[0].agents[0];
    const headers =
      mode === "absent"
        ? {}
        : { "x-openrig-conversation": mode === "stale" ? "stale" : a.conversation };
    if (mode === "changed-roster") f.nodes[0].resumeToken = "new-native";
    if (mode === "bad-receipt") f.setBadIdentity(true);
    if (mode === "missing-api") f.setRecordStatus(404);
    if (mode === "bad-record") f.records[a.seat] = "not JSON\n";
    const [code] = await f.api.handle({ method: "GET", headers }, a.key);
    assert.ok(code >= 400, mode);
    const records = f.calls.filter((c) => c.url.includes("/generation-record"));
    if (["absent", "stale", "changed-roster"].includes(mode)) assert.equal(records.length, 0, mode);
    assert.ok(!f.calls.some((c) => c.url.includes("/api/transcripts/")), mode);
    assert.equal(f.sent.length, 0);
  }
});

test("native message provenance distinguishes explicit context and phases without guessing user.text origin", async () => {
  const f = fixture(),
    a = (await f.api.handle(f.req, "roster"))[1].groups[0].agents[0];
  const message = (id, role, text, kinds, phase) => ({
    type: "response_item",
    payload: {
      type: "message",
      id,
      role,
      phase,
      internal_chat_message_metadata_passthrough: { turn_id: "turn-1", content_item_kinds: kinds },
      content: [{ type: role === "user" ? "input_text" : "output_text", text }],
    },
  });
  f.records[a.seat] =
    [
      message("ctx", "user", "ordinary words", [
        "agents_md.instructions",
        "environments.environment_context",
      ]),
      message("input", "user", "# AGENTS.md is my actual question", ["user.text"]),
      message("progress", "assistant", "Useful progress", ["unknown"], "commentary"),
      message("reply", "assistant", "Final answer", ["unknown"], "final_answer"),
    ]
      .map(JSON.stringify)
      .join("\n") + "\n";
  const [status, out] = await f.read(a);
  assert.equal(status, 200);
  assert.deepEqual(
    out.messages.map((m) => [
      m.text,
      m.native?.kind,
      m.native?.phase,
      m.native?.messageId,
      m.native?.turnId,
    ]),
    [
      ["ordinary words", "context", undefined, "ctx", "turn-1"],
      ["# AGENTS.md is my actual question", "input", undefined, "input", "turn-1"],
      ["Useful progress", "message", "commentary", "progress", "turn-1"],
      ["Final answer", "message", "final_answer", "reply", "turn-1"],
    ],
  );
  assert.equal(f.sent.length, 0);
});

test("partial/unknown context kinds remain visible input and missing native IDs stay readable", async () => {
  const f = fixture(),
    a = (await f.api.handle(f.req, "roster"))[1].groups[0].agents[0];
  f.records[a.seat] =
    [
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          internal_chat_message_metadata_passthrough: {
            content_item_kinds: ["agents_md.instructions", "user.text"],
          },
          content: [{ type: "input_text", text: "Mixed native input" }],
        },
      },
    ]
      .map(JSON.stringify)
      .join("\n") + "\n";
  const [, out] = await f.read(a);
  assert.equal(out.messages[0].native.kind, "input");
  assert.equal(out.messages[0].text, "Mixed native input");
});

test("a verified person's own Studio send is marked {by} in a later read, and their viewer carries the same address", async () => {
  const ann = {
    owner: true,
    email: "ann@example.invalid",
    human: { email: "ann@example.invalid", address: "ann@external", label: "Ann" },
  };
  let who = ann;
  const f = fixture(undefined, { gate: async () => who }),
    r = (await f.api.handle(f.req, "roster"))[1],
    a = r.groups[0].agents[0],
    seat = a.seat;
  const row = (text, at) =>
    JSON.stringify({
      timestamp: at,
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
    });
  f.records[seat] +=
    row("Please check the build", new Date(Date.now() - 60_000).toISOString()) + "\n"; // typed before the send
  assert.equal(
    (
      await f.api.handle(f.post, a.key, {
        text: "Please check the build",
        request_id: "fixture-own-0001",
        conversation: a.conversation,
      })
    )[0],
    200,
  );
  f.records[seat] +=
    row("Please check the build\n", new Date(Date.now() + 1000).toISOString()) +
    "\n" +
    row("Typed in the terminal", new Date(Date.now() + 2000).toISOString()) +
    "\n";
  let [, out] = await f.read(a);
  assert.equal(out.viewer.address, "ann@external");
  assert.deepEqual(
    out.messages.filter((m) => m.from === "user").map((m) => [m.text.trim(), m.by]),
    [
      ["Earlier request", undefined],
      ["Please check the build", undefined],
      ["Please check the build", "ann@external"],
      ["Typed in the terminal", undefined],
    ],
  );
  // another verified person reading sees Ann's mark and their own address
  who = {
    ...ann,
    email: "bo@example.invalid",
    human: { email: "bo@example.invalid", address: "bo@external", label: "Bo" },
  };
  [, out] = await f.read(a);
  assert.equal(out.viewer.address, "bo@external");
  assert.equal(out.messages.filter((m) => m.by).length, 1);
});

test("without a linked person (no human bindings, not the local page) a viewer has no address, and its send is recorded as its own e-mail", async () => {
  const f = fixture(),
    r = (await f.api.handle(f.req, "roster"))[1],
    a = r.groups[0].agents[0],
    seat = a.seat;
  assert.equal(
    (
      await f.api.handle(f.post, a.key, {
        text: "Shared caller text",
        request_id: "fixture-own-0002",
        conversation: a.conversation,
      })
    )[0],
    200,
  );
  f.records[seat] +=
    JSON.stringify({
      timestamp: new Date(Date.now() + 1000).toISOString(),
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Shared caller text" }],
      },
    }) + "\n";
  const [, out] = await f.read(a);
  assert.equal(out.viewer.address, undefined);
  assert.deepEqual(
    out.messages.filter((m) => m.by).map((m) => [m.text.trim(), m.by]),
    [["Shared caller text", "reviewer@example.invalid"]],
    "their own e-mail, never the configured caller",
  );
  // the trusted local page is the configured caller
  const g = fixture(undefined, { gate: async () => ({ owner: true, localPrimary: true }) }),
    r2 = (await g.api.handle(g.req, "roster"))[1];
  assert.equal((await g.read(r2.groups[0].agents[0]))[1].viewer.address, "caller@fixture");
});

test("markOwnSends: only a turn recorded at or after the send, in the same conversation, within the window; one turn per send", () => {
  const at = (s) => new Date(Date.parse("2026-11-20T12:00:00Z") + s * 1000).toISOString();
  const log = createSendLog(null, { now: () => Date.parse(at(0)) });
  log.record("s@r", { by: "ann@team", conv: "c1", text: "Yes", at: at(0) });
  log.record("s@r", { by: "bo@team", conv: "c1", text: "Yes", at: at(5) });
  const m = markOwnSends(
    [
      { from: "user", text: "Yes", at: at(-1) },
      { from: "user", text: "Yes", at: at(3) },
      { from: "user", text: "Yes", at: at(10) },
      { from: "user", text: "Yes", at: at(20) },
      { from: "user", text: "Yes" },
      { from: "agent", text: "Yes", at: at(30) },
    ],
    log.list("s@r"),
    "c1",
  );
  assert.deepEqual(
    m.map((x) => x.by),
    [undefined, "ann@team", "bo@team", undefined, undefined, undefined],
    "a turn typed just before a send is never the sender's",
  );
  assert.ok(
    markOwnSends([{ from: "user", text: "Yes", at: at(3) }], log.list("s@r"), "c2").every(
      (x) => x.by === undefined,
    ),
    "another conversation on the seat",
  );
  const late = markOwnSends(
    [{ from: "user", text: "Yes", at: at(31 * 60) }],
    log.list("s@r"),
    "c1",
  );
  assert.equal(late[0].by, undefined, "an entry the read never consumed expires after the window");
});

test("markOwnSends: a long send that a Claude Code seat recorded as a paste (whole-line pasted_content tags) is still the sender's", () => {
  const at = (s) => new Date(Date.parse("2026-11-20T12:00:00Z") + s * 1000).toISOString(),
    text = "A long request\nwith two lines";
  const log = createSendLog(null, { now: () => Date.parse(at(0)) });
  log.record("s@r", { by: "ann@team", conv: "c", text, at: at(0) });
  assert.equal(
    markOwnSends(
      [
        {
          from: "user",
          text: '<pasted_content id="1">\n' + text + "\n</pasted_content>",
          at: at(2),
        },
      ],
      log.list("s@r"),
      "c",
    )[0].by,
    "ann@team",
  );
  const q = createSendLog(null, { now: () => Date.parse(at(0)) });
  q.record("s@r", { by: "ann@team", conv: "c", text: "see <pasted_content> here", at: at(0) });
  assert.equal(
    markOwnSends([{ from: "user", text: "see here", at: at(2) }], q.list("s@r"), "c")[0].by,
    undefined,
  );
});

test("the send log keeps no text, 0600 per seat, newest 200, drops entries older than 7 days on read too, and survives a new instance", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sends-")), "box-chat-sends");
  let t = Date.parse("2026-11-01T00:00:00Z");
  const log = createSendLog(dir, { now: () => t }),
    e = (text) => ({ by: "ann@team", conv: "c", text, at: new Date(t).toISOString() });
  log.record("s@r", e("old one"));
  assert.equal(log.list("s@r").length, 1);
  t += 8 * 86400_000;
  assert.equal(log.list("s@r").length, 0, "cut on read");
  for (let i = 0; i < 205; i++) log.record("s@r", e("msg " + i));
  const again = createSendLog(dir, { now: () => t }).list("s@r");
  assert.equal(again.length, 200);
  assert.ok(again.every((x) => Object.keys(x).sort().join() === "at,by,conv,sha"));
  const [file] = fs.readdirSync(dir);
  assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, file), "utf8"), /msg 1|old one/);
});

// Single-rig read reuse: a polled conversation doesn't re-read the roster on every read; identity is still checked by the record read.
const rosterCalls = (f) => f.calls.filter((c) => new URL(c.url).pathname === "/api/rigs").length;
test("single-rig: back-to-back conversation reads reuse one roster; the record check still runs on every read", async () => {
  const f = fixture(),
    n = f.nodes[1];
  const agent = (await f.api.handle(f.req, "roster"))[1].groups[0].agents.find(
    (a) => a.seat === n.canonicalSessionName,
  );
  const before = rosterCalls(f);
  for (let i = 0; i < 3; i++) assert.equal((await f.read(agent))[0], 200);
  assert.equal(rosterCalls(f) - before, 1, "three reads, one roster");
  assert.equal(
    f.calls.filter((c) => new URL(c.url).pathname.endsWith("/generation-record-expected")).length,
    6,
    "two record reads per read, every time",
  );
});
test("single-rig: readReuseMs 0 reads the roster fresh every time (as before)", async () => {
  const f = fixture(undefined, { boxChat: { readReuseMs: 0 } }),
    n = f.nodes[1];
  const agent = (await f.api.handle(f.req, "roster"))[1].groups[0].agents.find(
    (a) => a.seat === n.canonicalSessionName,
  );
  const before = rosterCalls(f);
  for (let i = 0; i < 3; i++) assert.equal((await f.read(agent))[0], 200);
  assert.equal(rosterCalls(f) - before, 3);
});
test("single-rig: a conversation that changed inside the reuse window is answered from a fresh roster (the same refusal as before)", async () => {
  const f = fixture(),
    n = f.nodes[1];
  const agent = (await f.api.handle(f.req, "roster"))[1].groups[0].agents.find(
    (a) => a.seat === n.canonicalSessionName,
  );
  assert.equal((await f.read(agent))[0], 200); // warms the reuse
  const fresh = fixture(undefined, { boxChat: { readReuseMs: 0 } });
  const freshAgent = (await fresh.api.handle(fresh.req, "roster"))[1].groups[0].agents.find(
    (a) => a.seat === n.canonicalSessionName,
  );
  n.resumeToken = "a-new-native-conversation";
  fresh.nodes[1].resumeToken = "a-new-native-conversation";
  const [code, out] = await f.read(agent),
    [want, wantOut] = await fresh.read(freshAgent);
  assert.notEqual(code, 200);
  assert.deepEqual([code, out.reason], [want, wantOut.reason], "same answer as with no reuse");
});
test("single-rig: a send never uses the reused roster", async () => {
  const f = fixture(),
    n = f.nodes[1];
  const agent = (await f.api.handle(f.req, "roster"))[1].groups[0].agents.find(
    (a) => a.seat === n.canonicalSessionName,
  );
  assert.equal((await f.read(agent))[0], 200);
  const before = rosterCalls(f);
  const [code, out] = await f.api.handle({ method: "POST", headers: {} }, agent.key, {
    text: "hello",
    request_id: "reuse-send-0001",
    conversation: agent.conversation,
  });
  assert.equal(code, 200, JSON.stringify(out));
  assert.equal(f.sent.at(-1).body.session, agent.seat, "a real send");
  assert.ok(rosterCalls(f) - before >= 1, "the send read the roster itself");
});

// The read window is sized by messages: one reply that runs tools writes hundreds of KB after the person's message, and a fixed 256 KiB tail showed the reply without the message it answered.
function toolHeavyRecord(session, { pairs = 20, size = 20000 } = {}) {
  const rows = [],
    at = (s) => `2026-11-24T21:15:${String(s).padStart(2, "0")}.000Z`;
  let parent = null,
    n = 0;
  const push = (row) => {
    const uuid = "u-" + ++n;
    rows.push({
      uuid,
      parentUuid: parent,
      sessionId: session,
      isSidechain: false,
      timestamp: at(Math.min(59, n)),
      ...row,
    });
    parent = uuid;
  };
  push({ type: "user", message: { role: "user", content: "Earlier startup note" } });
  push({
    type: "assistant",
    message: {
      id: "api-0",
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Ready." }],
    },
  });
  push({
    type: "user",
    message: { role: "user", content: "Hi! I'm new here and want to see what my agents can do." },
  });
  for (let i = 0; i < pairs; i++) {
    push({
      type: "assistant",
      message: {
        id: "api-t" + i,
        role: "assistant",
        content: [{ type: "tool_use", id: "tool-" + i, name: "Bash", input: { command: "ls" } }],
      },
    });
    push({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tool-" + i, content: "x".repeat(size) }],
      },
    });
  }
  push({
    type: "assistant",
    message: {
      id: "api-r",
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "I'm the lead for this workspace." }],
    },
  });
  return rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
}
const recordReads = (f) =>
  f.calls.filter((c) => new URL(c.url).searchParams.has("sinceBytes")).length;
test("a tool-heavy reply never hides the person's message: the window widens past 256 KiB until it holds their input", async () => {
  const f = fixture(),
    n = f.nodes[1];
  f.records[n.canonicalSessionName] = toolHeavyRecord(n.resumeToken);
  assert.ok(Buffer.byteLength(f.records[n.canonicalSessionName]) > 300 * 1024);
  const agent = (await f.api.handle(f.req, "roster"))[1].groups[0].agents.find(
    (a) => a.seat === n.canonicalSessionName,
  );
  const before = recordReads(f),
    [code, out] = await f.read(agent);
  assert.equal(code, 200);
  const texts = out.messages.map((m) => m.text);
  assert.ok(
    texts.includes("Hi! I'm new here and want to see what my agents can do."),
    "the person's message is shown",
  );
  assert.ok(texts.includes("I'm the lead for this workspace."), "and the reply");
  assert.ok(recordReads(f) - before >= 2, "it widened");
  // The next poll starts from the offset that sufficed: one window read, and the message is still there.
  const again = recordReads(f),
    [code2, out2] = await f.read(agent);
  assert.equal(code2, 200);
  assert.equal(recordReads(f) - again, 1, "one window read on the next poll");
  assert.ok(out2.messages.some((m) => m.text.startsWith("Hi! I'm new here")));
});
test("a short record is read once, from its start, as before", async () => {
  const f = fixture(),
    n = f.nodes[1];
  f.records[n.canonicalSessionName] = toolHeavyRecord(n.resumeToken, { pairs: 2, size: 100 });
  const agent = (await f.api.handle(f.req, "roster"))[1].groups[0].agents.find(
    (a) => a.seat === n.canonicalSessionName,
  );
  const before = recordReads(f),
    [code, out] = await f.read(agent);
  assert.equal(code, 200);
  assert.equal(recordReads(f) - before, 1);
  assert.equal(out.history.windowed, false);
  assert.ok(out.messages.some((m) => m.text.startsWith("Hi! I'm new here")));
});
test("the window never reads more than 8 MiB, even when no input is found", async () => {
  const f = fixture(),
    n = f.nodes[1];
  f.records[n.canonicalSessionName] = toolHeavyRecord(n.resumeToken, {
    pairs: 9,
    size: 1024 * 1024,
  }); // ~9 MiB of tool output after the input
  const agent = (await f.api.handle(f.req, "roster"))[1].groups[0].agents.find(
    (a) => a.seat === n.canonicalSessionName,
  );
  const [code, out] = await f.read(agent);
  assert.equal(code, 200);
  assert.ok(out.history.bytes <= 8 * 1024 * 1024);
  assert.equal(out.history.windowed, true);
});

test("a record with no person input widens once, then later polls stay on the plain 256 KiB tail (light on the daemon)", async () => {
  const f = fixture(),
    n = f.nodes[1],
    session = n.resumeToken,
    rows = [];
  let parent = null,
    k = 0;
  const push = (row) => {
    const uuid = "q-" + ++k;
    rows.push({
      uuid,
      parentUuid: parent,
      sessionId: session,
      isSidechain: false,
      timestamp: "2026-11-24T21:15:00.000Z",
      ...row,
    });
    parent = uuid;
  };
  push({
    type: "assistant",
    message: {
      id: "api-a",
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Started." }],
    },
  });
  for (let i = 0; i < 9; i++) {
    push({
      type: "assistant",
      message: {
        id: "api-t" + i,
        role: "assistant",
        content: [{ type: "tool_use", id: "t" + i, name: "Bash", input: { command: "ls" } }],
      },
    });
    push({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t" + i, content: "x".repeat(1024 * 1024) }],
      },
    });
  }
  f.records[n.canonicalSessionName] = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const agent = (await f.api.handle(f.req, "roster"))[1].groups[0].agents.find(
    (a) => a.seat === n.canonicalSessionName,
  );
  assert.equal((await f.read(agent))[0], 200); // the first read widens to the 8 MiB cap and finds no input
  const before = recordReads(f),
    [code, out] = await f.read(agent);
  assert.equal(code, 200);
  assert.equal(recordReads(f) - before, 1, "one read");
  assert.ok(out.history.bytes <= 256 * 1024, "the plain tail");
  // A person's new message lands in the tail: the read widens again as usual.
  f.records[n.canonicalSessionName] +=
    JSON.stringify({
      type: "user",
      uuid: "q-new",
      parentUuid: parent,
      sessionId: session,
      isSidechain: false,
      timestamp: "2026-11-24T21:20:00.000Z",
      message: { role: "user", content: "Hello, are you there?" },
    }) + "\n";
  const [, out3] = await f.read(agent);
  assert.ok(out3.messages.some((m) => m.text === "Hello, are you there?"));
});
test("a quiet record that grows past the tail widens again: a message followed by more than 256 KiB of other rows is still shown", async () => {
  const f = fixture(),
    n = f.nodes[1],
    session = n.resumeToken,
    rows = [];
  let parent = null,
    k = 0;
  const push = (row) => {
    const uuid = "r-" + ++k;
    rows.push({
      uuid,
      parentUuid: parent,
      sessionId: session,
      isSidechain: false,
      timestamp: "2026-11-24T21:15:00.000Z",
      ...row,
    });
    parent = uuid;
  };
  push({
    type: "assistant",
    message: {
      id: "api-a",
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Started." }],
    },
  });
  for (let i = 0; i < 9; i++) {
    push({
      type: "assistant",
      message: {
        id: "api-t" + i,
        role: "assistant",
        content: [{ type: "tool_use", id: "t" + i, name: "Bash", input: { command: "ls" } }],
      },
    });
    push({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t" + i, content: "x".repeat(1024 * 1024) }],
      },
    });
  }
  const line = (r) => JSON.stringify(r) + "\n";
  f.records[n.canonicalSessionName] = rows.map(line).join("");
  const agent = (await f.api.handle(f.req, "roster"))[1].groups[0].agents.find(
    (a) => a.seat === n.canonicalSessionName,
  );
  assert.equal((await f.read(agent))[0], 200); // the first read widens to the 8 MiB cap and finds no input: quiet
  // While nobody reads: a message arrives, the agent answers, and the record grows by large rows that aren't messages (the agent's
  // file snapshots), so the message is no longer in the 256 KiB tail when the page is next opened.
  f.records[n.canonicalSessionName] += line({
    type: "user",
    uuid: "r-in",
    parentUuid: parent,
    sessionId: session,
    isSidechain: false,
    timestamp: "2026-11-24T21:20:00.000Z",
    message: { role: "user", content: "From another agent: the build is ready for review." },
  });
  f.records[n.canonicalSessionName] += line({
    type: "assistant",
    uuid: "r-out",
    parentUuid: "r-in",
    sessionId: session,
    isSidechain: false,
    timestamp: "2026-11-24T21:20:05.000Z",
    message: {
      id: "api-out",
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Reviewing it now." }],
    },
  });
  for (let i = 0; i < 4; i++)
    f.records[n.canonicalSessionName] += line({
      type: "file-history-snapshot",
      messageId: "s-" + i,
      snapshot: { trackedFileBackups: { ["f" + i]: "y".repeat(100 * 1024) } },
    });
  const [code, out] = await f.read(agent);
  assert.equal(code, 200);
  const texts = out.messages.map((m) => m.text);
  assert.ok(
    texts.includes("From another agent: the build is ready for review."),
    "the message is shown, not only the agent's own reply",
  );
  assert.ok(texts.includes("Reviewing it now."));
});

// Observed with Claude Code 2.1.314: a message that reaches Claude while a turn runs is
// recorded ONLY as a queued_command attachment, with no user text entry, though Claude answers it. The rows below follow
// such a session's shape (uuid/parent chain, keys and order), with invented text.
function queuedRows(session, prompt = "Typed while it was busy") {
  const base = { sessionId: session, isSidechain: false };
  return [
    {
      ...base,
      type: "user",
      uuid: "q-start",
      parentUuid: null,
      promptId: "p-start",
      timestamp: "2026-11-29T17:47:46.022Z",
      message: { role: "user", content: "Run a long command, then say ONE." },
    },
    {
      ...base,
      type: "assistant",
      uuid: "q-tool",
      parentUuid: "q-start",
      timestamp: "2026-11-29T17:47:47.151Z",
      message: {
        id: "api-q-tool",
        role: "assistant",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
      },
    },
    {
      type: "queue-operation",
      operation: "enqueue",
      timestamp: "2026-11-29T17:47:51.008Z",
      sessionId: session,
      content: prompt,
    },
    {
      type: "queue-operation",
      operation: "remove",
      timestamp: "2026-11-29T17:48:27.339Z",
      sessionId: session,
      content: prompt,
      reason: "drained",
      commandUuid: "c1",
      deliveryId: "d1",
    },
    {
      ...base,
      type: "user",
      uuid: "q-result",
      parentUuid: "q-tool",
      promptId: "p-start",
      timestamp: "2026-11-29T17:48:27.324Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "41" }],
      },
    },
    {
      ...base,
      type: "attachment",
      uuid: "q-queued",
      parentUuid: "q-result",
      timestamp: "2026-11-29T17:47:51.004Z",
      attachment: {
        type: "queued_command",
        prompt,
        source_uuid: "s1",
        delivery_id: "d1",
        commandMode: "prompt",
        origin: { kind: "human" },
        timestamp: "2026-11-29T17:47:51.004Z",
        humanTurn: true,
      },
      rendered: [{ content: prompt }],
      renderedRole: "user",
    },
    {
      ...base,
      type: "assistant",
      uuid: "q-answer",
      parentUuid: "q-queued",
      timestamp: "2026-11-29T17:48:27.936Z",
      message: {
        id: "api-q-answer",
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "ONE. And to your second message: TWO." }],
      },
    },
    {
      ...base,
      type: "system",
      subtype: "turn_duration",
      uuid: "q-dur",
      parentUuid: "q-answer",
      isMeta: false,
      timestamp: "2026-11-29T17:48:27.982Z",
    },
  ];
}
const readClaude = async (rows) => {
  const f = fixture(),
    n = f.nodes[1];
  f.records[n.canonicalSessionName] = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const roster = (await f.api.handle(f.req, "roster"))[1],
    agent = roster.groups[0].agents.find((a) => a.seat === n.canonicalSessionName),
    [code, out] = await f.read(agent);
  assert.equal(code, 200);
  return { out, n };
};
test("queued mid-turn: a message Claude queued mid-turn is the person's turn, once, before its answer", async () => {
  const { out, n } = await readClaude(queuedRows("original-conversation-build"));
  const users = out.messages.filter((m) => m.from === "user").map((m) => m.text);
  assert.deepEqual(
    users,
    ["Run a long command, then say ONE.", "Typed while it was busy"],
    "from the attachment, never again from the queue-operation rows",
  );
  const q = out.messages.find((m) => m.text === "Typed while it was busy");
  assert.equal(q.native.kind, "input");
  assert.equal(q.native.queued, true);
  assert.equal(q.native.messageId, "q-queued");
  assert.equal(q.at, "2026-11-29T17:47:51.004Z");
  const order = out.messages.map((m) => m.text);
  assert.ok(
    order.indexOf("Typed while it was busy") <
      order.indexOf("ONE. And to your second message: TWO."),
    "shown before the answer to it",
  );
  assert.ok(n);
});
test("queued mid-turn: only a human queued_command on this conversation counts", async () => {
  const S = "original-conversation-build";
  for (const change of [
    (r) => {
      r.attachment.humanTurn = false;
    },
    (r) => {
      delete r.attachment.humanTurn;
    },
    (r) => {
      r.attachment.type = "task_notification";
    },
    (r) => {
      r.attachment.prompt = "   ";
    },
    (r) => {
      r.isSidechain = true;
    },
    (r) => {
      r.sessionId = "another-session";
    },
  ]) {
    const rows = queuedRows(S);
    change(rows.find((r) => r.type === "attachment"));
    const { out } = await readClaude(rows);
    assert.deepEqual(
      out.messages.filter((m) => m.from === "user").map((m) => m.text),
      ["Run a long command, then say ONE."],
      String(change),
    );
  }
});
test("queued mid-turn: a later plain user input with the same words remains a separate turn", async () => {
  const S = "original-conversation-build",
    rows = queuedRows(S);
  rows.push({
    sessionId: S,
    isSidechain: false,
    type: "user",
    uuid: "s1",
    parentUuid: "q-dur",
    promptId: "p-later",
    timestamp: "2026-11-29T17:48:30.000Z",
    message: { role: "user", content: "Typed while it was busy" },
  });
  const { out } = await readClaude(rows);
  const copies = out.messages.filter(
    (m) => m.from === "user" && m.text === "Typed while it was busy",
  );
  assert.equal(copies.length, 2);
  assert.equal(copies[0].native.queued, true);
  assert.equal(copies[1].native.queued, undefined);
});
test("queued mid-turn: a person's own send is marked on its queued turn, as on a typed one", () => {
  const sends = [
    {
      by: "maya@team",
      conv: "c1",
      sha: createHash("sha256").update("Typed while it was busy").digest("hex"),
      at: "2026-11-29T17:47:50.000Z",
    },
  ];
  const msgs = [
    {
      from: "user",
      text: "Typed while it was busy",
      at: "2026-11-29T17:47:51.004Z",
      native: { kind: "input", queued: true },
    },
  ];
  markOwnSends(msgs, sends, "c1");
  assert.equal(msgs[0].by, "maya@team");
});

// A queued input belongs to the turn its own parent chain proves, so the answer covering it is
// never linked to the earlier request alone; a paste-wrapped request delivered mid-turn keeps its identity; two in one turn both show.
const QA = "qitem-20991130010101-00112233445566aa",
  QB = "qitem-20991130010102-00112233445566bb";
const marked = (id, kind, msg, text) => `Request ${id} (${kind})\nMessage ${msg}\n\n${text}`;
const readSelected = async (rows, requestId) => {
  const f = fixture(),
    n = f.nodes[1];
  f.records[n.canonicalSessionName] = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const agent = (await f.api.handle(f.req, "roster"))[1].groups[0].agents.find(
      (a) => a.seat === n.canonicalSessionName,
    ),
    [code, out] = await f.read(agent, { requestId });
  assert.equal(code, 200);
  return out;
};
test("follow-ups: a queued input counts in the turn its chain proves (marked A, queued ordinary B): the answer is not A's alone", async () => {
  const S = "original-conversation-build",
    rows = queuedRows(S);
  rows[0].message.content = marked(QA, "new", "receipt-a", "Run a long command, then say ONE.");
  const { out } = await readClaude(rows);
  const q = out.messages.find((m) => m.text === "Typed while it was busy");
  assert.equal(q.native.turnId, "claude-prompt:p-start");
  assert.equal(q.native.turnProof, "claude-parent-chain");
  assert.equal(q.native.queued, true);
  assert.equal(
    out.messages.find((m) => m.from === "user" && m.request?.id === QA)?.request.via,
    "input-marker",
    "A itself stays linked",
  );
  assert.equal(
    out.messages.find((m) => m.text === "ONE. And to your second message: TWO.").request,
    undefined,
    "the answer also covers B, so it is not linked to A alone",
  );
  const sel = await readSelected(rows, QA);
  assert.deepEqual(
    sel.messages.filter((m) => m.request?.id === QA).map((m) => m.from),
    ["user"],
    "a selected read of A shows A, not an answer that also covers B",
  );
});
test("follow-ups: ordinary A with a queued marked B: B keeps its own link, and the answer is linked to neither alone", async () => {
  const S = "original-conversation-build",
    rows = queuedRows(S, marked(QB, "follow-up", "receipt-b", "Typed while it was busy"));
  const { out } = await readClaude(rows);
  const q = out.messages.find((m) => m.native?.queued);
  assert.deepEqual(q.request, {
    id: QB,
    kind: "follow-up",
    messageId: "receipt-b",
    via: "input-marker",
  });
  assert.equal(
    out.messages.find((m) => m.text === "ONE. And to your second message: TWO.").request,
    undefined,
  );
  const sel = await readSelected(rows, QB);
  assert.deepEqual(
    sel.messages.filter((m) => m.request?.id === QB).map((m) => m.native.messageId),
    ["q-queued"],
  );
});
test("follow-ups: a paste-wrapped request delivered mid-turn is unwrapped like a typed one, and keeps its request identity", async () => {
  const S = "original-conversation-build",
    inner = marked(QB, "new", "receipt-b", "A long question sent while it was busy");
  const rows = queuedRows(S, `<pasted_content id="7101">\n${inner}\n</pasted_content id="7101">`);
  const { out } = await readClaude(rows),
    q = out.messages.find((m) => m.native?.queued);
  assert.equal(q.text, inner);
  assert.equal(q.native.inputWrapper, "claude-pasted-content");
  assert.equal(q.request?.id, QB);
  // The conservative rule: a quoted, partial or nested envelope stays as typed and carries no identity.
  for (const wrap of [
    (t) => `A quote:\n<pasted_content id="7101">\n${t}\n</pasted_content id="7101">`,
    (t) => `<pasted_content id="7101">\n${t}\n</pasted_content id="7102">`,
    (t) =>
      `<pasted_content id="7101">\n${t.replace("Message receipt-b\n", "")}\n</pasted_content id="7101">`,
  ]) {
    const { out: o } = await readClaude(queuedRows(S, wrap(inner))),
      qq = o.messages.find((m) => m.native?.queued);
    assert.equal(qq.request, undefined, String(wrap));
    assert.equal(qq.native.inputWrapper, undefined);
  }
  // Without a proven turn (a broken chain) it isn't unwrapped either.
  const broken = queuedRows(S, `<pasted_content id="7101">\n${inner}\n</pasted_content id="7101">`);
  broken.find((r) => r.type === "attachment").parentUuid = "absent";
  const { out: b } = await readClaude(broken),
    bq = b.messages.find((m) => m.native?.queued);
  assert.equal(bq.native.turnId, undefined);
  assert.equal(bq.native.inputWrapper, undefined);
});
test("follow-ups: two messages queued inside one busy turn both show, in order, once each, before the answer, in that turn", async () => {
  const S = "original-conversation-build",
    rows = queuedRows(S, "First while busy"),
    first = rows.find((r) => r.type === "attachment");
  const second = {
    ...first,
    uuid: "q-queued-2",
    parentUuid: "q-queued",
    timestamp: "2026-11-29T17:47:58.010Z",
    attachment: {
      ...first.attachment,
      prompt: "Second while busy",
      source_uuid: "s2",
      delivery_id: "d2",
      timestamp: "2026-11-29T17:47:58.010Z",
    },
  };
  rows.splice(rows.indexOf(first) + 1, 0, second, {
    type: "queue-operation",
    operation: "enqueue",
    timestamp: "2026-11-29T17:47:58.012Z",
    sessionId: S,
    content: "Second while busy",
  });
  rows.find((r) => r.uuid === "q-answer").parentUuid = "q-queued-2";
  const { out } = await readClaude(rows),
    texts = out.messages.map((m) => m.text);
  assert.deepEqual(
    out.messages.filter((m) => m.from === "user").map((m) => m.text),
    ["Run a long command, then say ONE.", "First while busy", "Second while busy"],
  );
  assert.ok(
    texts.indexOf("Second while busy") < texts.indexOf("ONE. And to your second message: TWO."),
  );
  assert.deepEqual(
    out.messages.filter((m) => m.native?.queued).map((m) => [m.native.messageId, m.native.turnId]),
    [
      ["q-queued", "claude-prompt:p-start"],
      ["q-queued-2", "claude-prompt:p-start"],
    ],
  );
});

test("repeated text: a later independent identical answer must not erase an earlier queued input", async () => {
  const S = "original-conversation-build",
    rows = queuedRows(S, "Yes");
  rows.push(
    {
      sessionId: S,
      isSidechain: false,
      type: "assistant",
      uuid: "another-question",
      parentUuid: "q-dur",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "A different question: continue?" }],
      },
    },
    {
      sessionId: S,
      isSidechain: false,
      type: "user",
      uuid: "independent-yes",
      parentUuid: "another-question",
      promptId: "different-prompt",
      timestamp: "2026-11-29T18:00:00Z",
      message: { role: "user", content: "Yes" },
    },
  );
  const { out } = await readClaude(rows);
  assert.equal(out.messages.filter((m) => m.from === "user" && m.text === "Yes").length, 2);
});

test("queue delivery: its fields never link attachments to plain user rows", async () => {
  const S = "original-conversation-build",
    rows = queuedRows(S, "Yes"),
    first = rows.find((r) => r.type === "attachment");
  rows.splice(6, 0, {
    ...first,
    uuid: "q-second",
    attachment: { ...first.attachment, source_uuid: "s2", delivery_id: "d2" },
  });
  rows.push({
    sessionId: S,
    isSidechain: false,
    type: "user",
    uuid: "plain-copy",
    deliveryId: "d1",
    parentUuid: "q-dur",
    promptId: "plain",
    message: { role: "user", content: "Yes" },
  });
  const { out } = await readClaude(rows),
    yes = out.messages.filter((m) => m.from === "user" && m.text === "Yes");
  assert.equal(yes.length, 3);
  assert.ok(yes.some((m) => m.native.messageId === "q-queued"));
  assert.ok(yes.some((m) => m.native.messageId === "q-second"));
  assert.ok(yes.some((m) => m.native.messageId === "plain-copy"));
});

test("repeated text: empty or missing identity fields cannot collapse repeated text", async () => {
  const S = "original-conversation-build",
    rows = queuedRows(S, "Yes"),
    q = rows.find((r) => r.type === "attachment");
  q.attachment.source_uuid = "";
  q.attachment.delivery_id = "";
  rows.push({
    sessionId: S,
    isSidechain: false,
    type: "user",
    uuid: "",
    delivery_id: "",
    message: { role: "user", content: "Yes" },
  });
  const { out } = await readClaude(rows);
  assert.equal(out.messages.filter((m) => m.from === "user" && m.text === "Yes").length, 2);
});

// Conversation continuity: an available seat before its first turn (no native resume token yet) takes a first send, which starts
// its conversation. Only that: reads, Terminal and Curtain still need a confirmed conversation, and the page must name conversation: null.
test("a seat with no conversation yet takes a first send (conversation: null), and nothing else", async () => {
  const f = fixture(),
    key = (await f.api.handle(f.req, "roster"))[1].defaults["*"];
  f.nodes[0].resumeToken = null;
  const a = (await f.api.handle(f.req, "roster"))[1].groups[0].agents.find((x) => x.key === key);
  assert.deepEqual([a.available, a.conversation], [true, null], "available, no conversation yet");
  for (const action of ["", "/terminal", "/curtain"])
    assert.equal(
      (await f.api.handle(f.req, key + action))[0],
      409,
      "no read before a conversation: " + (action || "messages"),
    );
  const body = { text: "Start on the README", request_id: "fixture-first-0001" };
  assert.equal(
    (await f.api.handle(f.post, key, body))[0],
    409,
    "a send that names no conversation at all is refused",
  );
  assert.equal(
    (await f.api.handle(f.post, key, { ...body, conversation: "something" }))[0],
    409,
    "a send naming a conversation that isn't there",
  );
  assert.equal(f.sent.length, 0);
  const [code] = await f.api.handle(f.post, key, { ...body, conversation: null });
  assert.equal(code, 200);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].body.text, "Start on the README");
  // A conversation that appeared meanwhile: the first send's null is now a change, and nothing is sent.
  f.nodes[0].resumeToken = "native-new";
  assert.equal(
    (
      await f.api.handle(f.post, key, {
        ...body,
        request_id: "fixture-first-0002",
        conversation: null,
      })
    )[0],
    409,
  );
  assert.equal(f.sent.length, 1);
  // A stopped seat still takes nothing.
  f.nodes[0].resumeToken = null;
  f.nodes[0].sessionStatus = "exited";
  assert.equal(
    (
      await f.api.handle(f.post, key, {
        ...body,
        request_id: "fixture-first-0003",
        conversation: null,
      })
    )[0],
    409,
  );
  assert.equal(f.sent.length, 1);
});

test("markOwnSends: a first send (logged before any conversation, conv null) marks its turn in the conversation it started, under the same rules", () => {
  const at = (s) => new Date(Date.parse("2026-12-04T19:00:00Z") + s * 1000).toISOString();
  const log = createSendLog(null, { now: () => Date.parse(at(0)) });
  log.record("s@r", { by: "ann@team", conv: null, text: "Start", at: at(0) });
  const m = markOwnSends(
    [
      { from: "user", text: "Start", at: at(-2) },
      { from: "user", text: "Start", at: at(4) },
      { from: "user", text: "Start", at: at(9) },
    ],
    log.list("s@r"),
    "c-new",
  );
  assert.deepEqual(
    m.map((x) => x.by),
    [undefined, "ann@team", undefined],
    "one turn, at or after the send",
  );
  assert.equal(
    markOwnSends([{ from: "user", text: "Start", at: at(31 * 60) }], log.list("s@r"), "c-new")[0]
      .by,
    undefined,
    "the window still applies",
  );
  assert.equal(
    markOwnSends([{ from: "user", text: "Something else", at: at(4) }], log.list("s@r"), "c-new")[0]
      .by,
    undefined,
    "the text must match",
  );
});

test("a seat with no conversation yet: the first-send gate admits only a POST with no action (a GET or an action POST is refused there)", async () => {
  const f = fixture(),
    key = (await f.api.handle(f.req, "roster"))[1].defaults["*"];
  f.nodes[0].resumeToken = null;
  const gate = /original conversation couldn't be confirmed/;
  // A read that names a conversation header still stops at the gate, not at the later selected-conversation check.
  const [readCode, read] = await f.api.handle(
    { method: "GET", headers: { "x-openrig-conversation": "null" } },
    key,
  );
  assert.equal(readCode, 409);
  assert.match(read.reason, gate, "a GET is refused by the first-send gate");
  for (const action of ["/terminal", "/curtain", "/anything"]) {
    const [code, out] = await f.api.handle(f.post, key + action, {
      text: "Hello",
      request_id: "fixture-first-0010",
      conversation: null,
    });
    assert.equal(code, 409, "an action POST: " + action);
    assert.match(out.reason, gate);
  }
  assert.equal(f.sent.length, 0);
});

// Conversation continuity: an agent's native sessions and one earlier session's record.
const json = (b, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
test('sessions: Core\'s native-sessions read for this node, only Core\'s facts passed; an older Core is "not supported", never "none"', async () => {
  const seen = [];
  const f = fixture(undefined, {
    extraApi: (p) => {
      if (p.endsWith("/native-sessions")) {
        seen.push(p);
        return {
          nodeId: "original-lead",
          sessions: [
            {
              id: "01SESSIONNEW",
              startedAt: "2026-12-04T19:00:00Z",
              endedAt: null,
              current: true,
              runtime: "codex",
              continuity: "fresh",
              recap: "none",
              readable: true,
              resumeToken: "secret",
            },
            {
              id: "01SESSIONOLD",
              startedAt: "2026-12-04T10:00:00Z",
              endedAt: "2026-12-04T19:00:00Z",
              endedAtDerived: true,
              current: false,
              runtime: "codex",
              continuity: "mystery",
              recap: "maybe",
              readable: false,
            },
            {
              id: "01SESSIONMID",
              startedAt: "2026-12-04T09:00:00Z",
              current: false,
              runtime: "codex",
              recap: "consumed",
              readable: null,
            },
            { id: "../etc", startedAt: "x" },
          ],
        };
      }
    },
  });
  const key = (await f.api.handle(f.req, "roster"))[1].defaults["*"];
  const [code, out] = await f.api.handle(f.req, key + "/sessions");
  assert.equal(code, 200);
  assert.deepEqual(
    seen,
    ["/api/rigs/rig-1/nodes/workshop.lead/native-sessions"],
    "by the node's own rig and logical id, never a name",
  );
  assert.equal(out.supported, true);
  assert.equal(out.sessions.length, 3, "a malformed id is dropped");
  assert.equal(out.sessions[2].readable, null, "Core's null is \"can't tell\", never false");
  assert.equal(out.sessions[2].recap, "consumed", "Core's evidence level passes as is");
  assert.deepEqual(out.sessions[0], {
    id: "01SESSIONNEW",
    startedAt: "2026-12-04T19:00:00.000Z",
    endedAt: null,
    endedAtDerived: false,
    current: true,
    runtime: "codex",
    continuity: "fresh",
    recap: "none",
    readable: true,
  });
  assert.equal(JSON.stringify(out).includes("secret"), false, "never a token");
  assert.deepEqual(
    [
      out.sessions[1].continuity,
      out.sessions[1].recap,
      out.sessions[1].endedAtDerived,
      out.sessions[1].readable,
    ],
    [null, "unknown", true, false],
    "an unknown word is null/unknown",
  );
  const other = fixture(undefined, {
    extraApi: (p) =>
      p.endsWith("/native-sessions") ? { nodeId: "someone-else", sessions: [] } : undefined,
  });
  const k4 = (await other.api.handle(other.req, "roster"))[1].defaults["*"];
  assert.equal(
    (await other.api.handle(other.req, k4 + "/sessions"))[0],
    503,
    "another node's answer is never shown as this agent's",
  );
  // An older Core has no such route: its generic JSON not-found (Core 0.7.24/0.7.26: {"error":"not_found","path":…}), or a 404 that isn't
  // JSON from something in front of it, is "not supported" (shown as nothing), never "couldn't read".
  for (const missing of [
    (p) => json({ error: "not_found", path: p }, 404),
    () => new Response("404 Not Found", { status: 404 }),
  ]) {
    const old = fixture(undefined, {
      extraApi: (p) => (p.endsWith("/native-sessions") ? missing(p) : undefined),
    });
    const k2 = (await old.api.handle(old.req, "roster"))[1].defaults["*"];
    const [oc2, oo2] = await old.api.handle(old.req, k2 + "/sessions");
    assert.deepEqual([oc2, oo2.supported], [200, false]);
  }
  const bad = fixture(undefined, {
    extraApi: (p) => (p.endsWith("/native-sessions") ? json({ error: "boom" }, 500) : undefined),
  });
  const k3 = (await bad.api.handle(bad.req, "roster"))[1].defaults["*"];
  const [bc, bo] = await bad.api.handle(bad.req, k3 + "/sessions");
  assert.deepEqual(
    [bc, bo.supported],
    [503, true],
    "unreadable is said (supported: true), never an empty list",
  );
  // Core's own JSON 404 (e.g. a node it can't find) is a failure of a read Core has, never "not supported".
  const own = fixture(undefined, {
    extraApi: (p) =>
      p.endsWith("/native-sessions") ? json({ error: "node_not_found" }, 404) : undefined,
  });
  const k5 = (await own.api.handle(own.req, "roster"))[1].defaults["*"];
  assert.deepEqual((await own.api.handle(own.req, k5 + "/sessions"))[1].supported, true);
});

test("earlier: one earlier session's messages by an id from the list, through Core's own refusal; gone and older Core said", async () => {
  const lines =
    [
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Earlier question" }],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Earlier answer" }],
        },
      },
    ]
      .map((x) => JSON.stringify(x))
      .join("\n") + "\n";
  const asked = [];
  const f = fixture(undefined, {
    extraApi: (p, u) => {
      if (!p.endsWith("/generation-record-session")) return undefined;
      asked.push(u.search);
      const s = u.searchParams.get("session");
      if (s === "01OTHERNODE") return json({ error: "session_not_for_node" }, 409);
      if (s === "01GONE") return json({ error: "record_gone" }, 404);
      const since = Number(u.searchParams.get("sinceBytes") || 0);
      return {
        generationId: "gen-old",
        sessionId: "native-old",
        runtime: "codex",
        totalBytes: Buffer.byteLength(lines),
        ...(u.searchParams.has("sinceBytes") ? { suffix: lines.slice(since) } : {}),
      };
    },
  });
  const key = (await f.api.handle(f.req, "roster"))[1].defaults["*"];
  const [code, out] = await f.api.handle(f.req, key + "/earlier/01SESSIONOLD");
  assert.equal(code, 200);
  assert.deepEqual(
    out.messages.map((m) => [m.from, m.text]),
    [
      ["user", "Earlier question"],
      ["agent", "Earlier answer"],
    ],
  );
  assert.match(
    asked[0],
    /nodeId=original-lead&session=01SESSIONOLD/,
    "the node's id and the list's id, never a native id",
  );
  assert.ok(
    out.messages.every((m) => !("by" in m)),
    "an earlier session's turns are never attributed (no own-send matching there)",
  );
  // A stopped agent's history still reads (the sessions and earlier reads come before the running check).
  f.nodes[0].sessionStatus = "exited";
  assert.equal(
    (await f.api.handle(f.req, key + "/earlier/01SESSIONOLD"))[0],
    200,
    "a stopped agent's earlier session",
  );
  assert.equal(
    (await f.api.handle(f.req, key + "/earlier/01OTHERNODE"))[0],
    404,
    "Core refuses another node's session",
  );
  assert.equal((await f.api.handle(f.req, key + "/earlier/01GONE"))[1].gone, true);
  assert.equal(
    (await f.api.handle(f.req, key + "/earlier/..%2f"))[0],
    404,
    "a malformed id never reaches Core",
  );
  for (const missing of [
    (p) => json({ error: "not_found", path: p }, 404),
    () => new Response("404 Not Found", { status: 404 }),
  ]) {
    const old = fixture(undefined, {
      extraApi: (p) => (p.endsWith("/generation-record-session") ? missing(p) : undefined),
    });
    const k2 = (await old.api.handle(old.req, "roster"))[1].defaults["*"];
    assert.equal(
      (await old.api.handle(old.req, k2 + "/earlier/01SESSIONOLD"))[1].supported,
      false,
      "an older Core: not supported",
    );
  }
  const own = fixture(undefined, {
    extraApi: (p) =>
      p.endsWith("/generation-record-session") ? json({ error: "node_not_found" }, 404) : undefined,
  });
  const k6 = (await own.api.handle(own.req, "roster"))[1].defaults["*"];
  const [oc, oo] = await own.api.handle(own.req, k6 + "/earlier/01SESSIONOLD");
  assert.deepEqual(
    [oc, oo.supported],
    [503, true],
    "Core's own 404 that isn't record_gone is unreadable, never \"older Core\"",
  );
});

// Another machine's agent: its native sessions and earlier records through home's read-through (?host=), parsed as this machine's.
test("remote: a paired machine's agent history through home's read-through; older home, unreadable and unlisted said; never a local roster read", async () => {
  const lines =
    [
      { type: "user", message: { role: "user", content: "Remember the code word HERON-5" } },
      {
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "Noted: HERON-5." }] },
      },
    ]
      .map((x) => JSON.stringify({ ...x, sessionId: "native-peer-old" }))
      .join("\n") + "\n";
  const asked = [];
  const f = fixture(undefined, {
    extraApi: (p, u) => {
      asked.push(p + u.search);
      if (p === "/api/ps")
        return u.searchParams.get("host") === "peer"
          ? [{ rigId: "peer-rig", name: "peerwork" }]
          : undefined;
      if (p === "/api/rigs/peer-rig/nodes")
        return [
          {
            nodeId: "peer-node",
            logicalId: "work.builder",
            canonicalSessionName: "work-builder@peerwork",
            runtime: "claude-code",
          },
        ];
      if (p === "/api/rigs/peer-rig/nodes/work.builder/native-sessions")
        return {
          nodeId: "peer-node",
          sessions: [
            {
              id: "01PEERNEW",
              current: true,
              startedAt: "2026-12-04T23:00:00Z",
              continuity: "fresh",
              recap: "none",
              readable: true,
            },
            {
              id: "01PEEROLD",
              current: false,
              startedAt: "2026-12-04T20:00:00Z",
              endedAt: "2026-12-04T23:00:00Z",
              readable: true,
            },
          ],
        };
      if (p.endsWith("/generation-record-session")) {
        const since = Number(u.searchParams.get("sinceBytes") || 0);
        return {
          generationId: "g-peer",
          sessionId: "native-peer-old",
          runtime: "claude-code",
          totalBytes: Buffer.byteLength(lines),
          ...(u.searchParams.has("sinceBytes") ? { suffix: lines.slice(since) } : {}),
        };
      }
    },
  });
  const [sc, so] = await f.api.handle(f.req, "remote/peer/work-builder@peerwork/sessions");
  assert.equal(sc, 200);
  assert.deepEqual(
    [so.supported, so.host, so.sessions.map((x) => x.id)],
    [true, "peer", ["01PEERNEW", "01PEEROLD"]],
  );
  assert.ok(
    asked.every(
      (a) =>
        !a.startsWith("/api/rigs/") || a.includes("host=peer") || a.startsWith("/api/rigs/rig-1"),
    ),
    "every read of that machine carries host=peer",
  );
  assert.ok(!asked.some((a) => a === "/api/rigs"), "no local roster read for another machine");
  const [ec, eo] = await f.api.handle(f.req, "remote/peer/work-builder@peerwork/earlier/01PEEROLD");
  assert.equal(ec, 200);
  assert.deepEqual(
    eo.messages.map((m) => m.text),
    ["Remember the code word HERON-5", "Noted: HERON-5."],
  );
  assert.ok(
    asked.some(
      (a) =>
        a.includes("generation-record-session") &&
        a.includes("host=peer") &&
        a.includes("nodeId=peer-node"),
    ),
  );
  assert.equal(
    (await f.api.handle(f.req, "remote/peer/someone@peerwork/sessions"))[0],
    404,
    "a seat that machine doesn't list",
  );
  assert.equal(
    (await f.api.handle(f.req, "remote/..%2f/work-builder@peerwork/sessions"))[0],
    404,
    "a malformed host never reaches Core",
  );
  assert.equal(
    (await f.api.handle(f.post, "remote/peer/work-builder@peerwork/sessions", {}))[0],
    404,
    "read-only",
  );
  // An older home Core (its read-through doesn't allow these paths) is "not supported"; a machine that can't be read now is unreadable.
  const old = fixture(undefined, {
    extraApi: (p) =>
      p === "/api/ps" ? json({ error: "read_through_path_not_allowed" }, 403) : undefined,
  });
  assert.equal(
    (await old.api.handle(old.req, "remote/peer/work-builder@peerwork/sessions"))[1].supported,
    false,
  );
  // A home Core that forwards /api/ps and the nodes list but not the two history reads: "not supported" too, never "couldn't read".
  const part = fixture(undefined, {
    extraApi: (p, u) => {
      if (p === "/api/ps")
        return u.searchParams.get("host") === "peer"
          ? [{ rigId: "peer-rig", name: "peerwork" }]
          : undefined;
      if (p === "/api/rigs/peer-rig/nodes")
        return [
          {
            nodeId: "peer-node",
            logicalId: "work.builder",
            canonicalSessionName: "work-builder@peerwork",
            runtime: "claude-code",
          },
        ];
      if (p.endsWith("/native-sessions") || p.endsWith("/generation-record-session"))
        return json({ error: "read_through_path_not_allowed" }, 403);
    },
  });
  const [pc, po] = await part.api.handle(part.req, "remote/peer/work-builder@peerwork/sessions");
  assert.deepEqual([pc, po.supported], [200, false], "sessions not forwarded: not supported");
  const [qc, qo] = await part.api.handle(
    part.req,
    "remote/peer/work-builder@peerwork/earlier/01PEEROLD",
  );
  assert.deepEqual([qc, qo.supported], [200, false], "earlier record not forwarded: not supported");
  const down = fixture(undefined, {
    extraApi: (p) => (p === "/api/ps" ? json({ error: "remote_read_failed" }, 502) : undefined),
  });
  const [dc, dd] = await down.api.handle(down.req, "remote/peer/work-builder@peerwork/sessions");
  assert.deepEqual([dc, dd.supported], [503, true]);
});

// Fewer relayed round trips for a paired agent: where its seat is found is kept, that machine's rigs are read a few at a time (the first
// in its order answers), and a kept node that stops answering is found again once.
test("remote: the seat's node is kept between reads, rigs are read a few at a time in order, and a moved seat is found again", async () => {
  const lines =
    [
      { type: "user", message: { role: "user", content: "Hello" } },
      {
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "Hi." }] },
      },
    ]
      .map((x) => JSON.stringify({ ...x, sessionId: "native-peer" }))
      .join("\n") + "\n";
  const asked = [];
  let nodeId = "peer-node",
    inFlight = 0,
    most = 0;
  const rigs = ["r1", "r2", "r3", "r4", "r5"];
  const f = fixture(undefined, {
    boxChat: { rigReads: 2 },
    extraApi: (p, u) => {
      asked.push(p);
      if (p === "/api/ps") return rigs.map((rigId) => ({ rigId }));
      const m = /^\/api\/rigs\/(r\d)\/nodes$/.exec(p);
      if (m) {
        inFlight++;
        most = Math.max(most, inFlight);
        queueMicrotask(() => inFlight--);
        // r4 and r5 both list the seat: r4 comes first in that machine's order, so r4 answers.
        return m[1] === "r4" || m[1] === "r5"
          ? [
              {
                nodeId: m[1] === "r4" ? nodeId : "other-node",
                logicalId: "work.builder",
                canonicalSessionName: "work-builder@peerwork",
                runtime: "claude-code",
              },
            ]
          : [];
      }
      if (p.endsWith("/native-sessions"))
        return {
          nodeId,
          sessions: [
            { id: "01CUR", current: true, startedAt: "2026-12-16T20:00:00Z", readable: true },
          ],
        };
      if (p.endsWith("/generation-record-session")) {
        if (u.searchParams.get("nodeId") !== nodeId)
          return json({ error: "session_not_for_node" }, 409);
        const since = Number(u.searchParams.get("sinceBytes") || 0);
        return {
          generationId: "g",
          sessionId: "native-peer",
          runtime: "claude-code",
          totalBytes: Buffer.byteLength(lines),
          ...(u.searchParams.has("sinceBytes") ? { suffix: lines.slice(since) } : {}),
        };
      }
    },
  });
  const [sc, so] = await f.api.handle(f.req, "remote/peer/work-builder@peerwork/sessions");
  assert.deepEqual([sc, so.nodeId], [200, "peer-node"], "r4, first in order, answers");
  assert.equal(
    asked.filter((a) => a.endsWith("/nodes")).length,
    4,
    "batches of 2: r1-r2, then r3-r4 where it is found; r5 is never read",
  );
  assert.equal(most, 2, "rigReads (2) nodes reads at once: in parallel, never more");
  asked.length = 0;
  const [ec] = await f.api.handle(f.req, "remote/peer/work-builder@peerwork/earlier/01CUR");
  assert.equal(ec, 200);
  assert.ok(!asked.includes("/api/ps"), "the kept node: no discovery on the next read");
  assert.deepEqual(
    asked.filter((a) => a.endsWith("/nodes")),
    ["/api/rigs/r4/nodes"],
    "only the kept rig's nodes, once, in the background",
  );
  // The seat restarts as another node: the kept one is refused by Core, so it's found again, once, and the read answers.
  nodeId = "peer-node-2";
  asked.length = 0;
  const [rc, ro] = await f.api.handle(f.req, "remote/peer/work-builder@peerwork/earlier/01CUR");
  assert.deepEqual([rc, ro.nodeId], [200, "peer-node-2"]);
  assert.equal(asked.filter((a) => a === "/api/ps").length, 1, "one fresh discovery");
  // Kept only for a while: past remoteNodeKeepMs it's found again.
  const g = fixture(undefined, {
    boxChat: { remoteNodeKeepMs: 0 },
    extraApi: (p) => {
      asked.push(p);
      if (p === "/api/ps") return [{ rigId: "r4" }];
      if (p === "/api/rigs/r4/nodes")
        return [
          {
            nodeId: "n",
            logicalId: "work.builder",
            canonicalSessionName: "work-builder@peerwork",
            runtime: "claude-code",
          },
        ];
      if (p.endsWith("/native-sessions")) return { nodeId: "n", sessions: [] };
    },
  });
  asked.length = 0;
  await g.api.handle(g.req, "remote/peer/work-builder@peerwork/sessions");
  await g.api.handle(g.req, "remote/peer/work-builder@peerwork/sessions");
  assert.equal(
    asked.filter((a) => a === "/api/ps").length,
    2,
    "nothing kept with remoteNodeKeepMs 0",
  );
  // The seat's name moves to a node in another rig while the old node still answers: the background check of the kept rig finds the
  // seat gone from it, so the kept node is forgotten and the read after next finds the new one (stale for one read at most).
  let moved = false;
  const h = fixture(undefined, {
    extraApi: (p) => {
      if (p === "/api/ps") return [{ rigId: "r1" }, { rigId: "r2" }];
      const seatOn = (id) => [
        {
          nodeId: id,
          logicalId: "work.builder",
          canonicalSessionName: "work-builder@peerwork",
          runtime: "claude-code",
        },
      ];
      if (p === "/api/rigs/r1/nodes") return moved ? [] : seatOn("old-node");
      if (p === "/api/rigs/r2/nodes") return moved ? seatOn("new-node") : [];
      if (p === "/api/rigs/r1/nodes/work.builder/native-sessions")
        return { nodeId: "old-node", sessions: [] };
      if (p === "/api/rigs/r2/nodes/work.builder/native-sessions")
        return { nodeId: "new-node", sessions: [] };
    },
  });
  const seen = async () =>
    (await h.api.handle(h.req, "remote/peer/work-builder@peerwork/sessions"))[1].nodeId;
  assert.equal(await seen(), "old-node");
  moved = true;
  assert.equal(
    await seen(),
    "old-node",
    "the kept node answers at once (its check runs alongside)",
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(await seen(), "new-node", "the moved seat is found on the next read");
});

test("earlier: the newest 256 KiB first, widened to 1 MiB only when it holds too little, and the next read goes straight to what sufficed", async () => {
  const user = (t) =>
    JSON.stringify({
      type: "user",
      message: { role: "user", content: t },
      sessionId: "native-old",
    });
  const agent = (t) =>
    JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: t }] },
      sessionId: "native-old",
    });
  // One question, then one long tool-heavy answer of ~300 KiB, then a short closing: the last 256 KiB holds no person input.
  const big = agent("x".repeat(300 * 1024));
  const lines =
    [user("The question"), agent("Working on it."), big, agent("Done.")].join("\n") + "\n";
  const sinces = [];
  const f = fixture(undefined, {
    extraApi: (p, u) => {
      if (!p.endsWith("/generation-record-session")) return undefined;
      if (u.searchParams.has("sinceBytes")) sinces.push(Number(u.searchParams.get("sinceBytes")));
      const since = Number(u.searchParams.get("sinceBytes") || 0);
      return {
        generationId: "gen-old",
        sessionId: "native-old",
        runtime: "claude-code",
        totalBytes: Buffer.byteLength(lines),
        ...(u.searchParams.has("sinceBytes")
          ? { suffix: Buffer.from(lines).subarray(since).toString() }
          : {}),
      };
    },
  });
  const key = (await f.api.handle(f.req, "roster"))[1].defaults["*"];
  const total = Buffer.byteLength(lines);
  const [code, out] = await f.api.handle(f.req, key + "/earlier/01SESSIONOLD");
  assert.equal(code, 200);
  assert.deepEqual(
    sinces,
    [total - 256 * 1024, 0],
    "256 KiB had no question in it, so it widened (to the record's start here)",
  );
  assert.equal(out.messages[0].text, "The question");
  sinces.length = 0;
  await f.api.handle(f.req, key + "/earlier/01SESSIONOLD");
  assert.deepEqual(
    sinces,
    [0],
    "the next read goes straight to the offset that sufficed: one window read",
  );
  // A short record: one read from its start.
  const s = fixture(undefined, {
    extraApi: (p, u) => {
      if (!p.endsWith("/generation-record-session")) return undefined;
      const small = [user("Hi"), agent("Hello")].join("\n") + "\n";
      if (u.searchParams.has("sinceBytes")) sinces.push(Number(u.searchParams.get("sinceBytes")));
      return {
        generationId: "g2",
        sessionId: "native-old",
        runtime: "claude-code",
        totalBytes: Buffer.byteLength(small),
        ...(u.searchParams.has("sinceBytes")
          ? { suffix: small.slice(Number(u.searchParams.get("sinceBytes"))) }
          : {}),
      };
    },
  });
  sinces.length = 0;
  const k2 = (await s.api.handle(s.req, "roster"))[1].defaults["*"];
  assert.equal((await s.api.handle(s.req, k2 + "/earlier/01SESSIONOLD"))[0], 200);
  assert.deepEqual(sinces, [0]);
});

test("earlier: a refused read keeps Core's own code, so Studio can tell a refusal a retry can't change from one worth a Try again", async () => {
  const f = fixture(undefined, {
    extraApi: (p, u) => {
      if (!p.endsWith("/generation-record-session")) return undefined;
      const s = u.searchParams.get("session");
      if (s === "01NORECORD")
        return json(
          { error: "unsupported_runtime", message: "No native record is read for that session." },
          409,
        );
      if (s === "01OTHERNODE") return json({ error: "session_not_for_node" }, 409);
      if (s === "01UNREADABLE") return json({ error: "record_unreadable" }, 409);
      if (s === "01ODDWORD") return json({ error: "Not A Code! <b>" }, 409);
      if (s === "01BOOM") return json({ error: "remote_read_failed" }, 502);
      return undefined;
    },
  });
  const key = (await f.api.handle(f.req, "roster"))[1].defaults["*"];
  const read = async (sid) => await f.api.handle(f.req, key + "/earlier/" + sid);
  const [nc, no] = await read("01NORECORD");
  assert.equal(nc, 404);
  assert.equal(no.error, "unsupported_runtime", "Core's code passes");
  assert.equal(
    no.reason,
    "No record of that earlier session was kept.",
    "never \"isn't this agent's\" for a session Core kept no record of",
  );
  const [, oo] = await read("01OTHERNODE");
  assert.deepEqual(
    [oo.error, oo.reason],
    ["session_not_for_node", "That earlier session isn't this agent's."],
  );
  const [, uo] = await read("01UNREADABLE");
  assert.equal(uo.error, "record_unreadable");
  assert.doesNotMatch(uo.reason, /isn't this agent's/);
  assert.equal(
    "error" in (await read("01ODDWORD"))[1],
    false,
    "only a short code-shaped word passes, never free text",
  );
  const [bc, bo] = await read("01BOOM");
  assert.deepEqual(
    [bc, bo.supported, bo.error],
    [503, true, "remote_read_failed"],
    "an unreadable answer keeps Core's code too",
  );
  // The same through a paired machine's read-through.
  const r = fixture(undefined, {
    extraApi: (p) => {
      if (p === "/api/ps") return [{ rigId: "peer-rig" }];
      if (p === "/api/rigs/peer-rig/nodes")
        return [
          {
            nodeId: "peer-node",
            logicalId: "work.builder",
            canonicalSessionName: "work-builder@peerwork",
            runtime: "claude-code",
          },
        ];
      if (p.endsWith("/generation-record-session"))
        return json({ error: "unsupported_runtime" }, 409);
    },
  });
  assert.equal(
    (await r.api.handle(r.req, "remote/peer/work-builder@peerwork/earlier/01NORECORD"))[1].error,
    "unsupported_runtime",
  );
});

test("recordLines: from any start, even inside a character, the whole lines map back to the record's bytes exactly", () => {
  const rows = [
    '{"t":"plain"}',
    '{"t":"dash — and emoji 🦊 here"}',
    '{"t":"� a real replacement"}',
    '{"t":"ünïcödé"}',
    '{"t":"🦊🦊🦊"}',
    '{"t":"end"}',
  ];
  const rec = Buffer.from(rows.join("\n") + "\n"),
    starts = [0];
  let o = 0;
  for (const r of rows) {
    o += Buffer.byteLength(r) + 1;
    starts.push(o);
  }
  const serve = (since) => rec.subarray(since).toString("utf8");
  for (let start = 0; start < rec.length; start++) {
    // A window that starts at or inside a line leaves that line to the page before it (its start can't be told from inside).
    const firstLine = start === 0 ? 0 : starts.find((x) => x > start);
    // The newest window: to the record's end.
    const n = recordLines(serve(start), start, { total: rec.length });
    if (firstLine >= rec.length && start > 0) {
      assert.ok(n === null || n.text === "");
      continue;
    }
    assert.equal(n.from, firstLine, `newest from ${start}`);
    assert.equal(n.text, rec.subarray(firstLine).toString("utf8"));
    // A page back: ends at each later line start.
    for (const end of starts.filter((x) => x > start)) {
      const g = recordLines(serve(start), start, { end });
      assert.equal(g.from, firstLine, `from ${start} to ${end}`);
      assert.equal(
        g.text,
        end <= firstLine ? "" : rec.subarray(firstLine, end).toString("utf8"),
        `text from ${start} to ${end}`,
      );
    }
  }
});

test("earlier: pages back through a big record in bounded windows, each ending where the newer one began; nothing twice, nothing lost", async () => {
  const sid = "native-big",
    row = (type, t, i) =>
      JSON.stringify({
        type,
        uuid: `u-${i}`,
        message:
          type === "user"
            ? { role: "user", content: t }
            : { role: "assistant", content: [{ type: "text", text: t }] },
        sessionId: sid,
      });
  // ~5 MiB: mixed sizes, multi-byte words that windows cut inside of, rows of 300-660 KiB, and a run of 600 short ones (more than a read keeps).
  const texts = [];
  let seed = 7;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const lines = [];
  for (let i = 0; i < 1400; i++) {
    const big = i % 97 === 50,
      tiny = i >= 600 && i < 1200;
    const t = `msg-${i} ${"— 🦊 ünï ".repeat(tiny ? 1 : big ? 20000 + rnd(25000) : 1 + rnd(900))}`;
    texts.push(t);
    lines.push(row(i % 2 ? "assistant" : "user", t, i));
  }
  const rec = Buffer.from(lines.join("\n") + "\n"),
    reads = [];
  const f = fixture(undefined, {
    extraApi: (p, u) => {
      if (!p.endsWith("/generation-record-session")) return undefined;
      const has = u.searchParams.has("sinceBytes"),
        since = Number(u.searchParams.get("sinceBytes") || 0),
        slice = rec.subarray(since, since + 8 * 1024 * 1024);
      if (has) reads.push(since);
      return {
        generationId: "gen-big",
        sessionId: sid,
        runtime: "claude-code",
        totalBytes: rec.length,
        ...(has
          ? { suffix: slice.toString("utf8"), truncated: since + slice.length < rec.length }
          : {}),
      };
    },
  });
  const key = (await f.api.handle(f.req, "roster"))[1].defaults["*"];
  let [code, out] = await f.api.handle(f.req, key + "/earlier/01BIG");
  assert.equal(code, 200);
  assert.equal(
    typeof out.olderFrom,
    "number",
    "the newest window says where the record goes further back",
  );
  assert.match(out.generation, /^[0-9a-f]{16}$/);
  assert.ok(
    reads.every((s) => rec.length - s <= EARLIER_WINDOW),
    "the newest read takes at most 1 MiB of record",
  );
  let got = out.messages.map((m) => m.text),
    pages = 1,
    prev = out.olderFrom,
    full = 0;
  const gen = out.generation;
  while (out.olderFrom !== undefined) {
    const before = out.olderFrom;
    reads.length = 0;
    [code, out] = await f.api.handle(f.req, key + "/earlier/01BIG", undefined, {
      before,
      generation: gen,
    });
    assert.equal(code, 200, `page ${pages}`);
    assertPageBackReads(
      reads,
      before,
      rec.length,
      "the cheapest read of the bytes that end at before",
    );
    assert.ok(
      out.messages.reduce((n, m) => n + Buffer.byteLength(m.text), 0) <= EARLIER_WINDOW,
      "a page keeps at most 1 MiB of record",
    );
    if (out.olderFrom !== undefined) {
      assert.ok(out.olderFrom < prev, "olderFrom only goes back");
      prev = out.olderFrom;
    }
    assert.equal(rec[before - 1], 0x0a, "each page ends at a line boundary");
    if (out.messages.length === 200) full++;
    got = [...out.messages.map((m) => m.text), ...got];
    pages++;
    assert.ok(pages < 200, "paging ends");
  }
  assert.ok(pages > 5, `many pages (${pages})`);
  assert.ok(
    full > 0,
    "a window holding more messages than a read keeps hands its oldest ones to the next page",
  );
  assert.equal(new Set(got).size, got.length, "no message twice");
  assert.deepEqual(got, texts, "every message, in order, across every boundary");
  // The record replaced since the first page, an offset past its end, or no number at all: said, never a page from somewhere else.
  const [cc, co] = await f.api.handle(f.req, key + "/earlier/01BIG", undefined, {
    before: 1000,
    generation: "0000000000000000",
  });
  assert.deepEqual([cc, co.error], [503, "record_changed"]);
  assert.equal(
    (await f.api.handle(f.req, key + "/earlier/01BIG", undefined, { before: rec.length + 1 }))[1]
      .error,
    "record_truncated",
  );
  for (const before of [-1, 1.5, "12"])
    assert.deepEqual(
      (await f.api.handle(f.req, key + "/earlier/01BIG", undefined, { before }))[0],
      400,
    );
  const [zc, zo] = await f.api.handle(f.req, key + "/earlier/01BIG", undefined, { before: 0 });
  assert.deepEqual(
    [zc, zo.messages, "olderFrom" in zo],
    [200, [], false],
    "the record's start: nothing older",
  );
});

test("remote: a paired agent's current session pages back the same way (before through the read-through)", async () => {
  const sid = "native-cur",
    lines = [];
  for (let i = 0; i < 300; i++)
    lines.push(
      JSON.stringify({
        type: i % 2 ? "assistant" : "user",
        uuid: `c-${i}`,
        message:
          i % 2
            ? {
                role: "assistant",
                content: [{ type: "text", text: `reply ${i} ${"x".repeat(4000)}` }],
              }
            : { role: "user", content: `ask ${i}` },
        sessionId: sid,
      }),
    );
  const rec = Buffer.from(lines.join("\n") + "\n"),
    asked = [];
  const f = fixture(undefined, {
    extraApi: (p, u) => {
      if (p === "/api/ps") return [{ rigId: "peer-rig" }];
      if (p === "/api/rigs/peer-rig/nodes")
        return [
          {
            nodeId: "peer-node",
            logicalId: "work.builder",
            canonicalSessionName: "work-builder@peerwork",
            runtime: "claude-code",
          },
        ];
      if (p.endsWith("/generation-record-session")) {
        asked.push(u.search);
        const has = u.searchParams.has("sinceBytes"),
          since = Number(u.searchParams.get("sinceBytes") || 0);
        return {
          generationId: "g-cur",
          sessionId: sid,
          runtime: "claude-code",
          totalBytes: rec.length,
          ...(has
            ? { suffix: rec.subarray(since, since + 8 * 1024 * 1024).toString(), truncated: false }
            : {}),
        };
      }
    },
  });
  const v = "remote/peer/work-builder@peerwork/earlier/01CUR";
  let [c, o] = await f.api.handle(f.req, v);
  assert.equal(c, 200);
  assert.ok(o.olderFrom > 0);
  let all = o.messages.map((m) => m.text);
  while (o.olderFrom !== undefined) {
    [c, o] = await f.api.handle(f.req, v, undefined, {
      before: o.olderFrom,
      generation: o.generation,
    });
    assert.equal(c, 200);
    all = [...o.messages.map((m) => m.text), ...all];
  }
  assert.equal(all.length, 300);
  assert.equal(all[0], "ask 0");
  assert.ok(
    asked.every((a) => a.includes("host=peer")),
    "every page crosses through the read-through",
  );
});

test("a message with no native id keeps its id whichever window reads it, and equal words at another place get another id", () => {
  // Codex input rows often carry no id. Ten exchanges, every user turn the same word, so only the place in the record tells them apart.
  const rows = [];
  for (let i = 0; i < 10; i++) {
    rows.push({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "continue" }],
      },
    });
    rows.push({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: `answer ${i} ${"é".repeat(40)}` }],
      },
    });
  }
  const rec = Buffer.from(rows.map((r) => JSON.stringify(r)).join("\n") + "\n"),
    total = rec.length;
  const read = (start) =>
    messagesFromWindow(rec.subarray(start).toString(), start, {
      total,
      runtime: "codex",
      sessionId: "codex-session",
    }).messages;
  const narrow = read(Math.floor(total / 2)),
    wide = read(Math.floor(total / 4)),
    all = read(0);
  const byText = (list) =>
    new Map(list.filter((m) => m.from === "agent").map((m) => [m.text, m.id]));
  for (const [text, id] of byText(narrow)) {
    assert.equal(byText(wide).get(text), id, "the same answer, the same id in a wider window");
    assert.equal(byText(all).get(text), id, "and from the record start");
  }
  const wideIds = new Map(wide.map((m) => [m.id, m]));
  assert.ok(
    narrow.every((m) => wideIds.has(m.id)),
    "every message in the narrow window is found by id in the wide one",
  );
  const users = all.filter((m) => m.from === "user");
  assert.equal(users.length, 10);
  assert.equal(new Set(users.map((m) => m.id)).size, 10, "ten equal words at ten places: ten ids");
});

test("an oversized native prefix distinguishes visible content from a tool result containing nested text", () => {
  for (const runtime of ["claude-code", "codex"])
    for (const visible of [false, true]) {
      const m = {
        role: "user",
        content: visible
          ? "🦉".repeat(3 * 1024 * 1024)
          : [
              {
                type: "tool_result",
                content: [{ type: "text", text: "🦉".repeat(3 * 1024 * 1024) }],
              },
            ],
      };
      const row =
        runtime === "claude-code"
          ? { type: "user", message: m, sessionId: "harbor-session" }
          : { type: "response_item", payload: { type: "message", ...m } };
      const full = Buffer.from(JSON.stringify(row) + "\n"),
        prefix = full.subarray(0, 8 * 1024 * 1024).toString();
      const { messages } = messagesFromWindow(prefix, 0, {
        end: EARLIER_WINDOW,
        total: full.length,
        truncated: true,
        runtime,
        sessionId: "harbor-session",
      });
      assert.equal(messages.length, visible ? 1 : 0);
      if (visible) {
        assert.equal(messages[0].skipped, "too_long");
        assert.equal(messages[0].text, "");
        assert.ok(messages[0].bytesAtLeast > EARLIER_WINDOW);
      }
    }
});

test("earlier: an oversized message stays in its place as one bounded notice; paging still ends", async () => {
  const sid = "native-giant",
    texts = [];
  const lines = [];
  for (let i = 0; i < 40; i++) {
    const t = i === 20 ? `giant ${"g".repeat(1536 * 1024)}` : `m-${i} ${"y".repeat(50000)}`;
    texts.push(t);
    lines.push(
      JSON.stringify({
        type: i % 2 ? "assistant" : "user",
        uuid: `g-${i}`,
        message:
          i % 2
            ? { role: "assistant", content: [{ type: "text", text: t }] }
            : { role: "user", content: t },
        sessionId: sid,
      }),
    );
  }
  const rec = Buffer.from(lines.join("\n") + "\n");
  const f = fixture(undefined, {
    extraApi: (p, u) => {
      if (!p.endsWith("/generation-record-session")) return undefined;
      const has = u.searchParams.has("sinceBytes"),
        since = Number(u.searchParams.get("sinceBytes") || 0),
        slice = rec.subarray(since, since + 8 * 1024 * 1024);
      return {
        generationId: "gen-giant",
        sessionId: sid,
        runtime: "claude-code",
        totalBytes: rec.length,
        ...(has ? { suffix: slice.toString(), truncated: since + slice.length < rec.length } : {}),
      };
    },
  });
  const key = (await f.api.handle(f.req, "roster"))[1].defaults["*"];
  let [, o] = await f.api.handle(f.req, key + "/earlier/01GIANT"),
    got = o.messages,
    n = 0;
  while (o.olderFrom !== undefined && n++ < 50) {
    [, o] = await f.api.handle(f.req, key + "/earlier/01GIANT", undefined, {
      before: o.olderFrom,
      generation: o.generation,
    });
    got = [...o.messages, ...got];
  }
  assert.equal(o.olderFrom, undefined, "paging reaches the record's start");
  assert.equal(got.length, texts.length, "no message silently disappears");
  assert.deepEqual(
    got.filter((m) => !m.skipped).map((m) => m.text),
    texts.filter((_, i) => i !== 20),
    "every ordinary message once, in order",
  );
  assert.deepEqual([got[20].skipped, got[20].from, got[20].text], ["too_long", "user", ""]);
  assert.ok(got[20].bytes > EARLIER_WINDOW, "the notice carries the bounded-out message size");
  assert.equal(
    got.filter((m) => m.skipped).length,
    1,
    "the same long line crossing several pages is shown once",
  );
});

test("earlier: after stops a page at a line the page already has, so a gap that opened under a growing record fills exactly", async () => {
  const sid = "native-grow",
    texts = [];
  let rec = Buffer.alloc(0);
  const add = (n) => {
    const out = [];
    for (let i = 0; i < n; i++) {
      const k = texts.length,
        t = `g-${k} ${"— ü ".repeat(500 + ((k * 37) % 3000))}`;
      texts.push(t);
      out.push(
        JSON.stringify({
          type: k % 2 ? "assistant" : "user",
          uuid: `w-${k}`,
          message:
            k % 2
              ? { role: "assistant", content: [{ type: "text", text: t }] }
              : { role: "user", content: t },
          sessionId: sid,
        }),
      );
    }
    rec = Buffer.concat([rec, Buffer.from(out.join("\n") + "\n")]);
  };
  add(120);
  const f = fixture(undefined, {
    extraApi: (p, u) => {
      if (!p.endsWith("/generation-record-session")) return undefined;
      const has = u.searchParams.has("sinceBytes"),
        since = Number(u.searchParams.get("sinceBytes") || 0);
      return {
        generationId: "gen-grow",
        sessionId: sid,
        runtime: "claude-code",
        totalBytes: rec.length,
        ...(has
          ? { suffix: rec.subarray(since, since + 8 * 1024 * 1024).toString(), truncated: false }
          : {}),
      };
    },
  });
  const key = (await f.api.handle(f.req, "roster"))[1].defaults["*"],
    v = key + "/earlier/01GROW";
  const [, first] = await f.api.handle(f.req, v);
  const F = first.olderFrom;
  assert.ok(F > 0);
  add(200); // well over 1 MiB more: the newest window now starts past F
  const [, now] = await f.api.handle(f.req, v);
  assert.ok(now.olderFrom > F, "a gap opened between F and the newest window");
  let gap = [],
    o = { olderFrom: now.olderFrom },
    n = 0;
  while (o.olderFrom !== undefined && n++ < 50) {
    [, o] = await f.api.handle(f.req, v, undefined, {
      before: o.olderFrom,
      after: F,
      generation: now.generation,
    });
    gap = [...o.messages.map((m) => m.text), ...gap];
  }
  // What the page held from F on (the first window) moves above the newest window as the gap: the gap starts at F and meets the newest.
  const from = texts.indexOf(first.messages[0].text);
  assert.deepEqual(
    gap.slice(0, first.messages.length),
    first.messages.map((m) => m.text),
    "the gap starts at F: the first window's messages",
  );
  assert.deepEqual(
    [...gap, ...now.messages.map((m) => m.text)],
    texts.slice(from),
    "the gap and the newest window meet exactly: nothing twice, nothing lost",
  );
  assert.equal(
    (await f.api.handle(f.req, v, undefined, { after: F }))[0],
    400,
    "after only with before",
  );
  assert.equal(
    (await f.api.handle(f.req, v, undefined, { before: F, after: F + 1 }))[0],
    400,
    "after never past before",
  );
});

test("this machine's agent's current conversation pages back too: bounded windows from olderFrom, nothing twice, a growing record's gap filled", async () => {
  const f = fixture(),
    n = f.nodes[1],
    seat = n.canonicalSessionName,
    texts = [];
  const add = (count) => {
    const out = [];
    for (let i = 0; i < count; i++) {
      const k = texts.length,
        t = `c-${k} ${"— 🦊 ü ".repeat(k % 61 === 5 ? 30000 : 40 + ((k * 53) % 2200))}`;
      texts.push(t);
      out.push(
        JSON.stringify({
          type: k % 2 ? "assistant" : "user",
          uuid: `l-${k}`,
          message:
            k % 2
              ? { role: "assistant", content: [{ type: "text", text: t }] }
              : { role: "user", content: t },
          sessionId: n.resumeToken,
        }),
      );
    }
    f.records[seat] = (f.records[seat] ?? "") + out.join("\n") + "\n";
  };
  f.records[seat] = "";
  add(700);
  const roster = (await f.api.handle(f.req, "roster"))[1],
    agent = roster.groups[0].agents.find((a) => a.seat === seat);
  const sinceOf = () =>
    f.calls
      .filter((c) => /generation-record-expected/.test(c.url) && /sinceBytes=/.test(c.url))
      .map((c) => Number(new URL(c.url).searchParams.get("sinceBytes")));
  let [code, out] = await f.read(agent);
  assert.equal(code, 200);
  assert.equal(
    typeof out.olderFrom,
    "number",
    "the newest window says where the conversation goes further back",
  );
  assert.match(out.generation, /^[0-9a-f]{16}$/);
  const newest = out.messages.map((m) => m.text),
    gen = out.generation,
    F = out.olderFrom;
  let all = [...newest],
    o = out,
    pages = 0;
  while (o.olderFrom !== undefined) {
    const before = o.olderFrom,
      seen = sinceOf().length;
    [code, o] = await f.read(agent, { before, generation: gen });
    assert.equal(code, 200, `page ${pages}`);
    assertPageBackReads(
      sinceOf().slice(seen),
      before,
      Buffer.byteLength(f.records[seat]),
      "the cheapest read per page, of the bytes that end at before",
    );
    assert.ok(
      o.messages.reduce((n, m) => n + Buffer.byteLength(m.text), 0) <= EARLIER_WINDOW,
      "a page keeps at most 1 MiB of record",
    );
    all = [...o.messages.map((m) => m.text), ...all];
    pages++;
    assert.ok(pages < 300);
  }
  assert.ok(pages > 3, `pages: ${pages}`);
  assert.deepEqual(
    all,
    texts,
    "every message once, in order, from the record's start to the newest",
  );
  // The live poll after the record grows past the window: its new start leaves a gap above it, which a page stopped at F fills exactly.
  add(400);
  const [, now] = await f.read(agent);
  assert.ok(now.olderFrom > F, "the newest window moved on");
  let gap = [],
    g = { olderFrom: now.olderFrom };
  while (g.olderFrom !== undefined) {
    [, g] = await f.read(agent, { before: g.olderFrom, after: F, generation: gen });
    gap = [...g.messages.map((m) => m.text), ...gap];
  }
  assert.deepEqual(
    [...gap, ...now.messages.map((m) => m.text)],
    texts.slice(texts.indexOf(newest[0])),
    "the gap and the newest window meet the pages above: nothing twice, nothing lost",
  );
  // A replaced record, an offset past the end, or a bad place: said with a code, never a page from somewhere else.
  assert.deepEqual(
    (await f.read(agent, { before: F, generation: "0000000000000000" })).map((x, i) =>
      i ? x.error : x,
    ),
    [409, "record_changed"],
  );
  assert.equal(
    (await f.read(agent, { before: Buffer.byteLength(f.records[seat]) + 1 }))[1].error,
    "record_truncated",
  );
  assert.deepEqual((await f.read(agent, { before: -1 }))[0], 400);
  assert.deepEqual((await f.read(agent, { after: 5 }))[0], 400, "after only with before");
});

// A record that's mostly tool output: groups of chat messages (multi-byte words, one message too long to show) between stretches of
// tool_use/tool_result lines of 0.5 to 10 MiB, one of them holding a single 2.5 MiB tool line. -> { rec, texts, starts } (starts: each
// chat message's line offset).
function toolStretchRecord(sid) {
  const texts = [],
    starts = [],
    parts = [];
  let bytes = 0,
    k = 0;
  const push = (line) => {
    parts.push(line + "\n");
    bytes += Buffer.byteLength(line) + 1;
  };
  const chat = (t) => {
    const i = texts.length;
    texts.push(t);
    starts.push(bytes);
    push(
      JSON.stringify({
        type: i % 2 ? "assistant" : "user",
        uuid: `h-${i}`,
        message:
          i % 2
            ? { role: "assistant", content: [{ type: "text", text: t }] }
            : { role: "user", content: t },
        sessionId: sid,
      }),
    );
  };
  const tools = (mib, big = false) => {
    const until = bytes + mib * 1024 * 1024;
    while (bytes < until) {
      const size = big && k % 40 === 3 ? 2.5 * 1024 * 1024 : 30000 + ((k * 7919) % 60000);
      k++;
      push(
        JSON.stringify(
          k % 2
            ? {
                type: "assistant",
                uuid: `a-${k}`,
                message: {
                  role: "assistant",
                  content: [
                    {
                      type: "tool_use",
                      id: `t-${k}`,
                      name: "Read",
                      input: { path: "ü/".repeat(size >> 12) },
                    },
                  ],
                },
                sessionId: sid,
              }
            : {
                type: "user",
                uuid: `r-${k}`,
                message: {
                  role: "user",
                  content: [
                    {
                      type: "tool_result",
                      tool_use_id: `t-${k}`,
                      content: "ö🦊 ".repeat(Math.ceil(size / 8)),
                    },
                  ],
                },
                sessionId: sid,
              },
        ),
      );
    }
  };
  [3, 0.5, 6, 1.5, 10, 2].forEach((mib, g) => {
    for (let c = 0; c < 4; c++)
      chat(
        g === 2 && c === 1
          ? `giant ${"🦉".repeat(400 * 1024)}`
          : `g${g}-c${c} ${"— 🦊 ü ".repeat(1 + ((g * 31 + c * 17) % 900))}`,
      );
    tools(mib, g === 4);
  });
  for (let c = 0; c < 4; c++) chat(`last-${c} — 🦊`);
  return { rec: Buffer.from(parts.join("")), texts, starts };
}
const shown = (list) => list.map((m) => (m.skipped ? `[${m.skipped}]` : m.text));
const expectedShown = (texts) =>
  texts.map((t) => (Buffer.byteLength(t) > EARLIER_WINDOW ? "[too_long]" : t));

test("earlier: a page back makes ONE record read, from 8 MiB below before, and passes over long tool-only stretches; nothing lost or twice", async (t) => {
  const sid = "native-tools",
    { rec, texts, starts } = toolStretchRecord(sid),
    reads = [];
  const f = fixture(undefined, {
    extraApi: (p, u) => {
      if (!p.endsWith("/generation-record-session")) return undefined;
      const has = u.searchParams.has("sinceBytes"),
        since = Number(u.searchParams.get("sinceBytes") || 0),
        slice = rec.subarray(since, since + 8 * 1024 * 1024);
      if (has) reads.push({ since, bytes: slice.length });
      return {
        generationId: "gen-tools",
        sessionId: sid,
        runtime: "claude-code",
        totalBytes: rec.length,
        ...(has
          ? { suffix: slice.toString("utf8"), truncated: since + slice.length < rec.length }
          : {}),
      };
    },
  });
  const key = (await f.api.handle(f.req, "roster"))[1].defaults["*"],
    v = key + "/earlier/01TOOLS";
  let [code, out] = await f.api.handle(f.req, v);
  assert.equal(code, 200);
  const gen = out.generation;
  let got = shown(out.messages),
    pages = 0,
    prev = out.olderFrom;
  const pageReads = [],
    pageBytes = [];
  while (out.olderFrom !== undefined) {
    const before = out.olderFrom;
    reads.length = 0;
    [code, out] = await f.api.handle(f.req, v, undefined, { before, generation: gen });
    assert.equal(code, 200, `page ${pages}`);
    assert.equal(out.generation, gen);
    assertPageBackReads(
      reads.map((r) => r.since),
      before,
      rec.length,
      "the cheapest read of the bytes that end at before",
    );
    assert.ok(
      out.messages.reduce((n, m) => n + Buffer.byteLength(m.text), 0) <= EARLIER_WINDOW,
      "a page keeps at most 1 MiB of record",
    );
    if (out.olderFrom !== undefined) {
      assert.ok(out.olderFrom < prev, "olderFrom only goes back");
      assert.equal(rec[out.olderFrom - 1], 0x0a, "at a line start");
      prev = out.olderFrom;
    }
    pageReads.push(reads.length);
    pageBytes.push(reads.reduce((n, r) => n + r.bytes, 0));
    got = [...shown(out.messages), ...got];
    pages++;
    assert.ok(pages < 60, "paging ends");
  }
  assert.deepEqual(
    got,
    expectedShown(texts),
    "every message once, in order, across every tool-only stretch",
  );
  const bytes = pageBytes.reduce((a, b) => a + b, 0);
  t.diagnostic(
    `record ${(rec.length / 1048576).toFixed(1)} MiB: ${pages} page-back requests, ${pageReads.reduce((a, b) => a + b, 0)} record reads, ${(bytes / 1048576).toFixed(1)} MiB read`,
  );
  assert.ok(pages <= 10, `a tool-only stretch costs a page per 8 MiB at most (${pages} pages)`);
  // after still stops exactly at a line the page already has, here deep under several stretches.
  const m = 4,
    F = starts[m];
  let gap = [],
    n = 0,
    [, o] = await f.api.handle(f.req, v);
  const top = shown(o.messages);
  while (o.olderFrom !== undefined && n++ < 60) {
    const before = o.olderFrom;
    reads.length = 0;
    [code, o] = await f.api.handle(f.req, v, undefined, { before, after: F, generation: gen });
    assert.equal(code, 200);
    assertPageBackReads(
      reads.map((r) => r.since),
      before,
      rec.length,
      "the cheapest read, never below the line before after",
      F - 1,
    );
    gap = [...shown(o.messages), ...gap];
  }
  assert.deepEqual(
    [...gap, ...top],
    expectedShown(texts).slice(m),
    "the page stops exactly at after: nothing above it, nothing twice",
  );
});

test("a page back of this machine's agent's current conversation makes one record read too, across a tool-only stretch", async (t) => {
  const f = fixture(undefined, {
    mutateRead: ({ body, u, n }) => {
      if (!u.searchParams.has("sinceBytes")) return;
      // Core's own cap: at most 8 MiB of record bytes from sinceBytes.
      const rec = Buffer.from(f.records[n.canonicalSessionName]),
        since = Number(u.searchParams.get("sinceBytes"));
      body.suffix = rec.subarray(since, since + MAX_SUFFIX).toString("utf8");
      body.truncated = since + MAX_SUFFIX < rec.length;
    },
  });
  const n = f.nodes[1],
    seat = n.canonicalSessionName,
    { rec, texts } = toolStretchRecord(n.resumeToken);
  f.records[seat] = rec.toString("utf8");
  const agent = (await f.api.handle(f.req, "roster"))[1].groups[0].agents.find(
    (a) => a.seat === seat,
  );
  const sinceOf = () =>
    f.calls
      .filter((c) => /generation-record-expected/.test(c.url) && /sinceBytes=/.test(c.url))
      .map((c) => Number(new URL(c.url).searchParams.get("sinceBytes")));
  let [code, o] = await f.read(agent);
  assert.equal(code, 200);
  let all = shown(o.messages),
    pages = 0;
  const gen = o.generation;
  while (o.olderFrom !== undefined) {
    const before = o.olderFrom,
      seen = sinceOf().length;
    [code, o] = await f.read(agent, { before, generation: gen });
    assert.equal(code, 200);
    assert.deepEqual(
      sinceOf().slice(seen),
      [Math.max(0, before - MAX_SUFFIX)],
      "one record read per page",
    );
    assert.equal(o.history.kind, "native-record-window");
    assert.equal(o.generation, gen);
    all = [...shown(o.messages), ...all];
    pages++;
    assert.ok(pages < 60);
  }
  assert.deepEqual(all, expectedShown(texts), "every message once, in order");
  t.diagnostic(`${pages} page-back requests, one record read each`);
});

test("a page back falls back to a read per step when Core serves less than asked, or before lies inside a line longer than one answer", async () => {
  const sid = "native-short",
    texts = [],
    parts = [];
  const chat = (t) => {
    const i = texts.length;
    texts.push(t);
    parts.push(
      JSON.stringify({
        type: i % 2 ? "assistant" : "user",
        uuid: `s-${i}`,
        message:
          i % 2
            ? { role: "assistant", content: [{ type: "text", text: t }] }
            : { role: "user", content: t },
        sessionId: sid,
      }) + "\n",
    );
  };
  for (let i = 0; i < 60; i++) {
    chat(`s-${i} ${"— 🦊 ü ".repeat(1 + ((i * 37) % 4000))}`);
    if (i === 30)
      parts.push(
        JSON.stringify({
          type: "user",
          uuid: "huge-tool",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "x",
                content: "ö🦊 ".repeat(Math.ceil((10 * 1024 * 1024) / 7)),
              },
            ],
          },
          sessionId: sid,
        }) + "\n",
      );
  }
  const rec = Buffer.from(parts.join(""));
  for (const cap of [1024 * 1024, MAX_SUFFIX]) {
    const reads = [];
    const f = fixture(undefined, {
      extraApi: (p, u) => {
        if (!p.endsWith("/generation-record-session")) return undefined;
        const has = u.searchParams.has("sinceBytes"),
          since = Number(u.searchParams.get("sinceBytes") || 0),
          slice = rec.subarray(since, since + cap);
        if (has) reads.push(since);
        return {
          generationId: "gen-short",
          sessionId: sid,
          runtime: "claude-code",
          totalBytes: rec.length,
          ...(has
            ? { suffix: slice.toString("utf8"), truncated: since + slice.length < rec.length }
            : {}),
        };
      },
    });
    const key = (await f.api.handle(f.req, "roster"))[1].defaults["*"],
      v = key + "/earlier/01SHORT";
    let [code, o] = await f.api.handle(f.req, v),
      got = o.messages.map((m) => m.text),
      n = 0,
      steps = 0;
    assert.equal(code, 200);
    while (o.olderFrom !== undefined && n++ < 80) {
      const before = o.olderFrom;
      reads.length = 0;
      [code, o] = await f.api.handle(f.req, v, undefined, { before, generation: o.generation });
      assert.equal(code, 200);
      const want = pageBackReads(before, rec.length),
        near = want.length > 1 ? want[0][0] : undefined,
        far = Math.max(0, before - MAX_SUFFIX);
      assert.equal(reads[0], near ?? far, "the cheapest read is asked first");
      if (near !== undefined && reads.length > 1)
        assert.equal(
          reads[1],
          far,
          "a near read that gives no page is followed by the one 8 MiB read",
        );
      const nearOnly = near !== undefined && reads.length === 1,
        rest = reads.slice(near !== undefined ? 2 : 1);
      // A short answer (or an end inside the long line) is never guessed from: the old steps follow, each ending at before.
      if (rest.length) {
        steps++;
        assert.ok(
          rest.every((s) => s < before && before - s <= EARLIER_WINDOW),
          "then a read per step, as before",
        );
      }
      if (cap < MAX_SUFFIX && before > cap && !nearOnly)
        assert.ok(rest.length > 0, "a Core serving less than asked: read the old way");
      got = [...o.messages.map((m) => m.text), ...got];
    }
    assert.equal(o.olderFrom, undefined, "paging reaches the record's start");
    assert.deepEqual(got, texts, `every message once, in order (a Core serving ${cap} bytes)`);
    assert.ok(steps > 0, "the fallback ran");
  }
});

// A Core's earlier-session record route over `rec`, for the untilBytes tests: up to MAX_SUFFIX from sinceBytes. "honour" (a Core that takes
// untilBytes) ends the suffix at min(untilBytes, totalBytes) and says where it ended; "ignore" (an older Core) serves as if no bound was
// asked and leaves the field out; "wrong" ends at the bound but names another end on a read of at most 1 MiB. With `omit`, it also
// takes Core's omit and serves each left-out line as its marker. Each read with sinceBytes is kept in `reads` as { since, until, bytes },
// bytes being what crossed.
function recordCore(rec, sid, mode, reads, omit = false) {
  return (p, u) => {
    if (!p.endsWith("/generation-record-session")) return undefined;
    const has = u.searchParams.has("sinceBytes"),
      since = Number(u.searchParams.get("sinceBytes") || 0),
      asked = u.searchParams.has("untilBytes")
        ? Number(u.searchParams.get("untilBytes"))
        : undefined,
      until = mode === "ignore" ? undefined : asked;
    if (until !== undefined && (!has || !(until > since)))
      return new Response(JSON.stringify({ error: "invalid_until_bytes" }), { status: 400 });
    const end = until === undefined ? rec.length : Math.min(until, rec.length),
      slice = rec.subarray(since, Math.min(end, since + MAX_SUFFIX));
    const types =
        omit && u.searchParams.has("omit") ? new Set(u.searchParams.get("omit").split(",")) : null,
      suffix = types ? omitServe(slice, since === 0, types) : slice.toString("utf8");
    if (has)
      reads.push({ since, until: asked, bytes: types ? Buffer.byteLength(suffix) : slice.length });
    const off = mode === "wrong" && until - since <= EARLIER_WINDOW ? -1 : 0;
    return {
      generationId: "gen-bound",
      sessionId: sid,
      runtime: "claude-code",
      totalBytes: rec.length,
      ...(has
        ? {
            suffix,
            truncated: end - since > slice.length,
            ...(until === undefined ? {} : { untilBytes: since + slice.length + off }),
          }
        : {}),
    };
  };
}
// Every page back from the newest window to the record's start: [{ before, reads, ids, olderFrom }] and what was shown, oldest first.
async function pageBackAll(rec, sid, mode, options = {}) {
  const reads = [],
    f = fixture(undefined, { extraApi: recordCore(rec, sid, mode, reads, options.omit) }),
    key = (await f.api.handle(f.req, "roster"))[1].defaults["*"],
    v = key + "/earlier/01BOUND";
  let [code, out] = await f.api.handle(f.req, v);
  assert.equal(code, 200);
  assert.ok(
    reads.every((r) => r.until === undefined),
    "the newest window asks no end",
  );
  const pages = [],
    gen = out.generation;
  let all = shown(out.messages);
  while (out.olderFrom !== undefined && pages.length < 200) {
    const before = out.olderFrom;
    reads.length = 0;
    [code, out] = await f.api.handle(f.req, v, undefined, {
      before,
      generation: gen,
      ...(options.after !== undefined ? { after: options.after } : {}),
    });
    assert.equal(code, 200, `${mode} page ${pages.length}`);
    pages.push({
      before,
      reads: reads.map((r) => ({ ...r })),
      ids: out.messages.map((m) => m.id),
      olderFrom: out.olderFrom,
    });
    all = [...shown(out.messages), ...all];
  }
  return { pages, all };
}
// ~6 MiB of conversation: messages of every size (multi-byte words that windows cut inside of), some of 220-510 KiB.
function denseRecord(sid) {
  const texts = [],
    lines = [];
  for (let i = 0; i < 1200; i++) {
    const t = `d-${i} ${"— 🦊 ünï ".repeat(i % 97 === 40 ? 15000 + ((i * 7919) % 20000) : 1 + ((i * 131) % 200))}`;
    texts.push(t);
    lines.push(
      JSON.stringify({
        type: i % 2 ? "assistant" : "user",
        uuid: `d-${i}`,
        message:
          i % 2
            ? { role: "assistant", content: [{ type: "text", text: t }] }
            : { role: "user", content: t },
        sessionId: sid,
      }),
    );
  }
  return { rec: Buffer.from(lines.join("\n") + "\n"), texts };
}
const mib = (n) => (n / 1048576).toFixed(2);

test("untilBytes: a Core that bounds a read is asked for at most 1 MiB per page back; an older Core is read as before; same pages", async (t) => {
  const sid = "native-dense",
    { rec, texts } = denseRecord(sid);
  const honour = await pageBackAll(rec, sid, "honour"),
    ignore = await pageBackAll(rec, sid, "ignore");
  assert.deepEqual(honour.all, texts, "bounded reads: every message once, in order");
  assert.deepEqual(ignore.all, texts, "an older Core: every message once, in order");
  assert.ok(honour.pages.length > 5, `many pages (${honour.pages.length})`);
  assert.deepEqual(
    honour.pages.map(({ ids, olderFrom }) => ({ ids, olderFrom })),
    ignore.pages.map(({ ids, olderFrom }) => ({ ids, olderFrom })),
    "the same pages, whichever Core serves them",
  );
  // An older Core (which never sees untilBytes): the cheapest read that ends at before, as without untilBytes.
  for (const p of ignore.pages) {
    assertPageBackReads(
      p.reads.map((r) => r.since),
      p.before,
      rec.length,
      "an older Core",
    );
    assert.ok(p.reads.every((r) => r.until === p.before));
  }
  // Near the record's end the first page back's read is already the 1 MiB that ends at before, and learns that this Core bounds a
  // read; every page asks for 1 MiB at most.
  const [first, ...rest] = honour.pages;
  for (const p of honour.pages) {
    assert.deepEqual(
      p.reads.map((r) => [r.since, r.until]),
      [[Math.max(0, p.before - EARLIER_WINDOW), p.before]],
      "one bounded read of the 1 MiB that ends at before",
    );
    assert.ok(p.reads[0].bytes <= EARLIER_WINDOW);
  }
  const per = (pages) => pages.map((p) => p.reads.reduce((n, r) => n + r.bytes, 0));
  t.diagnostic(
    `record ${mib(rec.length)} MiB, ${honour.pages.length} pages back: bounded MiB per page ${mib(Math.max(...per(rest)))} at most after the first (${mib(per([first])[0])}), ${mib(per(honour.pages).reduce((a, b) => a + b, 0))} in all; older Core ${mib(per(ignore.pages).reduce((a, b) => a + b, 0))} in all`,
  );
});

test("untilBytes: across tool-only stretches a bounded page back makes two reads at most; nothing lost or twice, after still holds", async (t) => {
  const sid = "native-tools-bound",
    { rec, texts, starts } = toolStretchRecord(sid);
  const { pages, all } = await pageBackAll(rec, sid, "honour");
  assert.deepEqual(all, expectedShown(texts), "every message once, in order");
  for (const [i, p] of pages.entries()) {
    assert.ok(p.reads.length <= 2, `page ${i}: ${p.reads.length} reads`);
    assert.ok(
      p.reads.every(
        (r) => r.until !== undefined && r.until <= p.before && p.before - r.since <= MAX_SUFFIX,
      ),
      "every read bounded, within 8 MiB of before",
    );
    if (i > 0)
      assert.deepEqual(
        [p.reads[0].since, p.reads[0].until],
        [Math.max(0, p.before - EARLIER_WINDOW), p.before],
        "1 MiB first",
      );
    if (p.reads.length === 2) {
      assert.equal(p.reads[1].since, Math.max(0, p.before - MAX_SUFFIX), "then the rest of 8 MiB");
      assert.equal(rec[p.reads[1].until - 1], 0x0a, "ending at a line start");
    }
    if (p.olderFrom !== undefined)
      assert.equal(rec[p.olderFrom - 1], 0x0a, "the next page ends at a line start too");
  }
  assert.ok(
    pages.some((p) => p.reads.length === 2),
    "a stretch with no message in 1 MiB reads further back",
  );
  const bytes = pages.map((p) => p.reads.reduce((n, r) => n + r.bytes, 0));
  t.diagnostic(
    `record ${mib(rec.length)} MiB: ${pages.length} pages back, ${pages.reduce((n, p) => n + p.reads.length, 0)} reads, ${pages.filter((p) => p.reads.length === 2).length} pages with a second read, ${mib(bytes.reduce((a, b) => a + b, 0))} MiB in all, ${mib(Math.max(...bytes.slice(1)))} MiB at most per page after the first`,
  );
  // after stops exactly at a line the page already has, here deep under several stretches; no read goes below the line before it.
  const m = 4,
    gap = await pageBackAll(rec, sid, "honour", { after: starts[m] });
  assert.ok(gap.pages.every((p) => p.reads.every((r) => r.since >= starts[m] - 1)));
  assert.deepEqual(
    gap.all,
    expectedShown(texts).slice(m),
    "the page stops exactly at after: nothing above it, nothing twice",
  );
});

test("untilBytes: an end that isn't the bound asked isn't relied on; the page back reads the whole 8 MiB instead", async () => {
  const sid = "native-wrong",
    { rec, texts } = denseRecord(sid);
  const wrong = await pageBackAll(rec, sid, "wrong"),
    ignore = await pageBackAll(rec, sid, "ignore");
  assert.deepEqual(wrong.all, texts, "every message once, in order");
  assert.deepEqual(
    wrong.pages.map(({ ids, olderFrom }) => ({ ids, olderFrom })),
    ignore.pages.map(({ ids, olderFrom }) => ({ ids, olderFrom })),
    "the same pages as an older Core's",
  );
  for (const p of wrong.pages.slice(1))
    assert.deepEqual(
      p.reads.map((r) => r.since),
      [Math.max(0, p.before - EARLIER_WINDOW), Math.max(0, p.before - MAX_SUFFIX)],
      "the bounded read, then the read that ends at before, checked byte for byte",
    );
});

test("untilBytes: this machine's agent's current conversation bounds its page backs too; its newest window never asks an end", async () => {
  const f = fixture(undefined, {
    mutateRead: ({ body, u, n }) => {
      if (!u.searchParams.has("sinceBytes")) return;
      const rec = Buffer.from(f.records[n.canonicalSessionName]),
        since = Number(u.searchParams.get("sinceBytes")),
        until = u.searchParams.has("untilBytes")
          ? Number(u.searchParams.get("untilBytes"))
          : undefined,
        end = until === undefined ? rec.length : Math.min(until, rec.length),
        slice = rec.subarray(since, Math.min(end, since + MAX_SUFFIX));
      body.suffix = slice.toString("utf8");
      body.truncated = end - since > slice.length;
      if (until !== undefined) body.untilBytes = since + slice.length;
    },
  });
  const n = f.nodes[1],
    seat = n.canonicalSessionName,
    { rec, texts } = denseRecord(n.resumeToken);
  f.records[seat] = rec.toString("utf8");
  const agent = (await f.api.handle(f.req, "roster"))[1].groups[0].agents.find(
    (a) => a.seat === seat,
  );
  const asked = () =>
    f.calls
      .filter((c) => /generation-record-expected/.test(c.url) && /sinceBytes=/.test(c.url))
      .map((c) => new URL(c.url).searchParams)
      .map((q) => [
        Number(q.get("sinceBytes")),
        q.has("untilBytes") ? Number(q.get("untilBytes")) : undefined,
      ]);
  let [code, o] = await f.read(agent);
  assert.equal(code, 200);
  assert.ok(
    asked().every(([, until]) => until === undefined),
    "the newest window asks no end",
  );
  let all = shown(o.messages),
    pages = 0;
  const gen = o.generation;
  while (o.olderFrom !== undefined) {
    const before = o.olderFrom,
      seen = asked().length;
    [code, o] = await f.read(agent, { before, generation: gen });
    assert.equal(code, 200);
    assert.deepEqual(
      asked().slice(seen),
      [[Math.max(0, before - EARLIER_WINDOW), before]],
      "one read per page, ending at before: the 1 MiB near the record's end, which teaches that the Core bounds it",
    );
    all = [...shown(o.messages), ...all];
    pages++;
    assert.ok(pages < 100);
  }
  assert.deepEqual(all, texts, "every message once, in order");
  const seen = asked().length;
  await f.read(agent);
  assert.ok(
    asked()
      .slice(seen)
      .every(([, until]) => until === undefined),
    "a newest read after paging asks no end",
  );
});

test("a Claude Code record read asks Core to leave out lines no Conversation reads, only beside sinceBytes; an identity read never does", async () => {
  const f = fixture(),
    roster = (await f.api.handle(f.req, "roster"))[1];
  for (const n of f.nodes.filter((x) => x.resumeToken)) {
    const seat = n.canonicalSessionName;
    f.records[seat] =
      Array.from({ length: 30 }, (_, k) =>
        JSON.stringify(
          n.runtime === "codex"
            ? {
                type: "response_item",
                payload: {
                  type: "message",
                  role: k % 2 ? "assistant" : "user",
                  content: [{ type: k % 2 ? "output_text" : "input_text", text: `o-${k}` }],
                },
              }
            : {
                type: k % 2 ? "assistant" : "user",
                uuid: `o-${k}`,
                message:
                  k % 2
                    ? { role: "assistant", content: [{ type: "text", text: `o-${k}` }] }
                    : { role: "user", content: `o-${k}` },
                sessionId: n.resumeToken,
              },
        ),
      ).join("\n") + "\n";
    const agent = roster.groups[0].agents.find((a) => a.seat === seat),
      seen = f.calls.length;
    const [code, out] = await f.read(agent);
    assert.equal(code, 200);
    assert.ok(out.messages.some((m) => m.text === "o-29"));
    const reads = f.calls
      .slice(seen)
      .filter((c) => /generation-record/.test(c.url))
      .map((c) => new URL(c.url).searchParams);
    assert.ok(reads.length >= 2, "an identity read, then a record read");
    for (const q of reads)
      assert.equal(
        q.get("omit"),
        n.runtime === "claude-code" && q.has("sinceBytes") ? OMIT_CLAUDE : null,
        `${n.runtime}: ${q}`,
      );
  }
});

// ~10 MiB: messages of every size with a file snapshot of 120-210 KiB after every other one, and queued messages (attachment lines).
function snapshotRecord(sid) {
  const texts = [],
    lines = [];
  for (let i = 0; i < 160; i++) {
    const t = `s-${i} ${"— 🦊 ünï ".repeat(1 + ((i * 131) % 200))}`;
    texts.push(t);
    lines.push(
      JSON.stringify({
        type: i % 2 ? "assistant" : "user",
        uuid: `s-${i}`,
        message:
          i % 2
            ? { role: "assistant", content: [{ type: "text", text: t }] }
            : { role: "user", content: t },
        sessionId: sid,
      }),
    );
    if (i % 2)
      lines.push(
        JSON.stringify({
          type: "file-history-snapshot",
          messageId: `f-${i}`,
          snapshot: { files: "x".repeat(120000 + ((i * 7919) % 90000)) },
        }),
      );
  }
  return { rec: Buffer.from(lines.join("\n") + "\n"), texts };
}

test("omit: an earlier session pages back the same with snapshots left out, bounded or not, and far fewer bytes cross", async () => {
  const sid = "native-omit",
    { rec, texts } = snapshotRecord(sid);
  for (const mode of ["honour", "ignore"]) {
    const plain = await pageBackAll(rec, sid, mode),
      omitted = await pageBackAll(rec, sid, mode, { omit: true });
    assert.deepEqual(omitted.all, texts, `${mode}: every message once, in order`);
    assert.ok(omitted.pages.length > 3, `${mode}: several pages (${omitted.pages.length})`);
    assert.deepEqual(
      omitted.pages.map(({ before, ids, olderFrom, reads }) => ({
        before,
        ids,
        olderFrom,
        reads: reads.map((r) => [r.since, r.until]),
      })),
      plain.pages.map(({ before, ids, olderFrom, reads }) => ({
        before,
        ids,
        olderFrom,
        reads: reads.map((r) => [r.since, r.until]),
      })),
      `${mode}: the same reads and the same pages; offsets and untilBytes stay in record bytes`,
    );
    const bytes = (x) => x.pages.reduce((n, p) => n + p.reads.reduce((m, r) => m + r.bytes, 0), 0);
    assert.ok(
      bytes(omitted) < bytes(plain) / 5,
      `${mode}: ${bytes(omitted)} bytes crossed, not ${bytes(plain)}`,
    );
  }
});

test("a record read waits past Core's 30 s forward deadline (35 s); other calls keep 15 s", async (t) => {
  // Each call() makes its signal just before its fetch, so the n-th deadline belongs to the n-th call the fixture saw.
  const deadlines = [],
    timeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => (deadlines.push(ms), timeout.call(AbortSignal, ms));
  t.after(() => (AbortSignal.timeout = timeout));
  const f = fixture();
  const n = f.nodes[1],
    seat = n.canonicalSessionName,
    { rec } = denseRecord(n.resumeToken);
  f.records[seat] = rec.toString("utf8");
  const agent = (await f.api.handle(f.req, "roster"))[1].groups[0].agents.find(
    (a) => a.seat === seat,
  );
  let [code, o] = await f.read(agent);
  assert.equal(code, 200);
  [code, o] = await f.read(agent, { before: o.olderFrom, generation: o.generation });
  assert.equal(code, 200);
  assert.equal(deadlines.length, f.calls.length);
  const record = f.calls
    .map((c, i) => [c.url, deadlines[i]])
    .filter(([u]) => /generation-record/.test(u));
  assert.ok(record.length >= 3, "the newest window and a page back read the record");
  assert.ok(
    record.every(([, ms]) => ms === RECORD_READ_TIMEOUT_MS && ms > 30_000),
    JSON.stringify(record),
  );
  const other = f.calls
    .map((c, i) => [c.url, deadlines[i]])
    .filter(([u]) => !/generation-record/.test(u));
  assert.ok(
    other.length > 0 && other.every(([, ms]) => ms === CALL_TIMEOUT_MS),
    JSON.stringify(other),
  );
});
