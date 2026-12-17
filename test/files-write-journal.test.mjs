// The Files provider's write journal (providers/studio-host): who saved what through /api/files/write, one line per write, one file per instance, bounded, and read back
// by /api/files/history. Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createWriteJournal } from "../providers/studio-host/host-backend.mjs";

const HERE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "providers",
  "studio-host",
);
const temp = (t, name) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  t.after(() => {
    try {
      fs.chmodSync(path.join(d, "studio", ".runtime"), 0o700);
    } catch {}
    fs.rmSync(d, { recursive: true, force: true });
  });
  return d;
};
const setup = (t) => {
  const d = temp(t, "journal-"),
    studio = path.join(d, "studio"),
    root = path.join(d, "work");
  fs.mkdirSync(studio);
  fs.mkdirSync(path.join(root, "app"), { recursive: true });
  return { studio, root, file: path.join(root, "app", "orders.json") };
};
const lines = (f) =>
  fs
    .readFileSync(f, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
const AGENT = { agent: "builder@team" },
  PERSON = { person: { email: "owner@example.invalid", sub: "person_ABCDEFGH12" } };

test("each write is one line naming the agent or the person, root-relative, in a 0600 file in a 0700 folder", (t) => {
  const { studio, root, file } = setup(t);
  const j = createWriteJournal({ studioDir: studio, instance: "port-8797" });
  fs.writeFileSync(file, "{}");
  j.record(file, 111, [root], AGENT);
  j.record(file, 222, [root], PERSON);
  const out = path.join(studio, ".runtime", "files-writes", "port-8797.jsonl");
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(out)).mode & 0o777, 0o700);
  const [a, p] = lines(out);
  assert.deepEqual(
    { ...a, at: undefined },
    { at: undefined, root, path: path.join("app", "orders.json"), mtime: 111, by: AGENT },
  );
  assert.ok(!Number.isNaN(Date.parse(a.at)));
  assert.deepEqual(p.by, PERSON);
  j.record(path.join(path.dirname(root), "elsewhere.json"), 1, [root], AGENT);
  assert.equal(lines(out).length, 2, "a path outside the roots is never recorded");
});

test("bounded: old lines and all but the newest go on open and as the file grows", (t) => {
  const { studio, root, file } = setup(t);
  let now = Date.parse("2026-01-01T00:00:00Z");
  const opts = { studioDir: studio, instance: "port-1", keep: 10, now: () => now };
  const out = path.join(studio, ".runtime", "files-writes", "port-1.jsonl");
  const j = createWriteJournal(opts);
  for (let i = 0; i < 40; i++) j.record(file, i, [root], AGENT);
  assert.ok(lines(out).length <= 11, `rotated as it grew (${lines(out).length})`);
  assert.equal(lines(out).at(-1).mtime, 39, "the newest kept");
  createWriteJournal(opts);
  assert.equal(lines(out).length, 10, "on open: the newest 10");
  now += 8 * 86400_000;
  const k = createWriteJournal(opts);
  assert.equal(lines(out).length, 0, "on open: older than 7 days dropped");
  assert.deepEqual(k.history(file, [root]), []);
  assert.equal(fs.statSync(out).mode & 0o777, 0o600, "still 0600 after a rewrite");
});

test("history merges every instance's file for that path, newest first, at most 50", (t) => {
  const { studio, root, file } = setup(t);
  let now = Date.parse("2026-01-01T00:00:00Z");
  const a = createWriteJournal({ studioDir: studio, instance: "port-8797", now: () => now });
  const b = createWriteJournal({
    studioDir: studio,
    instance: "socket-files.sock",
    now: () => now,
  });
  const other = path.join(root, "app", "other.json");
  for (let i = 0; i < 30; i++) {
    now += 1000;
    a.record(file, i, [root], AGENT);
    now += 1000;
    b.record(file, 100 + i, [root], PERSON);
    b.record(other, 999, [root], PERSON);
  }
  const h = a.history(file, [root]);
  assert.equal(h.length, 50);
  assert.equal(h[0].mtime, 129, "newest first, from the other instance's file");
  assert.equal(h[1].mtime, 29);
  assert.ok(h.every((e) => e.path === path.join("app", "orders.json")));
  assert.ok(h.some((e) => e.by.agent) && h.some((e) => e.by.person));
  assert.equal(
    a.history(path.join(path.dirname(root), "x.json"), [root]),
    null,
    "outside the roots: no answer",
  );
});

test("without OPENRIG_STUDIO_DIR the journal lives in memory, bounded", (t) => {
  const { root, file } = setup(t);
  const j = createWriteJournal({ studioDir: "", keep: 3 });
  for (let i = 0; i < 5; i++) j.record(file, i, [root], AGENT);
  assert.deepEqual(
    j.history(file, [root]).map((e) => e.mtime),
    [4, 3, 2],
  );
});

test("on a private socket with no studio folder named, the journal lives in the socket's folder and survives a restart (a Studio restarts Files on every folder change)", async (t) => {
  const d = temp(t, "journal-restart-"),
    root = path.join(d, "work"),
    sockDir = path.join(d, "sock"),
    sock = path.join(sockDir, "files.sock");
  fs.mkdirSync(root);
  fs.mkdirSync(sockDir, { mode: 0o700 });
  fs.chmodSync(sockDir, 0o700);
  const file = path.join(root, "post.md");
  fs.writeFileSync(file, "one");
  const start = async () => {
    const env = { PATH: process.env.PATH, STUDIO_PROFILE: "" }; // no OPENRIG_STUDIO_DIR, as a Studio starts it
    const child = spawn(
      process.execPath,
      [path.join(HERE, "host-server.mjs"), "--socket", sock, "--by-from-parent", "--root", root],
      { env, cwd: d, stdio: ["ignore", "pipe", "inherit"] },
    );
    await new Promise((ok, no) => {
      child.stdout.on("data", (b) => /studio-host: unix:/.test(b) && ok());
      child.on("exit", no);
    });
    return child;
  };
  const call = (method, p, headers = {}, body) =>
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
  const stop = (c) =>
    new Promise((ok) => {
      c.once("exit", ok);
      c.kill();
    });
  let c = await start();
  const m = (await call("GET", `/api/files/read?path=${encodeURIComponent(file)}`)).body.mtime;
  assert.equal(
    (
      await call(
        "POST",
        "/api/files/write",
        { "x-openrig-by": '{"person":"avery"}' },
        { path: file, content: "two", baseMtime: m },
      )
    ).status,
    200,
  );
  await stop(c);
  c = await start();
  t.after(() => c.kill());
  const h = await call("GET", `/api/files/history?path=${encodeURIComponent(file)}`);
  assert.deepEqual(
    h.body.writes.map((e) => e.by),
    [{ person: "avery" }],
    "who saved it is still known after the restart",
  );
  const kept = path.join(sockDir, ".runtime", "files-writes", "socket-files.sock.jsonl");
  assert.equal(fs.statSync(kept).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(kept)).mode & 0o777, 0o700);
  assert.ok(
    !fs.readdirSync(root).some((n) => n.startsWith(".runtime")),
    "nothing in the Files folder",
  );
  assert.ok(!fs.existsSync(path.join(d, ".runtime")), "nothing in the working folder either");
});
