// GitHub and Vercel for the box's agents: the states, a device sign-in (approved, declined, expired, replaced), sign out, and the HTTP
// routes. The CLIs are the INVENTED fixtures (fixtures/bin/gh, fixtures/bin/vercel) in temp folders; nothing reaches GitHub or Vercel.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { devStatus, devStart, devSignout, setup } from "../devlogin.mjs";
import { createSigninServer } from "../signin-server.mjs";
import { fixtureBin } from "./fixture-bin.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "signin-dev-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
// The fixture CLIs, each started by this Node (the provider's PATH is fixed, so `env node` may find none).
const BIN = path.join(tmp, "bin");
fixtureBin("gh", BIN);
fixtureBin("vercel", BIN);
let n = 0;
function world(extra = {}) {
  const dir = path.join(tmp, String(++n));
  const env = {
    SIGNIN_GH: path.join(BIN, "gh"),
    SIGNIN_GH_CONFIG_DIR: path.join(dir, "agent", ".config", "gh"),
    SIGNIN_VERCEL: path.join(BIN, "vercel"),
    SIGNIN_VERCEL_DIR: path.join(dir, "agent", ".local", "share", "com.vercel.cli"),
    SIGNIN_AGENT_HOME: path.join(dir, "agent"),
    FIXTURE_HOME: path.join(dir, "fx"),
    FIXTURE_DEV_WAIT: "5",
    ...extra,
  };
  fs.mkdirSync(env.FIXTURE_HOME, { recursive: true });
  return {
    env,
    touch: (f) => fs.writeFileSync(path.join(env.FIXTURE_HOME, f), ""),
    fx: (f) => path.join(env.FIXTURE_HOME, f),
  };
}
const quick = { sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50))) };
const until = async (f, ms = 10_000) => {
  const end = Date.now() + ms;
  let v;
  while (Date.now() < end) {
    v = await f();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  return v;
};

test("set up: every program and folder is explicit and absolute; a missing CLI is 'not installed'; an unknown service is refused", async () => {
  for (const s of ["github", "vercel"]) {
    for (const k of [
      s === "github" ? "SIGNIN_GH" : "SIGNIN_VERCEL",
      s === "github" ? "SIGNIN_GH_CONFIG_DIR" : "SIGNIN_VERCEL_DIR",
      "SIGNIN_AGENT_HOME",
    ]) {
      assert.deepEqual(
        await devStatus(s, world({ [k]: "" }).env),
        { state: "not_set_up" },
        `${s} without ${k}`,
      );
      assert.deepEqual(
        await devStatus(s, world({ [k]: "relative/path" }).env),
        { state: "not_set_up" },
        `${s} with a relative ${k}`,
      );
    }
    assert.deepEqual(
      await devStatus(
        s,
        world({ [s === "github" ? "SIGNIN_GH" : "SIGNIN_VERCEL"]: "/nonexistent/cli" }).env,
      ),
      { state: "not_installed" },
    );
  }
  assert.deepEqual(setup("gitlab", world().env), { state: "unknown_service" });
});

for (const [service, link, code, account] of [
  ["github", "https://github.com/login/device", "FX12-AB34", "fixture-dev"],
  ["vercel", "https://vercel.com/oauth/device?user_code=FIXT-CODE", null, "fixture-vercel"],
]) {
  test(`${service}: signed out, then a device sign-in waits with its link${code ? " and code" : ""}, and once approved the agents are signed in`, async () => {
    const w = world();
    assert.deepEqual(await devStatus(service, w.env), { state: "signed_out" });
    if (service === "vercel")
      assert.ok(
        !fs.existsSync(w.fx("vercel-whoami-unauthed")),
        "with no login, status never runs whoami (the real one would start a login)",
      );
    const s = await devStart(service, w.env, quick);
    assert.equal(s.state, "waiting");
    assert.equal(s.link, link);
    assert.equal(s.code, code);
    assert.ok(Date.parse(s.expiresAt) > Date.now());
    w.touch("dev-approved");
    const done = await until(async () => {
      const x = await devStatus(service, w.env);
      return x.state === "signed_in" ? x : null;
    });
    assert.deepEqual(done, { state: "signed_in", account });
    if (service === "github") {
      const logins = fs
        .readFileSync(w.fx("gh-logins"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      assert.deepEqual(logins.at(-1), [
        "auth",
        "login",
        "--web",
        "--hostname",
        "github.com",
        "--git-protocol",
        "https",
        "--skip-ssh-key",
        "--insecure-storage",
        "--scopes",
        "workflow",
      ]);
      const git = await until(
        () =>
          fs.existsSync(w.fx("gh-setup-git")) &&
          JSON.parse(fs.readFileSync(w.fx("gh-setup-git"), "utf8")),
      );
      assert.deepEqual(
        git,
        { home: w.env.SIGNIN_AGENT_HOME, cfg: w.env.SIGNIN_GH_CONFIG_DIR },
        "git push uses the login, in the agents' own HOME and gh folder",
      );
      assert.ok(
        fs.existsSync(path.join(w.env.SIGNIN_GH_CONFIG_DIR, "hosts.yml")),
        "the login is in the folder the agents' gh reads",
      );
    } else
      assert.ok(
        fs.existsSync(path.join(w.env.SIGNIN_VERCEL_DIR, "auth.json")),
        "the login is in the folder the agents' vercel reads",
      );
    // Sign out: the CLI's own logout, in the agents' folder.
    if (service === "github") {
      // setup-git failing is said (git push isn't using the login), not hidden behind 'signed in'.
      const g = world();
      g.touch("gh-setup-git-fails");
      await devStart("github", g.env, quick);
      g.touch("dev-approved");
      const x = await until(async () => {
        const v = await devStatus("github", g.env);
        return v.state === "signed_in" && "gitSetup" in v ? v : null;
      });
      assert.equal(x?.gitSetup, false);
    }
    assert.deepEqual(await devSignout(service, w.env), { state: "signed_out" });
  });

  test(`${service}: declined or expired says so and changes nothing; starting again replaces a waiting one; a broken login offers a new one`, async () => {
    const w = world({ FIXTURE_DEV_WAIT: "0.6" });
    await devStart(service, w.env, quick);
    w.touch("dev-declined");
    assert.equal(
      (
        await until(async () => {
          const x = await devStatus(service, w.env);
          return x.state !== "waiting" ? x : null;
        })
      ).ended,
      "declined",
    );
    await devStart(service, w.env, quick); // the fixture's wait (0.6 s) runs out: the code expired
    assert.deepEqual(
      await until(async () => {
        const x = await devStatus(service, w.env);
        return x.state !== "waiting" ? x : null;
      }),
      { state: "signed_out", ended: "expired" },
    );
    // Replaced: a second start while one waits stops the first; only the second is waiting.
    const w2 = world();
    const a = await devStart(service, w2.env, quick),
      b = await devStart(service, w2.env, quick);
    assert.equal(a.state, "waiting");
    assert.equal(b.state, "waiting");
    w2.touch("dev-approved");
    assert.equal(
      (
        await until(async () => {
          const x = await devStatus(service, w2.env);
          return x.state === "signed_in" ? x : null;
        })
      ).state,
      "signed_in",
    );
    // A saved login that can't be confirmed now (an outage, an error, a dead token): 'unconfirmed', and Sign out still removes it.
    w2.touch(service === "github" ? "gh-broken" : "vercel-broken");
    if (service === "vercel") w2.touch("vercel-offline");
    assert.equal((await devStatus(service, w2.env)).state, "unconfirmed");
    assert.deepEqual(
      await devSignout(service, w2.env),
      { state: "signed_out" },
      "signed out even though the check failed",
    );
    assert.ok(
      !fs.existsSync(
        path.join(
          service === "github" ? w2.env.SIGNIN_GH_CONFIG_DIR : w2.env.SIGNIN_VERCEL_DIR,
          service === "github" ? "hosts.yml" : "auth.json",
        ),
      ),
      "the login is gone from the agents' folder",
    );
  });

  test(`${service}: sign out while a sign-in waits stops it (its process ends) and leaves nothing waiting`, async () => {
    const w = world();
    const s = await devStart(service, w.env, quick);
    assert.equal(s.state, "waiting");
    assert.deepEqual(await devSignout(service, w.env), { state: "signed_out" });
    assert.equal((await devStatus(service, w.env)).state, "signed_out", "not waiting any more");
    w.touch("dev-approved");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(
      (await devStatus(service, w.env)).state,
      "signed_out",
      "the stopped login never completes later",
    );
  });

  test(`${service}: no link within the wait answers 'failed', never a hung page; nothing existing is touched`, async () => {
    const w = world();
    w.touch("dev-no-link");
    const s = await devStart(service, w.env, { ...quick, wait: 300 });
    assert.deepEqual(s, { state: "signed_out", ended: "failed" });
  });
}

test("HTTP: the local owner reads; start and sign out are POST {} from the Studio's origin", async () => {
  const calls = [];
  const fake = {
    status: async (s) => ({ state: "signed_out", s }),
    start: async (s) => {
      calls.push(["start", s]);
      return { state: "waiting", link: "https://github.com/login/device", code: "AB12-CD34" };
    },
    signout: async (s) => {
      calls.push(["signout", s]);
      return { state: "signed_out" };
    },
  };
  const env = { SIGNIN_ORIGINS: "https://box-a.example.invalid" };
  const up = async (owner, e = env) => {
    const s = createSigninServer({ owner, env: e, dev: fake });
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    return s;
  };
  const call = (s, p, { method = "GET", body, origin = "https://box-a.example.invalid" } = {}) =>
    fetch(`http://127.0.0.1:${s.address().port}${p}`, {
      method,
      headers: { origin, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(async (r) => ({
      status: r.status,
      cache: r.headers.get("cache-control"),
      body: await r.json(),
    }));
  const s = await up(async () => ({ owner: true, email: "owner@example.invalid" }));
  try {
    const g = await call(s, "/api/signin/dev/github");
    assert.equal(g.status, 200);
    assert.equal(g.cache, "no-store");
    assert.deepEqual(g.body, { state: "signed_out", s: "github" });
    assert.equal((await call(s, "/api/signin/dev/vercel")).body.s, "vercel");
    assert.equal((await call(s, "/api/signin/dev/gitlab")).status, 404);
    assert.equal(
      (await call(s, "/api/signin/dev/github", { method: "POST", body: {} })).status,
      405,
    );
    assert.equal((await call(s, "/api/signin/dev/github/start")).status, 405);
    assert.equal(
      (
        await call(s, "/api/signin/dev/github/start", {
          method: "POST",
          body: {},
          origin: "https://evil.example",
        })
      ).status,
      403,
    );
    assert.equal(
      (await call(s, "/api/signin/dev/github/start", { method: "POST", body: { scopes: "admin" } }))
        .status,
      400,
      "nothing in the body: scopes are fixed",
    );
    assert.equal(
      (await call(s, "/api/signin/dev/github/nope", { method: "POST", body: {} })).status,
      404,
    );
    const raw = (body, type) =>
      fetch(`http://127.0.0.1:${s.address().port}/api/signin/dev/github/start`, {
        method: "POST",
        headers: { origin: "https://box-a.example.invalid", "content-type": type },
        body,
      }).then((r) => r.status);
    assert.equal(await raw("{}", "text/plain"), 415, "JSON only");
    assert.equal(
      await raw(JSON.stringify({ x: "y".repeat(5000) }), "application/json"),
      413,
      "4 KiB cap",
    );
    assert.equal(await raw("{not json", "application/json"), 400);
    assert.equal(
      (await call(s, "/api/signin/dev/github/start", { method: "POST", body: {} })).body.code,
      "AB12-CD34",
    );
    assert.equal(
      (await call(s, "/api/signin/dev/vercel/signout", { method: "POST", body: {} })).status,
      200,
    );
    assert.deepEqual(calls, [
      ["start", "github"],
      ["signout", "vercel"],
    ]);
  } finally {
    s.close();
  }
  const nobody = await up(async () => ({ owner: false }));
  try {
    assert.equal((await call(nobody, "/api/signin/dev/github")).status, 403);
  } finally {
    nobody.close();
  }
  assert.equal(calls.length, 2, "only the local owner's start and sign-out ran");
});

test("vercel runs without its update check (its worker holds the CLI's output open up to 10 s; Vercel CLI)", async () => {
  const w = world();
  await devStart("vercel", w.env, quick);
  w.touch("dev-approved");
  await until(async () => (await devStatus("vercel", w.env)).state === "signed_in");
  await devSignout("vercel", w.env);
  const runs = fs.readFileSync(w.fx("vercel-env"), "utf8").trim().split("\n");
  assert.ok(
    runs.some((l) => l.startsWith("login ")) &&
      runs.some((l) => l.startsWith("whoami ")) &&
      runs.some((l) => l.startsWith("logout ")),
    runs.join(" | "),
  );
  assert.ok(
    runs.every((l) => l.endsWith("update-check-off=1")),
    runs.join(" | "),
  );
});

test("each service's waiting sign-in ends with its own code: GitHub 15 minutes, Vercel 10 (the provider CLIs)", async () => {
  for (const [service, min] of [
    ["github", 15],
    ["vercel", 10],
  ]) {
    const w = world({ FIXTURE_DEV_WAIT: "3" }),
      s = await devStart(service, w.env, quick);
    const left = (Date.parse(s.expiresAt) - Date.now()) / 60_000;
    assert.ok(
      left > min - 0.2 && left <= min,
      `${service}: ${left.toFixed(2)} min left, expected about ${min}`,
    );
    await devSignout(service, w.env);
  }
});

test("vercel with the network gone: the check and the sign out each give up in about 8 s, and the login still goes (Vercel CLI)", async () => {
  const w = world();
  await devStart("vercel", w.env, quick);
  w.touch("dev-approved");
  await until(async () => (await devStatus("vercel", w.env)).state === "signed_in");
  w.touch("vercel-hang");
  let t = Date.now();
  assert.deepEqual(await devStatus("vercel", w.env), { state: "unconfirmed", account: null });
  const check = Date.now() - t;
  t = Date.now();
  assert.deepEqual(await devSignout("vercel", w.env), { state: "signed_out" });
  const out = Date.now() - t;
  assert.ok(
    check < 12_000 && out < 12_000,
    `check ${check} ms, sign out ${out} ms: both must stay well under the Studio's 30 s forward`,
  );
  assert.equal(fs.existsSync(path.join(w.env.SIGNIN_VERCEL_DIR, "auth.json")), false);
});
