// Files: the earlier versions a write kept (filesVersions), and a search held to one root (filesSearch's within).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  filesWrite,
  filesVersions,
  filesRead,
  filesSearch,
} from "../providers/studio-host/host-backend.mjs";

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "files-versions-")));

test("versions: each write through Files keeps the previous bytes; they list newest first and read back as text; outside the roots is refused", async () => {
  const root = tmp(),
    f = path.join(root, "post.txt");
  fs.writeFileSync(f, "one");
  assert.deepEqual(filesVersions(f, [root]), [], "no write through Files yet: nothing kept");
  let m = filesWrite(f, "two", fs.statSync(f).mtimeMs, [root]);
  await new Promise((r) => setTimeout(r, 5));
  filesWrite(f, "three", m, [root]);
  const v = filesVersions(f, [root]);
  assert.equal(v.length, 2);
  assert.ok(Date.parse(v[0].at) >= Date.parse(v[1].at), "newest first");
  assert.deepEqual(
    v.map((x) => filesRead(x.path, [root]).content),
    ["two", "one"],
  );
  assert.ok(v.every((x) => x.path.startsWith(path.join(root, ".files-backups") + path.sep)));
  fs.writeFileSync(path.join(root, ".files-backups", "post.txt.notatime"), "x");
  fs.writeFileSync(path.join(root, ".files-backups", "other.txt.1700000000000"), "x");
  assert.equal(filesVersions(f, [root]).length, 2, "only this file's kept versions");
  const outside = tmp();
  fs.writeFileSync(path.join(outside, "x.txt"), "x");
  assert.equal(filesVersions(path.join(outside, "x.txt"), [root]), null);
  assert.equal(filesVersions(root, [root]), null, "a folder isn't a file");
  assert.equal(filesVersions(path.join(root, "missing.txt"), [root]), null);
});

test("search within one root: only that root is walked; a folder that isn't a root is refused, never widened to all", () => {
  const a = tmp(),
    b = tmp();
  fs.mkdirSync(path.join(a, "batch"));
  fs.writeFileSync(path.join(a, "batch", "STATUS.json"), "{}");
  fs.mkdirSync(path.join(b, "other"));
  fs.writeFileSync(path.join(b, "other", "STATUS.json"), "{}");
  assert.equal(filesSearch("STATUS.json", [a, b]).length, 2, "every root, as before");
  assert.deepEqual(
    filesSearch("STATUS.json", [a, b], b).map((h) => h.path),
    [path.join(b, "other", "STATUS.json")],
  );
  assert.equal(filesSearch("STATUS.json", [a, b], tmp()), null);
});

test("search is bounded: 60 hits or about 2 s of walking, and a search that stopped early says so", () => {
  const a = tmp();
  for (let i = 0; i < 70; i++) fs.writeFileSync(path.join(a, `n${i}.md`), "x");
  const capped = filesSearch(".md", [a], a);
  assert.equal(capped.length, 60);
  assert.equal(capped.more, true);
  let t = 0;
  const slow = filesSearch(".md", [a], a, { budgetMs: 5, now: () => (t += 10) });
  assert.equal(slow.more, true, "the time cap stops the walk and says so");
  assert.equal(
    filesSearch("n1.md", [a], a).more,
    undefined,
    "a complete search doesn't claim more",
  );
});
