// The project credentials provider end to end, as the Studio reaches it: status, connect, references and disconnect through the real
// server; who may (a loopback Host; a browser write from this Studio's own address, JSON only); a token is stored and never returned.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "secrets-server.mjs");
const TOKEN = "ops_" + "a".repeat(40);
const SERVE = "https://studio.example-tailnet.invalid";

async function start(t, extraEnv = {}) {
  const studio = fs.mkdtempSync(path.join(os.tmpdir(), "secrets-studio-"));
  fs.writeFileSync(path.join(studio, "studio.json"), JSON.stringify({ apps: [] }) + "\n");
  t.after(() => fs.rmSync(studio, { recursive: true, force: true }));
  const child = spawn(process.execPath, [SERVER, "--port", "0"], {
    env: {
      PATH: process.env.PATH,
      OPENRIG_STUDIO_DIR: studio,
      SIGNIN_ORIGINS: "http://127.0.0.1:7480,http://localhost:7480",
      STUDIO_LOCAL_SERVE_ORIGINS: SERVE,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const port = await new Promise((ok, no) => {
    child.stdout.on("data", (b) => {
      const m = /127\.0\.0\.1:(\d+)/.exec(String(b));
      if (m) ok(Number(m[1]));
    });
    child.on("exit", no);
  });
  const call = (method, p, { headers = {}, body } = {}) =>
    new Promise((ok, no) => {
      const r = http.request(
        {
          host: "127.0.0.1",
          port,
          method,
          path: p,
          headers: { host: `127.0.0.1:${port}`, ...headers },
        },
        (res) => {
          let s = "";
          res.on("data", (c) => (s += c));
          res.on("end", () =>
            ok({
              status: res.statusCode,
              headers: res.headers,
              text: s,
              body: s ? JSON.parse(s) : null,
            }),
          );
        },
      );
      r.on("error", no);
      r.end(body);
    });
  const post = (p, obj, headers = {}) =>
    call("POST", p, {
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(obj),
    });
  return { studio, port, call, post };
}

test("status, connect, references and disconnect through the server; the token is kept 0600 and never returned", async (t) => {
  const s = await start(t);
  const before = await s.call("GET", "/api/hosts/project-secrets");
  assert.equal(before.status, 200);
  assert.equal(before.headers["cache-control"], "no-store");
  const c = await s.post("/api/hosts/project-secrets/connect", { token: TOKEN, project: "garden" });
  assert.equal(c.status, 200, c.text);
  assert.ok(!c.text.includes(TOKEN), "the token is never in an answer");
  const file = path.join(s.studio, ".secrets", "1password-service-account");
  assert.equal(fs.readFileSync(file, "utf8").trim(), TOKEN);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const set = await s.post("/api/hosts/project-secrets/references", {
    action: "set",
    name: "STRIPE_SECRET_KEY",
    reference: "op://Vault/Item/field",
  });
  assert.equal(set.status, 200, set.text);
  const after = await s.call("GET", "/api/hosts/project-secrets");
  assert.equal(after.status, 200);
  assert.ok(!after.text.includes(TOKEN));
  assert.match(after.text, /op:\/\/Vault\/Item\/field/);
  assert.equal((await s.post("/api/hosts/project-secrets/disconnect", {})).status, 200);
  assert.ok(!fs.existsSync(file), "disconnect removes the stored token");
});

test("who may: the shared owner check (a loopback Host; a browser write from this Studio's own address, as JSON); every refusal says why", async (t) => {
  const s = await start(t);
  // A page elsewhere pointing its own name at 127.0.0.1 (DNS rebinding) sends its own Host.
  const rebound = await s.call("GET", "/api/hosts/project-secrets", {
    headers: { host: "evil.example" },
  });
  assert.equal(rebound.status, 403);
  assert.equal(typeof rebound.body.why, "string");
  assert.equal(
    (
      await s.post(
        "/api/hosts/project-secrets/references",
        { action: "remove", name: "X" },
        { host: "evil.example" },
      )
    ).status,
    403,
  );
  assert.equal(
    (await s.post("/api/hosts/project-secrets/connect", { token: TOKEN })).status,
    200,
    "connected first (a script on this machine: no Origin)",
  );
  const ref = { action: "set", name: "A_KEY", reference: "op://V/I/f" };
  // Origins: the Host's own and the Studio's page (SIGNIN_ORIGINS) pass; the owner's Serve name only for a local owner; anything
  // else, or a sandboxed page, doesn't. The same rule as every provider's writes (../lib/owner-check.mjs).
  assert.equal(
    (
      await s.post("/api/hosts/project-secrets/references", ref, {
        origin: `http://127.0.0.1:${s.port}`,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await s.post("/api/hosts/project-secrets/references", ref, {
        origin: "http://127.0.0.1:7480",
      })
    ).status,
    200,
    "the Studio's page origin",
  );
  for (const origin of [SERVE, "https://elsewhere.example", "null", "http://127.0.0.1:7481"])
    assert.equal(
      (await s.post("/api/hosts/project-secrets/references", ref, { origin })).status,
      403,
      origin,
    );
  // JSON only from a browser, POST only, no query; every refusal is { why }.
  const plain = await s.call("POST", "/api/hosts/project-secrets/disconnect", {
    headers: { "content-type": "text/plain", origin: `http://127.0.0.1:${s.port}` },
    body: "{}",
  });
  assert.equal(plain.status, 403);
  for (const [method, p, status] of [
    ["GET", "/api/hosts/project-secrets/connect", 405],
    ["POST", "/api/hosts/project-secrets", 405],
    ["GET", "/api/hosts/project-secrets?x=1", 400],
    ["GET", "/api/hosts/other", 404],
  ]) {
    const r = await s.call(method, p);
    assert.equal(r.status, status, p);
    assert.equal(typeof r.body?.why, "string", `${p} says why`);
  }
});

test("too large: answered 413 with why, even while a big upload is still being sent; nothing is written", async (t) => {
  const s = await start(t);
  const small = await s.post("/api/hosts/project-secrets/connect", {
    token: "ops_" + "b".repeat(9000),
  });
  assert.equal(small.status, 413);
  assert.equal(typeof small.body.why, "string");
  // A 5 MB body, declared and then streamed: the client still reads the 413 rather than a reset.
  for (const declared of [true, false]) {
    const big = "x".repeat(5_000_000);
    const r = await new Promise((ok, no) => {
      const q = http.request(
        {
          host: "127.0.0.1",
          port: s.port,
          method: "POST",
          path: "/api/hosts/project-secrets/connect",
          headers: {
            host: `127.0.0.1:${s.port}`,
            "content-type": "application/json",
            ...(declared
              ? { "content-length": Buffer.byteLength(big) }
              : { "transfer-encoding": "chunked" }),
          },
        },
        (res) => {
          let b = "";
          res.on("data", (c) => (b += c));
          res.on("end", () => ok({ status: res.statusCode, body: b }));
        },
      );
      q.on("error", no);
      q.end(big);
    });
    assert.equal(r.status, 413, declared ? "declared length" : "chunked");
    assert.match(r.body, /too large/);
  }
  assert.ok(
    !fs.existsSync(path.join(s.studio, ".secrets", "1password-service-account")),
    "nothing was written",
  );
});

test("through the Studio: the page's own origin with the apps runtime's Host (the hop every write takes) is this Studio", async (t) => {
  // The Studio's page (port 7480) forwards a write to the apps runtime, which proxies it here: the Origin stays the page's, the Host
  // becomes the runtime's. Without the Studio's origins this would refuse every save from the page.
  const s = await start(t, { STUDIO_LOCAL_OWNER: "1" });
  assert.equal((await s.post("/api/hosts/project-secrets/connect", { token: TOKEN })).status, 200);
  const ref = { action: "set", name: "A_KEY", reference: "op://V/I/f" };
  const viaRuntime = (origin) =>
    s.post("/api/hosts/project-secrets/references", ref, { host: "127.0.0.1:9441", origin });
  assert.equal(
    (await viaRuntime("http://127.0.0.1:7480")).status,
    200,
    "the page, via the runtime",
  );
  assert.equal((await viaRuntime(SERVE)).status, 200, "the owner's Serve name, for a local owner");
  const refused = await viaRuntime("http://127.0.0.1:9999");
  assert.equal(refused.status, 403);
  assert.equal(typeof refused.body.why, "string");
});
