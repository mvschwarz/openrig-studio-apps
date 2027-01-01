// Observatory: the provider's reads from a recorded OpenRig, its answers over real HTTP (with a stand-in `rig` on PATH), and
// every sentence the page builds from them. The point of each check is that a missing or failed source is said in words and
// never drawn as an empty list or a zero. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  teams,
  team,
  overhead,
  outcomes,
  seatState,
  RIG_NAME,
  work,
} from "../providers/lib/run-signals.mjs";
import {
  stateWords,
  workingLine,
  seatOverheadWords,
  teamHeadline,
  strips,
  bucketWords,
  outcomesLine,
  leadLine,
  seatName,
  teamName,
  KERNEL_NAMES,
  OVERHEAD_WAITS,
  TERMINAL_WORK,
  workMoved,
  hasWork,
  sawWork,
  outcomesAgainIn,
  moveClock,
  OUTCOMES_SHARE_MS,
  focusKey,
  focusTarget,
  inOrder,
  doing,
  upFor,
  unreadable,
  YOUNG_CALLS,
  clock,
} from "../apps/observatory/vendor/observatory/model.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------- a recorded OpenRig

const NODE = (logicalId, runtime, extra = {}) => ({
  rigName: "cafe",
  logicalId,
  canonicalSessionName: `${logicalId.replace(".", "-")}@cafe`,
  runtime,
  lifecycleState: "running",
  sessionStatus: "running",
  // Core's field name, as rig ps --nodes --json --full answers.
  lastActivityAt: "2026-12-24T12:05:00.000Z",
  startupCompletedAt: "2026-12-24T12:04:20.000Z",
  assignedWorkCount: 0,
  pendingWorkCount: 0,
  ...extra,
});
const NODES = [
  NODE("orch.lead", "claude-code", {
    activityState: { display: "working", needsInput: { count: 0, reason: null } },
  }),
  NODE("dev.impl", "claude-code", {
    activityState: {
      display: "needs-input",
      needsInput: { count: 1, reason: "permission_prompt" },
    },
  }),
  NODE("dev.shell", "terminal", { activityState: null }),
];
const tally = (calls, cost) => ({
  calls,
  weight: { cost },
  turns: 1,
  firstCallAt: null,
  lastCallAt: null,
});
const OVERHEAD = {
  rig: { id: "r1", name: "cafe" },
  window: { since: "2026-12-24T12:04:18.000Z", until: null },
  observedAt: "2026-12-24T12:07:00.000Z",
  method: {
    headline: "(C + O) / (P + C + O + H)",
    unit: "one model call",
    weight: "w",
    classes: {},
    carry: "c",
    limits: ["l1"],
  },
  team: {
    tally: tally({ P: 4, C: 11, O: 5, H: 0 }, { P: 30, C: 50, O: 20, H: 0 }),
    shares: { total: 100, P: 0.3, C: 0.5, O: 0.2, H: 0, overhead: 0.7 },
    seatsMeasured: 2,
    seatsRough: 0,
  },
  series: [
    {
      from: "2026-12-24T12:04:18.000Z",
      until: "2026-12-24T12:05:18.000Z",
      calls: 12,
      shares: null,
    },
    { from: "2026-12-24T12:05:18.000Z", until: "2026-12-24T12:06:18.000Z", calls: 8, shares: null },
    { from: "2026-12-24T12:06:18.000Z", until: "2026-12-24T12:07:00.000Z", calls: 0, shares: null },
  ],
  seats: [
    {
      logicalId: "dev.impl",
      status: "measured",
      reason: null,
      rough: false,
      tally: tally({ P: 4, C: 4, O: 2, H: 0 }, {}),
      shares: { total: 60, P: 0.4, C: 0.4, O: 0.2, H: 0, overhead: 0.6 },
      series: [
        { calls: 6, cost: { P: 10, C: 10, O: 5, H: 0 } },
        { calls: 4, cost: { P: 20, C: 10, O: 5, H: 0 } },
        { calls: 0, cost: { P: 0, C: 0, O: 0, H: 0 } },
      ],
    },
    {
      logicalId: "dev.shell",
      status: "unknown",
      reason: "runtime_not_measured",
      rough: false,
      tally: null,
      shares: null,
      series: null,
    },
    {
      logicalId: "orch.lead",
      status: "measured",
      reason: null,
      rough: false,
      tally: tally({ P: 0, C: 7, O: 3, H: 0 }, {}),
      shares: { total: 40, P: 0, C: 0.75, O: 0.25, H: 0, overhead: 1 },
      series: [
        { calls: 6, cost: { P: 0, C: 20, O: 10, H: 0 } },
        { calls: 4, cost: { P: 0, C: 10, O: 0, H: 0 } },
        { calls: 0, cost: { P: 0, C: 0, O: 0, H: 0 } },
      ],
    },
  ],
  coverage: { seats: 3, measured: 2, noCalls: 0, unknown: 1 },
};
const DONE = [
  {
    qitemId: "q1",
    state: "done",
    summary: "Menu page",
    sourceSession: "orch-lead@cafe",
    destinationSession: "dev-impl@cafe",
    closureReason: "no-follow-on",
    tsUpdated: "2026-12-24T12:06:00Z",
  },
  {
    qitemId: "q2",
    // Core closes a handoff in its own state, never done.
    state: "handed-off",
    summary: "Passed on",
    sourceSession: "orch-lead@cafe",
    destinationSession: "dev-impl@cafe",
    closureReason: "handed_off_to",
    handedOffTo: "orch-lead@cafe",
    tsUpdated: "2026-12-24T12:05:00Z",
  },
  {
    qitemId: "q3",
    state: "done",
    summary: "Core's own sweep",
    sourceSession: "daemon@cafe",
    destinationSession: "dev-impl@cafe",
    closureReason: "no-follow-on",
    tsUpdated: "2026-12-24T12:05:30Z",
  },
  {
    qitemId: "q4",
    state: "done",
    summary: "Another team's",
    sourceSession: "a@other",
    destinationSession: "b@other",
    closureReason: "no-follow-on",
    tsUpdated: "2026-12-24T12:05:40Z",
  },
];
const PS = [
  { name: "kernel", status: "running", nodeCount: 4, isArchived: false },
  { name: "cafe", status: "running", nodeCount: 3, isArchived: false },
  { name: "old", status: "stopped", nodeCount: 2, isArchived: false },
];

/** A stand-in for local-daemon.mjs's rigJson: answers by the command, and records what was asked. */
function recorded(overrides = {}) {
  const asked = [];
  const run = async (args) => {
    asked.push(args);
    const key = args.slice(0, 2).join(" ");
    if (overrides[key]) return overrides[key](args);
    if (key === "ps --json") return { ok: true, value: PS };
    if (key === "ps --nodes" && args.includes("-A"))
      return {
        ok: true,
        value: [
          ...NODES,
          {
            ...NODE("advisor.lead", "claude-code"),
            rigName: "kernel",
            startupCompletedAt: "2026-12-24T12:04:10.000Z",
          },
        ],
      };
    if (key === "ps --nodes") return { ok: true, value: NODES };
    if (key === "telemetry overhead") return { ok: true, value: OVERHEAD };
    if (key === "queue list") return { ok: true, value: DONE };
    return { ok: false, reason: "rig-error", detail: `unexpected ${key}` };
  };
  return { run, asked };
}

// ---------------------------------------------------------------- the provider's reads

test("teams: running before stopped, the person's newest team before Core's kernel", async () => {
  const r = await teams(recorded());
  assert.equal(r.ok, true);
  assert.deepEqual(
    r.teams.map((t) => t.name),
    ["cafe", "kernel", "old"],
  );
  assert.equal(r.teams[0].startedAt, "2026-12-24T12:04:20.000Z");
});

test("team: each seat's state in Agents' terms, from Core's own arbitrated activity", async () => {
  const r = await team("cafe", recorded());
  assert.equal(r.ok, true);
  const by = Object.fromEntries(r.seats.map((s) => [s.logicalId, s.state.kind]));
  assert.deepEqual(by, { "orch.lead": "working", "dev.impl": "prompt", "dev.shell": "unknown" });
  // The time the words are about comes from Core's lastActivityAt, so "Working · 2 min" can show.
  assert.equal(
    r.seats.find((s) => s.logicalId === "orch.lead").state.at,
    "2026-12-24T12:05:00.000Z",
  );
  assert.equal(seatState({ intentionallyStopped: true }).kind, "offline");
  // A session Core no longer finds (detached), that exited, or that failed is Offline, even one still held at its start: Studio folds
  // "failed" into "exited" (places/machines.mjs nodeState), and Agents' offline set is exited, stopped and detached.
  for (const sessionStatus of ["detached", "exited", "failed"])
    assert.equal(
      seatState({ sessionStatus, startupStatus: "attention_required", activityState: null }).kind,
      "offline",
    );
  // Agents words every needs-input seat "Waiting at a prompt" (a Codex model-switch or selection prompt included), never "Needs you".
  for (const reason of ["question", "selection_prompt", null])
    assert.equal(
      seatState({
        lifecycleState: "running",
        activityState: { display: "needs-input", needsInput: { reason } },
      }).kind,
      "prompt",
    );
  assert.equal(
    seatState({ lifecycleState: "running", activityState: { display: "idle" } }).cls,
    "idle",
  );
  // Held at its start for a sign-in (a Codex seat with no login sits on its sign-in menu, which Core's screen read calls idle), or
  // stopped by its provider's sign-in error: waiting at a prompt, as Agents says.
  assert.equal(
    seatState({
      lifecycleState: "running",
      startupStatus: "attention_required",
      activityState: { display: "idle" },
    }).kind,
    "prompt",
  );
  // Core can leave attention_required on a seat that later finished starting: that one reads by its activity, never "at a prompt".
  assert.equal(
    seatState({
      lifecycleState: "running",
      startupStatus: "attention_required",
      startupCompletedAt: "2027-01-07T09:00:00Z",
      activityState: { display: "working" },
    }).kind,
    "working",
  );
  assert.equal(
    seatState({
      lifecycleState: "running",
      needsAttention: true,
      agentActivity: { reason: "provider_auth_error" },
      activityState: { display: "idle" },
    }).kind,
    "prompt",
  );
  // Held for a sign-in is marked so (Agents: "Needs a sign-in"); any other prompt isn't.
  assert.equal(
    seatState({
      lifecycleState: "running",
      needsAttention: true,
      agentActivity: { reason: "provider_auth_error" },
    }).signIn,
    true,
  );
  assert.equal(
    seatState({ lifecycleState: "running", activityState: { display: "needs-input" } }).signIn,
    undefined,
  );
  // A startup hold is a sign-in only in Core's own words for one; a resumed conversation's hold is just a prompt, as Agents says.
  const hold = (runtime, latestError) =>
    seatState({
      runtime,
      lifecycleState: "running",
      startupStatus: "attention_required",
      latestError,
      activityState: { display: "idle" },
    });
  assert.equal(
    hold(
      "claude-code",
      "Startup requires attention: Claude cannot continue until the user logs in.",
    ).signIn,
    true,
  );
  assert.equal(
    hold("codex", "Startup requires attention: Codex needs you to sign in (ChatGPT).").signIn,
    true,
  );
  assert.equal(
    hold(
      "claude-code",
      "Harness launch requires attention: The resumed Claude conversation's latest reply is Claude's login refusal",
    ).signIn,
    undefined,
  );
  assert.equal(hold("claude-code", "Harness launch requires attention: x").kind, "prompt");
  // Core's own sentences, word for word (packages/daemon/src/domain/native-resume-probe.ts), so a pattern reworded here fails loudly;
  // each runtime's words are a sign-in only for that runtime.
  const CORE_WORDS = {
    "claude-code": ["Claude is running but cannot continue until the user logs in."],
    codex: [
      "Codex needs you to sign in or configure provider credentials. Open this seat's terminal and complete Codex's sign-in prompt.",
      "Codex could not refresh the stored access token; an operator must sign in again before the session can resume.",
    ],
  };
  for (const [runtime, sentences] of Object.entries(CORE_WORDS))
    for (const sentence of sentences) {
      assert.equal(hold(runtime, sentence).signIn, true, `${runtime}: ${sentence}`);
      const other = runtime === "codex" ? "claude-code" : "codex";
      assert.equal(hold(other, sentence).signIn, undefined, `${other}: ${sentence}`);
    }
  // A plain terminal isn't an agent: an open one reads "Running", never Core's working/idle guess from its screen.
  for (const display of ["working", "idle", "needs-input"])
    assert.equal(
      stateWords(
        seatState({ runtime: "terminal", lifecycleState: "running", activityState: { display } }),
      ),
      "Running",
    );
  assert.equal(seatState({ runtime: "terminal", sessionStatus: "exited" }).kind, "offline");
});

test("a team name is checked before it reaches the rig command line", async () => {
  const rec = recorded();
  for (const bad of ["", "-x", "a b", "a;rm", "x".repeat(70), undefined]) {
    assert.equal((await team(bad, rec)).reason, "bad-request");
    assert.equal((await overhead(bad, {}, rec)).reason, "bad-request");
    assert.equal(RIG_NAME.test(String(bad ?? "")), false);
  }
  assert.equal(rec.asked.length, 0);
  assert.equal((await overhead("cafe", { since: "yesterday" }, rec)).reason, "bad-request");
  assert.equal((await overhead("cafe", { buckets: "200" }, rec)).reason, "bad-request");
});

test("overhead: passes the window and buckets through, and says plainly when OpenRig is too old", async () => {
  const rec = recorded();
  const r = await overhead("cafe", { since: "2026-12-24T12:00:00Z", buckets: "24" }, rec);
  assert.equal(r.ok, true);
  assert.deepEqual(rec.asked[0], [
    "telemetry",
    "overhead",
    "--rig",
    "cafe",
    "--json",
    "--since",
    "2026-12-24T12:00:00Z",
    "--buckets",
    "24",
  ]);
  const old = await overhead(
    "cafe",
    {},
    recorded({
      "telemetry overhead": async () => ({
        ok: false,
        reason: "rig-error",
        detail: "rig telemetry failed with 1",
        unknownCommand: true,
      }),
    }),
  );
  assert.equal(old.reason, "not-supported");
  // Every other failure says what it was, never "update OpenRig": a timeout, and the daemon's own answer.
  const fail = (r) => overhead("cafe", {}, recorded({ "telemetry overhead": async () => r }));
  const slow = await fail({
    ok: false,
    reason: "rig-error",
    detail: "rig telemetry timed out",
    unknownCommand: false,
  });
  assert.equal(slow.reason, "reading");
  assert.match(slow.detail, /Still reading this team's history/);
  const gone = await fail({
    ok: false,
    reason: "rig-error",
    detail: "rig telemetry failed with 1",
    unknownCommand: false,
    answer: { code: "overhead_rig_not_found", error: 'no rig "cafe"' },
  });
  assert.deepEqual([gone.reason, gone.detail], ["rig-error", 'no rig "cafe"']);
});

test("rigJson: a failed run says whether the command was unknown and keeps the JSON the daemon printed", async () => {
  const { rigJson } = await import("../providers/lib/local-daemon.mjs");
  const fake = (err, stdout, stderr) => (cmd, args, opts, cb) => cb(err, stdout, stderr);
  const old = await rigJson(["telemetry", "overhead"], {
    run: fake(
      Object.assign(new Error("x"), { code: 1 }),
      "",
      "error: unknown command 'overhead'\n",
    ),
  });
  assert.equal(old.unknownCommand, true);
  const daemon = await rigJson(["telemetry", "overhead"], {
    run: fake(
      Object.assign(new Error("x"), { code: 2 }),
      '{"code":"overhead_read_unavailable","error":"Coordination overhead could not be read."}',
      "",
    ),
  });
  assert.equal(daemon.unknownCommand, undefined);
  assert.equal(daemon.answer.code, "overhead_read_unavailable");
  const killed = await rigJson(["ps"], {
    run: fake(Object.assign(new Error("x"), { killed: true }), "", ""),
  });
  assert.deepEqual([killed.unknownCommand, killed.detail], [undefined, "rig ps timed out"]);
});

test("outcomes: only terminal closes by the team's agents count; handoffs are steps; Core's own rows and other teams' don't count", async () => {
  const r = await outcomes("cafe", { since: "2026-12-24T12:04:18Z" }, recorded());
  assert.equal(r.ok, true);
  assert.deepEqual(
    r.finished.map((x) => x.id),
    ["q1"],
  );
  assert.equal(r.handoffs, 1);
  assert.equal(r.complete, true);
});

test("finished work is named by the task it started as: a built-then-checked task reads as the person's task, once", async () => {
  // The chain a live two-agent team makes: the person's task -> the builder hands it to review -> the reviewer hands its findings back
  // -> the builder closes them. Only the last row closes done; it's the task that's finished.
  const at = (m) => `2026-12-25T06:3${m}:00.000Z`;
  const rows = [
    {
      qitemId: "task",
      summary: "Pantry: add and list",
      sourceSession: "owner@pantry",
      destinationSession: "build@pantry",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: "review",
      tsUpdated: at(2),
    },
    {
      qitemId: "review",
      summary: "Review Pantry add and list (commit 1a889a1)",
      sourceSession: "build@pantry",
      destinationSession: "review@pantry",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: "build@pantry",
      handedOffTo: "build@pantry",
      tsUpdated: at(3),
    },
    {
      qitemId: "qa",
      summary: "QA of 1a889a1 (add and list): pass, four low findings",
      sourceSession: "review@pantry",
      destinationSession: "build@pantry",
      state: "done",
      closureReason: "no-follow-on",
      handedOffFrom: "review",
      tsUpdated: at(5),
    },
    // A second close in the same chain names the same task once.
    {
      qitemId: "qa2",
      summary: "Follow-up to the QA",
      sourceSession: "review@pantry",
      destinationSession: "build@pantry",
      state: "done",
      closureReason: "no-follow-on",
      handedOffFrom: "review",
      tsUpdated: at(6),
    },
    // Work that was never handed on keeps its own words.
    {
      qitemId: "solo",
      summary: "Write the README",
      sourceSession: "owner@pantry",
      destinationSession: "review@pantry",
      state: "done",
      closureReason: "no-follow-on",
      tsUpdated: at(4),
    },
  ];
  const nodes = [
    { canonicalSessionName: "build@pantry", runtime: "claude-code" },
    { canonicalSessionName: "review@pantry", runtime: "claude-code" },
  ];
  const run = async (args) => ({ ok: true, value: args[0] === "ps" ? nodes : rows });
  const r = await outcomes("pantry", { since: "2026-12-25T06:30:00.000Z" }, { run });
  assert.deepEqual(
    r.finished.map((x) => [x.task ?? x.summary, x.by]),
    [
      ["Pantry: add and list", "build@pantry"],
      ["Write the README", "review@pantry"],
    ],
  );
  // The last step's own words stay with it, for the row's tooltip.
  assert.equal(r.finished[0].summary, "Follow-up to the QA");
  assert.equal(r.handoffs, 2);
});

test("only a handoff's target is the task's next step: a row an escalation or a replacement names keeps its own words", async () => {
  const nodes = [{ canonicalSessionName: "build@pantry", runtime: "claude-code" }];
  const row = (id, summary, extra = {}) => ({
    qitemId: id,
    summary,
    sourceSession: "owner@pantry",
    destinationSession: "build@pantry",
    state: "done",
    closureReason: "no-follow-on",
    tsUpdated: "2026-12-25T06:40:00.000Z",
    ...extra,
  });
  const rows = [
    // Core lets other closes name a target too: these name other work, not this task's next step.
    row("stuck", "Pantry: add and list", { closureReason: "escalation", closureTarget: "ops" }),
    row("ops", "Restart the database", { tsUpdated: "2026-12-25T06:41:00.000Z" }),
    row("old", "Pantry: search", { closureReason: "superseded", closureTarget: "new" }),
    row("new", "Pantry: search and filter", { tsUpdated: "2026-12-25T06:42:00.000Z" }),
    // A handoff's target still is.
    row("start", "Pantry: delete", { closureReason: "handed_off_to", closureTarget: "next" }),
    row("next", "Check the delete", { tsUpdated: "2026-12-25T06:43:00.000Z" }),
  ];
  const r = await outcomes(
    "pantry",
    { since: "2026-12-25T06:30:00.000Z" },
    { run: async (args) => ({ ok: true, value: args[0] === "ps" ? nodes : rows }) },
  );
  assert.deepEqual(
    r.finished.map((x) => x.task ?? x.summary),
    ["Pantry: delete", "Pantry: search and filter", "Restart the database"],
  );
});

test("following a chain back always ends: a loop in the rows and a very long chain are both bounded", async () => {
  const nodes = [{ canonicalSessionName: "build@pantry", runtime: "claude-code" }];
  const row = (id, from, extra = {}) => ({
    qitemId: id,
    summary: `row ${id}`,
    sourceSession: "owner@pantry",
    destinationSession: "build@pantry",
    state: "done",
    closureReason: "no-follow-on",
    handedOffFrom: from,
    tsUpdated: "2026-12-25T06:40:00.000Z",
    ...extra,
  });
  // Two rows naming each other: Core never makes this, but the read must not hang on it.
  const loop = [row("a", "b"), row("b", "a")];
  const r = await outcomes(
    "pantry",
    { since: "2026-12-25T06:30:00.000Z" },
    { run: async (args) => ({ ok: true, value: args[0] === "ps" ? nodes : loop }) },
  );
  assert.equal(r.ok, true);
  assert.ok(r.finished.length >= 1 && r.finished.length <= 2);
  // A straight chain of 80 steps ends 50 steps back, as one line.
  const long = Array.from({ length: 80 }, (_, i) =>
    row(
      `r${i}`,
      i ? `r${i - 1}` : undefined,
      i < 79 ? { closureReason: "handed_off_to", state: "done" } : {},
    ),
  );
  const l = await outcomes(
    "pantry",
    { since: "2026-12-25T06:30:00.000Z" },
    { run: async (args) => ({ ok: true, value: args[0] === "ps" ? nodes : long }) },
  );
  assert.deepEqual(
    l.finished.map((x) => x.task ?? x.summary),
    ["row r29"],
  );
});

test("outcomes reads handed-off rows too: Core never leaves a handoff in done", async () => {
  const rec = recorded();
  await outcomes("cafe", { since: "2026-12-24T12:04:18Z" }, rec);
  const list = rec.asked.find((a) => a[0] === "queue" && a[1] === "list");
  assert.equal(list[list.indexOf("--state") + 1], "done,handed-off");
});

test("a failed read comes back as a reason, never as an empty success", async () => {
  const down = recorded({
    "ps --nodes": async () => ({
      ok: false,
      reason: "no-rig-cli",
      detail: "the rig command isn't installed on this machine",
    }),
  });
  assert.deepEqual(await team("cafe", down), {
    ok: false,
    reason: "no-rig-cli",
    detail: "the rig command isn't installed on this machine",
  });
  assert.equal((await outcomes("cafe", { since: "2026-12-24T12:04:18Z" }, down)).ok, false);
});

// ---------------------------------------------------------------- the provider over HTTP, with a stand-in rig on PATH

const freePort = () =>
  new Promise((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });

test("the provider answers its verbs over HTTP from the rig command and the saved views, and refuses anything else", async (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "obs-rig-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const answers = JSON.stringify({ ps: PS, nodes: NODES, overhead: OVERHEAD, done: DONE });
  fs.writeFileSync(path.join(bin, "answers.json"), answers);
  fs.writeFileSync(
    path.join(bin, "rig"),
    `#!${process.execPath}\nconst a=require(${JSON.stringify(path.join(bin, "answers.json"))});const v=process.argv.slice(2);` +
      `const k=v.slice(0,2).join(" ");process.stdout.write(JSON.stringify(k==="ps --json"?a.ps:k==="ps --nodes"?a.nodes:k==="telemetry overhead"?a.overhead:k==="queue list"?a.done:null));`,
    { mode: 0o755 },
  );
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [
      path.join(ROOT, "providers/studio-observatory/observatory-server.mjs"),
      "--port",
      String(port),
    ],
    {
      stdio: "ignore",
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        OPENRIG_HOME: bin,
      },
    },
  );
  t.after(() => child.kill());
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`${base}/api/observatory/teams`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const teamsAnswer = await (await fetch(`${base}/api/observatory/teams`)).json();
  assert.equal(teamsAnswer.ok, true);
  assert.equal(teamsAnswer.teams.length, 3);
  const t1 = await fetch(`${base}/api/observatory/team?rig=cafe`);
  assert.equal(t1.status, 200);
  assert.equal(t1.headers.get("cache-control"), "no-store");
  assert.equal((await t1.json()).seats.length, 3);
  assert.equal(
    (await (await fetch(`${base}/api/observatory/overhead?rig=cafe&buckets=3`)).json()).team.shares
      .overhead,
    0.7,
  );
  assert.deepEqual(
    (
      await (
        await fetch(`${base}/api/observatory/outcomes?rig=cafe&since=2026-12-24T12:04:18Z`)
      ).json()
    ).finished.map((x) => x.id),
    ["q1"],
  );
  assert.equal((await fetch(`${base}/api/observatory/team?rig=a%3Brm`)).status, 400);
  assert.equal((await fetch(`${base}/api/observatory/nope`)).status, 404);
  assert.equal((await fetch(`${base}/api/observatory/teams`, { method: "POST" })).status, 405);
  // Saved views: the files the agent wrote, listed; the one write is removing a view, and only by POST.
  fs.mkdirSync(path.join(bin, "observatory", "views"), { recursive: true });
  fs.writeFileSync(
    path.join(bin, "observatory", "views", "talk-week.json"),
    JSON.stringify({ title: "Talk, this week" }),
  );
  const listed = await (await fetch(`${base}/api/observatory/views`)).json();
  assert.deepEqual(
    listed.views.map((v) => [v.id, v.view.title]),
    [["talk-week", "Talk, this week"]],
  );
  assert.equal(
    (await fetch(`${base}/api/observatory/views/remove?id=talk-week`)).status,
    405,
    "a GET never removes",
  );
  assert.equal(
    (await fetch(`${base}/api/observatory/views/remove?id=..%2Fx`, { method: "POST" })).status,
    400,
  );
  assert.equal(
    (await fetch(`${base}/api/observatory/views/remove?id=talk-week`, { method: "POST" })).status,
    200,
  );
  assert.deepEqual((await (await fetch(`${base}/api/observatory/views`)).json()).views, []);
});

// ---------------------------------------------------------------- what the page says

test("state words match Studio's Agents pages", () => {
  const now = Date.parse("2026-12-24T12:07:00.000Z");
  assert.equal(
    stateWords({ kind: "working", at: "2026-12-24T12:05:00.000Z" }, now),
    "Working · 2 min",
  );
  assert.equal(
    stateWords({ kind: "prompt", at: "2026-12-24T12:06:00.000Z" }, now),
    "Waiting at a prompt · 1 min",
  );
  assert.equal(stateWords({ kind: "asked", at: null }, now), "Needs you");
  // Agents' idleWords: in the first minute 'Idle', then within the hour, minutes; later that day, the clock; before it, the date.
  assert.equal(stateWords({ kind: "idle", at: "2026-12-24T12:05:00.000Z" }, now), "Idle for 2 min");
  assert.equal(stateWords({ kind: "idle", at: "2026-12-24T12:05:50.000Z" }, now), "Idle for 1 min");
  const later = new Date(2026, 11, 24, 15, 0).getTime();
  const sameDay = new Date(2026, 11, 24, 13, 5).toISOString();
  assert.equal(
    stateWords({ kind: "idle", at: sameDay }, later),
    `Idle since ${new Date(sameDay).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`,
  );
  assert.equal(
    stateWords({ kind: "idle", at: new Date(2026, 11, 23, 9, 0).toISOString() }, later),
    "Idle since 23 Dec",
  );
  assert.equal(stateWords({ kind: "idle", at: null }, now), "Idle");
  // In its first minute an idle seat reads "Idle", so ten seconds after a start it doesn't read "Idle for 1 min".
  assert.equal(stateWords({ kind: "idle", at: "2026-12-24T12:06:50.000Z" }, now), "Idle");
  // The strip's axis uses the same clock as Agents (no leading zero), never a second format.
  const one = new Date(2026, 11, 24, 13, 5).toISOString();
  assert.equal(
    clock(one),
    new Date(one).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }),
  );
  assert.equal(clock("not a time"), "");
  assert.equal(stateWords({ kind: "offline" }, now), "Offline");
  assert.equal(stateWords({ kind: "unknown" }, now), "Running");
});

test("the working line counts agents, not terminals, and says who's waiting", () => {
  const seats = [
    { runtime: "claude-code", state: { kind: "working" } },
    { runtime: "claude-code", state: { kind: "prompt" } },
    { runtime: "terminal", state: { kind: "unknown" } },
  ];
  assert.deepEqual(workingLine(seats), {
    working: 1,
    of: 2,
    waiting: 1,
    words: "1 of 2 working, 1 waiting at a prompt",
    note: "1 waiting at a prompt",
  });
  assert.equal(workingLine([]).words, "No agents in this team");
  assert.equal(
    workingLine([{ runtime: "claude-code", state: { kind: "idle" } }]).note,
    "Nobody is working right now",
  );
  assert.equal(workingLine([{ runtime: "claude-code", state: { kind: "working" } }]).note, "");
});

test("a seat without a reading says why, never 0%", () => {
  assert.deepEqual(seatOverheadWords(OVERHEAD.seats[1]), {
    value: "",
    note: "Not measured: a terminal, not an agent",
  });
  assert.equal(
    seatOverheadWords({ status: "unknown", reason: "no_transcript_recorded" }).note,
    "Not measured yet: no transcript saved for it",
  );
  assert.equal(seatOverheadWords({ status: "no_calls" }).note, "No model calls in this window");
  // Measured from some transcripts only: the share stays, and the note says what's missing from it.
  assert.equal(
    seatOverheadWords({ ...OVERHEAD.seats[0], transcripts: { read: 1, unreadable: 1 } }).note,
    "10 calls · 1 transcript couldn't be read",
  );
  assert.deepEqual(seatOverheadWords(OVERHEAD.seats[0]), { value: "60%", note: "10 calls" });
  assert.equal(
    seatOverheadWords({ ...OVERHEAD.seats[0], rough: true }).note,
    "10 calls · rough (Codex)",
  );
});

test("the headline: the share, what it's out of, and an early-reading caution for a young team", () => {
  const h = teamHeadline(OVERHEAD);
  assert.equal(h.value, "70%");
  assert.equal(h.young, true);
  assert.match(h.note, /^20 model calls from 2 agents\. Early reading/);
  const grown = teamHeadline({
    ...OVERHEAD,
    team: { ...OVERHEAD.team, tally: tally({ P: YOUNG_CALLS, C: 0, O: 0, H: 0 }, {}) },
  });
  assert.equal(grown.young, false);
  assert.deepEqual(teamHeadline({ team: { shares: null } }).value, null);
  assert.equal(teamHeadline({ team: { shares: null } }).words, "Not measurable yet");
});

test("strips: heights relative to the busiest bucket of any seat; an empty bucket stays empty", () => {
  const s = strips(OVERHEAD);
  const impl = s.get("dev.impl"),
    lead = s.get("orch.lead");
  assert.equal(impl[1].height, 1);
  assert.equal(lead[0].height, 30 / 35);
  assert.deepEqual(impl[2].parts, []);
  assert.equal(s.get("dev.shell"), null);
  assert.match(bucketWords(lead[0]), / · 6 calls · mostly coordinating \(67%\)$/);
  assert.match(bucketWords(impl[2]), / · no model calls$/);
});

test("outcomes and unreadable sources in words", () => {
  assert.equal(
    outcomesLine({ ok: true, finished: [{}], handoffs: 1, complete: true }),
    "1 piece of work finished, 1 handoff between agents along the way.",
  );
  assert.equal(
    outcomesLine({ ok: true, finished: [], handoffs: 0, complete: true }),
    "Nothing finished on the queue yet.",
  );
  assert.match(
    outcomesLine({ ok: false, reason: "rig-error", detail: "x" }),
    /couldn't be read: x\.$/,
  );
  assert.match(
    unreadable({ ok: false, reason: "not-supported" }, "coordination overhead"),
    /Update OpenRig/,
  );
  assert.equal(
    unreadable({ ok: false, reason: "reading" }, "coordination overhead"),
    "Still reading this team's history; the numbers show in a moment.",
  );
  assert.match(
    unreadable({ ok: false, reason: "no-rig-cli" }, "who's working"),
    /rig command isn't available/,
  );
  assert.equal(unreadable({ ok: true }, "x"), "");
});

test("the team in a sentence: who works, who waits, what's finished; idle only when the queue was read and is empty", () => {
  const seat = (kind, id = "dev.a", runtime = "claude-code") => ({
    logicalId: id,
    session: `${id.replace(".", "-")}@t`,
    runtime,
    state: { kind },
  });
  const team = (...seats) => ({ ok: true, seats });
  const done = (n) => ({ ok: true, finished: Array(n).fill({}), handoffs: 0, complete: true });
  const none = { ok: true, items: [] };
  assert.equal(
    leadLine(team(seat("working"), seat("asked", "dev.b")), done(2), none).words,
    "1 of 2 agents is working. 1 agent is waiting at a prompt. 2 pieces of work finished.",
  );
  assert.match(
    leadLine(team(seat("prompt"), seat("prompt", "dev.b")), done(0), none).words,
    /^2 agents are waiting at a prompt\./,
  );
  assert.equal(
    leadLine(team(seat("working"), seat("working", "dev.b")), done(0), none).words,
    "Both agents are working.",
  );
  assert.equal(leadLine(team(seat("idle"), seat("idle", "dev.b")), done(0), none).idle, true);
  const unread = leadLine(team(seat("idle")), done(0), { ok: false });
  assert.equal(unread.idle, false, "an unread queue isn't an empty one");
  assert.equal(unread.words, "Nobody is working right now.");
  assert.equal(leadLine(team(seat("offline")), done(3), none).words, "This team is stopped.");
  // Not read yet (the seats, the work or what finished): still reading, never a passing "Nobody is working right now." .
  assert.equal(leadLine(null).words, "Reading your team…");
  assert.equal(
    leadLine(team(seat("idle")), null, none).words,
    "Reading your team…",
    "what finished not read yet",
  );
  assert.equal(
    leadLine(team(seat("idle")), done(0), null).words,
    "Reading your team…",
    "the work not read yet",
  );
  assert.equal(leadLine(team(seat("idle")), done(0), null).idle, false);
  assert.equal(
    leadLine({ ok: false }, done(0), none).words,
    "",
    "a failed team read is said elsewhere",
  );
});

// The seats and the work are read every 3 and 6 s, what finished every 15 s. Right after a team's last rows closed, a frame could still
// read "Both agents are up, with nothing to do yet. Give one a first task" over a team that had just finished.
test("a team whose last row closed under 15 s ago never reads 'nothing to do yet' while what finished is still coming", () => {
  const seat = (id) => ({
    logicalId: id,
    session: `${id.replace(".", "-")}@t`,
    runtime: "claude-code",
    state: { kind: "idle" },
    work: { assigned: 0, pending: 0 },
  });
  const team = { ok: true, seats: [seat("dev.build"), seat("dev.review")] };
  const emptyNow = { ok: true, items: [] };
  // The frame's own reads: fresh seats and work (nothing open), the finished read from before the rows closed (2 handoffs, 0 finished).
  const stale = { ok: true, finished: [], handoffs: 2, complete: true };
  const l = leadLine(team, stale, emptyNow);
  assert.equal(l.idle, false, "work has moved between agents: never offered a first task");
  assert.equal(l.words, "Nobody is working right now.");
  // A row closed with no handoff on the way: the work read sees it go, and the page reads what finished at once.
  const before = {
    ok: true,
    items: [{ seat: "dev-build@t", summary: "Add pantry scale", at: "2026-12-27T22:03:20.890Z" }],
  };
  assert.equal(workMoved(before, emptyNow), true, "a row closed");
  assert.equal(workMoved(emptyNow, before), true, "a row taken up");
  assert.equal(
    workMoved(before, {
      ok: true,
      items: [{ ...before.items[0], summary: "QA PASS: pantry scale" }],
    }),
    true,
    "handed on",
  );
  assert.equal(
    workMoved(before, { ok: true, items: [{ ...before.items[0] }] }),
    false,
    "the same work: no extra read",
  );
  assert.equal(workMoved(null, emptyNow), false, "the first read isn't a change");
  assert.equal(workMoved(before, { ok: false }), false, "a failed read isn't a change");
  const page = fs.readFileSync(
    path.join(ROOT, "apps/observatory/vendor/observatory/observatory.mjs"),
    "utf8",
  );
  assert.match(
    page,
    /if \(workMoved\(before, st\.work\)\) \{\n\s+st\.movedAt = Date\.now\(\);\n\s+st\.againTries = 0;\n\s+clearTimeout\(st\.againTimer\);\n\s+st\.againTimer = 0;\n\s+refresh\(\["outcomes"\]\);/,
    "the page re-reads what finished when the work moves",
  );
  // A team that has never handed anything on, with nothing open, is still offered its first task.
  assert.equal(
    leadLine(team, { ok: true, finished: [], handoffs: 0, complete: true }, emptyNow).idle,
    true,
  );
});

// The same moment for a team that never handed anything on: its reads look like a new team's (idle seats, an empty
// queue, nothing finished and no handoffs in a finished read from before its last row closed), so only the page's memory that it had work
// tells them apart.
test("a team that had work, even one that never handed any on, is never offered its first task again", () => {
  const seat = (id, work = { assigned: 0, pending: 0 }, kind = "idle") => ({
    logicalId: id,
    session: `${id.replace(".", "-")}@t`,
    runtime: "claude-code",
    state: { kind },
    work,
  });
  const team = { ok: true, seats: [seat("dev.solo")] };
  const emptyNow = { ok: true, items: [] };
  const stale = { ok: true, finished: [], handoffs: 0, complete: true };
  assert.equal(
    leadLine(team, stale, emptyNow).idle,
    true,
    "without the memory, it reads as a new team",
  );
  const l = leadLine(team, stale, emptyNow, true);
  assert.equal(l.idle, false, "it had work: never 'nothing to do yet'");
  assert.equal(l.words, "Nobody is working right now.");
  // What counts as having had work: something in hand, or waiting for a seat (a row closed before anyone took it up counts too).
  assert.equal(
    hasWork(team, {
      ok: true,
      items: [{ seat: "dev-solo@t", summary: "Add pantry scale", at: null }],
    }),
    true,
    "in hand",
  );
  assert.equal(
    hasWork({ ok: true, seats: [seat("dev.solo", { assigned: 0, pending: 1 })] }, emptyNow),
    true,
    "waiting",
  );
  assert.equal(
    hasWork({ ok: true, seats: [seat("dev.solo", { assigned: 1, pending: 0 })] }, emptyNow),
    true,
    "assigned",
  );
  assert.equal(hasWork(team, emptyNow), false, "nothing yet");
  assert.equal(
    hasWork(
      { ok: true, seats: [{ ...seat("dev.sh", { pending: 3 }), runtime: "terminal" }] },
      emptyNow,
    ),
    false,
    "a plain terminal's count isn't work",
  );
  assert.equal(hasWork(null, { ok: false }), false, "unread reads say nothing");
  // The page keeps it per team: set from both reads, cleared whenever the page shows another team, and given to the first line.
  const page = fs.readFileSync(
    path.join(ROOT, "apps/observatory/vendor/observatory/observatory.mjs"),
    "utf8",
  );
  assert.equal(
    page.match(/st\.hadWork \|\|= hasWork\(st\.team, st\.work\);/g)?.length,
    2,
    "the seats' read and the work read",
  );
  assert.equal(
    page.match(
      /st\.team = st\.work = st\.overhead = st\.outcomes = null;\n\s+st\.hadWork = false;/g,
    )?.length,
    2,
    "both ways the team changes",
  );
  assert.match(page, /leadLine\(st\.team, st\.outcomes, st\.work, st\.hadWork\)/);
});

// The finished read the work's move asks for can still answer from before the move: one already out when the work moved, or the provider's
// shared answer (a pending read, or a settled one for 2 s). The page reads once more when a read is sure to be fresh.
test("after the work moves, a finished read that may predate it is followed by one that can't", () => {
  assert.equal(
    OUTCOMES_SHARE_MS,
    2000,
    "the provider's share window (observatory-server.mjs once())",
  );
  const moved = 100_000;
  assert.equal(outcomesAgainIn(0, 90_000, 101_000), null, "nothing moved: no follow-up");
  // A read already out when the work moved lands at 101_000: its answer is shared for 2 s from then, so the move's clock restarts there and
  // the follow-up comes just past that (2100), not 1100 ms later from the move (it would get the same old answer).
  assert.equal(
    moveClock(moved, 95_000, 101_000),
    101_000,
    "a read that began before the move restarts the clock when it lands",
  );
  assert.equal(outcomesAgainIn(moveClock(moved, 95_000, 101_000), 95_000, 101_000), 2100);
  assert.equal(
    moveClock(moved, moved + 10, moved + 300),
    moved,
    "a read sent after the move keeps the move's clock",
  );
  assert.equal(moveClock(0, 95_000, 101_000), 0, "nothing moved: nothing to restart");
  assert.equal(
    outcomesAgainIn(moved, moved + 10, moved + 300),
    1800,
    "the read the move asked for, maybe a shared answer: again too",
  );
  assert.equal(
    outcomesAgainIn(moved, moved + 2100, moved + 2500),
    null,
    "a read sent after the window: fresh, done",
  );
  assert.equal(
    outcomesAgainIn(moved, moved + 10, moved + 5000),
    0,
    "already past the window: at once",
  );
  const page = fs.readFileSync(
    path.join(ROOT, "apps/observatory/vendor/observatory/observatory.mjs"),
    "utf8",
  );
  assert.match(
    page,
    /st\.movedAt = Date\.now\(\);\n\s+st\.againTries = 0;\n\s+clearTimeout\(st\.againTimer\);\n\s+st\.againTimer = 0;\n\s+refresh\(\["outcomes"\]\);/,
    "the work's move is remembered and asks for a read",
  );
  assert.match(
    page,
    /const clock = moveClock\(st\.movedAt, startedAt, Date\.now\(\)\);\n\s+if \(clock !== st\.movedAt\) \{\n(.*\n){0,2}\s+st\.movedAt = clock;\n\s+clearTimeout\(st\.againTimer\);/,
    "a read from before the move restarts the move's clock and drops a follow-up timed from the move",
  );
  assert.match(
    page,
    /const again = outcomesAgainIn\(\s*st\.movedAt,\s*startedAt,\s*Date\.now\(\),\s*OUTCOMES_SHARE_MS,\s*r\.ok,\s*st\.againTries,?\s*\);\n\s+if \(!r\.ok && again !== null\) st\.againTries \+= 1;/,
    "every finished read checks itself on landing",
  );
  assert.match(
    page,
    /if \(st\.host !== host \|\| st\.rig !== rig \|\| st\.visit !== visit\) return false;/,
    "an answer for an earlier showing of the team, or another host, is dropped",
  );
  assert.equal(
    page.match(/st\.hadWork = false;\n\s+newVisit\(\);/g)?.length,
    2,
    "both team changes start a new showing",
  );
});

// One name each, everywhere: the spec's display names when Core passes them; the kernel's own here.
test("names: the spec's display name first, the kernel's named rows, else the member name with its pod", () => {
  assert.deepEqual(seatName({ logicalId: "dev.build", displayName: "Builder" }), {
    name: "Builder",
    pod: "",
  });
  assert.deepEqual(
    seatName({ logicalId: "dev.build" }),
    { name: "build", pod: "dev" },
    "no display name yet: as before",
  );
  assert.deepEqual(seatName({ logicalId: "solo" }), { name: "solo", pod: "" });
  const k = (id) => seatName({ logicalId: id }, { kernel: true }).name;
  assert.deepEqual(["advisor.lead", "operator.agent", "queue.worker", "operator.human"].map(k), [
    "Advisor",
    "Operator",
    "Queue worker",
    "You, at the terminal",
  ]);
  assert.deepEqual(
    seatName({ logicalId: "advisor.lead" }),
    { name: "lead", pod: "advisor" },
    "the kernel's names only on the kernel",
  );
  assert.equal(
    seatName({ logicalId: "advisor.lead", displayName: "Advisor (spec)" }, { kernel: true }).name,
    "Advisor (spec)",
    "a spec name wins",
  );
  assert.equal(teamName({ name: "starter", displayName: "Build and check" }), "Build and check");
  assert.equal(teamName({ name: "starter" }), "starter");
  assert.equal(teamName({ name: "kernel", kernel: true }), KERNEL_NAMES.team);
  assert.equal(KERNEL_NAMES.team, "Advisor and Operator");
  const page = fs.readFileSync(
    path.join(ROOT, "apps/observatory/vendor/observatory/observatory.mjs"),
    "utf8",
  );
  assert.match(
    page,
    />\$\{esc\(teamName\(t\)\)\}\$\{t\.running/,
    "the picker shows the team's name",
  );
  assert.match(
    page,
    /const \{ name, pod \} = hidden\(\)\s*\?\s*\{ name: hiddenName\(s\.logicalId\), pod: "" \}\s*:\s*seatName\(s, \{ kernel \}\);/,
    "each row shows the seat's name (a letter while names are hidden)",
  );
  assert.match(
    page,
    /const nm = seatName\(seat, \{[\s\S]*?const who = hidden\(\)\s*\?\s*hiddenName\(s\.logicalId\)\s*:\s*nm\.pod\s*\?\s*`\$\{nm\.name\} · \$\{nm\.pod\}`\s*:\s*nm\.name;/,
    "How it's measured names the seats the same way (a letter while names are hidden)",
  );
  assert.match(
    page,
    /<small>\$\{esc\(byName\(x\.by\)\)\}<\/small>/,
    "Finished names who finished each piece the same way",
  );
  assert.match(
    page,
    /return seat \? seatName\(seat, \{ kernel \}\)\.name : String\(session \?\? ""\)\.split\("@"\)\[0\];/,
  );
});

test("the provider passes the spec's labels on as display names (rig.label, node.label), trimmed and bounded, or null", async () => {
  const rows = [
    { name: "starter", status: "running", nodeCount: 2, label: "  Build and check " },
    { name: "kernel", status: "running", nodeCount: 4 },
  ];
  const nodes = [
    {
      rigName: "starter",
      logicalId: "dev.build",
      canonicalSessionName: "dev-build@starter",
      runtime: "claude-code",
      label: "Builder",
      startupCompletedAt: "2026-12-24T12:00:00.000Z",
    },
    {
      rigName: "starter",
      logicalId: "dev.review",
      canonicalSessionName: "dev-review@starter",
      runtime: "codex",
      label: "",
      startupCompletedAt: "2026-12-24T12:00:01.000Z",
    },
  ];
  const run = async (args) => ({
    ok: true,
    value: args[0] === "ps" && args.includes("--nodes") ? nodes : rows,
  });
  const t = await teams({ run });
  assert.deepEqual(
    t.teams.map((x) => [x.name, x.displayName]),
    [
      ["starter", "Build and check"],
      ["kernel", null],
    ],
  );
  const one = await team("starter", { run });
  assert.deepEqual(
    one.seats.map((x) => [x.logicalId, x.displayName]),
    [
      ["dev.build", "Builder"],
      ["dev.review", null],
    ],
    "an empty name is no name",
  );
  const long = await team("starter", {
    run: async () => ({ ok: true, value: [{ ...nodes[0], label: "x".repeat(200) }] }),
  });
  assert.equal(long.seats[0].displayName.length, 80);
});

// No coordination-overhead percentage before the team has finished something ("100% coordination overhead so far" under a 60/40 split of
// reading in and coordinating reads as nonsense): the split and the calls show from the start, the percentage once there's an outcome to weigh.
test("the overhead percentage waits for the team's first finished piece of work; the split shows from the start", () => {
  const page = fs.readFileSync(
    path.join(ROOT, "apps/observatory/vendor/observatory/observatory.mjs"),
    "utf8",
  );
  // Said where the percentage would be, and in How it's measured (a team worked only through its terminals never opens the gate).
  assert.equal(OVERHEAD_WAITS, "Overhead shows once the team finishes work from its queue.");
  assert.equal(
    TERMINAL_WORK,
    "Work you give an agent by typing into its terminal doesn't count as finished here, so for a team worked only that way the page shows the split, not the overhead line. The table below still shows each share.",
  );
  assert.match(
    page,
    /: `<p class="obs-note">\$\{esc\(OVERHEAD_WAITS\)\}<\/p>/,
    "the waiting line in the percentage's place",
  );
  assert.match(
    page,
    /\$\{m\.limits\.map\(esc\)\.join\(" "\)\} \$\{esc\(TERMINAL_WORK\)\}/,
    "and the terminal sentence in How it's measured",
  );
  assert.match(
    page,
    /const finishedCount = \(\) => \(st\.outcomes\?\.ok \? st\.outcomes\.finished\.length : 0\);/,
  );
  assert.match(
    page,
    /finishedCount\(\) > 0\s+\? `<p class="obs-headline">/,
    "the team's percentage only once something finished",
  );
  assert.match(
    page,
    /coordination overhead\$\{h\.young \? " so far" : ""\}: coordinating and reading in, out of everything the team spent/,
    "and it says what it counts: (coordinating + reading in) / everything, as Core computes it",
  );
  assert.match(
    page,
    /const shares = !young && finishedCount\(\) > 0;/,
    "each agent's percentage waits too",
  );
  assert.match(page, /\$\{shares \? `\$\{esc\(o\.value\)\} overhead` : ""\}/);
});

// Each read's answer applies only to the showing that asked for it (A, then B, then A again: the first A's slow answer is dropped), and the
// check comes before the answer is stored. The page has no stand-in browser, so the order is checked in each read's own source.
test("every read checks it's still the same showing of the same team before it stores its answer", () => {
  const page = fs.readFileSync(
    path.join(ROOT, "apps/observatory/vendor/observatory/observatory.mjs"),
    "utf8",
  );
  const body = (name) => {
    const i = page.indexOf(`async function ${name}()`);
    assert.ok(i >= 0, name);
    return page.slice(i, page.indexOf("\n}\n", i));
  };
  for (const [name, store] of [
    ["readTeam", "st.team = keep("],
    ["readWork", "st.work = keep("],
    ["readOutcomes", "st.outcomes = keep("],
    ["readOverhead", "st.overhead = keep("],
  ]) {
    const b = body(name);
    assert.match(b, /visit = st\.visit/, `${name} notes which showing asked`);
    const guard = b.search(/st\.visit !== visit|st\.visit === visit/);
    assert.ok(guard >= 0, `${name} checks the showing`);
    assert.ok(guard < b.indexOf(store), `${name} checks before it stores`);
  }
});

// A follow-up finished read that fails keeps the work's move and tries again after the share window, never in a loop with no delay.
test("a failed finished read keeps the move and tries again after the share window", () => {
  const moved = 100_000;
  assert.equal(
    outcomesAgainIn(moved, moved + 2100, moved + 2500, OUTCOMES_SHARE_MS, false),
    OUTCOMES_SHARE_MS + 100,
    "failed: again",
  );
  assert.equal(
    outcomesAgainIn(moved, moved + 2100, moved + 2500, OUTCOMES_SHARE_MS, true),
    null,
    "fresh and answered: done",
  );
  assert.equal(
    outcomesAgainIn(0, 0, 5000, OUTCOMES_SHARE_MS, false),
    null,
    "nothing moved: nothing to retry",
  );
  const page = fs.readFileSync(
    path.join(ROOT, "apps/observatory/vendor/observatory/observatory.mjs"),
    "utf8",
  );
  assert.match(
    page,
    /const again = outcomesAgainIn\(\s*st\.movedAt,\s*startedAt,\s*Date\.now\(\),\s*OUTCOMES_SHARE_MS,\s*r\.ok,\s*st\.againTries,?\s*\);\n\s+if \(!r\.ok && again !== null\) st\.againTries \+= 1;/,
  );
  // Once per move: a second failure arms no timer; the page keeps the move, and the next scheduled read that answers clears it.
  assert.equal(
    outcomesAgainIn(moved, moved + 2100, moved + 2500, OUTCOMES_SHARE_MS, false, 1),
    null,
    "a second failure: no timer",
  );
  assert.match(
    page,
    /st\.movedAt = Date\.now\(\);\n\s+st\.againTries = 0;/,
    "a new move gets its one retry back",
  );
});

// CodeRabbit at f7cbd58: two answers of one showing can land out of order, and a follow-up timer can outlive its move.
test("a handoff once seen stays seen for the showing; a new move or a failed read re-arms the follow-up; a second failure keeps the move", () => {
  const page = fs.readFileSync(
    path.join(ROOT, "apps/observatory/vendor/observatory/observatory.mjs"),
    "utf8",
  );
  const i = page.indexOf("async function readOutcomes()");
  const b = page.slice(i, page.indexOf("\n}\n", i));
  // Latched after the showing check, from the answer just stored: an older empty answer can't bring the first-task line back.
  const latch = b.search(/st\.hadWork \|\|= sawWork\(st\.outcomes\);/);
  assert.ok(latch > b.indexOf("st.outcomes = keep("), "latched from the stored answer");
  assert.ok(b.search(/st\.visit !== visit/) < latch, "only for the showing that asked");
  // A failed read re-arms from the failure (an older timer would spend the move's one retry on a cached failure); a retry still waiting
  // to run is armed again, not spent.
  assert.match(
    b,
    /if \(!r\.ok\) \{\n\s+if \(st\.againTimer\) st\.againTries = 0;\n\s+clearTimeout\(st\.againTimer\);\n\s+st\.againTimer = 0;\n\s+\}/,
  );
  // A second failure keeps the move: only a read that answered clears it.
  assert.match(
    b,
    /if \(again === null\) \{\n\s+if \(r\.ok\) st\.movedAt = 0;\n\s+\} else if \(!st\.againTimer\)/,
  );
  // A new move drops the old move's follow-up timer and gets its one retry back.
  assert.match(
    page,
    /st\.movedAt = Date\.now\(\);\n\s+st\.againTries = 0;\n\s+clearTimeout\(st\.againTimer\);\n\s+st\.againTimer = 0;\n\s+refresh\(\["outcomes"\]\);/,
  );
  // What counts as work seen in an answer: a handoff or something finished.
  assert.equal(sawWork({ ok: true, finished: [], handoffs: 1 }), true);
  assert.equal(sawWork({ ok: true, finished: [{}], handoffs: 0 }), true);
  assert.equal(sawWork({ ok: true, finished: [], handoffs: 0 }), false);
  assert.equal(sawWork({ ok: false }), false);
  assert.equal(sawWork(null), false);
});

test("agents in order: the lead, then the rest, terminals last; and what each has in hand", () => {
  const s = (logicalId, runtime = "codex") => ({ logicalId, runtime, session: `${logicalId}@t` });
  assert.deepEqual(
    inOrder([s("dev.shell", "terminal"), s("dev.impl"), s("orch.lead")]).map((x) => x.logicalId),
    ["orch.lead", "dev.impl", "dev.shell"],
  );
  const work = { ok: true, items: [{ seat: "dev.impl@t", summary: "Build the page" }] };
  assert.equal(doing(s("dev.impl"), work), "Build the page");
  assert.equal(doing(s("orch.lead"), work), "");
  assert.equal(doing(s("dev.impl"), { ok: false }), "");
  assert.equal(
    upFor("2026-12-24T12:00:00.000Z", Date.parse("2026-12-24T12:04:00.000Z")),
    "Up for 4 min",
  );
  assert.equal(upFor(null), "");
});

test("work in hand: the newest taken row per seat of this team, and a failed read stays a reason", async () => {
  const rows = [
    { destinationSession: "dev-a@t", summary: "Old", tsUpdated: "2026-12-24T12:00:00.000Z" },
    { destinationSession: "dev-a@t", summary: "New", tsUpdated: "2026-12-24T12:05:00.000Z" },
    {
      destinationSession: "dev-a@other",
      summary: "Elsewhere",
      tsUpdated: "2026-12-24T12:06:00.000Z",
    },
  ];
  const w = await work("t", { run: async () => ({ ok: true, value: rows }) });
  assert.deepEqual(
    w.items.map((x) => [x.seat, x.summary]),
    [["dev-a@t", "New"]],
  );
  const bad = await work("t", {
    run: async () => ({ ok: false, reason: "rig-error", detail: "x" }),
  });
  assert.equal(bad.ok, false);
  assert.equal((await work("--x")).reason, "bad-request");
});

test("both queue reads ask for every rig, so the answer doesn't depend on whose terminal started Studio", async () => {
  const asked = [];
  const run = async (args) => {
    asked.push(args);
    return { ok: true, value: [] };
  };
  await work("t", { run });
  await outcomes("t", { since: "2026-12-24T12:00:00.000Z" }, { run });
  const lists = asked.filter((a) => a[0] === "queue");
  assert.equal(lists.length, 2);
  assert.ok(lists.every((a) => a.includes("--all-rigs")));
});

test("every route the page calls is one its provider declares, so the Studio routes it there and doesn't answer 404", () => {
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, "apps/observatory/app.json"), "utf8"));
  const provider = JSON.parse(
    fs.readFileSync(path.join(ROOT, "providers/studio-observatory/provider.json"), "utf8"),
  );
  assert.deepEqual(Object.keys(app.calls).sort(), [...provider.verbs].sort());
  // And the page itself (the live view, the Time view, and the board and views) calls nothing else of its own.
  const page = ["observatory.mjs", "time.mjs", "views.mjs"]
    .map((f) => fs.readFileSync(path.join(ROOT, "apps/observatory/vendor/observatory", f), "utf8"))
    .join("\n");
  const used = new Set(page.match(/\/api\/observatory\/[a-z]+(?:\/[a-z]+)?/g));
  assert.deepEqual([...used].sort(), [...provider.verbs].sort());
});

test("every rig read has room for a team that's starting (15 s), not the 6 s default that timed out live", async () => {
  const asked = [];
  const run = async (args, opts = {}) => {
    asked.push({ args: args.join(" "), timeout: opts.timeout });
    return { ok: true, value: args[0] === "telemetry" ? { team: {} } : [] };
  };
  await teams({ run });
  await team("t", { run });
  await work("t", { run });
  await overhead("t", {}, { run });
  await outcomes("t", { since: "2026-12-24T12:00:00.000Z" }, { run });
  assert.ok(asked.length >= 7);
  for (const a of asked) assert.ok(a.timeout >= 15000, `${a.args}: ${a.timeout}`);
});

test("work handed to an agent and not taken up is something to do: never 'nothing to do yet', and the line says so", () => {
  const seat = (kind, id, work) => ({
    logicalId: id,
    session: `${id.replace(".", "-")}@t`,
    runtime: "claude-code",
    state: { kind },
    work,
  });
  const team = (...seats) => ({ ok: true, seats });
  const done = { ok: true, finished: [], handoffs: 0, complete: true };
  const none = { ok: true, items: [] };
  const l = leadLine(
    team(
      seat("idle", "dev.a", { assigned: 0, pending: 1 }),
      seat("idle", "dev.b", { assigned: 0, pending: 0 }),
    ),
    done,
    none,
  );
  assert.equal(l.idle, false);
  assert.match(l.words, /1 agent has work waiting\./);
  assert.equal(
    leadLine(team(seat("idle", "dev.a", { assigned: 0, pending: 0 })), done, none).idle,
    true,
  );
});

test("a capped read is never 'nothing to do yet': not the work read, not the finished read", () => {
  const team = {
    ok: true,
    seats: [
      {
        logicalId: "dev.a",
        session: "dev-a@t",
        runtime: "claude-code",
        state: { kind: "idle" },
        work: { assigned: 0, pending: 0 },
      },
    ],
  };
  const done = (complete) => ({ ok: true, finished: [], handoffs: 0, complete });
  assert.equal(leadLine(team, done(true), { ok: true, items: [], capped: true }).idle, false);
  assert.equal(leadLine(team, done(false), { ok: true, items: [] }).idle, false);
  assert.equal(leadLine(team, done(true), { ok: true, items: [] }).idle, true);
});

test("work: a read at the 500-row cap says it's capped", async () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({
    destinationSession: `x-${i}@other`,
    summary: "s",
    tsUpdated: "2026-12-24T12:00:00Z",
  }));
  assert.equal((await work("t", { run: async () => ({ ok: true, value: rows }) })).capped, true);
  assert.equal(
    (await work("t", { run: async () => ({ ok: true, value: rows.slice(0, 3) }) })).capped,
    false,
  );
});

test("teams: a failed node read is a failed read, so the page keeps its known order and doesn't jump to another team", async () => {
  const run = async (args) =>
    args.includes("--nodes")
      ? { ok: false, reason: "rig-error", detail: "timed out" }
      : { ok: true, value: [{ name: "cafe", status: "running", nodeCount: 2 }] };
  const r = await teams({ run });
  assert.equal(r.ok, false);
});

test("Finished with no start time says it's waiting for one, not 'Reading…'", () => {
  assert.equal(
    outcomesLine({ ok: false, reason: "no-start" }),
    "Waiting to learn when this team started; what it finished shows from then.",
  );
});

test("keyboard focus is found again by the control's own key, never by its position in the row", () => {
  // A bucket keeps its index whatever comes before it in the row (an agent waiting at a prompt gains a link first).
  const bucket = focusKey({ i: "5", seat: "dev.impl" });
  assert.deepEqual(bucket, { seat: "dev.impl", i: 5 });
  assert.deepEqual(focusTarget(bucket), { row: "dev.impl", within: '[data-i="5"]' });
  const link = focusKey({ focus: "agent", seat: "dev.impl" });
  assert.deepEqual(focusTarget(link), { row: "dev.impl", within: '[data-focus="agent"]' });
  assert.deepEqual(focusTarget(focusKey({ id: "close-method", seat: "x" })), {
    id: "close-method",
  });
  // No key, no guess: focus isn't moved back at all.
  assert.equal(focusKey({ seat: "dev.impl" }), null);
  assert.equal(focusKey({ i: "5" }), null, "a bucket outside a seat row has no key");
  assert.equal(focusKey({ i: "x]", seat: "a" }), null);
  assert.equal(focusKey({ focus: 'a"]', seat: "a" }), null);
});

test("the page marks the agent link with its own key and restores focus by key, not by position", () => {
  const page = fs.readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "../apps/observatory/vendor/observatory/observatory.mjs",
    ),
    "utf8",
  );
  assert.match(page, /target="_top" data-focus="agent"/);
  assert.match(page, /data-i="\$\{i\}"/);
  assert.doesNotMatch(page, /querySelectorAll\(FOCUSABLE\)\[/, "no positional lookup");
});

// The page's own read functions, run with controlled answers: each is taken from the page as written and given a stand-in state, fetch and
// timers, so these check what the code does, not how it reads.
async function pageReads() {
  const model = await import("../apps/observatory/vendor/observatory/model.mjs");
  const page = fs.readFileSync(
    path.join(ROOT, "apps/observatory/vendor/observatory/observatory.mjs"),
    "utf8",
  );
  const fn = (name) =>
    page.match(new RegExp(`async function ${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`))[0];
  const src = ["readTeam", "readWork", "readOverhead", "readOutcomes"].map(fn).join("\n");
  return (env) =>
    new Function(
      "st",
      "get",
      "refresh",
      "setTimeout",
      "clearTimeout",
      "since",
      "q",
      "keep",
      "BUCKETS",
      "workMoved",
      "hasWork",
      "sawWork",
      "outcomesAgainIn",
      "OUTCOMES_SHARE_MS",
      "moveClock",
      "hostQuery",
      `${src}\nreturn { readTeam, readWork, readOverhead, readOutcomes };`,
    )(
      env.st,
      env.get,
      env.refresh,
      env.setTimeout,
      env.clearTimeout,
      () => "2026-12-28T00:00:00Z",
      () => "",
      (p, r) => (r.ok || !p?.ok ? r : p),
      12,
      model.workMoved,
      model.hasWork,
      model.sawWork,
      model.outcomesAgainIn,
      model.OUTCOMES_SHARE_MS,
      model.moveClock,
      (host) => (host && host !== "local" ? { host } : {}),
    );
}
function readEnv() {
  const timers = new Map();
  let next = 1;
  const pending = [];
  const env = {
    st: {
      host: "local",
      rig: "r",
      visit: 1,
      team: null,
      work: null,
      overhead: null,
      outcomes: null,
      movedAt: 0,
      againTries: 0,
      againTimer: 0,
      hadWork: false,
    },
    get: () => new Promise((resolve) => pending.push(resolve)),
    refresh: () => {},
    setTimeout: (f) => {
      const id = next++;
      timers.set(id, f);
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
  };
  return { env, timers, pending };
}

test("a read whose answer was for an earlier showing never counts as Live", async () => {
  const make = await pageReads();
  for (const name of ["readTeam", "readWork", "readOverhead", "readOutcomes"]) {
    const { env, pending } = readEnv();
    const reads = make(env);
    const out = reads[name]();
    await Promise.resolve();
    env.st.visit = 2; // the person switched teams while the read was out
    pending[0]({ ok: true, team: { seats: [] }, items: [], handoffs: 0 });
    assert.equal(await out, false, `${name}: a discarded answer returns false`);
  }
});

test("two failed reads after one move keep the one retry; a failed retry ends the move's tries", async () => {
  const make = await pageReads();
  const { env, timers, pending } = readEnv();
  const reads = make(env);
  env.st.movedAt = Date.now() - 10; // the work moved just now; both reads below start after it
  const a = reads.readOutcomes(),
    b = reads.readOutcomes();
  await Promise.resolve();
  pending[0]({ ok: false, reason: "unreachable" });
  await a;
  assert.equal(timers.size, 1, "the first failure arms the retry");
  pending[1]({ ok: false, reason: "unreachable" });
  await b;
  assert.equal(timers.size, 1, "the second original failure re-arms it, never cancels it");
  // The retry runs (its timer clears itself first, as the page's does) and fails: no more tries.
  const [[id, fire]] = [...timers];
  timers.delete(id);
  env.st.againTimer = 0;
  assert.equal(typeof fire, "function");
  const c = reads.readOutcomes();
  await Promise.resolve();
  pending[2]({ ok: false, reason: "unreachable" });
  await c;
  assert.equal(timers.size, 0, "a retry that failed arms nothing");
  assert.ok(env.st.movedAt > 0, "the move is kept for the next scheduled read");
});

// The drive answer says only "recorded", so the agent learns why the page refused an op from the focus.
test("the page reports its last refusal (an op, a view it couldn't show or remove) in the focus, as soon as it refuses", () => {
  const page = fs.readFileSync(
    path.join(ROOT, "apps/observatory/vendor/observatory/observatory.mjs"),
    "utf8",
  );
  assert.match(page, /\{ refused: st\.narration \}/);
  for (const w of ["Not applied", "Not shown", "Not removed"])
    assert.match(
      page,
      new RegExp(
        `st\\.narration = \`${w}: [^\\n]*\\n\\s*drawNarration\\(\\);\\n\\s*reportFocus\\(\\);`,
      ),
      w,
    );
});
