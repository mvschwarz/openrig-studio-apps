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
  markBackups,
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
      // Then the emptied pod itself (Core keeps it, and Undo couldn't make a pod by that name again).
      ["shrink", undefined, undefined, undefined],
    ],
  );
  assert.deepEqual(commandOf({ ...shrunk.steps[2], rigName: RIG }, ""), [
    "shrink",
    RIG_ID,
    "dev",
    "--json",
  ]);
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
      ["shrink", "check", ""],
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

test("what a change did: Accept keeps the numbers before it, outcomes reads them 3 and 7 days after, and the card watches it for a week", async () => {
  const { createRigArchitect } = await import("../architect.mjs");
  const st = stageRig();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-out-"));
  let t = Date.parse("2027-01-07T12:00:00Z");
  const a = createRigArchitect({ rig: st.rig, env: { HOME: home }, now: () => t });
  const p = await a.propose("crew", {
    id: "p1",
    team: tester2(),
    reason: {
      line: "Work waits on the tester.",
      watch: { measure: "waiting", seat: "dev-qa@crew" },
    },
  });
  assert.deepEqual(p.proposal.reason.watch, { measure: "waiting", seat: "dev-qa@crew" });
  // A watch on a seat that isn't in the rig is dropped, never kept as a guess.
  const q = await a.propose("crew", {
    id: "p0",
    team: tester2(),
    reason: { line: "x", watch: { measure: "waiting", seat: "nobody@crew" } },
  });
  assert.equal(q.proposal.reason.watch, undefined);
  const p2 = await a.propose("crew", { id: "p2", team: tester2(), reason: p.proposal.reason });
  assert.equal((await a.accept("crew", "p2", { via: "click" }, p2.proposal.hash)).ok, true);
  // Right after: the numbers before are kept, nothing after yet.
  let o = await a.outcomes("crew");
  assert.equal(o.outcomes.length, 1);
  assert.deepEqual(o.outcomes[0].measured, { before: true, after3: false, after7: false });
  assert.equal(o.outcomes[0].watching, true);
  assert.equal(o.outcomes[0].effect, undefined, "no numbers after yet: no line");
  const card = await a.architect();
  assert.deepEqual(
    card.watching.map((w) => w.team),
    ["crew"],
  );
  // Three days on, the read comes due; the queue here is quiet, so the tester's wait didn't move.
  t += 3 * 86_400_000;
  o = await a.outcomes("crew");
  assert.deepEqual(o.outcomes[0].measured, { before: true, after3: true, after7: false });
  assert.equal(o.outcomes[0].change.went, "same");
  assert.match(o.outcomes[0].effect, /work waiting on qa hasn't moved/);
  // A week on: the 7-day read, and the watch ends.
  t += 4 * 86_400_000;
  o = await a.outcomes("crew");
  assert.equal(o.outcomes[0].measured.after7, true);
  assert.equal(o.outcomes[0].watching, false);
  assert.deepEqual((await a.architect()).watching, []);
  // Its lesson, kept beside the rig's proposals; and one across rigs.
  assert.equal(a.learn("crew", "Second tester: no change while the queue is quiet.").ok, true);
  assert.equal(a.learn("", "Wait a week before judging a change.").ok, true);
  assert.equal(a.learn("crew", " ").ok, false);
  assert.deepEqual(a.lessons("crew").lessons, [
    "2027-01-14 Second tester: no change while the queue is quiet.",
  ]);
  assert.deepEqual(a.lessons().lessons, ["2027-01-14 Wait a week before judging a change."]);
  fs.rmSync(home, { recursive: true, force: true });
});

// One owner per job, and a backup that stays out of it unless the owner's gone.
const withBackup = () =>
  withPods([
    ...now.pods,
    {
      id: "backup",
      label: "Backups",
      standby: true,
      members: [{ id: "dev-qa", label: "Tester backup", backupFor: "dev.qa" }],
    },
  ]);

test("a backup is made without starting it (its own pod, imported materialize-only), and Undo takes it away, its work back to its owner", () => {
  const p = planSteps({
    rig: RIG,
    rigId: RIG_ID,
    now,
    next: withBackup(),
    seats,
    agents: new Map(),
    specs: new Map(),
  });
  assert.equal(p.ok, true, p.why);
  assert.equal(p.steps.length, 1);
  const s = p.steps[0];
  assert.equal(s.verb, "standby");
  assert.deepEqual(s.backups, [
    { backup: "backup-dev-qa@crew", owner: "dev-qa@crew", ownerKey: "dev.qa" },
  ]);
  assert.equal(s.pod.members[0].cold_start, true);
  assert.equal(s.pod.members[0].runtime, "claude-code", "it runs as the seat it backs up");
  assert.deepEqual(commandOf({ ...s, rigName: RIG }, "/f.json"), [
    "import",
    "/f.json",
    "--materialize-only",
    "--target-rig",
    RIG_ID,
    "--json",
  ]);
  const inv = inverseSteps(p.steps, { rigId: RIG_ID });
  assert.deepEqual(
    inv.steps.map((x) => [x.verb, x.logicalId ?? x.pod, x.fallback]),
    [
      ["remove", "backup.dev-qa", "dev-qa@crew"],
      // The emptied pod of backups goes too, so a backup proposed again can make it again (Core: UNIQUE pods.rig_id, namespace).
      ["shrink", "backup", undefined],
    ],
  );
  // A backup outside a pod of backups, or of a seat that isn't running, is refused when it's made.
  const loose = withPods([
    now.pods[0],
    { ...now.pods[1], members: [...now.pods[1].members, { id: "qa9", backupFor: "dev.qa" }] },
  ]);
  assert.match(
    planSteps({
      rig: RIG,
      rigId: RIG_ID,
      now,
      next: loose,
      seats,
      agents: new Map(),
      specs: new Map(),
    }).why ?? "",
    /pod of backups/,
  );
  const ghost = withPods([
    ...now.pods,
    { id: "backup", standby: true, members: [{ id: "x", backupFor: "dev.nobody" }] },
  ]);
  assert.match(
    planSteps({
      rig: RIG,
      rigId: RIG_ID,
      now,
      next: ghost,
      seats,
      agents: new Map(),
      specs: new Map(),
    }).why ?? "",
    /isn't running/,
  );
});

test("the backups' watch: an owner offline for 10 minutes with work waiting has it moved to its backup, which starts; once, and recorded", async () => {
  const { createRigArchitect } = await import("../architect.mjs");
  const st = stageRig();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-backup-"));
  let t = Date.parse("2027-01-07T12:00:00Z");
  const asked = [];
  let waiting = [{ qitemId: "q1" }, { qitemId: "q2" }];
  const run = async (args, o) => {
    if (args[0] === "queue" && args[1] === "list") return { ok: true, value: waiting };
    if (args[0] === "seat" && args[1] === "move-work" && args.includes("--dry-run"))
      return {
        ok: true,
        value: {
          source: { nodeId: "n-src" },
          destination: { nodeId: "n-dst" },
          members: waiting
            .filter((r) => !String(r.qitemId).startsWith("qitem-roster-ready-"))
            .map((r) => ({ qitemId: r.qitemId, action: { kind: "move" } })),
          jobs: [],
          omitted: [],
        },
      };
    if (args[0] === "seat" && args[1] === "move-work") {
      asked.push(args);
      const n = waiting.length;
      waiting = []; // Core moved them
      return { ok: true, value: { ok: true, moved: n } };
    }
    if (args[0] === "launch") {
      asked.push(args);
      Object.assign(
        st.live.find((s) => s.logicalId === "backup.dev-qa"),
        { sessionStatus: "running", activityState: { display: "idle" } },
      );
      return { ok: true, value: { ok: true } };
    }
    if (args[0] === "send") {
      asked.push(args);
      return { ok: true, value: { ok: true } };
    }
    return st.rig(args, o);
  };
  const a = createRigArchitect({ rig: run, env: { HOME: home }, now: () => t, every: () => {} });
  const p = await a.propose("crew", {
    id: "p1",
    team: withBackup(),
    reason: { line: "The tester's work waits when it's down." },
  });
  assert.equal(p.ok, true, p.why);
  assert.equal((await a.accept("crew", "p1", { via: "click" }, p.proposal.hash)).ok, true);
  assert.ok(
    st.asked.some((x) => x[0] === "import" && x.includes("--materialize-only")),
    "made, not started",
  );
  assert.deepEqual(
    a.moves("crew").backups.map((b) => [b.owner, b.backup]),
    [["dev-qa@crew", "backup-dev-qa@crew"]],
  );
  // The backup is there (never started); the owner is running: nothing moves.
  st.live.push({
    logicalId: "backup.dev-qa",
    session: "backup-dev-qa@crew",
    runtime: "claude-code",
  });
  await a.watchBackups();
  assert.equal(asked.length, 0);
  // The owner goes offline: not yet (10 minutes), then its work moves, the backup starts, and the architect is told.
  const qa = st.live.find((s) => s.logicalId === "dev.qa");
  qa.sessionStatus = "exited";
  await a.watchBackups();
  t += 5 * 60_000;
  await a.watchBackups();
  assert.equal(asked.length, 0, "5 minutes isn't gone");
  t += 6 * 60_000;
  await a.watchBackups();
  assert.deepEqual(
    asked.map((x) => x.slice(0, 2)),
    [
      ["launch", RIG_ID],
      ["seat", "move-work"],
      ["send", "architect-lead@rig-architect"],
    ],
    "the backup starts first, then the work moves to it",
  );
  assert.deepEqual(asked[0].slice(2, 3), ["backup.dev-qa"]);
  assert.deepEqual(asked[1].slice(2, 5), ["dev-qa@crew", "--to", "backup-dev-qa@crew"]);
  // Still gone with nothing new: nothing moves again; the card says the move once.
  await a.watchBackups();
  assert.equal(asked.filter((x) => x[1] === "move-work").length, 1);
  let m = (await a.architect()).moves;
  assert.equal(m.length, 1);
  assert.deepEqual([m[0].ownerWords, m[0].moved, m[0].started], ["qa", 2, true]);
  // New work for the still-gone owner moves too, to the backup already running (no second start), said once.
  waiting = [{ qitemId: "q3" }];
  await a.watchBackups();
  assert.equal(asked.filter((x) => x[1] === "move-work").length, 2);
  assert.equal(asked.filter((x) => x[0] === "launch").length, 1);
  m = (await a.architect()).moves;
  assert.deepEqual([m.at(-1).moved, m.at(-1).already], [1, true]);
  // Back, then gone again with nothing waiting: no move.
  qa.sessionStatus = "running";
  await a.watchBackups();
  qa.sessionStatus = "exited";
  waiting = [];
  t += 11 * 60_000;
  await a.watchBackups();
  t += 11 * 60_000;
  await a.watchBackups();
  assert.equal(asked.filter((x) => x[1] === "move-work").length, 2);
  fs.rmSync(home, { recursive: true, force: true });
});

test("a copy and a backup start on the model their seat pins, not the runtime's default (a Haiku tester's copy stays on Haiku)", () => {
  const pinned = seats.map((s) =>
    s.logicalId === "dev.qa" ? { ...s, modelPin: "claude-haiku-5-5" } : s,
  );
  const run = (next) =>
    planSteps({ rig: RIG, rigId: RIG_ID, now, next, seats: pinned, agents, specs });
  const copy = run(
    withPods([
      now.pods[0],
      { ...now.pods[1], members: [...now.pods[1].members, { id: "qa2", copyOf: "dev.qa" }] },
    ]),
  );
  assert.equal(copy.ok, true, copy.why);
  assert.equal(copy.steps[0].member.model, "claude-haiku-5-5");
  const backup = run(withBackup());
  assert.equal(backup.ok, true, backup.why);
  assert.equal(backup.steps[0].pod.members[0].model, "claude-haiku-5-5");
  // Another runtime named for the copy: the pin is that runtime's model, so it isn't carried.
  const other = run(
    withPods([
      now.pods[0],
      {
        ...now.pods[1],
        members: [...now.pods[1].members, { id: "qa2", copyOf: "dev.qa", runtime: "codex" }],
      },
    ]),
  );
  assert.equal(other.ok, true, other.why);
  assert.equal(other.steps[0].member.model, undefined);
  // An unpinned seat's copy names no model, as before.
  assert.equal(plan(withBackup()).steps[0].pod.members[0].model, undefined);
});

test("a running rig's backup is marked as one: it names its owner, its pod stands by, and it reads standby until it's handed work", () => {
  const live = [
    ...seats.map((s) => ({ ...s, state: { kind: "idle" } })),
    {
      logicalId: "backup.dev-qa",
      session: null,
      runtime: "claude-code",
      state: { kind: "unknown" },
    },
  ];
  const backups = [{ backup: "backup-dev-qa@crew", owner: "dev-qa@crew", ownerKey: "dev.qa" }];
  const t = markBackups(canvasOfRunning(RIG, live), backups);
  const pod = t.pods.find((p) => p.id === "backup");
  assert.equal(pod.standby, true);
  assert.equal(pod.members[0].backupFor, "dev.qa");
  assert.equal(t.states["backup.dev-qa"], "standby");
  assert.equal(t.states["dev.qa"], "idle", "the owner is untouched");
  assert.equal(t.pods.at(-1).id, "backup", "the backups' pod comes after its owners'");
  // Started (it was handed its owner's work), it reads as it runs.
  const up = live.map((s) =>
    s.logicalId === "backup.dev-qa" ? { ...s, state: { kind: "working" } } : s,
  );
  assert.equal(markBackups(canvasOfRunning(RIG, up), backups).states["backup.dev-qa"], "working");
  // No backups: the same team back.
  const plain = canvasOfRunning(RIG, live);
  assert.equal(markBackups(plain, []), plain);
});

test("a backup's move as Core answers it: the notice isn't work, the count is Core's moved rows, and a backup that came up started", async () => {
  const { createRigArchitect } = await import("../architect.mjs");
  const st = stageRig();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-backup2-"));
  let t = Date.parse("2027-01-07T12:00:00Z");
  const asked = [];
  // What `rig queue list --destination <owner>` gives: two rows and OpenRig's roster notice (Core never moves that one).
  const notice = {
    qitemId: "qitem-roster-ready-924431a5cc23f6cb9a8b",
    sourceSession: "daemon@kernel",
  };
  let waiting = [notice];
  const run = async (args, o) => {
    if (args[0] === "queue" && args[1] === "list") return { ok: true, value: waiting };
    if (args[0] === "seat" && args[1] === "move-work" && args.includes("--dry-run"))
      return {
        ok: true,
        value: {
          source: { nodeId: "n-src" },
          destination: { nodeId: "n-dst" },
          members: waiting
            .filter((r) => !String(r.qitemId).startsWith("qitem-roster-ready-"))
            .map((r) => ({ qitemId: r.qitemId, action: { kind: "move" } })),
          jobs: [],
          omitted: [],
        },
      };
    if (args[0] === "seat" && args[1] === "move-work") {
      asked.push(args);
      // Core's answer (seat.ts move-work --json): each row's outcome, and what it left out.
      return {
        ok: true,
        value: {
          ok: true,
          outcomes: [
            { qitemId: "q1", outcome: "moved" },
            { qitemId: "q2", outcome: "moved" },
          ],
          omitted: [{ qitemId: notice.qitemId, state: "pending", reason: "information only" }],
        },
      };
    }
    if (args[0] === "launch") {
      asked.push(args);
      // The seat comes up, but launch answers about its startup prompt.
      Object.assign(
        st.live.find((s) => s.logicalId === "backup.dev-qa"),
        { sessionStatus: "running", activityState: { display: "idle" } },
      );
      return {
        ok: false,
        answer: { error: "Input target changed while waiting; no input written." },
      };
    }
    if (args[0] === "send") {
      asked.push(args);
      return { ok: true, value: { ok: true } };
    }
    return st.rig(args, o);
  };
  const a = createRigArchitect({ rig: run, env: { HOME: home }, now: () => t, every: () => {} });
  const p = await a.propose("crew", {
    id: "p1",
    team: withBackup(),
    reason: { line: "The tester's work waits when it's down." },
  });
  assert.equal((await a.accept("crew", "p1", { via: "click" }, p.proposal.hash)).ok, true);
  st.live.push({
    logicalId: "backup.dev-qa",
    session: "backup-dev-qa@crew",
    runtime: "claude-code",
  });
  st.live.find((s) => s.logicalId === "dev.qa").sessionStatus = "exited";
  // Gone for 11 minutes with only the notice open: nothing for a backup.
  await a.watchBackups();
  t += 11 * 60_000;
  await a.watchBackups();
  assert.equal(asked.length, 0, "a notice alone isn't work waiting");
  // Then real work waits: it moves, the backup comes up, and the record says 2 moved and that it started.
  waiting = [notice, { qitemId: "q1" }, { qitemId: "q2" }];
  await a.watchBackups();
  const m = (await a.architect()).moves;
  assert.equal(m.length, 1);
  assert.deepEqual([m[0].moved, m[0].started, m[0].why], [2, true, undefined]);
  assert.match(
    asked.find((x) => x[0] === "send")[2],
    /2 request\(s\) moved, and the backup started/,
  );
  fs.rmSync(home, { recursive: true, force: true });
});

// The backup watcher's cases: each owner and team state, and each failure, on the same staged rig.
async function backupRig({ launch = "up", move = "ok" } = {}) {
  const { createRigArchitect } = await import("../architect.mjs");
  const st = stageRig();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-backup3-"));
  const w = {
    t: Date.parse("2027-01-07T12:00:00Z"),
    asked: [],
    seq: [],
    waiting: [{ qitemId: "q1" }],
    launch,
    move,
    home,
    st,
  };
  const run = async (args, o) => {
    w.seq.push(args.slice(0, 2).join(" "));
    // As Core 0.8.6 answers: move-work, its dry run too, needs a sender outside a managed seat, and says why in `message`.
    if (args[0] === "seat" && args[1] === "move-work" && !args.includes("--operator")) {
      w.asked.push(["refused", ...args]);
      return {
        ok: false,
        answer: {
          ok: false,
          code: "actor_required",
          message:
            "Sender identity is required; pass --operator <address> when running outside a managed seat.",
        },
      };
    }
    if (args[0] === "queue" && args[1] === "list") {
      w.asked.push(args);
      return { ok: true, value: w.waiting };
    }
    if (args[0] === "seat" && args[1] === "move-work" && args.includes("--dry-run") && w.dry) {
      w.asked.push(["dry-run"]);
      return w.dry();
    }
    if (args[0] === "seat" && args[1] === "move-work" && args.includes("--dry-run")) w.onDry?.();
    if (args[0] === "seat" && args[1] === "move-work" && args.includes("--dry-run"))
      return {
        ok: true,
        value: {
          source: { nodeId: "n-src" },
          destination: { nodeId: "n-dst" },
          members: w.waiting
            .filter((r) => !String(r.qitemId).startsWith("qitem-roster-ready-"))
            .map((r) => ({ qitemId: r.qitemId, action: { kind: "move" } })),
          jobs: [],
          omitted: [],
        },
      };
    if (args[0] === "seat" && args[1] === "move-work") {
      w.asked.push(args);
      if (w.move === "skips")
        return {
          ok: true,
          value: {
            ok: true,
            outcomes: w.waiting.map((r) => ({ qitemId: r.qitemId, outcome: "skipped" })),
          },
        };
      if (w.move !== "ok")
        return { ok: false, answer: { error: "seat move-work: unknown command" } };
      const n = w.waiting.length;
      w.waiting = [];
      return { ok: true, value: { ok: true, moved: n } };
    }
    if (args[0] === "launch") {
      w.asked.push(args);
      if (w.launch !== "up") return { ok: false, answer: { error: "no sign-in for this runtime" } };
      w.onLaunch?.();
      Object.assign(
        st.live.find((s) => s.logicalId === "backup.dev-qa"),
        { sessionStatus: "running", activityState: { display: "idle" } },
      );
      return { ok: true, value: { ok: true } };
    }
    if (args[0] === "send") {
      w.asked.push(args);
      if (w.sendFails > 0) {
        w.sendFails--;
        return { ok: false, detail: "rig send failed" };
      }
      return { ok: true, value: { ok: true } };
    }
    return st.rig(args, o);
  };
  w.a = createRigArchitect({ rig: run, env: { HOME: home }, now: () => w.t, every: () => {} });
  // A provider restart: a new one on the same files.
  w.restart = () =>
    (w.a = createRigArchitect({ rig: run, env: { HOME: home }, now: () => w.t, every: () => {} }));
  const p = await w.a.propose("crew", {
    id: "p1",
    team: withBackup(),
    reason: { line: "The tester's work waits when it's down." },
  });
  assert.equal((await w.a.accept("crew", "p1", { via: "click" }, p.proposal.hash)).ok, true);
  st.live.push({
    logicalId: "backup.dev-qa",
    session: "backup-dev-qa@crew",
    runtime: "claude-code",
  });
  for (const s of st.live)
    if (s.logicalId !== "backup.dev-qa")
      Object.assign(s, { sessionStatus: "running", activityState: { display: "idle" } });
  w.qa = st.live.find((s) => s.logicalId === "dev.qa");
  w.gone = async (mins = 11) => {
    await w.a.watchBackups();
    w.t += mins * 60_000;
    await w.a.watchBackups();
  };
  w.count = (verb) => w.asked.filter((x) => x[0] === verb || x[1] === verb).length;
  w.done = () => fs.rmSync(home, { recursive: true, force: true });
  return w;
}

test("a team the person stopped never starts its backups, and an owner stopped on purpose keeps its work", async () => {
  const w = await backupRig();
  // The whole team stopped (for the night, or a machine back with its seats down): nothing starts.
  for (const s of w.st.live) if (s.logicalId !== "backup.dev-qa") s.sessionStatus = "exited";
  await w.gone(30);
  assert.equal(w.count("launch") + w.count("move-work"), 0, "a stopped team isn't an owner gone");
  // The team runs, and the person stops the tester on purpose: its work waits for them.
  for (const s of w.st.live) if (s.logicalId !== "backup.dev-qa") s.sessionStatus = "running";
  Object.assign(w.qa, { sessionStatus: "exited", intentionallyStopped: true });
  await w.gone(30);
  assert.equal(w.count("launch") + w.count("move-work"), 0, "stopped on purpose isn't gone");
  // The tester exits on its own: now it's gone, and its work moves.
  w.qa.intentionallyStopped = false;
  await w.gone(11);
  assert.equal(w.count("move-work"), 1);
  assert.ok(
    w.asked.find((x) => x[0] === "queue").includes("--all-rigs"),
    "the owner's rows are read across rigs",
  );
  w.done();
});

test("a move that fails is said once and tried again later; a backup that can't start gets no work, and is tried again later", async () => {
  const w = await backupRig({ move: "fails" });
  w.qa.sessionStatus = "exited";
  await w.gone(11);
  await w.a.watchBackups();
  await w.a.watchBackups();
  assert.equal(w.count("move-work"), 1, "not every tick");
  assert.equal(w.count("send"), 1, "the architect is told once");
  let m = (await w.a.architect()).moves;
  assert.deepEqual([m.length, m[0].failed, m[0].moved], [1, "move", 0]);
  w.move = "ok";
  w.t += 31 * 60_000;
  await w.a.watchBackups();
  assert.equal(w.count("move-work"), 2, "tried again after the wait");
  w.done();

  const v = await backupRig({ launch: "fails" });
  v.qa.sessionStatus = "exited";
  await v.gone(11);
  await v.a.watchBackups();
  assert.equal(v.count("launch"), 1);
  assert.equal(v.count("move-work"), 0, "no work moves to a backup that isn't up");
  m = (await v.a.architect()).moves;
  assert.deepEqual([m.length, m[0].failed, m[0].why], [1, "start", "no sign-in for this runtime"]);
  v.launch = "up";
  v.t += 31 * 60_000;
  await v.a.watchBackups();
  assert.deepEqual(
    [v.count("launch"), v.count("move-work")],
    [2, 1],
    "started on the retry, then the work moves",
  );
  v.done();
});

test("two passes at once move and start once", async () => {
  const w = await backupRig();
  w.qa.sessionStatus = "exited";
  await w.a.watchBackups();
  w.t += 11 * 60_000;
  await Promise.all([w.a.watchBackups(), w.a.watchBackups()]);
  assert.deepEqual([w.count("launch"), w.count("move-work")], [1, 1]);
  w.done();
});

test("the numbers before a change are read before it runs, on the rig as it was", async () => {
  const w = await backupRig();
  const firstRead = w.seq.indexOf("queue list"),
    change = w.seq.findIndex((x) => x.startsWith("import"));
  assert.ok(firstRead >= 0 && change > firstRead, `read at ${firstRead}, change at ${change}`);
  w.done();
});

test("a stopped owner with work waiting is marked, a backup pod with a dash is matched whole, and a bad moves line drops only itself", async () => {
  const live = [
    ...seats.map((s) =>
      s.logicalId === "dev.qa"
        ? { ...s, state: { kind: "offline", stopped: true }, work: { assigned: 2 } }
        : { ...s, state: { kind: "idle" } },
    ),
    {
      logicalId: "backup-2.dev-qa",
      session: null,
      runtime: "claude-code",
      state: { kind: "unknown" },
    },
  ];
  const backups = [{ backup: "backup-2-dev-qa@crew", owner: "dev-qa@crew", ownerKey: "dev.qa" }];
  const t = markBackups(canvasOfRunning(RIG, live), backups, live);
  const pod = t.pods.find((p) => p.id === "backup-2");
  assert.equal(pod.standby, true);
  assert.equal(pod.members[0].backupFor, "dev.qa");
  assert.equal(t.states["backup-2.dev-qa"], "standby");
  assert.equal(t.pods.flatMap((p) => p.members).find((m) => m.id === "qa").stoppedWaiting, true);
  // Not stopped on purpose, or nothing waiting: not marked.
  const exited = live.map((s) =>
    s.logicalId === "dev.qa" ? { ...s, state: { kind: "offline" } } : s,
  );
  assert.equal(
    markBackups(canvasOfRunning(RIG, exited), backups, exited)
      .pods.flatMap((p) => p.members)
      .find((m) => m.id === "qa").stoppedWaiting,
    undefined,
  );

  const w = await backupRig();
  w.qa.sessionStatus = "exited";
  await w.gone(11);
  fs.appendFileSync(
    path.join(w.home, ".openrig", "rig-architect", "crew", "moves.jsonl"),
    '{"at": cut short\n',
  );
  assert.equal((await w.a.architect()).moves.length, 1, "the good move still shows");
  w.done();
});

test("a backup is started only for work Core will move: none movable is said once in Core's reasons, and nothing starts", async () => {
  const w = await backupRig();
  w.dry = () => ({
    ok: true,
    value: {
      source: { nodeId: "n-src" },
      destination: { nodeId: "n-dst" },
      members: [{ qitemId: "q1", action: { kind: "skip", reason: "its wake is held" } }],
      jobs: [],
      omitted: [{ qitemId: "q9", state: "pending", reason: "a transfer is fenced" }],
    },
  });
  w.qa.sessionStatus = "exited";
  await w.gone(11);
  await w.a.watchBackups();
  assert.deepEqual([w.count("launch"), w.count("move-work")], [0, 0], "no start and no apply");
  assert.equal(w.count("send"), 1, "said once");
  const m = (await w.a.architect()).moves;
  assert.deepEqual(
    [m.length, m[0].failed, m[0].why],
    [1, "none", "its wake is held; a transfer is fenced"],
  );
  w.done();
});

test("the apply moves exactly the dry run's plan; a running backup Core can't read the activity of isn't started again", async () => {
  const w = await backupRig();
  w.qa.sessionStatus = "exited";
  await w.gone(11);
  const apply = w.asked.find((x) => x[1] === "move-work");
  assert.ok(apply.includes("--plan"), "applied with --plan");
  assert.ok(!apply.includes("--dry-run"));
  // The backup runs, but Core reads no activity for it: it's up by its session, so new work moves with no second start.
  Object.assign(
    w.st.live.find((s) => s.logicalId === "backup.dev-qa"),
    { sessionStatus: "running", activityState: {} },
  );
  w.waiting = [{ qitemId: "q5" }];
  await w.a.watchBackups();
  assert.deepEqual([w.count("launch"), w.count("move-work")], [1, 2]);
  w.done();
});

test("a move that fails after the backup started says the backup is running with nothing to do", async () => {
  const w = await backupRig({ move: "fails" });
  w.qa.sessionStatus = "exited";
  await w.gone(11);
  const m = (await w.a.architect()).moves;
  assert.deepEqual([m[0].failed, m[0].running], ["move", true]);
  assert.match(w.asked.find((x) => x[0] === "send")[2], /the backup is running with nothing to do/);
  w.done();
});

test("a pod's shrink that finds it already gone ran (pod_not_found is what it was for); any other refusal stops the steps", async () => {
  const shrink = { verb: "shrink", rigId: RIG_ID, pod: "backup", key: "backup" };
  const gone = await applySteps([shrink], {
    rig: RIG,
    run: async () => ({
      ok: false,
      answer: { ok: false, code: "pod_not_found", error: "Pod 'backup' not found" },
    }),
    dir: fs.mkdtempSync(path.join(os.tmpdir(), "ra-shrink-")),
  });
  assert.equal(gone.ok, true);
  const refused = await applySteps([shrink], {
    rig: RIG,
    run: async () => ({ ok: false, answer: { ok: false, code: "rig_busy", error: "busy" } }),
    dir: fs.mkdtempSync(path.join(os.tmpdir(), "ra-shrink-")),
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.ran[0].why, "busy");
});

test("a removed seat comes back on Undo on the model it ran on", () => {
  const pinned = seats.map((s) =>
    s.logicalId === "dev.qa" ? { ...s, modelPin: "claude-haiku-5-5" } : s,
  );
  const p = planSteps({
    rig: RIG,
    rigId: RIG_ID,
    now,
    next: withPods([
      now.pods[0],
      { ...now.pods[1], members: now.pods[1].members.filter((m) => m.id !== "qa") },
    ]),
    seats: pinned,
    agents,
    specs,
  });
  assert.equal(p.ok, true, p.why);
  const back = inverseSteps(p.steps, { rigId: RIG_ID });
  assert.equal(back.steps.find((x) => x.verb === "add").member.model, "claude-haiku-5-5");
});

test("the chart's marks: an accepted change still in place stays marked however many undos and failed tries came after it", async () => {
  const { createRigArchitect } = await import("../architect.mjs");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-inplace-"));
  const env = { HOME: home };
  const f = teamFiles(path.join(home, ".openrig", "rig-architect"), "crew");
  // 1 accepted and kept; then an accepted change, its undo, another and its undo, and a failed try: 5 versions after it.
  f.record({ at: "2027-01-01T10:00:00Z", proposal: "p1", ok: true, steps: [] });
  f.record({ at: "2027-01-02T10:00:00Z", proposal: "p2", ok: true, undone: 3, steps: [] });
  f.record({ at: "2027-01-02T11:00:00Z", undoes: 2, ok: true, steps: [] });
  f.record({ at: "2027-01-03T10:00:00Z", proposal: "p3", ok: true, undone: 5, steps: [] });
  f.record({ at: "2027-01-03T11:00:00Z", undoes: 4, ok: true, steps: [] });
  f.record({ at: "2027-01-04T10:00:00Z", proposal: "p4", ok: false, steps: [] });
  const a = createRigArchitect({
    rig: async () => ({ ok: true, value: [] }),
    env,
    every: () => {},
  });
  const r = a.proposal("crew");
  assert.equal(r.versions.length, 5, "the page's last five");
  assert.ok(!r.versions.some((v) => v.proposal === "p1"), "the kept change isn't among them");
  assert.deepEqual(
    r.inPlace.map((v) => v.proposal),
    ["p1"],
    "but it is among the changes still in place, so the chart marks it",
  );
  fs.rmSync(home, { recursive: true, force: true });
});

test("the backup's plan names its sender, as Core requires, and a refusal says Core's own reason", async () => {
  const w = await backupRig();
  w.qa.sessionStatus = "exited";
  await w.gone(11);
  assert.equal(
    w.asked.filter((x) => x[0] === "refused").length,
    0,
    "neither the plan nor the move was refused",
  );
  assert.equal(w.count("move-work"), 1, "the move ran");
  w.done();
  // A move Core refuses: the card and the architect get its words, not just an exit code.
  const v = await backupRig();
  v.dry = () => ({
    ok: false,
    answer: { ok: false, code: "seat_busy", message: "The seat is being moved already." },
  });
  v.qa.sessionStatus = "exited";
  await v.gone(11);
  const m = (await v.a.architect()).moves;
  assert.equal(m.at(-1).why, "The seat is being moved already.");
  v.done();
});

test("a backup whose owner this same change removes is refused: it could never take over", () => {
  const next = withBackup();
  const removed = {
    ...next,
    pods: next.pods.map((p) =>
      p.id === "dev" ? { ...p, members: p.members.filter((m) => m.id !== "qa") } : p,
    ),
  };
  const r = plan(removed);
  assert.equal(r.ok, false);
  assert.match(r.why, /backs up dev\.qa, which this change removes, so it could never take over/);
  assert.equal(plan(withBackup()).ok, true, "a kept owner is fine");
});

test("every rig is looked at: a backup rig after fifty others is still watched", async () => {
  const w = await backupRig();
  for (let i = 0; i < 55; i++)
    fs.mkdirSync(
      path.join(w.home, ".openrig", "rig-architect", `aa-old-${String(i).padStart(2, "0")}`),
      { recursive: true },
    );
  w.qa.sessionStatus = "exited";
  await w.gone(11);
  assert.equal(w.count("move-work"), 1, "crew, after 55 others, is checked");
  w.done();
});

test("a handover's notice that didn't go is sent again on the next pass, once, with no second handover", async () => {
  const w = await backupRig();
  w.sendFails = 1;
  w.qa.sessionStatus = "exited";
  await w.gone(11);
  assert.deepEqual([w.count("move-work"), w.count("send")], [1, 1], "moved, and the notice failed");
  await w.a.watchBackups();
  assert.deepEqual([w.count("move-work"), w.count("send")], [1, 2], "sent again, no second move");
  await w.a.watchBackups();
  assert.equal(w.count("send"), 2, "once");
  w.done();
});

test("an owner back during the plan starts nothing; back during the start moves nothing", async () => {
  const w = await backupRig();
  w.qa.sessionStatus = "exited";
  w.onDry = () =>
    Object.assign(w.qa, { sessionStatus: "running", activityState: { display: "idle" } });
  await w.gone(11);
  assert.deepEqual([w.count("launch"), w.count("move-work")], [0, 0], "back during the plan");
  w.done();

  const v = await backupRig();
  v.qa.sessionStatus = "exited";
  v.onLaunch = () =>
    Object.assign(v.qa, { sessionStatus: "running", activityState: { display: "idle" } });
  await v.gone(11);
  assert.deepEqual([v.count("launch"), v.count("move-work")], [1, 0], "back during the start");
  v.done();
});

test("an apply that moves nothing is said once, with the backup running, and held", async () => {
  const w = await backupRig({ move: "skips" });
  w.qa.sessionStatus = "exited";
  await w.gone(11);
  await w.a.watchBackups();
  assert.equal(w.count("move-work"), 1, "held, not tried every pass");
  const m = (await w.a.architect()).moves;
  assert.deepEqual([m.length, m[0].failed, m[0].running], [1, "none", true]);
  w.done();
});

test("a first look long after a change keeps its day-3 and day-7 checkpoints as missed, with no read and no comparison", async () => {
  const w = await backupRig();
  const reads = () => w.seq.filter((x) => x === "queue list").length;
  const before = reads();
  w.t += 30 * 86_400_000;
  const o = (await w.a.outcomes("crew")).outcomes.at(-1);
  assert.equal(reads(), before, "no read for a missed checkpoint");
  assert.deepEqual(o.measured.missed, [3, 7]);
  assert.equal(o.change, undefined);
  w.done();
});

test("a notice that didn't go survives a restart: it's kept in the handover's record and sent once from there", async () => {
  const w = await backupRig();
  w.sendFails = 1;
  w.qa.sessionStatus = "exited";
  await w.gone(11);
  assert.deepEqual([w.count("move-work"), w.count("send")], [1, 1], "moved, and the notice failed");
  w.restart();
  await w.a.watchBackups();
  assert.deepEqual(
    [w.count("move-work"), w.count("send")],
    [1, 2],
    "the new provider sends it, with no second move",
  );
  w.restart();
  await w.a.watchBackups();
  assert.equal(w.count("send"), 2, "told once: marked in the record");
  const m = (await w.a.architect()).moves;
  assert.equal(m.length, 1, "the card shows the handover, never the told mark");
  w.done();
});
