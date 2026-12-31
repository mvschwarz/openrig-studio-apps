// "Build me the roads" in Context Architect: the missing roads worth building for one agent, each checked, written together on one
// Accept (one write per file, each file checked), and taken back with one Undo.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Roads } from "../providers/studio-context-architect/roads-read.mjs";
import {
  Proposals,
  gaps,
  homeFor,
  MANY_MAX,
  sureMove,
} from "../providers/studio-context-architect/roads-write.mjs";
import { ARCHITECT_SEAT, ASK_ROAD } from "../providers/studio-context-architect/architect.mjs";

/** A team whose builder misses four things: a moved file, a guide named without a way in, and two folders nothing leads to. */
async function setup() {
  const top = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ca-many-"));
  const project = path.join(top, "work", "acme"),
    topo = path.join(top, "topology"),
    lib = path.join(top, "library", "team");
  const w = (p, t) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, t);
  };
  w(path.join(project, "project.yaml"), "id: acme\n");
  const first = path.join(project, "seats", "builder", "CLAUDE.md");
  w(
    first,
    "# builder\n\nThe project: `../../SPEC.md`.\nMessages: see `team-messaging-guide`.\nBefore a handover: `../../notes/old/handoff-checklist.md`.\n",
  );
  const spec = path.join(project, "SPEC.md");
  w(spec, "# Acme\n\nWhat we build.\n");
  w(path.join(project, "docs", "team-messaging-guide.md"), "# Sending messages\n");
  w(path.join(project, "notes", "deep", "handoff-checklist.md"), "# Handoff checklist\n");
  w(
    path.join(project, "guides", "README.md"),
    "# Guides\n\n- [Deploying](deploying.md)\n- [More](sub/README.md)\n",
  );
  w(path.join(project, "guides", "deploying.md"), "# Deploying\n");
  w(
    path.join(project, "guides", "sub", "README.md"),
    "# More guides\n\n- [Rollback](rollback.md)\n",
  );
  w(path.join(project, "guides", "sub", "rollback.md"), "# Rollback\n");
  w(path.join(project, "playbooks", "README.md"), "# Playbooks\n\n- [Incidents](incidents.md)\n");
  w(path.join(project, "playbooks", "incidents.md"), "# Incidents\n");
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
  return {
    project,
    first,
    spec,
    read: () =>
      new Roads({ run, runText: async () => ({ ok: true, text: topo }) }).read({
        session: "builder@acme",
      }),
    R,
  };
}
const home = (f) => (f.startsWith("~/") ? path.join(os.homedir(), f.slice(2)) : f);
const asked = (g) => ({
  file: home(g.file),
  ...(g.replaceLine ? { replaceLine: g.replaceLine } : { afterLine: g.afterLine }),
  text: g.text,
  why: g.why,
});

test("the gaps: a moved file's sign fixed, a sign given its way in, and a road to each dark folder's index, most useful first", async () => {
  const s = await setup();
  const v = await s.read();
  const g = gaps(v);
  assert.equal(g.ok, true);
  const by = Object.fromEntries(
    g.roads.map((r) => [
      path.basename(path.dirname(home(r.to))) + "/" + path.basename(home(r.to)),
      r,
    ]),
  );
  // The moved file: the sign's own line, fixed to where it is now.
  const fix = by["deep/handoff-checklist.md"];
  assert.equal(fix.kind, "fix");
  assert.equal(home(fix.file), s.first);
  assert.equal(fix.replaceLine, 5);
  assert.match(fix.text, /notes\/deep\/handoff-checklist\.md/);
  // The guide named without a way in: the same line, with the way in beside the name.
  const sign = by["docs/team-messaging-guide.md"];
  assert.equal(sign.kind, "sign");
  assert.equal(sign.replaceLine, 4);
  assert.match(sign.text, /team-messaging-guide` \(`.*docs\/team-messaging-guide\.md`\)/);
  // A dark folder: a road to its index, at the end of the nearest reached file above it (the project's SPEC, not the agent's own file).
  const guides = by["guides/README.md"];
  assert.equal(guides.kind, "road");
  assert.equal(home(guides.file), s.spec);
  assert.equal(guides.afterLine, null);
  assert.match(guides.text, /^- Guides: read `guides\/README\.md`\.$/);
  // Its index brings the whole folder, its sub-folder too: that one isn't offered again.
  assert.equal(guides.gained, 4);
  assert.equal(by["sub/README.md"], undefined);
  assert.equal(by["playbooks/README.md"].gained, 2);
  // Most useful first; each place once.
  const gained = g.roads.map((r) => r.gained);
  assert.deepEqual(
    gained,
    [...gained].sort((a, b) => b - a),
  );
  assert.equal(new Set(g.roads.map((r) => r.to)).size, g.roads.length);
  assert.equal(gaps(v, { max: 2 }).roads.length, 2);
  // Where a road goes, when nothing names its place: the nearest reached file above it.
  assert.equal(homeFor(v, path.join(s.project, "guides", "sub", "README.md")), s.spec);
});

test("propose-many checks each road, writes nothing, refuses a second change to one line, and says what they'd bring together", async () => {
  const s = await setup();
  const v = await s.read();
  const P = new Proposals();
  const before = [fs.readFileSync(s.first, "utf8"), fs.readFileSync(s.spec, "utf8")];
  const roads = gaps(v).roads.map(asked);
  const m = P.proposeMany(v, [
    ...roads,
    { file: s.first, replaceLine: 5, text: "- Before a handover: `../../SPEC.md`." },
    { file: "/etc/hosts.md", afterLine: null, text: "- x: read `SPEC.md`.", why: "no" },
  ]);
  assert.equal(m.ok, true);
  assert.equal(m.roads.length, roads.length + 2);
  assert.ok(m.roads.slice(0, roads.length).every((r) => r.ok && r.id && r.why));
  assert.equal(m.roads.at(-2).ok, false);
  assert.match(m.roads.at(-2).detail, /Another road in this list changes that line/);
  assert.equal(m.roads.at(-1).reason, "bad-request");
  assert.equal(m.roads.at(-1).why, "no");
  // Together: every file the gaps would bring, counted once.
  assert.equal(
    m.gained,
    gaps(v).roads.reduce((n, r) => n + r.gained, 0),
  );
  assert.deepEqual([fs.readFileSync(s.first, "utf8"), fs.readFileSync(s.spec, "utf8")], before);
  // Unticking one: what the rest bring.
  const ids = m.roads.filter((r) => r.ok).map((r) => r.id);
  assert.equal(P.gainOf(v, ids.slice(1)).gained, m.gained - m.roads[0].gained);
  assert.equal(P.gainOf(v, []).gained, 0);
  assert.equal(P.proposeMany(v, []).reason, "bad-request");
  assert.equal(P.proposeMany(v, Array(MANY_MAX + 1).fill(roads[0])).reason, "bad-request");
});

test("apply-many writes every accepted road, one write per file, then the map reaches them; undo-many takes them all back", async () => {
  const s = await setup();
  const v = await s.read();
  const P = new Proposals();
  const before = [fs.readFileSync(s.first, "utf8"), fs.readFileSync(s.spec, "utf8")];
  const m = P.proposeMany(v, gaps(v).roads.map(asked));
  const ids = m.roads.map((r) => r.id);
  const a = P.applyMany(ids);
  assert.equal(a.ok, true);
  assert.deepEqual(a.refused, []);
  assert.equal(a.written.length, ids.length);
  // Two fixed lines in the agent's file, two roads at the end of SPEC, each where it was shown.
  const first = fs.readFileSync(s.first, "utf8").split("\n");
  assert.match(first[3], /team-messaging-guide` \(`/);
  assert.match(first[4], /notes\/deep\/handoff-checklist\.md/);
  assert.equal(first.length, before[0].split("\n").length);
  const spec = fs.readFileSync(s.spec, "utf8");
  assert.match(
    spec,
    /^# Acme\n\nWhat we build\.\n- Guides: read `guides\/README\.md`\.\n- Playbooks: read `playbooks\/README\.md`\.\n$/,
  );
  for (const w of a.written) {
    const lines = fs.readFileSync(home(w.file), "utf8").split("\n");
    assert.equal(lines[w.line - 1], m.roads.find((r) => r.id === w.id).text);
  }
  const after = await s.read();
  assert.equal(after.reach.reached.size, v.reach.reached.size + m.gained);
  // Written once: again is refused, by road. One road alone can't be undone apart from the others.
  assert.ok(P.applyMany(ids).refused.every((r) => r.reason === "already"));
  assert.equal(P.undo(ids[0]).reason, "batch");
  const u = P.undoMany(a.batch);
  assert.equal(u.ok, true);
  assert.equal(u.restored.length, 2);
  assert.deepEqual([fs.readFileSync(s.first, "utf8"), fs.readFileSync(s.spec, "utf8")], before);
  assert.equal(P.undoMany(a.batch).reason, "not-found");
});

test("a file changed since its roads were proposed is refused with words, and the other files' roads still go on", async () => {
  const s = await setup();
  const v = await s.read();
  const P = new Proposals();
  const m = P.proposeMany(v, gaps(v).roads.map(asked));
  fs.appendFileSync(s.spec, "Someone else's line.\n");
  const a = P.applyMany(m.roads.map((r) => r.id));
  assert.equal(a.written.length, 2);
  assert.ok(a.written.every((w) => home(w.file) === s.first));
  assert.equal(a.refused.length, 2);
  assert.ok(a.refused.every((r) => r.reason === "changed" && /changed since/.test(r.detail)));
  // Undo puts back only what's as it was written.
  fs.appendFileSync(s.first, "Another edit.\n");
  const u = P.undoMany(a.batch);
  assert.deepEqual(u.restored, []);
  assert.equal(u.refused[0].reason, "changed");
});

// A Build's finer points: a moved file with a plain name, and a fresh read.
test("a moved file with a plain name of its own (permissions.md) is offered as a fix; a common name (README.md) in another folder isn't", async () => {
  const s = await setup();
  const w = (p, t) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, t);
  };
  fs.appendFileSync(s.first, "Permissions: see `permissions.md`.\nThe overview: `README.md`.\n");
  w(path.join(s.project, "notes", "permissions.md"), "# Permissions\n");
  const g = gaps(await s.read());
  const fix = g.roads.find(
    (r) => r.kind === "fix" && home(r.to).endsWith(path.join("notes", "permissions.md")),
  );
  assert.ok(fix, JSON.stringify(g.roads.map((r) => [r.kind, r.to])));
  assert.match(fix.text, /notes\/permissions\.md/);
  // Found by its name alone ("see permissions.md"): offered, but unticked, since a line can place a file in words ("in that folder").
  assert.equal(fix.tick, false);
  // And says it's a guess, for the person to judge.
  assert.match(
    fix.why,
    /^It names permissions\.md, and the only file of that name is notes\/permissions\.md\. Tick it if that's the one\.$/,
  );
  // Written with its folder (../../notes/old/handoff-checklist.md, gone): surely the moved file, so ticked.
  assert.equal(
    g.roads.find((r) => r.kind === "fix" && /handoff-checklist/.test(r.to)).tick,
    undefined,
  );
  assert.ok(
    !g.roads.some((r) => r.kind === "fix" && /README\.md$/.test(r.to)),
    "README.md names too many files to fix by its name alone",
  );
});

test("a Build reads the files as they are now, not a read from a minute ago", () => {
  const server = fs.readFileSync(
    new URL("../providers/studio-context-architect/context-architect-server.mjs", import.meta.url),
    "utf8",
  );
  const at = server.indexOf('case "/api/context-architect/road/gaps"');
  assert.ok(at > 0);
  assert.match(
    server.slice(at, at + 700),
    /forgetRoads\(JSON\.stringify\(rq\.query\)\)[^]*gaps\(await readRoads\(rq\.query\), \{ ask: await askOn\(\) \}\)/,
  );
  // The architect's list is checked on a store of its own, so its checks never push a person's open review out of theirs.
  assert.match(
    server,
    /const m = v\.ok \? new Proposals\(\)\.proposeMany\(v, kept\.list\.roads\) : v;/,
  );
  // Fresh means both caches: the minute-long read and the shared promise a second reader would get.
  const forget = server.slice(
    server.indexOf("function forgetRoads"),
    server.indexOf("// One read per key at a time"),
  );
  assert.match(forget, /lastRead\.delete\(k\);\s*shared\.delete\(k\);/);
  assert.match(forget, /lastRead\.clear\(\);[^]*shared\.delete\(key\)/);
  assert.doesNotMatch(server, /lastRead\.clear\(\);\s*\/\/ the next read/);
});

// Review of the batch: what a write that fails partway, a duplicate line, a guess and unsafe text do.
test("a file that can't be written refuses its own roads; the files written before it stay undoable", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root writes anywhere");
  const s = await setup();
  const v = await s.read();
  const P = new Proposals();
  const m = P.proposeMany(v, gaps(v).roads.map(asked));
  // The agent's own folder can't take a new file: writeWhole's temporary file fails there.
  fs.chmodSync(path.dirname(s.first), 0o555);
  try {
    const a = P.applyMany(m.roads.map((r) => r.id));
    assert.ok(a.batch, "the batch is kept for what landed");
    assert.ok(a.written.every((w) => home(w.file) === s.spec));
    assert.ok(
      a.refused.length &&
        a.refused.every((r) => r.reason === "unwritable" && /couldn't be written/.test(r.detail)),
    );
    // Said in a person's words, never an error code.
    for (const r of a.refused) {
      assert.match(r.detail, /no permission to change it/);
      assert.doesNotMatch(r.detail, /\bE[A-Z]{3,}\b/);
    }
    const before = fs.readFileSync(s.spec, "utf8");
    assert.notEqual(before, "# Acme\n\nWhat we build.\n");
    assert.equal(P.undoMany(a.batch).restored.length, 1);
    assert.equal(fs.readFileSync(s.spec, "utf8"), "# Acme\n\nWhat we build.\n");
  } finally {
    fs.chmodSync(path.dirname(s.first), 0o755);
  }
});

test("a road already in the file is refused: added again, replaced with itself, or twice in one list", async () => {
  const s = await setup();
  const P = new Proposals();
  const line = "The project: `../../SPEC.md`, its intent.";
  const one = P.propose(await s.read(), { file: s.first, afterLine: null, text: line });
  assert.ok(one.ok);
  // Twice in one list: the second is refused before anything is written.
  const m = P.proposeMany(await s.read(), [
    { file: s.first, afterLine: null, text: line },
    { file: s.first, afterLine: 1, text: ` ${line}` },
  ]);
  assert.deepEqual(
    m.roads.map((r) => r.ok),
    [true, false],
  );
  assert.match(m.roads[1].detail, /adds that line/);
  P.applyMany([one.id]);
  const v = await s.read();
  const again = P.propose(v, { file: s.first, afterLine: null, text: line });
  assert.equal(again.ok, false);
  assert.equal(again.detail, "That line is already in this file.");
  const at = fs.readFileSync(s.first, "utf8").split("\n").indexOf(line) + 1;
  const itself = P.propose(v, { file: s.first, replaceLine: at, text: line });
  assert.equal(itself.ok, false);
  assert.equal(itself.detail, "That line already says this.");
  // Refused in a list, a road still says where it would have gone, so the list names its line.
  const many = P.proposeMany(v, [
    { file: s.first, replaceLine: String(at), text: line },
    { file: s.first, afterLine: 2, text: line },
  ]);
  assert.deepEqual(
    many.roads.map((r) => [r.ok, r.replaceLine, r.afterLine]),
    [
      [false, at, null],
      [false, null, 2],
    ],
  );
});

test("two roads changing one line (3 and '03') are never both written: the second is refused", async () => {
  const s = await setup();
  const v = await s.read();
  const P = new Proposals();
  const one = P.propose(v, {
    file: s.first,
    replaceLine: 3,
    text: "The project: `../../SPEC.md`, its intent.",
  });
  const two = P.propose(v, {
    file: s.first,
    replaceLine: "03",
    text: "The project: `../../SPEC.md`, today.",
  });
  assert.ok(one.ok && two.ok);
  const a = P.applyMany([one.id, two.id]);
  assert.deepEqual(
    a.written.map((w) => w.id),
    [one.id],
  );
  assert.deepEqual(
    a.refused.map((r) => [r.id, r.reason]),
    [[two.id, "bad-request"]],
  );
  assert.match(fs.readFileSync(s.first, "utf8").split("\n")[2], /its intent/);
  // And proposeMany says so before anything is written.
  const m = P.proposeMany(await s.read(), [
    {
      file: s.first,
      replaceLine: 4,
      text: "Messages: see `team-messaging-guide` (`../../docs/team-messaging-guide.md`).",
    },
    { file: s.first, replaceLine: "04", text: "Messages: `../../docs/team-messaging-guide.md`." },
  ]);
  assert.equal(m.roads[1].ok, false);
});

test("a fix is ticked only when it's surely the moved file, decided by the server, so the agent's list gets the same answer", async () => {
  const s = await setup();
  const w = (p, t) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, t);
  };
  w(path.join(s.project, "setup", "FORMAT.md"), "# Format\n");
  w(path.join(s.project, "docs", "permissions.md"), "# Permissions\n");
  fs.appendFileSync(
    s.first,
    "Agents follow `./FORMAT.md` in that folder.\nRead `vendor-repo/permissions.md` in the other checkout.\n",
  );
  const v = await s.read();
  const g = gaps(v).roads;
  const by = (re) => g.find((r) => r.kind === "fix" && re.test(r.to));
  assert.equal(
    by(/handoff-checklist/).tick,
    undefined,
    "../../notes/old/x.md with notes/ there: surely moved",
  );
  assert.equal(by(/FORMAT\.md$/)?.tick, false, "./FORMAT.md: a guess");
  assert.equal(by(/permissions\.md$/)?.tick, false, "a folder that isn't here: a guess");
  // The agent sends them without tick: the server's answer is the same.
  const m = new Proposals().proposeMany(
    v,
    g.map((r) => ({
      file: home(r.file),
      replaceLine: r.replaceLine,
      afterLine: r.replaceLine ? null : r.afterLine,
      text: r.text,
    })),
  );
  const tickOf = (re) => m.roads.find((r) => r.ok && re.test(r.text))?.tick;
  assert.equal(tickOf(/notes\/deep\/handoff-checklist/), undefined);
  assert.equal(tickOf(/setup\/FORMAT\.md/), false);
  assert.equal(tickOf(/docs\/permissions\.md/), false);
});

test("a road keeps the file as it is: a BOM stays, a CRLF file with no last newline gets no stray \\r, and unsafe text is refused", async () => {
  const s = await setup();
  fs.writeFileSync(s.spec, "\uFEFF# Acme\r\n\r\nWhat we build.");
  const v = await s.read();
  const P = new Proposals();
  const p = P.propose(v, {
    file: s.spec,
    afterLine: null,
    text: "- Guides: read `guides/README.md`.",
  });
  assert.ok(p.ok, JSON.stringify(p));
  P.apply(p.id);
  assert.equal(
    fs.readFileSync(s.spec, "utf8"),
    "\uFEFF# Acme\r\n\r\nWhat we build.\r\n- Guides: read `guides/README.md`.",
  );
  for (const text of [
    "- x <!-- read `guides/README.md`",
    "- x ``` `guides/README.md`",
    "- x \u202e`guides/README.md`",
    "<!-- BEGIN OpenRig MANAGED BLOCK: x --> `guides/README.md`",
  ])
    assert.equal(P.propose(v, { file: s.spec, afterLine: null, text }).reason, "bad-request", text);
  // Never in front matter.
  fs.writeFileSync(s.spec, "---\nname: acme\n---\n# Acme\n");
  const fm = P.propose(await s.read(), {
    file: s.spec,
    afterLine: 0,
    text: "- Guides: read `guides/README.md`.",
  });
  assert.match(fm.detail, /front matter/);
});

test("a BOM stays at byte zero whether a road goes before line 1 or replaces it, and a tilde fence is refused", async () => {
  const s = await setup();
  const P = new Proposals();
  const dir = path.dirname(s.first);
  const line = "The project: `../../SPEC.md`, its intent.";
  const top = path.join(dir, "TOP.md"),
    first = path.join(dir, "FIRST.md");
  fs.writeFileSync(top, "\uFEFF# Agent\nline two\n");
  fs.writeFileSync(first, "\uFEFF# Agent\nline two\n");
  const m = P.proposeMany(await s.read(), [
    { file: top, afterLine: 0, text: line },
    { file: first, replaceLine: 1, text: line },
  ]);
  assert.deepEqual(
    m.roads.map((r) => r.ok),
    [true, true],
  );
  P.applyMany(m.roads.map((r) => r.id));
  // Red before: the BOM moved to line 2, or was lost with line 1.
  assert.equal(fs.readFileSync(top, "utf8"), `\uFEFF${line}\n# Agent\nline two\n`);
  assert.equal(fs.readFileSync(first, "utf8"), `\uFEFF${line}\nline two\n`);
  const fence = P.propose(await s.read(), {
    file: s.first,
    afterLine: 0,
    text: "~~~ read `../../SPEC.md`",
  });
  assert.equal(fence.ok, false);
  assert.match(fence.detail, /code fences/);
});

test("a fix's old folder is the nearest existing folder, never a file of that name; a list never pushes out its own proposals", async () => {
  const s = await setup();
  const v = await s.read();
  fs.writeFileSync(path.join(path.dirname(s.first), "old.md"), "# a file, not a folder\n");
  // Red before: existsSync took the file "old.md" as the folder it stopped at, so this guess was ticked as sure.
  assert.equal(sureMove(s.first, "old.md/permissions.md", v.roots), false);
  // 190 written records kept for their Undo, then a list of 60: every one of its proposals is still there to Add.
  const P = new Proposals();
  for (let i = 0; i < 190; i++)
    P.all.set(`done-${i}`, { id: `done-${i}`, applied: { before: "", sha: "", at: "", line: 1 } });
  const many = P.proposeMany(
    v,
    Array.from({ length: MANY_MAX }, (_, i) => ({
      file: s.first,
      afterLine: null,
      text: `The project: \`../../SPEC.md\`, note ${i}.`,
    })),
  );
  assert.ok(many.roads.every((r) => r.ok));
  // Red before: the oldest ten of this same list were gone, and Add refused them as not found.
  assert.ok(many.roads.every((r) => P.all.has(r.id)));
});

test("a written road keeps its Undo however many are written after it and however many are proposed", async () => {
  const s = await setup();
  const v = await s.read();
  const before = fs.readFileSync(s.first, "utf8");
  const P = new Proposals();
  const one = P.propose(v, {
    file: s.first,
    afterLine: null,
    text: "Guides: `../../guides/README.md`.",
  });
  assert.ok(one.ok);
  assert.ok(P.apply(one.id).ok);
  for (let i = 0; i < 210; i++)
    P.all.set(`done-${i}`, { id: `done-${i}`, applied: { before: "", sha: "", at: "", line: 1 } });
  assert.ok(
    P.propose(v, {
      file: s.first,
      afterLine: null,
      text: "Playbooks: `../../playbooks/README.md`.",
    }).ok,
  );
  // Red before: past KEEP written records the oldest went, this one with it, and its Undo said it wasn't written.
  assert.ok(P.undo(one.id).ok);
  assert.equal(fs.readFileSync(s.first, "utf8"), before);
});

test("gain counts one change per line, as Add does: two replacements of one line weigh as the first", async () => {
  const s = await setup();
  const v = await s.read();
  const P = new Proposals();
  // Each replacement of line 3 would bring its own folder; Add writes only the first.
  const one = P.propose(v, {
    file: s.first,
    replaceLine: 3,
    text: "The project: `../../SPEC.md`; guides: `../../guides/README.md`.",
  });
  const two = P.propose(v, {
    file: s.first,
    replaceLine: "03",
    text: "The project: `../../SPEC.md`; playbooks: `../../playbooks/README.md`.",
  });
  assert.ok(one.ok && two.ok);
  const first = P.gainOf(v, [one.id]);
  assert.ok(first.gained > 0);
  assert.notDeepEqual(P.gainOf(v, [two.id]), first);
  assert.deepEqual(P.gainOf(v, [one.id, two.id]), first);
  // A first change to the line that brings nothing still keeps the line: the second one's gain isn't counted.
  const none = P.propose(v, {
    file: s.first,
    replaceLine: 3,
    text: "The project: `../../SPEC.md`, its intent.",
  });
  assert.ok(none.ok);
  assert.deepEqual(P.gainOf(v, [none.id, two.id]), P.gainOf(v, [none.id]));
});

test("while the architect runs, the gaps say how to reach it, once, at the end of the agent's first file; only that exact line needs no file", async () => {
  const s = await setup();
  const P = new Proposals();
  const line = ASK_ROAD(ARCHITECT_SEAT);
  // Not while it isn't running (the server asks only then).
  assert.equal(
    gaps(await s.read()).roads.some((r) => r.kind === "ask"),
    false,
  );
  const g = gaps(await s.read(), { ask: true });
  const ask = g.roads.find((r) => r.kind === "ask");
  assert.ok(ask, "the road to the architect is offered");
  assert.equal(home(ask.file), s.first);
  assert.equal(ask.text, line);
  assert.equal(ask.afterLine, null);
  assert.equal(ask.gained, 0);
  assert.equal(ask.title, "the architect");
  // propose takes that exact line, though it leads to no file, and says so; it brings nothing.
  const p = P.propose(await s.read(), asked(ask));
  assert.equal(p.ok, true);
  assert.equal(p.ask, true);
  assert.equal(p.gained, 0);
  // Any other line that leads to no file is still refused.
  const other = P.propose(await s.read(), {
    file: s.first,
    afterLine: null,
    text: `- Ask someone: \`rig send ${ARCHITECT_SEAT} "hi"\`.`,
  });
  assert.equal(other.reason, "no-road");
  // Weighed with others it adds nothing, and writes once.
  const many = P.proposeMany(await s.read(), [
    asked(ask),
    ...g.roads
      .filter((r) => r.kind !== "ask")
      .slice(0, 1)
      .map(asked),
  ]);
  assert.ok(many.roads[0].ok);
  const a = P.applyMany(many.roads.filter((r) => r.ok).map((r) => r.id));
  assert.ok(a.written.length >= 1);
  assert.equal(
    fs
      .readFileSync(s.first, "utf8")
      .split("\n")
      .filter((l) => l.trim() === line).length,
    1,
  );
  // Its file now names the architect: it isn't offered again.
  assert.equal(
    gaps(await s.read(), { ask: true }).roads.some((r) => r.kind === "ask"),
    false,
  );
});

test("the road to the architect goes only where propose takes it: into a startup file really inside the project, and only ever added", async () => {
  const s = await setup();
  const P = new Proposals();
  const line = ASK_ROAD(ARCHITECT_SEAT);
  const text = fs.readFileSync(s.first, "utf8");
  // A startup file linked to a file outside the project: not offered (red before: offered, then refused by propose).
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ca-outside-"));
  fs.writeFileSync(path.join(outside, "CLAUDE.md"), text);
  fs.rmSync(s.first);
  fs.symlinkSync(path.join(outside, "CLAUDE.md"), s.first);
  assert.equal(
    gaps(await s.read(), { ask: true }).roads.some((r) => r.kind === "ask"),
    false,
  );
  // Linked to a file inside the project: offered, and propose takes it.
  const inner = path.join(path.dirname(s.first), "..", "..", "docs", "builder-start.md");
  fs.writeFileSync(inner, text);
  fs.rmSync(s.first);
  fs.symlinkSync(inner, s.first);
  const ask = gaps(await s.read(), { ask: true }).roads.find((r) => r.kind === "ask");
  assert.ok(ask, "offered into a startup file linked inside the project");
  assert.equal(P.propose(await s.read(), asked(ask)).ok, true);
  // In place of another line, it's refused (red before: it replaced a road and said it brought nothing).
  const over = P.propose(await s.read(), { file: s.first, replaceLine: 3, text: line });
  assert.equal(over.ok, false);
  assert.match(over.detail, /added, never put in place of another line/);
  fs.rmSync(outside, { recursive: true, force: true });
});
