// Context Architect's roads, as the provider reads them for one agent: where it starts (from `rig context seat`), the library and
// topology (from `rig`), and the answers a page uses: the summary, one road stop by stop, and what matches some words.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  Roads,
  roadQuery,
  startOf,
  DARK_PER_AREA,
} from "../providers/studio-context-architect/roads-read.mjs";
import { OLDER_CORE } from "../providers/studio-context-architect/context-read.mjs";
import { Proposals } from "../providers/studio-context-architect/roads-write.mjs";

function world() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "ca-read-"));
  const project = path.join(top, "work", "acme-app"),
    topo = path.join(top, "topology"),
    lib = path.join(top, "library", "team");
  const w = (p, t) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, t);
  };
  w(path.join(project, "project.yaml"), "id: acme\n");
  w(
    path.join(project, "seats", "builder", "CLAUDE.md"),
    "# builder\n\nThe project: `SPEC.md`. Lessons: `$(rig config get topology.root)/rigs/<rig>/seats/<seat>/LEARNED.md`.\n",
  );
  w(path.join(project, "SPEC.md"), "# Acme\n\nThe team guide: `rig context get team/guide.md`.\n");
  w(path.join(lib, "guide.md"), "# How we send messages\n\nUse the queue.\n");
  w(path.join(topo, "rigs", "acme", "seats", "builder", "LEARNED.md"), "# builder's lore\n");
  for (let i = 0; i < DARK_PER_AREA + 5; i++)
    w(path.join(project, "notes", `n${i}.md`), `# note ${i}\n`);
  return { top, project, topo, lib };
}

const stubs = (f, seatAnswer) => ({
  run: async (args) => {
    if (args[0] === "context" && args[1] === "list")
      return { ok: true, value: [{ relativePath: "team", name: "team", sourcePath: f.lib }] };
    if (args[0] === "context" && args[1] === "seat") return seatAnswer;
    return { ok: false, reason: "rig-error" };
  },
  runText: async () => ({ ok: true, text: f.topo }),
});

test("a request names an agent, or start files under the home folder", () => {
  assert.deepEqual(roadQuery(new URLSearchParams("session=builder@acme")), {
    ok: true,
    query: { session: "builder@acme" },
  });
  assert.equal(roadQuery(new URLSearchParams("session=bad name")).ok, false);
  assert.equal(roadQuery(new URLSearchParams("start=/etc/passwd.md")).ok, false);
  const home = os.homedir();
  const q = roadQuery(
    new URLSearchParams(`start=${home}/x/CLAUDE.md&rig=acme&seat=builder&pod=;rm`),
  );
  assert.deepEqual(q.query.bind, { rig: "acme", seat: "builder" });
});

test("where an agent starts comes from Core's own read; an older Core says so", async () => {
  const f = world();
  const guidance = path.join(f.project, "seats", "builder", "CLAUDE.md");
  const answer = {
    ok: true,
    value: {
      seat: {
        session: "builder@acme",
        logicalId: "dev.builder",
        rigName: "acme",
        cwd: path.dirname(guidance),
        runtime: "claude-code",
      },
      guidanceFile: guidance,
      pieces: [{ file: guidance }, { file: "/nope/missing.md" }],
    },
  };
  const s = await startOf("builder@acme", { run: stubs(f, answer).run });
  assert.deepEqual(s.trailheads, [guidance]);
  assert.deepEqual(s.bind, { rig: "acme", seat: "builder", pod: "dev" });
  const old = await startOf("builder@acme", {
    run: async () => ({ ok: false, unknownCommand: true }),
  });
  assert.equal(old.reason, OLDER_CORE);
});

test("one agent's roads: the summary, a road stop by stop, and a search", async () => {
  const f = world();
  const guidance = path.join(f.project, "seats", "builder", "CLAUDE.md");
  const answer = {
    ok: true,
    value: {
      seat: {
        session: "builder@acme",
        logicalId: "dev.builder",
        rigName: "acme",
        cwd: path.dirname(guidance),
        runtime: "claude-code",
      },
      guidanceFile: guidance,
      pieces: [],
    },
  };
  const R = new Roads(stubs(f, answer));
  const v = await R.read({ session: "builder@acme" });
  assert.equal(v.ok, true);
  assert.ok(v.roots.includes(f.project), "the project comes from the agent's working folder");
  const s = Roads.summary(v);
  assert.equal(s.counts.reached, 4); // its CLAUDE.md, SPEC, the team guide, its lore
  const notes = s.areas.find((a) => a.area.endsWith(path.join("acme-app", "notes")));
  assert.equal(notes.dark, DARK_PER_AREA + 5, "an area's count is whole");
  assert.equal(
    s.dots.filter((d) => d.area === notes.area).length,
    DARK_PER_AREA,
    "its dark dots are a sample",
  );
  const ride = Roads.ride(v, path.join(f.topo, "rigs", "acme", "seats", "builder", "LEARNED.md"));
  assert.equal(ride.reached, true);
  assert.equal(ride.stops.length, 2);
  const guide = Roads.ride(v, path.join(f.lib, "guide.md"));
  assert.deepEqual(
    guide.stops.map((x) => x.title),
    ["builder", "Acme", "How we send messages"],
  );
  // A pointer is written in the previous file, not in the destination beside it.
  // The architect must be able to quote the source file and line without guessing.
  for (let i = 1; i < guide.stops.length; i++) {
    assert.equal(guide.stops[i].via.from, guide.stops[i - 1].file);
  }
  const hits = Roads.find(v, "send messages");
  assert.equal(hits.hits[0].title, "How we send messages");
  assert.equal(hits.hits[0].step, 2);
  assert.equal(Roads.find(v, "a").ok, false);
});

test("where a road stops: the reached file that names the answer without a way in; a common name makes no sign", async () => {
  const f = world();
  fs.writeFileSync(
    path.join(f.project, "SPEC.md"),
    "# Acme\n\nThe team guide: `rig context get team/guide.md`. Messages: see `team-messaging-guide`.\n",
  );
  fs.mkdirSync(path.join(f.project, "notes", "deep"), { recursive: true });
  fs.writeFileSync(
    path.join(f.project, "notes", "deep", "team-messaging-guide.md"),
    "# Sending messages\n",
  );
  fs.writeFileSync(path.join(f.project, "notes", "deep", "README.md"), "# Readme\n");
  const guidance = path.join(f.project, "seats", "builder", "CLAUDE.md");
  const answer = {
    ok: true,
    value: {
      seat: {
        session: "builder@acme",
        logicalId: "dev.builder",
        rigName: "acme",
        cwd: path.dirname(guidance),
        runtime: "claude-code",
      },
      guidanceFile: guidance,
      pieces: [],
    },
  };
  const v = await new Roads(stubs(f, answer)).read({ session: "builder@acme" });
  const r = Roads.ride(v, path.join(f.project, "notes", "deep", "team-messaging-guide.md"));
  assert.equal(r.reached, false);
  assert.equal(r.sign.title, "Acme");
  assert.equal(r.sign.line, 3);
  assert.match(r.sign.when, /team-messaging-guide/);
  assert.equal(Roads.ride(v, path.join(f.project, "notes", "deep", "README.md")).sign, null);
});

test("one question, one verdict: it already knows; the sign is broken and the long way works; nothing written; a moved file, with its fix", async () => {
  const f = world();
  const w = (p, t) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, t);
  };
  const guidance = path.join(f.project, "seats", "builder", "CLAUDE.md");
  w(
    guidance,
    [
      "# builder",
      "",
      "You are the builder agent. The project: `SPEC.md`.",
      '- `rig send <session> "message"` sends a message to a peer\'s terminal.',
      "- One plain call at a time. See rig-safety for the method.",
      "",
    ].join("\n"),
  );
  w(
    path.join(f.project, "SPEC.md"),
    "# Acme\n\nThe team guide, for every agent: `rig context get team/guide.md`.\nBefore a handover: `notes/old/handoff-checklist.md`.\nStop by on Fridays; the kitchen is open late and the coffee is good, and we ask that you sign the permission sheet.\n",
  );
  w(path.join(f.lib, "guide.md"), "# How we work\n\nEach agent keeps safe: `rig-safety.md`.\n");
  w(
    path.join(f.lib, "rig-safety.md"),
    "# Why compound commands prompt for permission\n\nOne call each.\n",
  );
  w(path.join(f.project, "notes", "deep", "handoff-checklist.md"), "# Handoff checklist\n");
  const answer = {
    ok: true,
    value: {
      seat: {
        session: "builder@acme",
        logicalId: "dev.builder",
        rigName: "acme",
        cwd: path.dirname(guidance),
        runtime: "claude-code",
      },
      guidanceFile: guidance,
      pieces: [],
    },
  };
  const v = await new Roads(stubs(f, answer)).read({ session: "builder@acme" });

  const knows = Roads.ask(v, "how to message another agent");
  assert.equal(knows.verdict, "knows");
  assert.equal(knows.answer.line, 4);
  assert.match(knows.answer.text, /rig send/);

  const long = Roads.ask(v, "why compound commands prompt for permission");
  assert.equal(long.verdict, "long-way", JSON.stringify(long));
  assert.equal(long.sign.line, 5, "the sign in the first file names it without a way in");
  assert.deepEqual(
    long.stops.map((s) => s.title),
    ["builder", "Acme", "How we work", "Why compound commands prompt for permission"],
  );
  assert.deepEqual(
    long.signStops.map((s) => s.title),
    ["builder"],
    "the short road, as far as the sign",
  );
  assert.equal(long.fix.line, 5);
  assert.equal(
    long.fix.text,
    "- One plain call at a time. See rig-safety (`rig context get team/rig-safety.md`) for the method.",
    "the sign's fix writes its way in beside the name",
  );
  // A one-word question found mid-sentence is only maybe; a heading or a file's own name stays sure.
  assert.equal(Roads.ask(v, "coffee").verdict, "maybe");

  // Words far apart in one line are only maybe the answer: shown, with the line, never as a confident verdict.
  const maybe = Roads.ask(v, "why did it stop to ask permission");
  assert.equal(maybe.verdict, "maybe", JSON.stringify(maybe));
  assert.equal(maybe.answer.line, 5);

  const none = Roads.ask(v, "the recipe for a sourdough starter");
  assert.equal(none.verdict, "none", "never broken without a sign");
  assert.equal(none.answer, null);

  const moved = Roads.ask(v, "handoff checklist");
  assert.equal(moved.verdict, "sign-broken");
  assert.equal(moved.sign.line, 4);
  assert.deepEqual(
    [moved.fix.line, moved.fix.text],
    [4, "Before a handover: `notes/deep/handoff-checklist.md`."],
    "the one-line fix points at where the file is now",
  );
  // The road lists carry the same fix, and a moved file is a broken sign there too, never a name it couldn't follow. Only files the
  // agent reaches count: a note no road reaches can't mislead it.
  fs.writeFileSync(path.join(f.project, "notes", "n0.md"), "# note 0\n\nSee `gone/nowhere.md`.\n");
  const s = Roads.summary(await new Roads(stubs(f, answer)).read({ session: "builder@acme" }));
  assert.ok(!s.unclear.some((b) => b.written === "notes/old/handoff-checklist.md"));
  assert.ok(![...s.broken, ...s.unclear].some((b) => b.written === "gone/nowhere.md"));
  assert.equal(
    s.broken.find((b) => b.written === "notes/old/handoff-checklist.md").fix.to,
    path.join(f.project, "notes", "deep", "handoff-checklist.md").replace(os.homedir(), "~"),
  );
});

test("a skill given at start is told by its description: an answer in its body is one step out, never already known", async () => {
  const f = world();
  const skill = path.join(f.top, "skills", "shipping", "SKILL.md");
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, "# Shipping\n\nEvery release rides the weekly train.\n");
  const guidance = path.join(f.project, "seats", "builder", "CLAUDE.md");
  const answer = {
    ok: true,
    value: {
      seat: {
        session: "builder@acme",
        logicalId: "dev.builder",
        rigName: "acme",
        cwd: path.dirname(guidance),
        runtime: "claude-code",
      },
      guidanceFile: guidance,
      pieces: [{ file: guidance }, { file: skill }],
    },
  };
  const v = await new Roads(stubs(f, answer)).read({ session: "builder@acme" });
  assert.deepEqual(v.start, [guidance], "the skill isn't a start file");
  const a = Roads.ask(v, "weekly release train");
  assert.equal(a.verdict, "reached", JSON.stringify(a));
  assert.equal(a.steps, 1);
});

test("a sign inside an OpenRig managed block isn't fixed here: the page is told where it comes from, and propose refuses the line", async () => {
  const f = world();
  const guidance = path.join(f.project, "seats", "builder", "CLAUDE.md");
  fs.writeFileSync(
    guidance,
    [
      "# builder",
      "",
      "You are the builder agent. The project: `SPEC.md`.",
      "<!-- BEGIN OpenRig MANAGED BLOCK: openrig-start.md -->",
      "- One plain call at a time. See rig-safety for the method.",
      "<!-- END OpenRig MANAGED BLOCK: openrig-start.md -->",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(f.project, "SPEC.md"),
    "# Acme\n\nThe team guide, for every agent: `rig context get team/guide.md`.\n",
  );
  fs.writeFileSync(
    path.join(f.lib, "guide.md"),
    "# How we work\n\nEach agent keeps safe: `rig-safety.md`.\n",
  );
  fs.writeFileSync(
    path.join(f.lib, "rig-safety.md"),
    "# Why compound commands prompt for permission\n",
  );
  const answer = {
    ok: true,
    value: {
      seat: {
        session: "builder@acme",
        logicalId: "dev.builder",
        rigName: "acme",
        cwd: path.dirname(guidance),
        runtime: "claude-code",
      },
      guidanceFile: guidance,
      pieces: [],
    },
  };
  const v = await new Roads(stubs(f, answer)).read({ session: "builder@acme" });
  const long = Roads.ask(v, "why compound commands prompt for permission");
  assert.equal(long.verdict, "long-way");
  assert.deepEqual([long.fix.cant, long.fix.block], ["managed", "openrig-start.md"]);
  // A moved file named inside a block: no fix, and the sign's own line is still there to quote.
  fs.appendFileSync(
    guidance,
    "<!-- BEGIN OpenRig MANAGED BLOCK: team -->\nChecklist: `notes/old/handoff-checklist.md`.\n<!-- END OpenRig MANAGED BLOCK: team -->\n",
  );
  fs.mkdirSync(path.join(f.project, "notes", "deep"), { recursive: true });
  fs.writeFileSync(
    path.join(f.project, "notes", "deep", "handoff-checklist.md"),
    "# Handoff checklist\n",
  );
  const moved = Roads.ask(
    await new Roads(stubs(f, answer)).read({ session: "builder@acme" }),
    "handoff checklist",
  );
  assert.equal(moved.fix.cant, "managed");
  assert.match(moved.sign.when, /notes\/old\/handoff-checklist\.md/);
  const p = new Proposals().propose(v, {
    file: guidance,
    replaceLine: 5,
    text: "- One plain call. See rig-safety (`rig context get team/rig-safety.md`).",
  });
  assert.equal(p.reason, "managed");
  assert.equal(
    new Proposals().propose(v, {
      file: guidance,
      afterLine: 4,
      text: "- `rig context get team/rig-safety.md`",
    }).reason,
    "managed",
  );
  assert.equal(
    new Proposals().propose(v, {
      file: guidance,
      afterLine: 6,
      text: "- `rig context get team/rig-safety.md`",
    }).ok,
    true,
    "after the block is the team's own",
  );
});

test("on a real install the library's long lines don't hide the answer, and a line that only points to the answer is a sign", async () => {
  // A real install puts a big library one or two steps from every agent (what's new, the onboarding pages), full of long lines that
  // carry any two words somewhere. On a machine running OpenRig 0.8.6, one of them ("handoff-and-complete" early, "checklist" late) won
  // "handoff checklist" as a maybe, so the moved file's broken sign never showed. And a start file's own pointer ("…: `notes/x.md`")
  // read as "It already knows" while the answer was in the file it points to.
  const f = world();
  const w = (p, t) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, t);
  };
  const guidance = path.join(f.project, "seats", "builder", "CLAUDE.md");
  w(
    guidance,
    [
      "# builder",
      "",
      "You are the builder agent. The project: `SPEC.md`.",
      "- Before you hand work over, go through `notes/old/handoff-checklist.md`.",
      "- Questions about approval prompts and compound commands: `notes/approvals.md`.",
      "",
    ].join("\n"),
  );
  w(
    path.join(f.project, "SPEC.md"),
    "# Acme\n\nThe team guide, for every agent: `rig context get team/guide.md`.\n",
  );
  w(
    path.join(f.lib, "guide.md"),
    "# What changed\n\n**Agents' own text.** Prepared text can now come from a file in `handoff-and-complete` and its friends, and " +
      "in a long list of other places too, so nobody pastes it by hand; the refocus reminder no longer asks the agent to recite its " +
      "checklist.\n",
  );
  w(
    path.join(f.project, "notes", "deep", "handoff-checklist.md"),
    "# Handoff checklist\n\n1. Run the tests.\n",
  );
  w(
    path.join(f.project, "notes", "approvals.md"),
    "# Approvals\n\nA compound command can stop for an approval prompt even when each part is allowed: run one call at a time.\n",
  );
  const answer = {
    ok: true,
    value: {
      seat: {
        session: "builder@acme",
        logicalId: "dev.builder",
        rigName: "acme",
        cwd: f.project,
        runtime: "claude-code",
      },
      guidanceFile: guidance,
      pieces: [],
    },
  };
  const v = await new Roads(stubs(f, answer)).read({ session: "builder@acme" });

  // The library's loose line is nearer than the file named exactly, but it's only a maybe: the file wins, and its sign is broken.
  const moved = Roads.ask(v, "handoff checklist");
  assert.equal(moved.verdict, "sign-broken", JSON.stringify(moved.answer));
  assert.equal(moved.sign.line, 4);
  assert.equal(
    moved.fix.text,
    "- Before you hand work over, go through `../../notes/deep/handoff-checklist.md`.",
    "the fix is written from the sign's own folder",
  );

  // The start file's line names the file that answers: that's a road, one step, not "It already knows".
  const pointer = Roads.ask(v, "why do compound commands stop for an approval prompt");
  assert.equal(pointer.verdict, "reached", JSON.stringify(pointer.answer));
  assert.equal(pointer.steps, 1);
  assert.match(pointer.answer.file, /notes\/approvals\.md$/);
});
