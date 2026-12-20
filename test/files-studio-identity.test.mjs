// The Studio's identity header: behind a Studio whose admission writes x-openrig-identity: {"agent":"<member@rig>"} from a seat it
// checked, a write through Files is recorded as that agent, by its seat, in the journal and as a commit's author. Files reads the
// header only when OPENRIG_STUDIO_IDENTITY_HEADER names it AND the Studio's per-boot child key marker is present; configured, a
// write with no usable identity is unknown (null); unconfigured or unmarked, the header is ignored as before.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { agentIdentity } from "../providers/studio-host/host-backend.mjs";

const HOST = fileURLToPath(new URL("../providers/studio-host/host-server.mjs", import.meta.url));
// What the Studio's child key preload leaves in a provider it starts: the marker, set before the provider's own code runs.
const MARKER = `data:text/javascript,Object.defineProperty(globalThis,Symbol.for("openrig.studio.childKey"),{value:true})`;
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

test("the header: exactly one key, agent, one seat in the shape member@rig; anything else is unknown (null)", () => {
  assert.deepEqual(agentIdentity('{"agent":"writer@team"}'), { agent: "writer@team" });
  assert.deepEqual(agentIdentity('{"agent":"w.r_1-x@team.two"}'), { agent: "w.r_1-x@team.two" });
  for (const [why, h] of [
    ["absent", undefined],
    ["empty", ""],
    ["not JSON", "writer@team"],
    ["an array", '["writer@team"]'],
    ["a person", '{"person":"Someone"}'],
    ["an email", '{"email":"someone@example.invalid"}'],
    ["a second key", '{"agent":"writer@team","person":"Someone"}'],
    ["not a string", '{"agent":7}'],
    ["two seats", '{"agent":["writer@team","editor@team"]}'],
    ["no rig", '{"agent":"writer"}'],
    ["two @", '{"agent":"writer@team@other"}'],
    ["spaces", '{"agent":" writer@team "}'],
    ["a newline", JSON.stringify({ agent: "writer@team\nx" })],
    ["too long", JSON.stringify({ agent: `${"w".repeat(81)}@team` })],
    ["over 512 bytes", `{"agent":"writer@team"${" ".repeat(500)}}`],
  ])
    assert.equal(agentIdentity(h), null, why);
});

async function host(t, { configured = true, marked = true, versioned = false } = {}) {
  const root = temp(t, "si-root-"),
    studio = temp(t, "si-studio-"),
    d = temp(t, "si-sock-"),
    sock = path.join(d, "files.sock");
  fs.chmodSync(d, 0o700);
  const file = path.join(root, "post.txt");
  fs.writeFileSync(file, "one");
  if (versioned) {
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "post.txt");
    git(root, "commit", "-q", "-m", "start");
  }
  const child = spawn(
    process.execPath,
    [
      ...(marked ? ["--import", MARKER] : []),
      HOST,
      "--socket",
      sock,
      "--root",
      root,
      ...(versioned ? ["--versioned", root] : []),
    ],
    {
      env: {
        PATH: process.env.PATH,
        STUDIO_PROFILE: "",
        OPENRIG_STUDIO_DIR: studio,
        ...(configured ? { OPENRIG_STUDIO_IDENTITY_HEADER: "x-openrig-identity" } : {}),
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  t.after(() => child.kill());
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (b) => /studio-host: unix:/.test(b) && resolve());
    child.on("exit", reject);
  });
  // headers: an object, or a list of [name, value] pairs (a header sent twice).
  const call = (method, p, headers = [], body) =>
    new Promise((resolve, reject) => {
      const list = Array.isArray(headers) ? headers : Object.entries(headers);
      const r = http.request(
        {
          socketPath: sock,
          method,
          path: p,
          headers: [
            "host",
            "127.0.0.1",
            ...list.flat(),
            ...(body ? ["content-type", "application/json"] : []),
          ],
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
  const write = async (headers, content) => {
    const m = (await call("GET", `/api/files/read?path=${encodeURIComponent(file)}`)).body.mtime;
    const r = await call("POST", "/api/files/write", headers, {
      path: file,
      content,
      baseMtime: m,
    });
    assert.equal(r.status, 200, "attribution never blocks a write");
    return r.body;
  };
  const history = async () =>
    (await call("GET", `/api/files/history?path=${encodeURIComponent(file)}`)).body.writes.map(
      (e) => e.by,
    );
  return { write, history, root, file };
}
const id = (v) => ({ "x-openrig-identity": v });

test("configured and through the Studio: the journal records the agent the header names, by its seat", async (t) => {
  const h = await host(t);
  await h.write(id('{"agent":"writer@team"}'), "two");
  assert.deepEqual(await h.history(), [{ agent: "writer@team" }]);
});

test("configured, with no usable identity: unknown (null), never the caller's word", async (t) => {
  const h = await host(t);
  await h.write({}, "two");
  await h.write(id("writer@team"), "three");
  await h.write(id('{"agent":"writer"}'), "four");
  await h.write({ "x-openrig-by": '{"person":"Someone"}' }, "five");
  await h.write(
    [
      ["x-openrig-identity", '{"agent":"writer@team"}'],
      ["x-openrig-identity", '{"agent":"editor@team"}'],
    ],
    "six",
  );
  assert.deepEqual(await h.history(), [null, null, null, null, null]);
});

test("a person or e-mail in the header never becomes a person author: unknown in the journal and in the commit", async (t) => {
  const h = await host(t, { versioned: true });
  await h.write(id('{"person":"Someone"}'), "two");
  await h.write(id('{"email":"someone@example.invalid"}'), "three");
  await h.write(id('{"agent":"writer@team","person":"Someone"}'), "four");
  assert.deepEqual(await h.history(), [null, null, null]);
  assert.deepEqual(git(h.root, "log", "-3", "--format=%an <%ae>").split("\n"), [
    "Unknown <unknown@localhost>",
    "Unknown <unknown@localhost>",
    "Unknown <unknown@localhost>",
  ]);
});

test("in a versioned folder the commit is authored as the agent, by its seat, with an address that is no one's mailbox", async (t) => {
  const h = await host(t, { versioned: true });
  const r = await h.write(id('{"agent":"writer@team"}'), "two");
  assert.ok(r.rev, "the save is a commit");
  assert.equal(git(h.root, "log", "-1", "--format=%an <%ae>"), "writer@team <agent@localhost>");
});

test("without the Studio's child key marker the header is ignored, even when configured", async (t) => {
  const h = await host(t, { marked: false });
  await h.write(id('{"agent":"writer@team"}'), "two");
  assert.deepEqual(await h.history(), [null]);
});

test("not configured, the header is ignored, even through the Studio", async (t) => {
  const h = await host(t, { configured: false });
  await h.write(id('{"agent":"writer@team"}'), "two");
  assert.deepEqual(await h.history(), [null]);
});
