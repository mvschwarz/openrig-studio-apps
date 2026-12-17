// The parent-supplied actor: a Studio that starts studio-host on its own private socket with --by-from-parent says who made each write
// (x-openrig-by), and the write journal records it. Attribution only, never permission; never on a TCP port; ignored without the flag.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parentActor } from "../providers/studio-host/host-backend.mjs";

const HOST = fileURLToPath(new URL("../providers/studio-host/host-server.mjs", import.meta.url));
const temp = (t, p) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

test("the header: one of person or email, a short string, at most 512 bytes; anything else is unknown (null), never a refusal", () => {
  assert.deepEqual(parentActor('{"person":"person@external"}'), { person: "person@external" });
  assert.deepEqual(parentActor('{"email":" owner@example.invalid "}'), {
    email: "owner@example.invalid",
  });
  for (const [why, h] of [
    ["absent", undefined],
    ["empty", ""],
    ["not JSON", "someone"],
    ["an array", "[]"],
    ["two keys", '{"person":"a","email":"b"}'],
    ["another key", '{"agent":"x@y"}'],
    ["not a string", '{"person":7}'],
    ["blank", '{"person":"  "}'],
    ["too long", JSON.stringify({ person: "x".repeat(201) })],
    ["control characters", JSON.stringify({ person: "a\nb" })],
    ["over 512 bytes", JSON.stringify({ person: "é".repeat(260) })],
  ])
    assert.equal(parentActor(h), null, why);
});

async function host(t, extra) {
  const root = temp(t, "pa-root-"),
    studio = temp(t, "pa-studio-"),
    d = temp(t, "pa-sock-"),
    sock = path.join(d, "files.sock");
  fs.chmodSync(d, 0o700);
  const file = path.join(root, "post.txt");
  fs.writeFileSync(file, "one");
  const child = spawn(process.execPath, [HOST, "--socket", sock, ...extra, "--root", root], {
    env: { PATH: process.env.PATH, STUDIO_PROFILE: "", OPENRIG_STUDIO_DIR: studio },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (b) => /studio-host: unix:/.test(b) && resolve());
    child.on("exit", reject);
  });
  const call = (method, p, headers = {}, body) =>
    new Promise((resolve, reject) => {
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
          res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(s || "null") }));
        },
      );
      r.on("error", reject);
      r.end(body ? JSON.stringify(body) : undefined);
    });
  return { call, file };
}
const write = async (h, by, content) => {
  const m = (await h.call("GET", `/api/files/read?path=${encodeURIComponent(h.file)}`)).body.mtime;
  return h.call("POST", "/api/files/write", by === undefined ? {} : { "x-openrig-by": by }, {
    path: h.file,
    content,
    baseMtime: m,
  });
};
const history = async (h) =>
  (await h.call("GET", `/api/files/history?path=${encodeURIComponent(h.file)}`)).body.writes.map(
    (e) => e.by,
  );

test("with --by-from-parent on its private socket: the journal records the actor the parent sent, and unknown when none or unusable; the write always goes", async (t) => {
  const h = await host(t, ["--by-from-parent"]);
  assert.equal((await write(h, '{"person":"person@external"}', "two")).status, 200);
  assert.equal(
    (await write(h, undefined, "three")).status,
    200,
    "no actor sent: the write still goes",
  );
  assert.equal(
    (await write(h, "not json", "four")).status,
    200,
    "an unusable actor never blocks the write",
  );
  assert.deepEqual(await history(h), [null, null, { person: "person@external" }]);
  assert.equal(fs.readFileSync(h.file, "utf8"), "four");
});

test("without the flag the header is ignored: nothing a client sends becomes the recorded author", async (t) => {
  const h = await host(t, []);
  assert.equal((await write(h, '{"person":"someone-else@external"}', "two")).status, 200);
  assert.deepEqual(await history(h), [null]);
});

test("--by-from-parent on a TCP port: studio-host refuses to start, saying why", () => {
  const r = spawnSync(
    process.execPath,
    [HOST, "--port", "0", "--by-from-parent", "--root", os.tmpdir()],
    { encoding: "utf8", timeout: 10000, env: { PATH: process.env.PATH, STUDIO_PROFILE: "" } },
  );
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--by-from-parent needs --socket/);
});
