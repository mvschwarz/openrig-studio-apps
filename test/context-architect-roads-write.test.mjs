// Building a road in Context Architect: a suggestion lands right after the sign that names the answer, a proposal says what it would
// bring onto the agent's map and writes nothing, Accept writes one line only if the file is as it was, and Undo puts the file back.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Roads } from "../providers/studio-context-architect/roads-read.mjs";
import {
  Proposals,
  suggest,
  LINE_MAX,
} from "../providers/studio-context-architect/roads-write.mjs";

async function setup() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "ca-write-"));
  const project = path.join(top, "work", "acme"),
    topo = path.join(top, "topology"),
    lib = path.join(top, "library", "team");
  const w = (p, t) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, t);
  };
  w(path.join(project, "project.yaml"), "id: acme\n");
  const first = path.join(project, "seats", "builder", "CLAUDE.md");
  w(first, "# builder\n\nThe project: `SPEC.md`.\nMessages: see `team-messaging-guide`.\n");
  w(path.join(project, "SPEC.md"), "# Acme\n");
  const guide = path.join(project, "docs", "team-messaging-guide.md");
  w(guide, "# Sending messages\n\nThe queue: [queue](queue.md).\n");
  w(path.join(project, "docs", "queue.md"), "# The queue\n");
  const run = async (args) => {
    if (args[1] === "list")
      return { ok: true, value: [{ relativePath: "team", name: "team", sourcePath: lib }] };
    return {
      ok: true,
      value: {
        seat: {
          session: "builder@acme",
          logicalId: "dev.builder",
          rigName: "acme",
          cwd: path.dirname(first),
          runtime: "claude-code",
        },
        guidanceFile: first,
        pieces: [],
      },
    };
  };
  const R = new Roads({ run, runText: async () => ({ ok: true, text: topo }) });
  return { project, first, guide, R, read: () => R.read({ session: "builder@acme" }) };
}

test("a suggested road goes right after the sign that names the answer, and says when and where", async () => {
  const s = await setup();
  const v = await s.read();
  const t = Roads.ride(v, s.guide);
  assert.equal(t.reached, false);
  const g = suggest(v, s.guide, t.sign);
  assert.equal(g.file, s.first);
  assert.equal(g.afterLine, 4);
  assert.match(g.text, /Sending messages/);
  assert.match(g.text, /docs\/team-messaging-guide\.md/);
});

test("propose writes nothing, refuses what isn't a road, and says what it would bring onto the map", async () => {
  const s = await setup();
  const v = await s.read();
  const P = new Proposals();
  const before = fs.readFileSync(s.first, "utf8");
  assert.equal(
    P.propose(v, { file: "/etc/hosts.md", text: "- x `SPEC.md`" }).reason,
    "bad-request",
  );
  assert.equal(P.propose(v, { file: s.first, text: "two\nlines" }).reason, "bad-request");
  assert.equal(
    P.propose(v, { file: s.first, text: "x".repeat(LINE_MAX + 1) }).reason,
    "bad-request",
  );
  assert.equal(
    P.propose(v, { file: s.first, text: "- see `nowhere/at-all.md`" }).reason,
    "no-road",
  );
  const g = suggest(v, s.guide, Roads.ride(v, s.guide).sign);
  const p = P.propose(v, g);
  assert.equal(p.ok, true);
  assert.equal(p.gained, 2, "the guide and the queue it links to come onto the map");
  assert.equal(p.onMap, true);
  assert.equal(fs.readFileSync(s.first, "utf8"), before, "nothing written yet");
});

test("Accept writes the one line where it was proposed; the road then arrives; Undo puts the file back", async () => {
  const s = await setup();
  const v = await s.read();
  const P = new Proposals();
  const before = fs.readFileSync(s.first, "utf8");
  const p = P.propose(v, suggest(v, s.guide, Roads.ride(v, s.guide).sign));
  const a = P.apply(p.id);
  assert.equal(a.ok, true);
  assert.equal(a.line, 5);
  const lines = fs.readFileSync(s.first, "utf8").split("\n");
  assert.equal(lines[4], p.text);
  assert.equal(lines.length, before.split("\n").length + 1);
  s.R.cache.clear();
  const v2 = await s.read();
  assert.equal(Roads.ride(v2, s.guide).reached, true, "the road now arrives");
  assert.equal(P.apply(p.id).already, true);
  assert.equal(P.undo(p.id).ok, true);
  assert.equal(fs.readFileSync(s.first, "utf8"), before);
});

test("a file changed meanwhile: Accept and Undo both refuse, and say so", async () => {
  const s = await setup();
  const v = await s.read();
  const P = new Proposals();
  const g = suggest(v, s.guide, Roads.ride(v, s.guide).sign);
  const p1 = P.propose(v, g);
  fs.appendFileSync(s.first, "someone else's line\n");
  assert.equal(P.apply(p1.id).reason, "changed");
  const v2 = await s.read();
  const p2 = P.propose(v2, g);
  assert.equal(P.apply(p2.id).ok, true);
  fs.appendFileSync(s.first, "and another\n");
  assert.equal(P.undo(p2.id).reason, "changed");
  assert.equal(P.apply("nope").reason, "not-found");
});

test("a fix takes the place of the line that points nowhere: one line replaced, the road arrives, Undo puts it back", async () => {
  const s = await setup();
  fs.appendFileSync(
    path.join(s.project, "SPEC.md"),
    "Messages: `docs/old/team-messaging-guide.md`.\n",
  );
  const v = await s.read();
  const ask = Roads.ask(v, "sending messages");
  assert.equal(ask.verdict, "sign-broken", JSON.stringify(ask));
  const P = new Proposals();
  const before = fs.readFileSync(path.join(s.project, "SPEC.md"), "utf8");
  assert.equal(
    P.propose(v, { file: ask.fix.file, replaceLine: 999, text: ask.fix.text }).reason,
    "bad-request",
  );
  const p = P.propose(v, { file: ask.fix.file, replaceLine: ask.fix.line, text: ask.fix.text });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.ok(p.gained >= 1);
  const a = P.apply(p.id);
  assert.equal(a.line, ask.fix.line);
  const after = fs.readFileSync(path.join(s.project, "SPEC.md"), "utf8");
  assert.equal(after.split("\n").length, before.split("\n").length, "replaced, not added");
  assert.match(after, /`docs\/team-messaging-guide\.md`/);
  assert.equal(P.undo(p.id).ok, true);
  assert.equal(fs.readFileSync(path.join(s.project, "SPEC.md"), "utf8"), before);
});

test("with no sign, a road goes in the agent's first file inside the project, by a path that holds in any copy of it", async () => {
  // A team's role guidance comes with OpenRig, outside the project, and is often the agent's last start file: a road suggested at its end
  // was refused ("a road goes in a Markdown file inside the project"), so the person couldn't build it. And a road written from the home
  // folder ("~/…/docs/x.md") breaks in every other copy of the project.
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "ca-write-"));
  const project = path.join(top, "work", "acme");
  const w = (p, t) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, t);
  };
  w(path.join(project, "project.yaml"), "id: acme\n");
  const first = path.join(project, "CLAUDE.md");
  w(first, "# acme\n\nThe project: `SPEC.md`.\n");
  w(path.join(project, "SPEC.md"), "# Acme\n");
  const steps = path.join(project, "docs", "release-steps.md");
  w(steps, "# Release steps\n\n1. Tag it.\n");
  const role = path.join(top, "openrig", "specs", "agents", "implementer", "guidance", "role.md");
  w(role, "# Implementer\n\nBuild the change.\n");
  const run = async (args) =>
    args[1] === "list"
      ? { ok: true, value: [] }
      : {
          ok: true,
          value: {
            seat: {
              session: "builder@acme",
              logicalId: "dev.builder",
              rigName: "acme",
              cwd: project,
              runtime: "claude-code",
            },
            guidanceFile: first,
            pieces: [{ file: first }, { file: role }],
          },
        };
  const R = new Roads({
    run,
    runText: async () => ({ ok: true, text: path.join(top, "topology") }),
  });
  const v = await R.read({ session: "builder@acme" });
  const t = Roads.ride(v, steps);
  assert.equal(t.reached, false);
  assert.equal(t.sign, null);
  const g = suggest(v, steps, null);
  assert.equal(g.file, first, "the project's own start file, not OpenRig's role guidance");
  assert.equal(g.text, "- Release steps: read `docs/release-steps.md`.");
  const p = new Proposals().propose(v, g);
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.ok(p.reaches.some((f) => f.endsWith("release-steps.md")));
});
