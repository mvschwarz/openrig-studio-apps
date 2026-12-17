// The real local gate, through HTTP, with no provider account or external network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { readFileSync } from "node:fs";
import { ownerGate, localOwner, writeOrigins } from "../local-owner.mjs";
import { createSigninServer } from "../signin-server.mjs";

const ORIGIN = "http://127.0.0.1:9440";
const SERVE = "https://studio.example.invalid";
const ENV = {
  STUDIO_LOCAL_OWNER: "1",
  SIGNIN_ORIGINS: `${ORIGIN},http://localhost:9440`,
  STUDIO_LOCAL_SERVE_ORIGINS: SERVE,
};
const verbs = JSON.parse(readFileSync(new URL("../provider.json", import.meta.url), "utf8")).verbs;

async function serve(env = ENV) {
  const calls = [];
  const dev = {
    status: async (service) => {
      calls.push(["status", service]);
      return { state: "signed_out" };
    },
    start: async (service) => {
      calls.push(["start", service]);
      return { state: "waiting" };
    },
    signout: async (service) => {
      calls.push(["signout", service]);
      return { state: "signed_out" };
    },
  };
  const tailscale = { status: async () => ({ state: "signed_out", loginUrl: null }) };
  // A provider's environment is its process's: the shared owner check (../lib/owner-check.mjs) reads the Studio's origins there.
  const KEYS = ["STUDIO_LOCAL_OWNER", "SIGNIN_ORIGINS", "STUDIO_LOCAL_SERVE_ORIGINS"];
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS)
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  const server = createSigninServer({ env, dev, tailscale });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const call = (
    path,
    { method = "GET", host = "127.0.0.1:9440", origin, type = "application/json", body } = {},
  ) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: server.address().port,
          path,
          method,
          headers: {
            host,
            ...(origin === undefined ? {} : { origin }),
            ...(body === undefined ? {} : { "content-type": type }),
          },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            text += chunk;
          });
          res.on("end", () =>
            resolve({
              status: res.statusCode,
              cache: res.headers["cache-control"],
              body: text ? JSON.parse(text) : null,
            }),
          );
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  const restore = () => {
    for (const k of KEYS)
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
  };
  return { call, calls, stop: () => new Promise((r) => server.close(r)).finally(restore) };
}

test("a local declaration is required; invalid declarations and non-loopback origins fail at startup", async () => {
  for (const env of [{}, { STUDIO_LOCAL_OWNER: "" }]) {
    const gate = ownerGate(env);
    assert.equal((await gate({ headers: { host: "127.0.0.1:9440" } })).owner, false);
    assert.match(gate.kind, /refuses all/);
  }
  for (const value of ["0", "true", "yes"])
    assert.throws(() => ownerGate({ ...ENV, STUDIO_LOCAL_OWNER: value }), /STUDIO_LOCAL_OWNER/);
  for (const origin of [
    "https://localhost:9440",
    "http://elsewhere.example.invalid",
    "http://127.0.0.1:9440/path",
    "null",
  ])
    assert.throws(() => ownerGate({ ...ENV, SIGNIN_ORIGINS: origin }), /loopback origins/);
  assert.equal(localOwner(ENV), true);
});

test("the real gate admits only a loopback Host, not a missing, malformed or rebound Host", async () => {
  const gate = ownerGate(ENV);
  for (const host of ["127.0.0.1:9440", "localhost:9440", "[::1]:9440"])
    assert.deepEqual(await gate({ headers: { host } }), {
      owner: true,
      local: true,
      localPrimary: true,
    });
  for (const host of [
    undefined,
    "",
    "[",
    "studio.example.invalid",
    "127.0.0.1.example.invalid",
    "localhost.example.invalid",
  ])
    assert.equal(
      (await gate({ headers: host === undefined ? {} : { host } })).owner,
      false,
      String(host),
    );
});

test("every declared route refuses a nonlocal request before a provider can run", async () => {
  const s = await serve();
  try {
    for (const path of verbs)
      for (const method of ["GET", "POST"]) {
        const r = await s.call(path, {
          method,
          host: "rebound.example.invalid",
          origin: ORIGIN,
          ...(method === "POST" ? { body: "{}" } : {}),
        });
        assert.equal(r.status, 403, `${method} ${path}`);
        assert.equal(r.body.error, "This request didn't come from this machine's Studio.");
        assert.equal(r.cache, "no-store");
      }
    assert.deepEqual(s.calls, []);
  } finally {
    await s.stop();
  }
});

test("an undeclared local owner cannot read or write any provider", async () => {
  const s = await serve({ SIGNIN_ORIGINS: ORIGIN });
  try {
    for (const path of verbs) {
      assert.equal((await s.call(path, { origin: ORIGIN })).status, 403, path);
      assert.equal(
        (await s.call(path, { method: "POST", origin: ORIGIN, body: "{}" })).status,
        403,
        path,
      );
    }
    assert.deepEqual(s.calls, []);
  } finally {
    await s.stop();
  }
});

test("local writes accept only exact configured loopback or Serve origins and keep JSON refusal codes", async () => {
  const s = await serve();
  try {
    assert.equal((await s.call("/api/signin/dev/github")).status, 200);
    for (const origin of [ORIGIN, "http://localhost:9440", SERVE])
      assert.equal(
        (await s.call("/api/signin/dev/github/start", { method: "POST", origin, body: "{}" }))
          .status,
        200,
        origin,
      );
    for (const origin of [
      undefined,
      "null",
      "https://elsewhere.example.invalid",
      `${SERVE}/path`,
      "http://127.0.0.1:9441",
    ])
      assert.equal(
        (await s.call("/api/signin/dev/github/start", { method: "POST", origin, body: "{}" }))
          .status,
        403,
        String(origin),
      );
    // A browser write that isn't JSON: the shared owner check refuses it first (it sees the real request), with its words.
    const plain = await s.call("/api/signin/dev/github/start", {
      method: "POST",
      origin: ORIGIN,
      type: "text/plain",
      body: "{}",
    });
    assert.equal(plain.status, 403);
    assert.match(JSON.stringify(plain.body), /JSON/);
    assert.equal(
      (
        await s.call("/api/signin/dev/github/start", {
          method: "POST",
          origin: ORIGIN,
          body: "{bad",
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await s.call("/api/signin/dev/github/start", {
          method: "POST",
          origin: ORIGIN,
          body: '{"extra":true}',
        })
      ).status,
      400,
    );
    assert.deepEqual(s.calls, [
      ["status", "github"],
      ["start", "github"],
      ["start", "github"],
      ["start", "github"],
    ]);
  } finally {
    await s.stop();
  }
});

test("Serve origins grant nothing without the local declaration, and invalid entries are ignored", () => {
  assert.deepEqual([...writeOrigins(ORIGIN, { STUDIO_LOCAL_SERVE_ORIGINS: SERVE })], [ORIGIN]);
  assert.deepEqual(
    [
      ...writeOrigins(ORIGIN, {
        ...ENV,
        STUDIO_LOCAL_SERVE_ORIGINS: `${SERVE},https://bad.example.invalid/path,null,javascript:invalid`,
      }),
    ],
    [ORIGIN, SERVE],
  );
});
