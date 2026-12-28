// Rig Architect's provider: the team rules, the spec it writes, the parts from the library, a seat's state while it starts, and the
// routes, against a fake `rig` command shaped like OpenRig 0.8.4's JSON. Copyright 2026 mvschwarz. Licensed under the Apache License,
// Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  teamProblems,
  teamToSpec,
  partsFrom,
  rigAsTeam,
  seatState,
  seatWhy,
  designKey,
  memberDir,
  oneLine,
} from "../team.mjs";
import {
  createRigArchitect,
  createServer,
  endedOf,
  teamsRoot,
  startDetached,
  workFolder,
  emptyFolder,
} from "../architect.mjs";

const LIB = "/opt/openrig/daemon/specs";
const agentRows = [
  {
    name: "orchestrator",
    kind: "agent",
    summary: "Orchestrator lead — coordinates agents, monitors progress, bridges communication",
    resolvedSourcePath: `${LIB}/agents/orchestration/orchestrator/agent.yaml`,
  },
  {
    name: "independent-reviewer",
    kind: "agent",
    summary: "Independent code reviewer — analyzes code and writes findings",
    resolvedSourcePath: `${LIB}/agents/review/independent-reviewer/agent.yaml`,
  },
  {
    name: "synthesizer",
    kind: "agent",
    summary: "Research synthesizer — consolidates findings into actionable summaries",
    resolvedSourcePath: `${LIB}/agents/research/synthesizer/agent.yaml`,
  },
  {
    name: "shared",
    kind: "agent",
    summary: "Shared builtin OpenRig resources",
    resolvedSourcePath: `${LIB}/agents/shared/agent.yaml`,
  },
];
const codeReview = {
  name: "code-review",
  summary: "Dual independent reviewers with an orchestrator. More words.",
  file: `${LIB}/rigs/focused/code-review/rig.yaml`,
  pods: [
    {
      id: "orch",
      label: "Orchestration",
      members: [
        {
          id: "lead",
          agentRef: "local:../../../agents/orchestration/orchestrator",
          runtime: "claude-code",
        },
      ],
    },
    {
      id: "review",
      label: "Review Team",
      members: [
        {
          id: "r1",
          agentRef: "local:../../../agents/review/independent-reviewer",
          runtime: "claude-code",
        },
        {
          id: "r2",
          agentRef: "local:../../../agents/review/independent-reviewer",
          runtime: "codex",
        },
      ],
    },
  ],
  edges: [{ from: "orch.lead", to: "review.r1", kind: "delegates_to" }],
};
const team = () => ({
  name: "pr-review-notes",
  summary: "Reviews pull requests.",
  pods: [
    {
      id: "orch",
      label: "Lead",
      members: [{ id: "lead", agent: "orchestrator", runtime: "claude-code", from: "code-review" }],
    },
    {
      id: "review",
      label: "Review",
      members: [
        { id: "r1", agent: "independent-reviewer", runtime: "codex", from: "code-review" },
        { id: "notes", agent: "synthesizer", runtime: "claude-code" },
      ],
    },
  ],
  edges: [{ from: "orch.lead", to: "review.r1", kind: "delegates_to" }],
});
const known = new Set(["orchestrator", "independent-reviewer", "synthesizer"]);

test("teamProblems: a good team has none; each broken rule is one plain line", () => {
  assert.deepEqual(teamProblems(team(), known), []);
  const t = team();
  t.name = "Bad Name";
  t.pods[1].members.push({ id: "r1", agent: "nobody", runtime: "gemini" });
  t.edges.push({ from: "x.y", to: "orch.lead", kind: "likes" });
  const p = teamProblems(t, known).join("\n");
  for (const want of [
    "team's name",
    'Two seats are called "review.r1"',
    'doesn\'t have ("nobody")',
    "runs on claude-code or codex",
    "isn't in the team",
    "kind is one of",
  ])
    assert.ok(p.includes(want), `${want} in:\n${p}`);
  assert.deepEqual(teamProblems(null, known), ["There is no team yet."]);
  assert.ok(teamProblems({ name: "x", pods: [] }, known).includes("The team has no pods."));
});

test("teamToSpec: RigSpec 0.2 with each agent's folder as path:, cwd and profile, and text that can't change the file's shape", () => {
  const dirs = new Map(
    agentRows.map((a) => [a.name, a.resolvedSourcePath.replace(/\/agent\.yaml$/, "")]),
  );
  const t = team();
  t.summary = 'line one\nname: "evil"';
  const y = teamToSpec(t, dirs);
  assert.match(
    y,
    /^version: "0\.2"\nname: "pr-review-notes"\nsummary: "line one\\nname: \\"evil\\""\n/,
  );
  assert.ok(y.includes(`agent_ref: "path:${LIB}/agents/review/independent-reviewer"`));
  assert.ok(
    y.includes('runtime: "codex"') && y.includes('cwd: "."') && y.includes('profile: "default"'),
  );
  assert.match(
    y,
    /edges:\n {2}- from: "orch\.lead"\n {4}to: "review\.r1"\n {4}kind: "delegates_to"\n$/,
  );
  assert.match(teamToSpec({ ...t, edges: [] }, dirs), /edges: \[\]\n$/);
});

test("labels: a team's and a seat's readable names come from the rig spec, go back into the spec a team starts from (the team's only where Core takes it), and are checked", () => {
  const dirs = new Map(
    agentRows.map((a) => [a.name, a.resolvedSourcePath.replace(/\/agent\.yaml$/, "")]),
  );
  const t = team();
  t.label = "Build and check";
  t.pods[0].members[0].label = "Builder";
  const y = teamToSpec(t, dirs);
  // The team's label goes in only where Core takes a top-level label (its library reports one); a seat's label always does.
  assert.match(
    teamToSpec(t, dirs, ".", { rigLabel: true }),
    /^version: "0\.2"\nname: "pr-review-notes"\nlabel: "Build and check"\n/,
  );
  assert.match(y, /^version: "0\.2"\nname: "pr-review-notes"\n(?!label:)/);
  assert.ok(!/^label:/m.test(y), "no team label in the written spec");
  assert.match(
    y,
    new RegExp(`- id: "${t.pods[0].members[0].id}"\\n {8}label: "Builder"\\n {8}agent_ref:`),
  );
  assert.ok(!teamToSpec(team(), dirs).includes('label: "Build'), "no label, none written");
  const agents = new Set(agentRows.map((a) => a.name));
  assert.deepEqual(teamProblems(t, agents), []);
  assert.ok(
    teamProblems({ ...t, label: "x".repeat(61) }, agents).some((m) => /team's label/.test(m)),
  );
  const bad = team();
  bad.pods[0].members[0].label = 7;
  assert.ok(teamProblems(bad, agents).some((m) => /label must be text/.test(m)));
  // From the library: the spec's own labels, and a card's "from" reads the team's label.
  const drawn = rigAsTeam(
    {
      name: "starter",
      label: " Build and check ",
      summary: "S.",
      file: `${LIB}/rigs/launch/starter/rig.yaml`,
      pods: [
        {
          id: "dev",
          label: "Project",
          members: [
            { id: "build", label: "Builder", agentRef: "local:x", runtime: "claude-code" },
            { id: "review", agentRef: "local:y", runtime: "codex" },
          ],
        },
      ],
    },
    [],
  );
  assert.equal(drawn.label, "Build and check");
  assert.deepEqual(
    drawn.pods[0].members.map((m) => [m.label, m.from]),
    [
      ["Builder", "Build and check"],
      [undefined, "Build and check"],
    ],
  );
  assert.equal(
    rigAsTeam({ name: "starter", pods: [] }, []).label,
    undefined,
    "a spec without a label draws none",
  );
  // A long label is cut at a character boundary: an emoji at the limit is dropped whole, never left as a lone surrogate.
  const long = "a".repeat(59) + "\u{1F600}";
  const cut = rigAsTeam(
    {
      name: "starter",
      label: long,
      pods: [
        {
          id: "dev",
          members: [{ id: "build", label: long, agentRef: "local:x", runtime: "claude-code" }],
        },
      ],
    },
    [],
  );
  for (const label of [cut.label, cut.pods[0].members[0].label]) {
    assert.equal(label.isWellFormed(), true);
    assert.equal(label, "a".repeat(59));
  }
});

test("memberDir resolves a rig member's agent the way Core does; oneLine takes a spec's first sentence without its lead", () => {
  assert.equal(
    memberDir(
      "local:../../../agents/review/independent-reviewer",
      `${LIB}/rigs/focused/code-review/rig.yaml`,
    ),
    `${LIB}/agents/review/independent-reviewer`,
  );
  assert.equal(memberDir("path:/x/y/", "/ignored"), "/x/y");
  assert.equal(memberDir("other:z", "/a/b.yaml"), "");
  assert.equal(
    oneLine("Orchestrator lead — coordinates agents, monitors progress"),
    "Coordinates agents, monitors progress",
  );
  assert.equal(oneLine("Owns the what. And more."), "Owns the what.");
});

test("partsFrom: every agent but the shared pack, with its job, folder and the rigs using it, most used first; rigAsTeam draws a rig", () => {
  const parts = partsFrom(agentRows, [codeReview]);
  assert.deepEqual(
    parts.map((p) => p.agent),
    ["independent-reviewer", "orchestrator", "synthesizer"],
  );
  assert.equal(parts[0].job, "Analyzes code and writes findings");
  assert.deepEqual(
    parts[0].usedIn.map((u) => u.seat),
    ["review.r1", "review.r2"],
  );
  assert.equal(parts[2].usedIn.length, 0);
  const t = rigAsTeam(codeReview, parts);
  assert.equal(t.name, "code-review");
  assert.equal(t.summary, "Dual independent reviewers with an orchestrator.");
  assert.deepEqual(
    t.pods[1].members.map((m) => [m.id, m.agent, m.runtime, m.from]),
    [
      ["r1", "independent-reviewer", "claude-code", "code-review"],
      ["r2", "independent-reviewer", "codex", "code-review"],
    ],
  );
  assert.deepEqual(teamProblems(t, known), [], "a public rig drawn as a team can start as it is");
});

test("seatState: waiting, starting, ready, needs you and failed from rig ps's row, and why a seat needs the person", () => {
  assert.equal(seatState(undefined), "waiting");
  assert.equal(seatState({ sessionStatus: "running", startupStatus: "pending" }), "starting");
  assert.equal(seatState({ sessionStatus: "running", startupStatus: "ready" }), "ready");
  assert.equal(seatState({ sessionStatus: "running", startupStatus: "failed" }), "failed");
  assert.equal(seatState({ sessionStatus: "exited", startupStatus: "pending" }), "failed");
  // OpenRig 0.8.4's row for a seat whose provider isn't signed in: up, waiting on the person, and why.
  const needs = {
    sessionStatus: "running",
    startupStatus: "attention_required",
    needsAttention: true,
    latestError:
      "Startup requires attention: Codex needs you to sign in or configure provider credentials. Open this seat's terminal and complete Codex's sign-in prompt.; After resolving it in review-r2@release-notes-team, run: rig seat continue 'review-r2@release-notes-team'",
  };
  assert.equal(seatState(needs), "attention");
  assert.equal(
    seatWhy(needs, "codex"),
    "It isn't signed in to Codex on this machine.",
    "a sign-in, in one plain sentence",
  );
  // OpenRig 0.8.4's words for a restored seat whose resumed conversation was refused a login.
  assert.equal(
    seatWhy(
      {
        latestError:
          "Harness launch requires attention: The resumed Claude conversation's latest reply is Claude's login refusal (\"Not logged in · Please run /login\"). If this seat isn't signed in, open its terminal and run /login.",
      },
      "claude-code",
    ),
    "It isn't signed in to Claude on this machine.",
  );
  assert.equal(
    seatWhy({
      latestError:
        "Startup requires attention: The workspace folder is missing. Create it and continue.",
    }),
    "The workspace folder is missing.",
    "otherwise OpenRig's first sentence, without its lead-in",
  );
  assert.equal(
    seatWhy({
      latestError:
        "Claude is running but cannot continue until the user logs in.; The seat hasn't read its startup context.",
    }),
    "It isn't signed in to Claude on this machine.",
  );
  // Core's readiness timeout: the agent stopped at a question in its terminal (Claude Code asking about a project's MCP server).
  assert.equal(
    seatWhy({
      latestError:
        "Readiness timeout after 30s — harness did not become interactive: Claude did not report an explicit failure, but it is not yet the active pane process.",
    }),
    "It's stopped at a question in its terminal: open it in Agents to answer it.",
  );
  // Core's other harness reasons keep their own first sentence (only the readiness timeout is said as a question).
  assert.equal(
    seatWhy({
      latestError:
        "Harness launch requires attention: Codex is asking to update. Press enter to continue.",
    }),
    "Codex is asking to update.",
  );
  // A seat whose startup finished but whose provider then refused it: OpenRig 0.8.4 flags it and codes the reason.
  const lead = {
    sessionStatus: "running",
    startupStatus: "ready",
    needsAttention: true,
    agentActivity: { state: "unknown", reason: "provider_auth_error" },
  };
  assert.equal(seatState(lead), "attention", "as the Studio's Agents shows it");
  assert.equal(seatWhy(lead, "claude-code"), "It isn't signed in to Claude on this machine.");
  assert.equal(seatWhy(lead, "codex"), "It isn't signed in to Codex on this machine.");
  assert.equal(seatWhy({}), "");
});

/** A fake `rig` command: the library, a plan, rig ps, recording every call. */
function fakeRig({ planErrors = [], existing = [], nodes = [] } = {}) {
  const calls = [];
  const rig = async (args) => {
    calls.push(args.join(" "));
    const [a, b] = args;
    if (a === "specs" && b === "ls")
      return {
        ok: true,
        value: args.includes("agent")
          ? agentRows
          : [
              {
                id: "cr",
                name: "code-review",
                resolvedSourcePath: codeReview.file,
                sourceType: "builtin",
              },
            ],
      };
    if (a === "specs" && b === "preview")
      return { ok: true, value: { ...codeReview, file: undefined } };
    if (a === "up") return { ok: true, value: { status: "planned", errors: planErrors } };
    if (a === "ps" && args.includes("--nodes")) return { ok: true, value: nodes };
    if (a === "ps")
      return {
        ok: true,
        value: existing.map((e) => (typeof e === "string" ? { name: e, status: "running" } : e)),
      };
    return { ok: false, reason: "rig-error" };
  };
  return { rig, calls };
}

test("check: our rules first, then Core's own plan on a scratch copy; start saves the spec, starts it as its own process, and follows it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-home-"));
  try {
    const f = fakeRig(),
      started = [];
    const a = createRigArchitect({
      rig: f.rig,
      env: { HOME: home },
      start: (job) => started.push(job),
    });
    assert.deepEqual(await a.check(team()), { ok: true, ready: true, problems: [] });
    assert.ok(
      f.calls.some((c) => /^up \/.*rig\.yaml --plan --json$/.test(c)),
      "Core's plan ran on a file",
    );
    const bad = await a.check({ ...team(), name: "No" });
    assert.equal(bad.ready, false);
    assert.ok(bad.problems[0].includes("name"));
    const s = await a.startTeam(team());
    assert.equal(s.status, 202);
    assert.deepEqual(
      s.body.seats.map((x) => x.seat),
      ["orch.lead", "review.r1", "review.notes"],
    );
    const dir = path.join(teamsRoot({ HOME: home }), "pr-review-notes");
    assert.deepEqual(started[0].args, [
      "up",
      path.join(dir, "rig.yaml"),
      "--yes",
      "--json",
      "--timeout",
      "600",
    ]);
    assert.ok(fs.readFileSync(started[0].args[1], "utf8").startsWith('version: "0.2"'));
    // Following it: rig ps's rows become each seat's state; the log's last line says how `rig up` ended.
    const f2 = fakeRig({
      nodes: [
        {
          logicalId: "orch.lead",
          sessionStatus: "running",
          startupStatus: "ready",
          canonicalSessionName: "orch-lead@pr-review-notes",
        },
        { logicalId: "review.r1", sessionStatus: "running", startupStatus: "pending" },
      ],
    });
    const b = createRigArchitect({ rig: f2.rig, env: { HOME: home } });
    let p = await b.progress("pr-review-notes");
    assert.deepEqual(
      p.body.seats.map((x) => x.state),
      ["ready", "starting", "waiting"],
    );
    assert.equal(p.body.ended, null);
    fs.writeFileSync(path.join(dir, "start.log"), '{"status":"completed","errors":[]}\nEXIT 0\n');
    p = await b.progress("pr-review-notes");
    assert.deepEqual(p.body.ended, { ok: true });
    assert.equal((await b.progress("nothing-here")).status, 404);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("start refuses a team Core's plan refuses, and a name already on this machine; nothing starts", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-home-"));
  try {
    const started = [];
    const a = createRigArchitect({
      rig: fakeRig({ planErrors: ["pods[0].members[0].cwd: required"] }).rig,
      env: { HOME: home },
      start: (j) => started.push(j),
    });
    const r = await a.startTeam(team());
    assert.equal(r.status, 409);
    assert.deepEqual(r.body.problems, ["pods[0].members[0].cwd: required"]);
    const b = createRigArchitect({
      rig: fakeRig({ existing: ["pr-review-notes"] }).rig,
      env: { HOME: home },
      start: (j) => started.push(j),
    });
    const c2 = await b.check(team());
    assert.equal(c2.ready, false, "check says so first, so Start isn't offered");
    assert.match(c2.problems[0], /already on this machine/);
    const r2 = await b.startTeam(team());
    assert.equal(r2.status, 409);
    assert.match(r2.body.problems[0], /already on this machine/);
    assert.equal(started.length, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("endedOf: running, done, failed with the reason rig up gave, and partial when some seats wait on the person", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ra-log-")),
    f = path.join(dir, "start.log");
  try {
    assert.equal(endedOf(f), null, "no log yet");
    fs.writeFileSync(f, "partial output");
    assert.equal(endedOf(f), null, "still running");
    fs.writeFileSync(f, '{"status":"failed","errors":["tmux is not installed"]}\nEXIT 1\n');
    assert.deepEqual(endedOf(f), { ok: false, why: "tmux is not installed" });
    // OpenRig 0.8.4's answer when some seats wait on the person: status partial, error an object whose fact is the sentence.
    fs.writeFileSync(
      f,
      JSON.stringify({
        status: "partial",
        errors: ["Claude is running but cannot continue until the user logs in."],
        error: {
          fact: "2 nodes require attention before becoming interactive.",
          consequence: "The rig is created.",
        },
      }) + "\nEXIT 1\n",
    );
    assert.deepEqual(endedOf(f), {
      ok: false,
      partial: true,
      why: "2 nodes require attention before becoming interactive.",
    });
    fs.writeFileSync(f, "not json\nEXIT 2\n");
    assert.deepEqual(endedOf(f), { ok: false, why: "OpenRig couldn't start this team." });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the routes: JSON in and out, a team kept for the agent, bad bodies and unknown verbs refused", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-home-"));
  const server = createServer(
    createRigArchitect({ rig: fakeRig().rig, env: { HOME: home }, start: () => {} }),
  );
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const j = (p, body) =>
    fetch(
      base + p,
      body === undefined
        ? {}
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    ).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    const lib = await j("/api/rig-architect/library");
    assert.equal(lib.status, 200);
    assert.deepEqual(
      lib.body.rigs.map((r) => r.name),
      ["code-review"],
    );
    assert.deepEqual((await j("/api/rig-architect/team")).body, { ok: true, team: null });
    assert.equal((await j("/api/rig-architect/team", { team: team() })).status, 200);
    assert.equal((await j("/api/rig-architect/team")).body.team.name, "pr-review-notes");
    assert.equal((await j("/api/rig-architect/check", { team: team() })).body.ready, true);
    assert.equal((await j("/api/rig-architect/check", { nope: 1 })).status, 400);
    assert.equal((await j("/api/rig-architect/start", { team: team() })).status, 202);
    // No project folder: a new, empty one of its own, not the folder holding the spec, saved team and start log.
    const own = path.join(home, ".openrig", "rig-architect", "pr-review-notes");
    assert.deepEqual(fs.readdirSync(path.join(own, "project")), []);
    assert.ok(
      fs
        .readFileSync(path.join(own, "rig.yaml"), "utf8")
        .includes(`cwd: "${path.join(own, "project")}"`),
    );
    assert.equal((await j("/api/rig-architect/start?name=Bad")).status, 400);
    const followed = await j("/api/rig-architect/start?name=pr-review-notes");
    assert.equal(followed.status, 200);
    assert.equal(followed.body.folder, "~/.openrig/rig-architect/pr-review-notes/project");
    assert.equal((await j("/api/rig-architect/elsewhere")).status, 404);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the entry listens when it's reached through a link, as a Studio release's current/ folder reaches it", async (t) => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ra-link-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.symlinkSync(path.join(here, "..", ".."), path.join(tmp, "current"));
  const port = await new Promise((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });
  const entry = path.join(tmp, "current", "studio-rig-architect", "rig-architect-server.mjs");
  const child = spawn(process.execPath, [entry, "--port", String(port)], {
    env: { PATH: path.dirname(process.execPath), HOME: tmp },
    stdio: "ignore",
  });
  t.after(() => child.kill());
  let status = null;
  for (let i = 0; i < 100 && status === null; i++) {
    status = await fetch(`http://127.0.0.1:${port}/api/rig-architect/team`)
      .then((r) => r.status)
      .catch(() => null);
    if (status === null) await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(status, 200, "it answers");
  assert.equal(child.exitCode, null, "and keeps running");
});

test("the canvas's team is kept on disk (0600), so a restarted provider still has it", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-home-"));
  try {
    const a = createRigArchitect({ rig: fakeRig().rig, env: { HOME: home } });
    assert.equal(a.getTeam(), null);
    a.setTeam(team());
    const file = path.join(teamsRoot({ HOME: home }), "canvas.json");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const b = createRigArchitect({ rig: fakeRig().rig, env: { HOME: home } });
    assert.equal(b.getTeam().name, "pr-review-notes");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a name on the machine comes with a free one to take; a stopped team started here starts again as the same rig", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-home-"));
  try {
    const started = [];
    const make = (existing) =>
      createRigArchitect({
        rig: fakeRig({ existing }).rig,
        env: { HOME: home },
        start: (j) => started.push(j),
      });
    const c = await make(["pr-review-notes", "pr-review-notes-2"]).check(team());
    assert.equal(c.ready, false);
    assert.equal(c.rename, "pr-review-notes-3", "the first name that's free");
    // Started from here, then stopped (rig down): it can start again, through Core's own restore.
    assert.equal((await make([]).startTeam(team())).status, 202);
    const stopped = make([{ name: "pr-review-notes", status: "stopped" }]);
    const p = await stopped.progress("pr-review-notes");
    assert.equal(p.body.rig, "stopped");
    assert.ok(
      p.body.seats.every((x) => x.state === "stopped"),
      "its seats read stopped, not failed",
    );
    const again = await stopped.startTeam(team(), { again: true });
    assert.equal(again.status, 202);
    assert.deepEqual(started.at(-1).args.slice(0, 3), ["up", "pr-review-notes", "--existing"]);
    // Not stopped, or not started here: refused, and nothing starts.
    const n = started.length;
    assert.equal((await make(["pr-review-notes"]).startTeam(team(), { again: true })).status, 409);
    assert.equal(
      (
        await make([{ name: "other", status: "stopped" }]).startTeam(
          { ...team(), name: "other" },
          { again: true },
        )
      ).status,
      409,
    );
    assert.equal(started.length, n);
    assert.equal((await make([]).progress("pr-review-notes")).body.rig, "gone", "removed since");
    assert.equal((await make(["pr-review-notes"]).progress("pr-review-notes")).body.rig, "running");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the name rule holds on the again path too; one start per name at a time; the free name fits; labels are checked", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-home-"));
  try {
    const started = [];
    const a = createRigArchitect({
      rig: fakeRig().rig,
      env: { HOME: home },
      start: (j) => started.push(j),
    });
    for (const name of ["../../outside", "--help", ""])
      assert.equal(
        (await a.startTeam({ ...team(), name }, { again: true })).status,
        400,
        `again with ${JSON.stringify(name)}`,
      );
    // Two starts at once: one goes, the other is told it's already starting.
    const both = await Promise.all([a.startTeam(team()), a.startTeam(team())]);
    assert.deepEqual(both.map((r) => r.status).sort(), [202, 409]);
    assert.equal(started.length, 1);
    // A start still running (its log has no end yet) holds the name; one left unended for long doesn't.
    const log = path.join(teamsRoot({ HOME: home }), "pr-review-notes", "start.log");
    fs.writeFileSync(log, "");
    assert.match((await a.startTeam(team())).body.why, /already starting/);
    const old = (Date.now() - 20 * 60_000) / 1000;
    fs.utimesSync(log, old, old);
    assert.equal((await a.startTeam(team())).status, 202);
    // The free name never repeats the taken one, even at the 40-character limit, and never ends in a dash.
    const long = "a".repeat(38) + "-b";
    const c = await createRigArchitect({
      rig: fakeRig({ existing: [long] }).rig,
      env: { HOME: home },
    }).check({ ...team(), name: long });
    assert.notEqual(c.rename, long);
    assert.ok(c.rename.length <= 40 && /^[a-z][a-z0-9-]*[a-z0-9]-2$/.test(c.rename), c.rename);
    // A pod label too long, or not text, is a problem line, not a failure.
    const t = team();
    t.pods[0].label = "x".repeat(61);
    assert.match(
      teamProblems(t, new Set(["orchestrator", "independent-reviewer", "synthesizer"]))[0],
      /label must be text of 60/,
    );
    t.pods[0].label = { not: "text" };
    assert.match(
      teamProblems(t, new Set(["orchestrator", "independent-reviewer", "synthesizer"]))[0],
      /label must be text/,
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("again starts only the design that was started; progress says which design that was; a launch that fails is a failed end", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-home-"));
  try {
    const started = [];
    const make = (existing) =>
      createRigArchitect({
        rig: fakeRig({ existing }).rig,
        env: { HOME: home },
        start: (j) => started.push(j),
      });
    assert.equal((await make([]).startTeam(team())).status, 202);
    const stopped = make([{ name: "pr-review-notes", status: "stopped" }]);
    assert.equal(
      designKey((await stopped.progress("pr-review-notes")).body.team),
      designKey(team()),
    );
    // The same name, other seats: not what "again" would start.
    const edited = team();
    edited.pods[1].members.push({
      id: "r2",
      agent: "independent-reviewer",
      runtime: "claude-code",
    });
    const n = started.length;
    const r = await stopped.startTeam(edited, { again: true });
    assert.equal(r.status, 409);
    assert.match(r.body.why, /design changed .* give it a new name/);
    assert.equal(started.length, n, "nothing starts");
    // Labels, names of the pods and where a seat came from aren't the design.
    const relabelled = team();
    relabelled.pods[0].label = "Boss";
    relabelled.pods[1].members[0].from = "somewhere";
    assert.equal(designKey(relabelled), designKey(team()));
    assert.equal((await stopped.startTeam(relabelled, { again: true })).status, 202);
    // Edges given as something other than a list: a problem line, not a failure.
    assert.match(
      teamProblems(
        { ...team(), edges: {} },
        new Set(["orchestrator", "independent-reviewer", "synthesizer"]),
      ).join(" "),
      /edges\) must be a list/,
    );
    // A start whose launch fails (here: its folder doesn't exist) writes a failed end, and this process carries on.
    const log = path.join(home, "failed-start.log");
    startDetached({
      args: ["--version"],
      log,
      cwd: path.join(home, "no-such-folder"),
      env: { PATH: process.env.PATH },
    });
    for (let i = 0; i < 50 && endedOf(log) === null; i++)
      await new Promise((r2) => setTimeout(r2, 20));
    assert.equal(endedOf(log)?.ok, false);
    assert.match(endedOf(log).why, /couldn't run/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the project folder: a full path or ~ to a folder that exists; it becomes every seat's folder in the spec, and none keeps the team's own", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-folder-"));
  fs.mkdirSync(path.join(home, "code"));
  fs.writeFileSync(path.join(home, "file"), "");
  const env = { HOME: home };
  assert.deepEqual(workFolder("", env), { ok: true, dir: "" });
  assert.deepEqual(workFolder(" ~/code ", env), {
    ok: true,
    dir: fs.realpathSync(path.join(home, "code")),
  });
  // The folder that was checked, links resolved: "link/../code" through a link elsewhere is that elsewhere's sibling, said as such.
  fs.mkdirSync(path.join(home, "far", "deep"), { recursive: true });
  fs.mkdirSync(path.join(home, "far", "code"));
  fs.symlinkSync(path.join(home, "far", "deep"), path.join(home, "link"));
  assert.equal(
    workFolder("~/link/../code", env).dir,
    fs.realpathSync(path.join(home, "far", "code")),
  );
  assert.match(workFolder("code", env).why, /full path/);
  assert.match(workFolder("~/nope", env).why, /no folder at ~\/nope/);
  assert.match(workFolder("~/file", env).why, /no folder/);
  const team = {
    name: "t",
    pods: [{ id: "a", members: [{ id: "x", agent: "qa", runtime: "codex" }] }],
  };
  assert.match(teamToSpec(team, new Map([["qa", "/s"]]), "/p/my app"), /cwd: "\/p\/my app"/);
  assert.match(teamToSpec(team, new Map([["qa", "/s"]])), /cwd: "\."/);
});

test("a line of any kind OpenRig takes passes, can_observe included (its public factory and pm rigs use it); another kind is said", () => {
  const team = (kind) => ({
    name: "t",
    pods: [
      {
        id: "a",
        members: [
          { id: "x", agent: "qa", runtime: "codex" },
          { id: "y", agent: "qa", runtime: "codex" },
        ],
      },
    ],
    edges: [{ from: "a.x", to: "a.y", kind }],
  });
  assert.deepEqual(teamProblems(team("can_observe"), new Set(["qa"])), []);
  assert.match(teamProblems(team("reviews"), new Set(["qa"]))[0], /kind is one of/);
});

test("the team's own folder is new and empty: an earlier team's files under the same name are never reused or removed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ra-empty-"));
  try {
    assert.equal(emptyFolder(dir), path.join(dir, "project"));
    assert.equal(emptyFolder(dir), path.join(dir, "project"), "still empty: the same folder");
    fs.writeFileSync(path.join(dir, "project", "notes.md"), "an earlier team's work");
    assert.equal(emptyFolder(dir), path.join(dir, "project-2"));
    assert.deepEqual(fs.readdirSync(path.join(dir, "project-2")), []);
    assert.equal(
      fs.readFileSync(path.join(dir, "project", "notes.md"), "utf8"),
      "an earlier team's work",
      "kept",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
