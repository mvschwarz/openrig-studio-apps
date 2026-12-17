// Files writes: a save that arrives in several pieces keeps every character (one split inside "é" or an emoji is never written as
// U+FFFD), and an edit of a file that is no longer there makes nothing in its place. A save with no change time (a new file) still goes.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HOST = fileURLToPath(new URL("../providers/studio-host/host-server.mjs", import.meta.url));
const temp = (t, p) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

async function host(t) {
  const root = temp(t, "wb-root-"),
    studio = temp(t, "wb-studio-"),
    d = temp(t, "wb-sock-"),
    sock = path.join(d, "files.sock");
  fs.chmodSync(d, 0o700);
  const child = spawn(process.execPath, [HOST, "--socket", sock, "--root", root], {
    env: { PATH: process.env.PATH, STUDIO_PROFILE: "", OPENRIG_STUDIO_DIR: studio },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (b) => /studio-host: unix:/.test(b) && resolve());
    child.on("exit", reject);
  });
  // Sends the body as the given byte pieces, each its own write after a pause, so each arrives as its own chunk.
  const send = (p, pieces, headers = {}) =>
    new Promise((resolve, reject) => {
      const r = http.request(
        {
          socketPath: sock,
          method: "POST",
          path: p,
          headers: { host: "127.0.0.1", "content-type": "application/json", ...headers },
        },
        (res) => {
          let s = "";
          res.on("data", (c) => (s += c));
          res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(s || "null") }));
        },
      );
      r.on("error", reject);
      (async () => {
        for (const b of pieces) {
          r.write(b);
          await new Promise((ok) => setTimeout(ok, 30));
        }
        r.end();
      })();
    });
  const get = (p) =>
    new Promise((resolve, reject) => {
      http
        .get({ socketPath: sock, path: p, headers: { host: "127.0.0.1" } }, (res) => {
          let s = "";
          res.on("data", (c) => (s += c));
          res.on("end", () => resolve(JSON.parse(s || "null")));
        })
        .on("error", reject);
    });
  return { root, send, get };
}
// The JSON body's bytes, cut inside the first occurrence of `inside` (after its first byte).
const cutInside = (body, inside) => {
  const buf = Buffer.from(body, "utf8"),
    at = buf.indexOf(Buffer.from(inside, "utf8"));
  assert.ok(at > 0, "the character is in the body");
  return [buf.subarray(0, at + 1), buf.subarray(at + 1)];
};

test("a save split inside a multi-byte character arrives whole: é (2 bytes), a curly quote (3) and an emoji (4), byte for byte on disk", async (t) => {
  const h = await host(t);
  const file = path.join(h.root, "post.md");
  fs.writeFileSync(file, "old");
  for (const ch of ["é", "“", "\u{1F600}"]) {
    const text = `${"x".repeat(70 * 1024)} caf${ch} “quoted” \u{1F600} end\n`;
    const m = (await h.get(`/api/files/read?path=${encodeURIComponent(file)}`)).mtime;
    const r = await h.send(
      "/api/files/write",
      cutInside(JSON.stringify({ path: file, content: text, baseMtime: m }), ch),
    );
    assert.equal(r.status, 200, ch);
    assert.ok(
      fs.readFileSync(file).equals(Buffer.from(text, "utf8")),
      `${ch}: the bytes on disk are the bytes sent`,
    );
    assert.ok(!fs.readFileSync(file, "utf8").includes("�"));
  }
});

test("an edit of a file that's no longer there makes nothing: 404, said; a save with no change time (a new file) still goes", async (t) => {
  const h = await host(t);
  const gone = path.join(h.root, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(gone));
  const r = await h.send("/api/files/write", [
    JSON.stringify({ path: gone, content: "{}", baseMtime: 1765760000000 }),
  ]);
  assert.equal(r.status, 404);
  assert.match(r.body.error, /^That file isn't there, so nothing was saved/);
  assert.equal(fs.existsSync(gone), false, "nothing made");
  const fresh = path.join(h.root, "new.md");
  assert.equal(
    (await h.send("/api/files/write", [JSON.stringify({ path: fresh, content: "hello" })])).status,
    200,
  );
  assert.equal(fs.readFileSync(fresh, "utf8"), "hello");
});
