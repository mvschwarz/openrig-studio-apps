// A proposal for a running team: the steps Accept runs with Core's own verbs, Undo's reverse of them, and the proposal and version
// files a person and the agent beside the app both read.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applySteps,
  canvasOfRunning,
  commandOf,
  diffKeys,
  inverseSteps,
  planSteps,
  teamFiles,
} from "../running.mjs";
import { teamDiff } from "../../../apps/rig-architect/vendor/rig-architect/view.js";

const RIG = "crew",
  RIG_ID = "01RIG";
// A running team, as the reader's team() gives it: a lead, a builder and a tester, the tester's agent a path (started from here).
const seats = [
  {
    logicalId: "orch.lead",
    session: "orch-lead@crew",
    runtime: "claude-code",
    displayName: "Lead",
    agentRef: "path:/specs/lead",
    cwd: "/work/crew",
    profile: "default",
  },
  {
    logicalId: "dev.impl",
    session: "dev-impl@crew",
    runtime: "codex",
    displayName: "Builder",
    agentRef: "path:/specs/builder",
    cwd: "/work/crew",
    profile: "default",
  },
  {
    logicalId: "dev.qa",
    session: "dev-qa@crew",
    runtime: "claude-code",
    displayName: "Tester",
    agentRef: "path:/specs/tester",
    cwd: "/work/crew",
    profile: "default",
  },
];
const now = canvasOfRunning(RIG, seats);
const agents = new Map([["writer", "/specs/writer"]]);
const specs = new Map();
const plan = (next, more = {}) =>
  planSteps({ rig: RIG, rigId: RIG_ID, now, next, seats, agents, specs, ...more });
const withPods = (pods) => ({ ...now, pods });

test("a second tester, copied from the first: one rig add into the dev pod, working where the tester works", () => {
  const next = withPods([
    now.pods[0],
    {
      ...now.pods[1],
      members: [
        ...now.pods[1].members,
        { id: "qa2", agent: "Tester", label: "Tester 2", copyOf: "dev.qa" },
      ],
    },
  ]);
  const p = plan(next);
  assert.equal(p.ok, true);
  assert.deepEqual(p.steps, [
    {
      verb: "add",
      pod: "dev",
      member: {
        id: "qa2",
        label: "Tester 2",
        agent_ref: "path:/specs/tester",
        runtime: "claude-code",
        profile: "default",
        cwd: "/work/crew",
      },
      key: "dev.qa2",
      session: "dev-qa2@crew",
      newPod: false,
      undoTo: "dev-impl@crew",
    },
  ]);
  assert.deepEqual(commandOf({ ...p.steps[0], rigName: RIG }, "/f.json"), [
    "add",
    "crew",
    "dev",
    "/f.json",
    "--json",
  ]);
  // Undo: the added seat removed, its work to a teammate in its pod.
  const back = inverseSteps(p.steps, { rigId: RIG_ID });
  assert.deepEqual(
    back.steps.map((s) => [s.verb, s.logicalId, s.fallback]),
    [["remove", "dev.qa2", "dev-impl@crew"]],
  );
});

test("a seat removed: its open work goes to a teammate that stays; Undo starts it again from what it was", () => {
  const next = withPods([
    now.pods[0],
    { ...now.pods[1], members: now.pods[1].members.filter((m) => m.id !== "qa") },
  ]);
  const p = plan(next);
  assert.equal(p.ok, true);
  assert.equal(p.steps.length, 1);
  const [s] = p.steps;
  assert.deepEqual(
    [s.verb, s.rigId, s.logicalId, s.fallback, s.podGone],
    ["remove", RIG_ID, "dev.qa", "dev-impl@crew", false],
  );
  assert.deepEqual(commandOf(s, ""), [
    "remove",
    RIG_ID,
    "dev.qa",
    "--fallback",
    "dev-impl@crew",
    "--json",
  ]);
  const back = inverseSteps(p.steps, { rigId: RIG_ID });
  assert.deepEqual(back.steps, [
    {
      verb: "add",
      pod: "dev",
      member: {
        id: "qa",
        label: "Tester",
        agent_ref: "path:/specs/tester",
        runtime: "claude-code",
        profile: "default",
        cwd: "/work/crew",
      },
      key: "dev.qa",
      session: "dev-qa@crew",
    },
  ]);
});

test("a new pod comes as one rig expand; a whole pod removed comes back as one on Undo", () => {
  const grown = withPods([
    ...now.pods,
    { id: "docs", label: "Docs", members: [{ id: "writer", agent: "writer", runtime: "codex" }] },
  ]);
  const p = plan(grown);
  assert.equal(p.ok, true);
  assert.deepEqual(
    p.steps.map((s) => [s.verb, s.pod.id ?? s.pod, s.pod.members?.map((m) => m.agent_ref)]),
    [["expand", "docs", ["path:/specs/writer"]]],
  );
  assert.deepEqual(commandOf({ ...p.steps[0], rigName: RIG }, "/pod.json"), [
    "expand",
    "crew",
    "/pod.json",
    "--json",
  ]);
  const shrunk = plan(withPods([now.pods[0]]));
  assert.deepEqual(
    shrunk.steps.map((s) => [s.verb, s.logicalId, s.fallback, s.podGone]),
    [
      ["remove", "dev.impl", "orch-lead@crew", true],
      ["remove", "dev.qa", "orch-lead@crew", true],
    ],
  );
  const back = inverseSteps(shrunk.steps, { rigId: RIG_ID });
  assert.deepEqual(
    back.steps.map((s) => [s.verb, s.pod.id, s.pod.members.map((m) => m.id)]),
    [["expand", "dev", ["impl", "qa"]]],
  );
});

test("a move: the new place added first, then the old one removed with its work handed to the new one", () => {
  const next = withPods([
    now.pods[0],
    { ...now.pods[1], members: now.pods[1].members.filter((m) => m.id !== "qa") },
    {
      id: "check",
      label: "Check",
      members: [{ id: "qa", agent: "Tester", runtime: "claude-code" }],
    },
  ]);
  const p = plan(next);
  assert.equal(p.ok, true);
  assert.deepEqual(
    p.steps.map((s) => [s.verb, s.pod?.id ?? s.pod ?? "", s.logicalId ?? "", s.fallback ?? ""]),
    [
      ["expand", "check", "", ""],
      ["remove", "", "dev.qa", "check-qa@crew"],
    ],
  );
  // Undo: the old place first, then the new one removed with its work handed back.
  const back = inverseSteps(p.steps, { rigId: RIG_ID });
  assert.deepEqual(
    back.steps.map((s) => [s.verb, s.key, s.fallback ?? ""]),
    [
      ["add", "dev.qa", ""],
      ["remove", "check.qa", "dev-qa@crew"],
    ],
  );
});

test("refused with a reason: an agent that isn't in the library, a local agent Core can't place, a name Core won't take", () => {
  const add = (m) =>
    plan(withPods([now.pods[0], { ...now.pods[1], members: [...now.pods[1].members, m] }]));
  assert.match(add({ id: "x", agent: "nobody" }).why, /nobody isn't an agent in the library/);
  assert.match(add({ id: "Bad Name", agent: "writer" }).why, /isn't a name Core takes/);
  const localSeats = seats.map((s) =>
    s.logicalId === "dev.qa" ? { ...s, agentRef: "local:agents/tester", specName: "tester" } : s,
  );
  const copy = planSteps({
    rig: RIG,
    rigId: RIG_ID,
    now,
    next: withPods([
      now.pods[0],
      { ...now.pods[1], members: [...now.pods[1].members, { id: "qa2", copyOf: "dev.qa" }] },
    ]),
    seats: localSeats,
    agents,
    specs,
  });
  assert.match(copy.why, /defined beside its rig's own spec/);
  // When Core lists that agent's spec, the copy uses it.
  const listed = planSteps({
    rig: RIG,
    rigId: RIG_ID,
    now,
    next: withPods([
      now.pods[0],
      { ...now.pods[1], members: [...now.pods[1].members, { id: "qa2", copyOf: "dev.qa" }] },
    ]),
    seats: localSeats,
    agents,
    specs: new Map([["tester", "/lib/tester"]]),
  });
  assert.equal(listed.steps[0].member.agent_ref, "path:/lib/tester");
});

test("the provider's diff and the page's are the same rule", () => {
  const next = withPods([
    now.pods[0],
    {
      ...now.pods[1],
      members: [now.pods[1].members[0], { id: "qa2", agent: "Tester" }],
    },
    { id: "check", members: [{ id: "qa", agent: "Tester" }] },
  ]);
  const a = diffKeys(now, next),
    b = teamDiff(now, next);
  assert.deepEqual(
    [[...a.added], [...a.removed], [...a.moved]],
    [[...b.added], [...b.removed], [...b.moved]],
  );
});

test("Accept runs the steps in order and stops at the first that fails, saying which ran", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ra-apply-"));
  const asked = [];
  const run = async (args) => {
    asked.push(args);
    return args[0] === "remove"
      ? {
          ok: false,
          reason: "rig-error",
          detail: "rig remove failed with 1",
          answer: { error: "seat busy" },
        }
      : { ok: true, value: {} };
  };
  const next = withPods([
    now.pods[0],
    {
      ...now.pods[1],
      members: [now.pods[1].members[0], { id: "qa2", agent: "Tester", copyOf: "dev.qa" }],
    },
  ]);
  const { steps } = plan(next);
  const r = await applySteps(steps, { rig: RIG, run, dir });
  assert.equal(r.ok, false);
  assert.deepEqual(
    r.ran.map((x) => [x.step.verb, x.ok, x.why ?? ""]),
    [
      ["add", true, ""],
      ["remove", false, "seat busy"],
    ],
  );
  const frag = JSON.parse(fs.readFileSync(asked[0][3], "utf8"));
  assert.equal(frag.agent_ref, "path:/specs/tester", "the fragment rig add read");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("rig add made the seat but its start waits on a sign-in (exit 1, answer ok): the step ran, so Undo removes it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ra-held-"));
  const run = async () => ({
    ok: false,
    reason: "rig-error",
    detail: "rig add failed with 1",
    answer: {
      ok: true,
      result: { node: { logicalId: "dev.qa2", status: "attention_required" } },
    },
  });
  const next = withPods([
    now.pods[0],
    {
      ...now.pods[1],
      members: [...now.pods[1].members, { id: "qa2", agent: "Tester", copyOf: "dev.qa" }],
    },
  ]);
  const r = await applySteps(plan(next).steps, { rig: RIG, run, dir });
  assert.equal(r.ok, true);
  assert.deepEqual(
    r.ran.map((x) => [x.step.verb, x.ok]),
    [["add", true]],
  );
  // A refusal with no seat made is still a failure.
  const refused = await applySteps(plan(next).steps, {
    rig: RIG,
    dir,
    run: async () => ({
      ok: false,
      reason: "rig-error",
      detail: "rig add failed with 1",
      answer: { ok: false, error: "no such pod" },
    }),
  });
  assert.deepEqual(
    refused.ran.map((x) => [x.ok, x.why]),
    [[false, "no such pod"]],
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Undo of a change none of whose steps ran says so, and runs nothing", async () => {
  const { createRigArchitect } = await import("../architect.mjs");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-none-"));
  const asked = [];
  const rig = async (args) => {
    asked.push(args);
    if (args[0] === "ps")
      return {
        ok: true,
        value: seats.map((s) => ({
          ...s,
          canonicalSessionName: s.session,
          label: s.displayName,
          rigId: RIG_ID,
        })),
      };
    if (args[0] === "specs") return { ok: true, value: [] };
    return {
      ok: false,
      reason: "rig-error",
      detail: "rig add failed with 1",
      answer: { error: "no such pod" },
    };
  };
  const a = createRigArchitect({
    rig,
    env: { HOME: home },
    now: () => Date.parse("2027-01-07T12:00:00Z"),
  });
  const next = withPods([
    now.pods[0],
    {
      ...now.pods[1],
      members: [...now.pods[1].members, { id: "qa2", agent: "Tester", copyOf: "dev.qa" }],
    },
  ]);
  const p1 = await a.propose("crew", {
    id: "p1",
    team: next,
    reason: { line: "Work waits on the tester." },
  });
  assert.equal((await a.accept("crew", "p1", { via: "click" }, p1.proposal.hash)).ok, false);
  const back = await a.undo("crew");
  assert.equal(back.ok, false);
  // A change in which nothing ran isn't "the last change": there's nothing to undo (and an earlier good change would be the one).
  assert.equal(back.why, "There's no change to undo.");
  assert.ok(!asked.some((x) => x[0] === "remove"), "nothing was removed");
  fs.rmSync(home, { recursive: true, force: true });
});

test("the files: one open proposal per team, a newer one replaces it, and versions count up", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ra-files-"));
  const f = teamFiles(root, "crew");
  assert.equal(f.open(), null);
  f.propose({ id: "p1", state: "open", at: "2027-01-07T10:00:00Z", team: now });
  f.propose({ id: "p2", state: "open", at: "2027-01-07T11:00:00Z", team: now });
  assert.equal(f.open().id, "p2");
  assert.deepEqual([f.get("p1").state, f.get("p1").why], ["declined", "replaced"]);
  assert.deepEqual(
    f.declined(),
    [],
    "a proposal the architect replaced wasn't declined by the person",
  );
  assert.equal(f.get("../x"), null, "an id can't reach outside the folder");
  f.mark("p2", "accepted", { version: 1 });
  assert.equal(f.open(), null);
  assert.equal(f.record({ to: now }), 1);
  assert.equal(f.record({ to: now }), 2);
  assert.deepEqual(
    f.versions().map((v) => v.n),
    [1, 2],
  );
  fs.rmSync(root, { recursive: true, force: true });
});

test("the provider: a proposal saved and read back, Not now, Accept that runs rig add, and Undo that runs rig remove", async () => {
  const { createRigArchitect } = await import("../architect.mjs");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-home-"));
  const asked = [];
  // What Core recorded as sent to the architect, by each registered person's send log (rig queue outbox-list <address>).
  const sent = [];
  const rig = async (args) => {
    asked.push(args);
    if (args[0] === "ps")
      return {
        ok: true,
        value: seats.map((s) => ({
          ...s,
          canonicalSessionName: s.session,
          label: s.displayName,
          rigId: RIG_ID,
        })),
      };
    if (args[0] === "specs") return { ok: true, value: [] };
    if (args[0] === "gateway" && args[2] === "list")
      return {
        ok: true,
        value: { ok: true, humans: [{ address: "maya@external", displayName: "Maya" }] },
      };
    if (args[0] === "queue" && args[1] === "outbox-list")
      return { ok: true, value: sent.filter((r) => r.senderSession === args[2]) };
    return { ok: true, value: {} };
  };
  const a = createRigArchitect({
    rig,
    env: { HOME: home },
    now: () => Date.parse("2027-01-07T12:00:00Z"),
  });
  const next = withPods([
    now.pods[0],
    {
      ...now.pods[1],
      members: [...now.pods[1].members, { id: "qa2", agent: "Tester", copyOf: "dev.qa" }],
    },
  ]);
  assert.match((await a.propose("crew", { team: next })).why, /says why/);
  const p1 = await a.propose("crew", {
    id: "p1",
    team: next,
    reason: { line: "Work waits on the tester.", evidence: ["qitem-a"] },
  });
  assert.equal(p1.ok, true);
  assert.equal(a.proposal("crew").proposal.id, "p1");
  assert.equal(a.decline("crew", "p1").proposal.state, "declined");
  assert.equal(a.proposal("crew").proposal, null);
  // The architect reads what the person said Not now to (on the page, where it never hears it), so it doesn't propose it again.
  assert.deepEqual(
    a.proposal("crew").declined.map((d) => [d.id, d.why, d.line]),
    [["p1", "not now", "Work waits on the tester."]],
  );
  const p2 = await a.propose("crew", {
    id: "p2",
    team: next,
    reason: { line: "Work waits on the tester." },
  });
  assert.equal(
    (await a.accept("crew", "p2", { via: "click" })).why,
    "That proposal changed since it was shown. Look at it again.",
    "no hash, no Accept",
  );
  const ok = await a.accept("crew", "p2", { via: "click" }, p2.proposal.hash);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.ran, [{ verb: "add", key: "dev.qa2", ok: true }]);
  assert.deepEqual(asked.find((x) => x[0] === "add").slice(0, 3), ["add", "crew", "dev"]);
  assert.equal(
    (await a.accept("crew", "p2", { via: "click" }, p2.proposal.hash)).why,
    "That proposal isn't open.",
  );
  const back = await a.undo("crew");
  assert.equal(back.ok, true);
  assert.deepEqual(
    asked.find((x) => x[0] === "remove"),
    ["remove", RIG_ID, "dev.qa2", "--fallback", "dev-impl@crew", "--json"],
  );
  assert.equal(
    (await a.undo("crew")).why,
    "There's no change to undo.",
    "an undo isn't undone again",
  );
  assert.deepEqual(
    a
      .proposal("crew")
      .versions.map((v) => [v.n, v.proposal ?? null, v.undoes ?? null, v.undone ?? null]),
    [
      [1, "p2", null, 2],
      [2, null, 1, null],
    ],
  );
  // Accepted in the chat beside the app: the person's own words, recorded with the change.
  const p3 = await a.propose("crew", {
    id: "p3",
    team: next,
    reason: { line: "Work waits on the tester." },
  });
  assert.match(
    (await a.accept("crew", "p3", { via: "chat", by: "Maya" }, p3.proposal.hash)).why,
    /quotes the person's own words/,
  );
  // Words OpenRig has no record of the person sending: nothing changes, whatever name the architect gives.
  const unsaid = await a.accept(
    "crew",
    "p3",
    { via: "chat", by: "Maya", words: "Go ahead" },
    p3.proposal.hash,
  );
  assert.equal(unsaid.ok, false);
  assert.match(unsaid.why, /aren't the person's latest message to Architect since this proposal/);
  // The same words from an agent seat, or from the person before the proposal, don't count either.
  const at = Date.parse("2027-01-07T12:00:00Z");
  sent.push(
    {
      senderSession: "dev-lead@crew",
      destinationSession: "architect-lead@rig-architect",
      body: "Go ahead",
      tsDispatched: new Date(at + 1000).toISOString(),
    },
    {
      senderSession: "maya@external",
      destinationSession: "architect-lead@rig-architect",
      body: "go ahead",
      tsDispatched: new Date(at - 60_000).toISOString(),
    },
  );
  assert.equal(
    (await a.accept("crew", "p3", { via: "chat", words: "Go ahead" }, p3.proposal.hash)).ok,
    false,
  );
  // A message that only contains the words isn't a yes: "No, do NOT go ahead with that" or "yes, but not today".
  const to = "architect-lead@rig-architect";
  const say = (body, dt) =>
    sent.push({
      senderSession: "maya@external",
      destinationSession: to,
      body,
      tsDispatched: new Date(at + dt).toISOString(),
    });
  say("No, do NOT go ahead with that", 2000);
  assert.equal(
    (await a.accept("crew", "p3", { via: "chat", words: "Go ahead" }, p3.proposal.hash)).ok,
    false,
  );
  // A yes, then a change of mind: only the latest message counts.
  say("Go ahead", 3000);
  say("Actually, wait", 4000);
  assert.equal(
    (await a.accept("crew", "p3", { via: "chat", words: "Go ahead" }, p3.proposal.hash)).ok,
    false,
  );
  // The person's latest message since the proposal is the go, as a whole (case, spacing and end punctuation aside): accepted, by the
  // name Core's record gives, not the one the architect sent, with their message as they wrote it.
  say("  Go   ahead! ", 5000);
  const chat = await a.accept(
    "crew",
    "p3",
    { via: "chat", by: "Someone else", words: "go ahead" },
    p3.proposal.hash,
  );
  assert.equal(chat.ok, true);
  assert.deepEqual(a.proposal("crew").versions.at(-1).accepted, {
    via: "chat",
    by: "Maya",
    words: "Go   ahead!",
  });
  // A click on a Studio with no sign-in door verifies no one: it's recorded as this machine's page.
  assert.deepEqual(a.proposal("crew").versions[0].accepted, { via: "click", where: "page" });
  // A proposal Accept couldn't make is refused when it's made, with the same reason; one that changes nothing too.
  const bad = withPods([
    now.pods[0],
    { ...now.pods[1], members: [...now.pods[1].members, { id: "x", agent: "nobody" }] },
  ]);
  assert.match(
    (await a.propose("crew", { team: bad, reason: { line: "More hands." } })).why,
    /nobody isn't an agent in the library/,
  );
  assert.match(
    (await a.propose("crew", { team: now, reason: { line: "Same." } })).why,
    /nothing would change/,
  );
  fs.rmSync(home, { recursive: true, force: true });
});

/** A rig command whose rig and command outcomes a test can change: `live` is the seats ps reads; `fail` maps a verb (or "verb:key")
 *  to an outcome; every call is in `asked`. */
function stageRig({ live = seats, fail = {} } = {}) {
  const st = { live: [...live], fail: { ...fail }, asked: [], busy: null };
  st.rig = async (args) => {
    st.asked.push(args);
    if (args[0] === "ps")
      return {
        ok: true,
        value: st.live.map((s) => ({
          ...s,
          canonicalSessionName: s.session,
          label: s.displayName,
          rigId: RIG_ID,
        })),
      };
    if (args[0] === "specs") return { ok: true, value: [] };
    if (st.busy) await st.busy;
    const key = args[0] === "remove" ? args[2] : args[2];
    const out = st.fail[`${args[0]}:${key}`] ?? st.fail[args[0]];
    return out ?? { ok: true, value: { ok: true } };
  };
  return st;
}
const tester2 = () =>
  withPods([
    now.pods[0],
    {
      ...now.pods[1],
      members: [...now.pods[1].members, { id: "qa2", agent: "Tester", copyOf: "dev.qa" }],
    },
  ]);
async function architectOn(st) {
  const { createRigArchitect } = await import("../architect.mjs");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-r2-"));
  const a = createRigArchitect({
    rig: st.rig,
    env: { HOME: home },
    now: () => Date.parse("2027-01-07T12:00:00Z"),
  });
  return { a, done: () => fs.rmSync(home, { recursive: true, force: true }) };
}

test("Accept makes only what was shown: refused when the rig changed since, and an id is never reused", async () => {
  const st = stageRig();
  const { a, done } = await architectOn(st);
  const p = await a.propose("crew", {
    id: "p1",
    team: tester2(),
    reason: { line: "Work waits on the tester." },
  });
  // The person adds a reviewer by hand before deciding: Accept would remove it, so it's refused.
  st.live.push({
    logicalId: "dev.review",
    session: "dev-review@crew",
    runtime: "codex",
    agentRef: "path:/specs/rev",
    cwd: "/work/crew",
  });
  const r = await a.accept("crew", "p1", { via: "click" }, p.proposal.hash);
  assert.match(r.why, /rig has changed since the proposal was made/);
  assert.ok(!st.asked.some((x) => x[0] === "add" || x[0] === "remove"), "nothing ran");
  // Re-posting the same id (even to replace an open one) is refused, so "add a seat" can't become "remove two" under its id.
  assert.match(
    (await a.propose("crew", { id: "p1", team: withPods([now.pods[0]]), reason: { line: "x" } }))
      .why,
    /id is taken/,
  );
  done();
});

test("a proposal that would empty the rig, strand work, or remove a seat Undo couldn't put back is refused when it's made", async () => {
  const lone = [seats[2]];
  const { a, done } = await architectOn(stageRig({ live: lone }));
  const alone = canvasOfRunning(RIG, lone);
  assert.match(
    (await a.propose("crew", { team: { ...alone, pods: [] }, reason: { line: "x" } })).why,
    /keeps at least one seat/,
  );
  done();
  // A local: agent can't be found again: removing that seat is refused (Undo couldn't put it back).
  const local = seats.map((s) =>
    s.logicalId === "dev.qa" ? { ...s, agentRef: "local:agents/tester" } : s,
  );
  const two = await architectOn(stageRig({ live: local }));
  const dropQa = withPods([now.pods[0], { ...now.pods[1], members: [now.pods[1].members[0]] }]);
  assert.match(
    (await two.a.propose("crew", { team: dropQa, reason: { line: "x" } })).why,
    /Undo couldn't put it back/,
  );
  two.done();
});

test("work goes to a running seat; an answer that says it failed failed; Not now waits for a change in hand", async () => {
  // The builder has exited: the tester's work goes to the lead, which is up.
  const exited = seats.map((s) =>
    s.logicalId === "dev.impl"
      ? { ...s, state: { kind: "offline" } }
      : { ...s, state: { kind: "idle" } },
  );
  const dropQa = withPods([now.pods[0], { ...now.pods[1], members: [now.pods[1].members[0]] }]);
  const p = planSteps({ rig: RIG, rigId: RIG_ID, now, next: dropQa, seats: exited, agents, specs });
  assert.equal(p.steps[0].fallback, "orch-lead@crew");
  // rig remove exiting 0 with { ok: false }: not done.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ra-ok-"));
  const r = await applySteps(p.steps, {
    rig: RIG,
    dir,
    run: async () => ({ ok: true, value: { ok: false, error: "seat busy" } }),
  });
  assert.deepEqual(
    r.ran.map((x) => [x.ok, x.why]),
    [[false, "seat busy"]],
  );
  fs.rmSync(dir, { recursive: true, force: true });
  // Not now while that rig's Accept is running is refused.
  const st = stageRig();
  let release;
  st.busy = new Promise((ok) => (release = ok));
  const { a, done } = await architectOn(st);
  const pr = await a.propose("crew", {
    id: "p1",
    team: tester2(),
    reason: { line: "Work waits on the tester." },
  });
  const accepting = a.accept("crew", "p1", { via: "click" }, pr.proposal.hash);
  await new Promise((ok) => setTimeout(ok, 20));
  assert.match(a.decline("crew", "p1").why, /still being made/);
  release();
  assert.equal((await accepting).ok, true);
  done();
});

test("Accept says who: a click only when the page says so, chat with the person's words, anything else api", async () => {
  const st = stageRig();
  const { a, done } = await architectOn(st);
  const p = await a.propose("crew", {
    id: "p1",
    team: tester2(),
    reason: { line: "Work waits on the tester." },
  });
  assert.equal((await a.accept("crew", "p1", {}, p.proposal.hash)).ok, true);
  assert.deepEqual(a.proposal("crew").versions.at(-1).accepted, { via: "api" });
  done();
});

test("a click by the architect's own seat is never a click, and a sign-in door's verified person is named", async () => {
  for (const [from, want] of [
    [{ session: "architect-lead@rig-architect" }, { via: "api" }],
    [{ person: "Maya" }, { via: "click", by: "Maya" }],
  ]) {
    const st = stageRig();
    const { a, done } = await architectOn(st);
    const p = await a.propose("crew", {
      id: "p1",
      team: tester2(),
      reason: { line: "Work waits on the tester." },
    });
    assert.equal((await a.accept("crew", "p1", { via: "click" }, p.proposal.hash, from)).ok, true);
    assert.deepEqual(a.proposal("crew").versions.at(-1).accepted, want, JSON.stringify(from));
    done();
  }
});

test("an Undo that stops midway finishes on the next Undo; a change that made nothing doesn't hide the one before", async () => {
  // A removal of two seats, Accepted; its Undo re-adds both, and the second re-add fails once.
  const st = stageRig();
  const { a, done } = await architectOn(st);
  const drop = withPods([now.pods[0], { ...now.pods[1], members: [now.pods[1].members[0]] }]);
  const pr = await a.propose("crew", {
    id: "p1",
    team: tester2(),
    reason: { line: "More testing." },
  });
  assert.equal((await a.accept("crew", "p1", { via: "click" }, pr.proposal.hash)).ok, true);
  st.live.push({
    logicalId: "dev.qa2",
    session: "dev-qa2@crew",
    runtime: "claude-code",
    agentRef: "path:/specs/tester",
    cwd: "/work/crew",
  });
  // A later proposal that fails with nothing run.
  st.fail.add = {
    ok: false,
    reason: "rig-error",
    detail: "rig add failed with 1",
    answer: { error: "no such pod" },
  };
  const pr2 = await a.propose("crew", {
    id: "p2",
    team: withPods([
      now.pods[0],
      {
        ...now.pods[1],
        members: [
          ...now.pods[1].members,
          { id: "qa2", agent: "Tester" },
          { id: "qa3", agent: "Tester", copyOf: "dev.qa" },
        ],
      },
    ]),
    reason: { line: "Even more." },
  });
  assert.equal((await a.accept("crew", "p2", { via: "click" }, pr2.proposal.hash)).ok, false);
  delete st.fail.add;
  // Undo reaches back past p2 (which made nothing) to p1, and removes qa2.
  const u = await a.undo("crew");
  assert.equal(u.ok, true);
  assert.deepEqual(
    st.asked.filter((x) => x[0] === "remove").map((x) => x[2]),
    ["dev.qa2"],
  );
  void drop;
  done();
  // Two seats added, then an Undo whose second remove fails once: the next Undo runs only that one.
  const st2 = stageRig();
  const b = await architectOn(st2);
  const two = withPods([
    now.pods[0],
    {
      ...now.pods[1],
      members: [
        ...now.pods[1].members,
        { id: "a1", agent: "T", copyOf: "dev.qa" },
        { id: "a2", agent: "T", copyOf: "dev.qa" },
      ],
    },
  ]);
  const p3 = await b.a.propose("crew", { id: "p3", team: two, reason: { line: "Two more." } });
  assert.equal((await b.a.accept("crew", "p3", { via: "click" }, p3.proposal.hash)).ok, true);
  st2.fail["remove:dev.a1"] = {
    ok: false,
    reason: "rig-error",
    detail: "rig remove failed with 1",
  };
  assert.equal((await b.a.undo("crew")).ok, false);
  delete st2.fail["remove:dev.a1"];
  const before = st2.asked.filter((x) => x[0] === "remove").length;
  assert.equal((await b.a.undo("crew")).ok, true);
  const again = st2.asked
    .filter((x) => x[0] === "remove")
    .slice(before)
    .map((x) => x[2]);
  assert.deepEqual(again, ["dev.a1"], "only the step that hadn't run");
  assert.equal((await b.a.undo("crew")).why, "There's no change to undo.");
  b.done();
});

test("a library agent added without a runtime starts on its own spec's runtime, never Claude by default", () => {
  // qa's spec says codex. Added as claude-code, it started a Claude seat on this machine's Claude sign-in.
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), "ra-lib-"));
  fs.writeFileSync(
    path.join(lib, "agent.yaml"),
    'name: qa\nversion: "1.0"\n\ndefaults:\n  runtime: codex\n\nprofiles:\n  default:\n    uses: {}\n',
  );
  const add = (member) =>
    planSteps({
      rig: RIG,
      rigId: RIG_ID,
      now,
      next: withPods([now.pods[0], { ...now.pods[1], members: [...now.pods[1].members, member] }]),
      seats,
      agents: new Map([["qa", lib]]),
      specs,
    });
  assert.equal(add({ id: "qa2", agent: "qa" }).steps[0].member.runtime, "codex");
  assert.equal(
    add({ id: "qa2", agent: "qa", runtime: "claude-code" }).steps[0].member.runtime,
    "claude-code",
    "a named one wins",
  );
  // A copy keeps the copied seat's runtime (the tester runs on claude-code).
  assert.equal(add({ id: "qa2", copyOf: "dev.qa" }).steps[0].member.runtime, "claude-code");
  fs.rmSync(lib, { recursive: true, force: true });
});
