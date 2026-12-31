import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createBoxChat, createSendLog, markOwnSends } from "../lib/box-chat.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
      body = options.sendAnswer ?? { ok: true, outcome: "dispatched" };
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
test("Claude Code's compaction summary is its own context, never the person's words: native kind context", async () => {
  const S = "original-conversation-build";
  const rows = queuedRows(S);
  // The real shape (Claude Code 2.1.358): a user row Claude Code writes when a session continues after running out of context.
  rows.push({
    sessionId: S,
    isSidechain: false,
    type: "user",
    uuid: "c-summary",
    parentUuid: "q-dur",
    promptId: "p-summary",
    isVisibleInTranscriptOnly: true,
    isCompactSummary: true,
    userType: "external",
    timestamp: "2026-11-29T18:30:00.000Z",
    message: {
      role: "user",
      content:
        "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n1. Primary Request and Intent: ...",
    },
  });
  const { out } = await readClaude(rows);
  const summary = out.messages.find((m) =>
    /being continued from a previous conversation/.test(m.text ?? ""),
  );
  assert.ok(!summary || summary.native?.kind === "context", JSON.stringify(summary?.native));
  const users = out.messages
    .filter((m) => m.from === "user" && m.native?.kind !== "context")
    .map((m) => m.text);
  assert.ok(!users.some((t) => /being continued/.test(t)), "never a person's turn");
  assert.ok(users.includes("Run a long command, then say ONE."), "the person's own words stay");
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


test("replayed held sends keep the real sender and pending identity; non-replayed holds do not", async () => {
  for (const code of ["draft_input_busy", "draft_input_changed", "draft_input_unknown", "draft_held_behind_earlier", "typing_guard_enabled"]) {
    const log = createSendLog();
    const f = fixture(null, { sendAnswer: { ok: true, outcome: "retained", reason: code, outboxIds: ["guard-send-delayed0000"] }, boxChat: { sendLog: log } });
    const roster = (await f.api.handle(f.req, "roster"))[1], a = roster.groups[0].agents[0];
    await f.api.handle(f.post, a.key, { text: "Later", request_id: "fixture-delayed-0001", conversation: a.conversation });
    const entries = log.list(a.seat);
    assert.equal(entries.length, code === "typing_guard_enabled" ? 0 : 1, code);
    if (entries.length) {
      assert.equal(entries[0].heldId, "guard-send-delayed0000");
      assert.equal(entries[0].by, "reviewer@example.invalid", "an unlinked signed-in person is not the shared caller");
    }
  }
});

test("held sender information stays pending without a delivery-to-native-turn link", () => {
  const at = (minutes) => new Date(Date.parse("2026-12-31T12:00:00Z") + minutes * 60000).toISOString();
  const log = createSendLog(null, { now: () => Date.parse(at(70)) });
  log.record("s@r", { by: "ann@team", conv: "c1", text: "Yes", at: at(0), heldId: "guard-send-delayed0000" });
  let entries = log.list("s@r");
  const messages = () => [
    { id: "before", native: { messageId: "before" }, from: "user", text: "Yes", at: at(-1) },
    { id: "while-held", native: { messageId: "while-held" }, from: "user", text: "Yes", at: at(10) },
    { id: "delivered", native: { messageId: "delivered" }, from: "user", text: "Yes", at: at(61) },
    { id: "later", native: { messageId: "later" }, from: "user", text: "Yes", at: at(62) },
  ];
  assert.ok(markOwnSends(messages(), entries, "c1").every(m => !m.by), "pending input owns no native turn");
  entries[0].deliveredAt = at(60);
  let marked = markOwnSends(messages(), entries, "c1");
  assert.deepEqual(marked.map(m => m.by), [undefined, undefined, undefined, undefined], "a delivery timestamp does not establish which native turn belongs to this sender");
  assert.equal(entries[0].messageId, undefined);
  assert.equal(markOwnSends(messages().slice(-1), entries, "c1")[0].by, undefined, "a window that loses the bound turn cannot reassign a later identical turn");
  assert.ok(markOwnSends(messages(), entries, "c2").every(m => !m.by), "not another conversation");
  entries[0].cancelled = true;
  assert.ok(markOwnSends(messages(), entries, "c1").every(m => !m.by), "Cancel invalidates attribution");
});


test("conversation reads retain held delivery metadata without guessing native attribution", async () => {
  for (const state of ["retained", "retired", "delivered", "unreadable", "another-node", "no-native-id"]) {
    const log = createSendLog(), now = Date.now(), heldId = "guard-send-delayed0000";
    const f = fixture(null, { boxChat: { sendLog: log }, extraApi: (p, u, nodes) => {
      if (!p.startsWith("/api/seat/held-messages/")) return undefined;
      if (state === "unreadable") return new Response("{}", { status: 503 });
      const n = nodes[1];
      return { entry: { outboxId: heldId, destinationSession: n.canonicalSessionName, guardBinding: { nodeId: state === "another-node" ? "someone-else" : n.nodeId }, body: "Later", deliveryState: state === "no-native-id" ? "delivered" : state, deliveredAt: new Date(now - 2000).toISOString() } };
    } });
    const n = f.nodes[1], roster = (await f.api.handle(f.req, "roster"))[1], a = roster.groups[0].agents.find(a => a.seat === n.canonicalSessionName);
    log.record(a.seat, { by: "ann@team", conv: a.conversation, text: "Later", at: new Date(now - 61 * 60000).toISOString(), heldId });
    const row = (uuid, at) => ({ type: "user", uuid, ...(state === "no-native-id" ? {} : { sessionId: n.resumeToken }), timestamp: new Date(at).toISOString(), message: { role: "user", content: "Later" } });
    f.records[a.seat] = JSON.stringify(row("delayed-turn", now - 1000)) + "\n";
    const [status, out] = await f.read(a);
    assert.equal(status, 200);
    const turn = out.messages.find(m => m.text === "Later"); assert.ok(turn, state);
    assert.equal(turn.by, undefined, state);
    if (state === "delivered") {
      assert.equal(log.list(a.seat)[0].messageId, undefined);
      assert.equal(log.list(a.seat)[0].by, "ann@team");
      assert.equal(log.list(a.seat)[0].deliveredAt, new Date(now - 2000).toISOString());
      f.records[a.seat] += JSON.stringify(row("later-identical", now)) + "\n";
      const next = (await f.read(a))[1].messages;
      assert.equal(next.length, 2); assert.notEqual(next.at(-1).id, turn.id);
      assert.equal(next.at(-1).by, undefined, "a later identical input cannot inherit the old sender");
    }
    if (state === "retired") assert.equal(log.list(a.seat)[0].cancelled, true);
  }
});

test("pending and settled held metadata survives a send-log reload without storing the message text", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "held-sends-"));
  try {
    const log = createSendLog(dir), at = new Date().toISOString();
    log.record("s@r", { by: "ann@team", conv: "c", text: "Private message", at, heldId: "guard-send-delayed0000" });
    const entries = createSendLog(dir).list("s@r"); assert.equal(entries[0].heldId, "guard-send-delayed0000");
    entries[0].deliveredAt = at; entries[0].messageId = "native-turn"; log.record("s@r", { by: "bo@team", conv: "c", text: "New message during receipt read", at });
    log.settle("s@r", entries);
    const again = createSendLog(dir).list("s@r"); assert.equal(again.length, 2, "settling an older snapshot preserves concurrent new sends"); assert.equal(again[0].messageId, undefined, "an unverified native ID is not persisted as a binding");
    assert.equal(again[0].deliveredAt, at);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), "utf8"), /Private message/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test("a pre-confirmation held turn cannot give its sender to a later identical turn, including after reload and partial history", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "held-correlation-"));
  try {
    const at = (m) => new Date(Date.parse("2026-12-31T12:00:00Z") + m * 60000).toISOString();
    const log = createSendLog(dir, { now: () => Date.parse(at(65)) });
    log.record("s@r", { by: "ann@team", conv: "c1", text: "Yes", at: at(0), heldId: "guard-send-correlation0000" });
    const entries = log.list("s@r"); entries[0].deliveredAt = at(60); log.settle("s@r", entries);
    const own = { id: "own-turn", native: { messageId: "own-native" }, from: "user", text: "Yes", at: at(59) };
    const other = { id: "other-turn", native: { messageId: "other-native" }, from: "user", text: "Yes", at: at(61) };
    const reloaded = createSendLog(dir, { now: () => Date.parse(at(65)) });
    assert.deepEqual(markOwnSends([structuredClone(own), structuredClone(other)], reloaded.list("s@r"), "c1").map(m => m.by), [undefined, undefined], "delivery time does not establish the native turn");
    assert.equal(markOwnSends([structuredClone(other)], reloaded.list("s@r"), "c1")[0].by, undefined, "partial history cannot claim the later person's turn");
    const file = path.join(dir, fs.readdirSync(dir)[0]);
    const legacy = JSON.parse(fs.readFileSync(file, "utf8")); legacy[0].messageId = "other-native"; fs.writeFileSync(file, JSON.stringify(legacy));
    assert.equal(markOwnSends([structuredClone(other)], reloaded.list("s@r"), "c1")[0].by, undefined, "a legacy text/time binding is not proof after reload either");
    assert.equal(reloaded.list("s@r")[0].by, "ann@team", "keep the actor for future positive correlation");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
