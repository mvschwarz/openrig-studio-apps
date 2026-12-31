// Context Architect's roads: what an agent can reach from the file it reads first, one road stop by stop, the roads that don't
// arrive, and what changed after a file moved. The fixture is shaped like a whole road: a trailhead that only points, a router
// skill, a one-line list of what's built, the project, the team's lessons, and a seat's own lore.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  broken,
  diff,
  fill,
  headingOf,
  listFiles,
  managedBlockAfter,
  managedBlockAt,
  memoFs,
  reach,
  refsIn,
  resolve,
  ride,
  scan,
  unclear,
} from "../providers/studio-context-architect/roads.mjs";

function fixture() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "ca-roads-"));
  const project = path.join(top, "project"),
    topo = path.join(top, "topology"),
    skills = path.join(top, "skills"),
    lib = path.join(top, "library");
  const w = (p, text) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  };
  w(
    path.join(project, "CLAUDE.md"),
    "# Start here\n\nLoad the `router` skill first.\n\nWhat your team learned: `LEARNED.md` in `$(rig config get topology.root)/rigs/<rig>/`.\n",
  );
  w(
    path.join(skills, "router", "SKILL.md"),
    "# Router\n\n## Here to build\nRead [what we've built](../../project/BUILT.md) first.\n\n## Here to review\nSee `review-guide`.\n",
  );
  w(
    path.join(project, "BUILT.md"),
    "# What we've built\n\n- Messaging: [messaging.md](docs/messaging.md)\n- Then the project: `SPEC.md`.\n",
  );
  w(
    path.join(project, "docs", "messaging.md"),
    "# Messaging\n\nHow agents send each other work.\n",
  );
  w(
    path.join(project, "SPEC.md"),
    "# What the project is for\n\nIts team learns in `rig context get team/lessons.md`.\n",
  );
  w(
    path.join(lib, "team", "lessons.md"),
    "# What the team has learned\n\nEach seat keeps its own lore: `seats/<seat>/LEARNED.md` under `$(rig config get topology.root)/rigs/<rig>/`.\n",
  );
  w(
    path.join(topo, "rigs", "acme", "LEARNED.md"),
    "# The acme team's lessons\n\nSeats: `$(rig config get topology.root)/rigs/<rig>/seats/<seat>/LEARNED.md`.\n",
  );
  w(
    path.join(topo, "rigs", "acme", "seats", "builder", "LEARNED.md"),
    "# builder's lore\n\nBefore you build a fix, search every branch for it first. I built a second one.\n",
  );
  w(path.join(project, "notes", "orphan.md"), "# Nobody points here\n");
  w(path.join(project, "docs", "old.md"), "# Old\n\nSee [the guide](guide.md).\n"); // guide.md doesn't exist
  return { top, project, topo, skills, lib };
}

function setup(f, { bind = { rig: "acme", seat: "builder" } } = {}) {
  const skills = new Map([["router", path.join(f.skills, "router", "SKILL.md")]]);
  const context = new Map([["team", path.join(f.lib, "team")]]);
  return {
    roots: [f.project, f.topo],
    skills,
    context,
    available: new Set(["router"]),
    bind,
    vars: { "$(rig config get topology.root)": f.topo },
  };
}

test("headings and the references a line makes", () => {
  assert.deepEqual(headingOf("## Here to build"), { level: 2, text: "Here to build" });
  assert.equal(headingOf("not a heading"), null);
  const refs = refsIn(
    "Read [x](a/b.md), then `rig context get team/lessons.md`, the `router` skill and `~/notes/`.",
  );
  assert.deepEqual(
    refs.map((r) => r.kind + ":" + r.written).sort(),
    ["context:team/lessons.md", "link:a/b.md", "path:~/notes/", "skill:router"].sort(),
  );
});

test("fill puts in the agent's own names and known values, and leaves the rest for patterns", () => {
  const env = { bind: { rig: "acme" }, vars: { "$(rig config get topology.root)": "/t" } };
  assert.equal(
    fill("`$(rig config get topology.root)/rigs/<rig>/seats/<seat>/`", env),
    "`/t/rigs/acme/seats/<seat>/`",
  );
});

test("the road runs from the trailhead through the router and the list to the seat's lore", () => {
  const f = fixture();
  const env = setup(f);
  const map = scan(env);
  const r = reach(map, [path.join(f.project, "CLAUDE.md")]);
  const lore = path.join(f.topo, "rigs", "acme", "seats", "builder", "LEARNED.md");
  const stops = ride(r, lore);
  assert.ok(stops, "the seat's lore is reached");
  // The shortest road: the trailhead names the team's lessons, which name each seat's lore.
  assert.deepEqual(
    stops.map((s) => path.relative(f.top, s.file)),
    [
      "project/CLAUDE.md",
      "topology/rigs/acme/LEARNED.md",
      "topology/rigs/acme/seats/builder/LEARNED.md",
    ],
  );
  assert.equal(stops[0].via, null);
  // A stop shows the line as written (what the agent reads), not with the names filled in.
  assert.match(stops[2].via.when, /seats\/<seat>\/LEARNED\.md/);
  // Messaging is on the road for an agent here to build: trailhead -> router -> what we've built -> messaging.
  const m = ride(r, path.join(f.project, "docs", "messaging.md"));
  assert.deepEqual(
    m.map((s) => path.relative(f.top, s.file)),
    [
      "project/CLAUDE.md",
      "skills/router/SKILL.md",
      "project/BUILT.md",
      "project/docs/messaging.md",
    ],
  );
  assert.match(m[1].via.when, /`router` skill/);
  assert.equal(m[3].via.line, 3);
  // The project and the team's lessons are on it too.
  assert.ok(r.reached.has(path.join(f.project, "SPEC.md")));
  assert.ok(r.reached.has(path.join(f.lib, "team", "lessons.md")));
  // What no road reaches.
  assert.ok(r.unreached.includes(path.join(f.project, "notes", "orphan.md")));
});

test("a different agent in the same seat rides the same road; another seat's lore isn't on it", () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.topo, "rigs", "acme", "seats", "reviewer"), { recursive: true });
  fs.writeFileSync(
    path.join(f.topo, "rigs", "acme", "seats", "reviewer", "LEARNED.md"),
    "# reviewer's lore\n",
  );
  const r = reach(scan(setup(f)), [path.join(f.project, "CLAUDE.md")]);
  assert.ok(r.reached.has(path.join(f.topo, "rigs", "acme", "seats", "builder", "LEARNED.md")));
  assert.ok(!r.reached.has(path.join(f.topo, "rigs", "acme", "seats", "reviewer", "LEARNED.md")));
});

test("broken roads: a full path that isn't there, and a skill this agent can't open; a relative name nobody can follow is apart", () => {
  const f = fixture();
  fs.writeFileSync(
    path.join(f.project, "docs", "gone.md"),
    `# Gone\n\nSee \`${path.join(f.project, "docs", "removed.md")}\`.\n`,
  );
  const env = setup(f);
  env.skills.set("review-guide", path.join(f.skills, "router", "SKILL.md")); // exists, but not on this agent's list
  const map = scan(env);
  const seen = broken(map)
    .map((x) => `${path.basename(x.from)}:${path.basename(x.written)}:${x.reason}`)
    .sort();
  assert.ok(seen.includes("gone.md:removed.md:missing"));
  assert.ok(seen.includes("SKILL.md:review-guide:not-available"));
  assert.ok(!seen.some((x) => x.startsWith("old.md:")), "a relative name isn't called broken");
  assert.deepEqual(
    unclear(map).map((x) => `${path.basename(x.from)}:${x.written}`),
    ["old.md:guide.md"],
  );
});

test("a name read from the folder the row named before it; a shortened path is no road; a skill named in plain words is one", () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.project, "missions", "launch", "slices", "02-collab"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(f.project, "missions", "launch", "slices", "02-collab", "SPEC.md"),
    "# Collab\n",
  );
  fs.writeFileSync(path.join(f.project, "missions", "launch", "SCORE.md"), "# Score\n");
  fs.writeFileSync(
    path.join(f.project, "INDEX.md"),
    "# Index\n\n- Slices: `missions/launch/slices/`, then `02-collab/SPEC.md`.\n- In `missions/launch/`:\n  `SCORE.md`, and `.../elsewhere/`.\n- For messages, the **team-messenger** skill.\n",
  );
  fs.writeFileSync(
    path.join(f.project, "CLAUDE.md"),
    fs.readFileSync(path.join(f.project, "CLAUDE.md"), "utf8") + "Index: `INDEX.md`.\n",
  );
  fs.mkdirSync(path.join(f.skills, "team-messenger"), { recursive: true });
  fs.writeFileSync(path.join(f.skills, "team-messenger", "SKILL.md"), "# Team messenger\n");
  const env = setup(f);
  env.skills.set("team-messenger", path.join(f.skills, "team-messenger", "SKILL.md"));
  env.available.add("team-messenger");
  const map = scan(env);
  const r = reach(map, [path.join(f.project, "CLAUDE.md")]);
  assert.ok(
    r.reached.has(path.join(f.project, "missions", "launch", "slices", "02-collab", "SPEC.md")),
    "read from the folder named earlier in the row",
  );
  assert.ok(
    r.reached.has(path.join(f.project, "missions", "launch", "SCORE.md")),
    "read from the folder the row above named",
  );
  assert.ok(
    r.reached.has(path.join(f.skills, "team-messenger", "SKILL.md")),
    "a skill named in plain words",
  );
  assert.ok(!map.roads.some((x) => x.written.startsWith("...")), "a shortened path isn't a road");
  assert.deepEqual(
    broken(map).filter((x) => x.from.endsWith("INDEX.md")),
    [],
  );
});

test("a renamed file: its road goes dark, and diff says so", () => {
  const f = fixture();
  const env = setup(f);
  const trail = [path.join(f.project, "CLAUDE.md")];
  const m1 = scan(env),
    r1 = reach(m1, trail);
  fs.renameSync(
    path.join(f.project, "docs", "messaging.md"),
    path.join(f.project, "docs", "messages.md"),
  );
  const m2 = scan(env),
    r2 = reach(m2, trail);
  const d = diff({ map: m1, reach: r1 }, { map: m2, reach: r2 });
  assert.deepEqual(
    d.wentDark.map((x) => x.written),
    ["docs/messaging.md"],
  );
  assert.ok(d.lost.includes(path.join(f.project, "docs", "messaging.md")));
  assert.ok(r2.unreached.includes(path.join(f.project, "docs", "messages.md")));
});

test("a context reference into a library folder, and a road that leads out of the roots isn't followed", () => {
  const f = fixture();
  const env = setup(f);
  assert.deepEqual(
    resolve({ kind: "context", written: "team/lessons.md" }, path.join(f.project, "SPEC.md"), env),
    { kind: "file", to: path.join(f.lib, "team", "lessons.md") },
  );
  assert.equal(
    resolve({ kind: "context", written: "nope/x.md" }, path.join(f.project, "SPEC.md"), env).reason,
    "unknown-context",
  );
  const out = resolve(
    { kind: "path", written: "/etc/hosts.md" },
    path.join(f.project, "SPEC.md"),
    env,
  );
  assert.equal(out.kind, "out");
});

test("the bound keeps a project's top-level files: breadth first", () => {
  const f = fixture();
  for (let i = 0; i < 30; i++) {
    fs.mkdirSync(path.join(f.project, "deep", `d${i}`), { recursive: true });
    fs.writeFileSync(path.join(f.project, "deep", `d${i}`, "x.md"), "# x\n");
  }
  const { files, truncated } = listFiles([f.project], {
    limits: { files: 8, fileBytes: 1e6, totalBytes: 1e8, lineChars: 2000 },
  });
  assert.equal(truncated, true);
  for (const top of ["BUILT.md", "CLAUDE.md", "SPEC.md"])
    assert.ok(files.includes(path.join(f.project, top)), top);
});

test("a second scan reuses unchanged files and rereads a changed one", () => {
  const f = fixture();
  const env = { ...setup(f), cache: new Map() };
  scan(env);
  const spec = path.join(f.project, "SPEC.md");
  const before = env.cache.get(spec);
  const built = env.cache.get(path.join(f.project, "BUILT.md"));
  fs.writeFileSync(
    spec,
    "# What the project is for\n\nNow it points at [messaging](docs/messaging.md).\n",
  );
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(spec, later, later);
  const map = scan(env);
  assert.equal(
    env.cache.get(path.join(f.project, "BUILT.md")),
    built,
    "an unchanged file isn't read again",
  );
  assert.notEqual(env.cache.get(spec), before, "a changed file is read again");
  assert.ok(map.roads.some((r) => r.from === spec && r.written === "docs/messaging.md"));
});

test("a placeholder matches names of its shape, filled with the agent's own names first", () => {
  const f = fixture();
  for (const s of ["crew-builder", "crew-tester", "ops-builder"]) {
    fs.mkdirSync(path.join(f.topo, "rigs", "acme", "seats", s), { recursive: true });
    fs.writeFileSync(path.join(f.topo, "rigs", "acme", "seats", s, "LEARNED.md"), `# ${s}\n`);
  }
  fs.writeFileSync(
    path.join(f.project, "SEATS.md"),
    "Each seat: `$(rig config get topology.root)/rigs/acme/seats/<pod>-<member>/`. Bundles: `<component>/<version>.tgz`.\n",
  );
  const env = {
    ...setup(f, { bind: { rig: "acme", seat: "crew-builder", pod: "crew" } }),
    extraFiles: [],
  };
  const map = scan(env);
  const road = map.roads.find(
    (r) => r.from.endsWith("SEATS.md") && r.written.includes("seats/crew-<member>"),
  );
  assert.ok(road, "the pod is filled in");
  assert.deepEqual(road.reaches.map((p) => path.basename(path.dirname(p))).sort(), [
    "crew-builder",
    "crew-tester",
  ]);
  const bundles = map.roads.find(
    (r) => r.from.endsWith("SEATS.md") && r.written.startsWith("<component>"),
  );
  assert.deepEqual(bundles?.reaches ?? [], []);
});

test("a Markdown file named in plain words is a road when it resolves, and a name it couldn't follow when it doesn't, never broken", () => {
  const f = fixture();
  fs.writeFileSync(
    path.join(f.project, "CLAUDE.md"),
    "# Start here\n\nLoad the `router` skill first. Odd notes: see notes/orphan.md first.\nThen read HANDOFF.md before you go.\n",
  );
  const map = scan({ ...setup(f), extraFiles: [] });
  const r = reach(map, [path.join(f.project, "CLAUDE.md")]);
  assert.ok(
    r.reached.has(path.join(f.project, "notes", "orphan.md")),
    "a bare path in prose is a road",
  );
  const missing = map.roads.find((x) => x.written === "HANDOFF.md");
  assert.equal(missing.reason, "unclear");
  assert.ok(!broken(map).includes(missing));
});

test("a line inside an OpenRig managed block is named by its block, so nothing is written there", () => {
  const lines = [
    "# x",
    "<!-- BEGIN OpenRig MANAGED BLOCK: openrig-start.md -->",
    "a line",
    "<!-- END OpenRig MANAGED BLOCK: openrig-start.md -->",
    "mine",
  ];
  assert.equal(managedBlockAt(lines, 3), "openrig-start.md");
  assert.equal(managedBlockAt(lines, 2), "openrig-start.md", "the opening marker is inside");
  assert.equal(
    managedBlockAt(lines, 4),
    "openrig-start.md",
    "a marker line is its block's own, never replaced",
  );
  assert.equal(managedBlockAfter(lines, 4), null, "after the closing marker, outside");
  const nested = [
    "<!-- BEGIN OpenRig MANAGED BLOCK: outer -->",
    "<!-- BEGIN OpenRig MANAGED BLOCK: inner -->",
    "<!-- END OpenRig MANAGED BLOCK: inner -->",
    "x",
    "<!-- END OpenRig MANAGED BLOCK: outer -->",
  ];
  assert.equal(
    managedBlockAfter(nested, 3),
    "outer",
    "an inner block's end leaves the outer one open",
  );
  assert.equal(managedBlockAt(lines, 5), null);
});

test("a web address on a page (/classic/, /team/) is no road and no broken sign; a file's absolute path still is", () => {
  assert.deepEqual(refsIn("Open `/classic/` or `/team/` in the browser."), []);
  assert.deepEqual(
    refsIn("The notes: `/Users/x/notes.md`.").map((r) => r.written),
    ["/Users/x/notes.md"],
  );
});

test("a relative path is tried only in the tops that hold its first folder, with the same answer as trying them all", () => {
  const top = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ca-bases-"));
  const w = (p, t) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, t);
  };
  const [a, b, c] = ["a", "b", "c"].map((x) => path.join(top, x));
  w(path.join(a, "notes", "x.md"), "# x\n");
  w(path.join(b, "other", "y.md"), "# y\n");
  w(path.join(c, "Guides", "deploy.md"), "# deploy\n");
  fs.mkdirSync(path.join(top, "work"), { recursive: true });
  const from = path.join(top, "work", "CLAUDE.md");
  w(from, "# start\n");
  const roots = [top];
  // Whether this disk ignores case: the folder written as "Guides" is there as "guides" too.
  const caseless = fs.existsSync(path.join(c, "guides"));
  for (const fsx of [memoFs(), undefined]) {
    const env = { roots, bases: [b, a, c], ...(fsx ? { fsx } : {}) };
    // In a, not b: found in a; the first folder's case doesn't matter (as on a Mac's disk).
    assert.deepEqual(resolve({ kind: "path", written: "notes/x.md" }, from, env), {
      kind: "file",
      to: path.join(a, "notes", "x.md"),
    });
    // Only where the disk itself ignores case (a Mac's, by default): on a case-sensitive one, "guides" isn't "Guides" to any resolver.
    if (caseless)
      assert.equal(
        resolve({ kind: "path", written: "guides/deploy.md" }, from, env).to.toLowerCase(),
        path.join(c, "Guides", "deploy.md").toLowerCase(),
      );
    // A .. in the middle can leave its first folder behind: tried everywhere, so it's still found from the top that holds it.
    assert.equal(
      resolve({ kind: "path", written: "gone/../notes/x.md" }, from, env).to,
      path.join(a, "notes", "x.md"),
    );
    // Nowhere: still "couldn't follow", read from the file's own folder.
    assert.deepEqual(resolve({ kind: "path", written: "nope/z.md" }, from, env), {
      kind: "file",
      to: path.join(top, "work", "nope", "z.md"),
      reason: "unclear",
    });
  }
});

test("a folder that can't be listed is unknown, not empty: a relative path is still tried there", (t) => {
  if (process.getuid?.() === 0) return t.skip("root lists anything");
  const top = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ca-nolist-"));
  const base = path.join(top, "lib");
  fs.mkdirSync(path.join(base, "docs"), { recursive: true });
  fs.writeFileSync(path.join(base, "docs", "one.md"), "# one\n");
  fs.mkdirSync(path.join(top, "work"), { recursive: true });
  const from = path.join(top, "work", "CLAUDE.md");
  fs.writeFileSync(from, "# start\n");
  // Its paths can be read, but it can't be listed.
  fs.chmodSync(base, 0o111);
  try {
    const r = resolve({ kind: "path", written: "docs/one.md" }, from, {
      roots: [top],
      bases: [base],
      fsx: memoFs(),
    });
    // Red before: the failed listing read as empty, so the path wasn't tried there and came back unclear.
    assert.deepEqual(r, { kind: "file", to: path.join(base, "docs", "one.md") });
  } finally {
    fs.chmodSync(base, 0o755);
  }
});
