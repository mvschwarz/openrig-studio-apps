// Files in a versioned folder keep their versions as Git commits: a save through Files commits exactly that file with who the Studio
// says made it; a change made outside Studio is committed by the watcher, a burst as one version, authored unknown with what the file
// says; versions list the commits and a read takes only a commit id they list. Everywhere else it's the .files-backups copies as before.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HOST = fileURLToPath(new URL("../providers/studio-host/host-server.mjs", import.meta.url));
const temp = (t, p) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const git = (dir, ...a) =>
  execFileSync("git", ["-C", dir, ...a], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Setup",
      GIT_AUTHOR_EMAIL: "s@x",
      GIT_COMMITTER_NAME: "Setup",
      GIT_COMMITTER_EMAIL: "s@x",
    },
  }).trim();
const repo = (dir) => {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "README.md"), "repo\n");
  git(dir, "add", "README.md");
  git(dir, "commit", "-q", "-m", "start");
  return dir;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function host(t, { versioned, roots, before = () => {}, env = {} }) {
  const d = temp(t, "gv-sock-"),
    sock = path.join(d, "files.sock"),
    studio = temp(t, "gv-studio-");
  fs.chmodSync(d, 0o700);
  before();
  const child = spawn(
    process.execPath,
    [
      HOST,
      "--socket",
      sock,
      "--by-from-parent",
      ...roots.flatMap((r) => ["--root", r]),
      ...versioned.flatMap((v) => ["--versioned", v]),
    ],
    {
      env: {
        PATH: process.env.PATH,
        STUDIO_PROFILE: "",
        OPENRIG_STUDIO_DIR: studio,
        OPENRIG_FILES_QUIET_MS: "300",
        OPENRIG_FILES_MAX_MS: "1500",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (process.env.GV_DEBUG) child.stderr.on("data", (b) => process.stderr.write(b));
  t.after(() => child.kill());
  await new Promise((ok, no) => {
    child.stdout.on("data", (b) => /studio-host: unix:/.test(b) && ok());
    child.on("exit", no);
  });
  const call = (method, p, body, headers = {}) =>
    new Promise((ok, no) => {
      const r = http.request(
        {
          socketPath: sock,
          method,
          path: p,
          headers: {
            host: "127.0.0.1",
            ...headers,
            ...(body ? { "content-type": "application/json" } : {}),
          },
        },
        (res) => {
          let s = "";
          res.on("data", (c) => (s += c));
          res.on("end", () => ok({ status: res.statusCode, body: JSON.parse(s || "null") }));
        },
      );
      r.on("error", no);
      r.end(body ? JSON.stringify(body) : undefined);
    });
  const read = async (f, rev) =>
    await call("GET", `/api/files/read?path=${encodeURIComponent(f)}${rev ? `&rev=${rev}` : ""}`);
  const save = async (f, content, who = '{"person":"avery"}') =>
    call(
      "POST",
      "/api/files/write",
      { path: f, content, baseMtime: (await read(f)).body.mtime },
      { "x-openrig-by": who },
    );
  const versions = async (f) =>
    (await call("GET", `/api/files/versions?path=${encodeURIComponent(f)}`)).body;
  return { call, read, save, versions };
}
const until = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(100);
  }
};

test("a save through Files in a versioned folder commits exactly that file, authored by the Studio's person; versions are the commits", async (t) => {
  const w = repo(path.join(temp(t, "gv-"), "writing")),
    f = path.join(w, "x", "post.md");
  fs.mkdirSync(path.dirname(f));
  fs.writeFileSync(f, "---\nby: agent@team\n---\n## Post\none\n");
  git(w, "add", "-A");
  git(w, "commit", "-q", "-m", "post");
  fs.writeFileSync(path.join(w, "other.md"), "staged elsewhere\n");
  git(w, "add", "other.md"); // someone's staged work: never swept in
  const h = await host(t, { roots: [w], versioned: [w] });
  const r = await h.save(f, "---\nby: agent@team\n---\n## Post\ntwo\n");
  assert.equal(r.status, 200);
  assert.match(r.body.rev, /^[0-9a-f]{40}$/);
  assert.equal(
    fs.existsSync(path.join(w, "x", ".files-backups")),
    false,
    "no backup copy: the commit is the version",
  );
  assert.equal(
    git(w, "show", "--format=%an|%s", "--name-only", "HEAD").split("\n").filter(Boolean).join(" "),
    "avery|saved in Studio x/post.md",
    "only this file, by the Studio's person",
  );
  assert.equal(
    git(w, "show", "--format=", "--name-only", r.body.rev),
    "x/post.md",
    "the save's commit holds that one file, not the other staged one",
  );
  const v = await h.versions(f);
  assert.equal(v.store, "git");
  assert.deepEqual(
    v.versions.map((x) => [x.by, x.note]),
    [
      ["avery", "saved in Studio"],
      ["Setup", "post"],
    ],
  );
  assert.deepEqual(
    (await h.call("GET", "/api/files/roots")).body.versioned,
    [path.resolve(w)],
    "roots name the versioned folders, for another machine's Core",
  );
  assert.equal(
    (await h.read(f, v.versions[1].rev)).body.content,
    "---\nby: agent@team\n---\n## Post\none\n",
    "an earlier version reads by its commit id",
  );
  for (const [why, rev] of [
    ["a short id", v.versions[1].rev.slice(0, 12)],
    ["a ref expression", "HEAD~1"],
    ["a path trick", `${v.versions[1].rev}:../README.md`],
    ["an id this file's history doesn't list", git(w, "rev-parse", "HEAD~1~0^{tree}")],
  ])
    assert.notEqual((await h.read(f, rev)).status, 200, why);
});

test("a change made outside Studio is committed once it's quiet, a burst as one version, authored unknown with what the file says", async (t) => {
  const w = repo(path.join(temp(t, "gv-"), "writing")),
    f = path.join(w, "x", "piece.md");
  const h = await host(t, { roots: [w], versioned: [w] });
  fs.mkdirSync(path.dirname(f), { recursive: true });
  for (const n of [1, 2, 3]) {
    fs.writeFileSync(f, `---\nby: "agent@team\\nforged: line"\n---\n## Post\ndraft ${n}\n`);
    await sleep(60);
  }
  const v = await until(async () => {
    const x = await h.versions(f);
    return x.versions?.length ? x : null;
  });
  assert.ok(v, "committed");
  assert.equal(v.versions.length, 1, "the burst is one version");
  assert.equal(v.versions[0].by, null, "authored unknown, never by the file's own text");
  assert.equal(
    v.versions[0].note,
    "changed outside Studio (file says: agent@team\\nforged: line)",
    "what the file says, as one line of data",
  );
  assert.equal(git(w, "show", "HEAD:x/piece.md").trim().endsWith("draft 3"), true);
});

test("a person's own repository that isn't marked versioned is never committed to: its saves keep .files-backups copies", async (t) => {
  const base = temp(t, "gv-"),
    w = repo(path.join(base, "writing")),
    own = repo(path.join(base, "own")),
    f = path.join(own, "notes.md");
  fs.writeFileSync(f, "a\n");
  git(own, "add", "notes.md");
  git(own, "commit", "-q", "-m", "mine");
  const h = await host(t, { roots: [w, own], versioned: [w] });
  assert.equal((await h.save(f, "b\n")).status, 200);
  assert.equal(
    git(own, "log", "--format=%s", "-1"),
    "mine",
    "no commit in the person's own repository",
  );
  assert.ok(
    fs.readdirSync(path.join(own, ".files-backups")).some((n) => n.startsWith("notes.md.")),
    "the earlier copy kept as before",
  );
  assert.notEqual((await h.versions(f)).store, "git");
  assert.equal(
    (await h.read(f, git(own, "rev-parse", "HEAD"))).status,
    400,
    "no reading by commit outside a versioned folder",
  );
  await sleep(700);
  fs.writeFileSync(f, "c\n");
  await sleep(900);
  assert.equal(git(own, "log", "--format=%s", "-1"), "mine", "and the watcher leaves it alone");
});

test("a locked index (someone's own git running) never fails a save; the change is committed once the lock is gone; changes made while nobody watched are committed on start", async (t) => {
  const w = repo(path.join(temp(t, "gv-"), "writing")),
    f = path.join(w, "a.md"),
    early = path.join(w, "early.md");
  fs.writeFileSync(f, "one\n");
  git(w, "add", "a.md");
  git(w, "commit", "-q", "-m", "a");
  const h = await host(t, {
    roots: [w],
    versioned: [w],
    before: () => fs.writeFileSync(early, "written while nobody watched\n"),
  });
  assert.ok(
    await until(() =>
      git(w, "log", "--format=%s", "-1", "--", "early.md").startsWith("changed outside Studio"),
    ),
    "committed on start",
  );
  const lock = path.join(w, ".git", "index.lock");
  fs.writeFileSync(lock, "");
  const r = await h.save(f, "two\n");
  assert.equal(r.status, 200);
  assert.equal(r.body.rev, undefined, "saved, not committed while locked");
  assert.equal(fs.readFileSync(f, "utf8"), "two\n");
  fs.rmSync(lock);
  assert.ok(
    await until(() => git(w, "show", "HEAD:a.md") === "two"),
    "committed once the lock is gone",
  );
  assert.equal(
    git(w, "log", "--format=%an|%s", "-1", "--", "a.md"),
    "avery|saved in Studio",
    "still as the Studio's save, never 'changed outside Studio'",
  );
});

test("a versioned folder inside a larger repository (a home or projects folder kept in Git) never commits to that outer repository", async (t) => {
  const outer = repo(path.join(temp(t, "gv-"), "home")),
    w = path.join(outer, "writing"),
    f = path.join(w, "x", "post.md");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, "one\n");
  const before = git(outer, "rev-parse", "HEAD");
  const h = await host(t, { roots: [w], versioned: [w] });
  const r = await h.save(f, "two\n");
  assert.equal(r.status, 200);
  assert.equal(r.body.rev, undefined, "saved, not committed");
  assert.equal(fs.readFileSync(f, "utf8"), "two\n");
  assert.notEqual(
    (await h.versions(f)).store,
    "git",
    "its versions are the backup copies, as anywhere else",
  );
  fs.writeFileSync(path.join(w, "y.md"), "made outside\n");
  await sleep(900);
  assert.equal(
    git(outer, "rev-parse", "HEAD"),
    before,
    "nothing committed to the outer repository, by a save or by the watcher",
  );
  assert.equal(git(outer, "diff", "--cached", "--name-only"), "", "and nothing staged there");
  // Its own repository inside the versioned folder is the one that keeps versions; the outer one still gets nothing.
  repo(w);
  const r2 = await h.save(f, "three\n");
  assert.match(r2.body.rev ?? "", /^[0-9a-f]{40}$/);
  assert.equal(git(w, "log", "--format=%an|%s", "-1", "--", "x/post.md"), "avery|saved in Studio");
  assert.equal(git(outer, "rev-parse", "HEAD"), before);
});

test("versions are the file's under its current name, and every one listed reads; the repository's own hooks never run", async (t) => {
  const w = repo(path.join(temp(t, "gv-"), "writing")),
    a = path.join(w, "a.md"),
    b = path.join(w, "b.md"),
    marker = path.join(w, "..", "hook-ran");
  fs.writeFileSync(a, "one\n");
  git(w, "add", "a.md");
  git(w, "commit", "-q", "-m", "a");
  git(w, "mv", "a.md", "b.md");
  git(w, "commit", "-q", "-m", "renamed");
  const hooks = path.join(w, "..", "hooks");
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, "post-commit"), `#!/bin/sh\ntouch "${marker}"\n`, {
    mode: 0o755,
  });
  git(w, "config", "core.hooksPath", hooks);
  const h = await host(t, { roots: [w], versioned: [w] });
  assert.match((await h.save(b, "two\n")).body.rev ?? "", /^[0-9a-f]{40}$/);
  assert.equal(
    fs.existsSync(marker),
    false,
    "a post-commit hook in the repository's config didn't run",
  );
  const v = await h.versions(b);
  assert.deepEqual(
    v.versions.map((x) => x.note),
    ["saved in Studio", "renamed"],
  );
  for (const x of v.versions) assert.equal((await h.read(b, x.rev)).status, 200, `${x.note} reads`);
});

test("a change the file-system watch misses is still committed: a periodic sweep finds it (watching off), and a file replaced by a rename twice is committed both times", async (t) => {
  const w = repo(path.join(temp(t, "gv-"), "writing")),
    f = path.join(w, "piece.md");
  fs.writeFileSync(f, "one\n");
  git(w, "add", "piece.md");
  git(w, "commit", "-q", "-m", "one");
  await host(t, {
    roots: [w],
    versioned: [w],
    env: { OPENRIG_FILES_WATCH: "0", OPENRIG_FILES_SWEEP_MS: "400" },
  });
  fs.writeFileSync(f, "two\n");
  assert.ok(
    await until(() => git(w, "show", "HEAD:piece.md") === "two"),
    "committed by a sweep, with nothing watching",
  );
  const w2 = repo(path.join(temp(t, "gv-"), "writing")),
    g = path.join(w2, "x", "post.md");
  fs.mkdirSync(path.dirname(g));
  fs.writeFileSync(g, "a\n");
  git(w2, "add", "-A");
  git(w2, "commit", "-q", "-m", "a");
  await host(t, { roots: [w2], versioned: [w2], env: { OPENRIG_FILES_SWEEP_MS: "400" } });
  const replace = (text) => {
    const tmp = path.join(path.dirname(g), ".tmp-replace");
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, g);
  };
  replace("b\n");
  assert.ok(await until(() => git(w2, "show", "HEAD:x/post.md") === "b"), "the first replacement");
  replace("c\n");
  assert.ok(
    await until(() => git(w2, "show", "HEAD:x/post.md") === "c"),
    "and the second, after the file was replaced once",
  );
});

test("a person's own staged rename (git mv) in a versioned folder ends up versioned: the new name committed, the old one removed", async (t) => {
  const w = repo(path.join(temp(t, "gv-"), "writing"));
  fs.writeFileSync(path.join(w, "a.md"), "a\n");
  git(w, "add", "a.md");
  git(w, "commit", "-q", "-m", "a");
  git(w, "mv", "a.md", "b.md");
  await host(t, {
    roots: [w],
    versioned: [w],
    env: { OPENRIG_FILES_WATCH: "0", OPENRIG_FILES_SWEEP_MS: "400" },
  });
  assert.ok(await until(() => git(w, "status", "--porcelain") === ""), "nothing left uncommitted");
  assert.equal(git(w, "show", "HEAD:b.md"), "a");
  assert.throws(
    () => git(w, "cat-file", "-e", "HEAD:a.md"),
    "the old name is gone from the latest version",
  );
});
