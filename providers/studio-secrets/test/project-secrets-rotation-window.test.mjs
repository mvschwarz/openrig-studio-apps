// A run during a rotation's window: the writer has published the new generation and not yet replaced the token (the real
// settings writer with its token replace held). The run must not use the old token under the new generation's name. Invented values only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runWithSecrets } from "../lib/project-secrets-run.mjs";
import { connect, setReference, configHelper } from "../lib/project-secrets-setup.mjs";
import { createProjectSecrets, TOKEN_FILE } from "../lib/project-secrets.mjs";

const OLD = "ops_INVENTED_FIXTURE_TOKEN_old_0000000000000000",
  NEW = "ops_INVENTED_FIXTURE_TOKEN_new_0000000000000000";
const VALUE = "sk_test_INVENTED_FIXTURE_VALUE_0002",
  REF = "op://Invented/Stripe/secret";
// INVENTED stand-in for `op run --env-file F -- cmd`: accepts only FAKE_OP_EXPECT, and records which token it was given (as old/new, never the value).
const FAKE_OP = `#!/usr/bin/env node
const fs = require('fs'), { spawnSync } = require('child_process');
const a = process.argv.slice(2), i = a.indexOf('--'), t = process.env.OP_SERVICE_ACCOUNT_TOKEN;
fs.appendFileSync(process.env.FAKE_OP_LOG, (t === ${JSON.stringify(OLD)} ? 'old' : t === ${JSON.stringify(NEW)} ? 'new' : 'other') + '\\n');
if (t !== process.env.FAKE_OP_EXPECT) { process.stderr.write('[ERROR] unauthorized: invalid service account token'); process.exit(1); }
const env = { ...process.env }; delete env.OP_SERVICE_ACCOUNT_TOKEN;
for (const line of fs.readFileSync(a[2], 'utf8').split('\\n').filter(Boolean)) env[line.slice(0, line.indexOf('='))] = ${JSON.stringify(VALUE)};
process.exit(spawnSync(a[i + 1], a.slice(i + 2), { env, stdio: 'ignore' }).status ?? 1);
`;
const waitFor = async (p, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fs.existsSync(p)) {
    if (Date.now() > end) throw Error("timed out waiting for " + p);
    await new Promise((r) => setTimeout(r, 20));
  }
};

async function windowRun(t, expect) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "creds-window-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const studio = path.join(dir, "studio");
  fs.mkdirSync(studio);
  fs.writeFileSync(
    path.join(studio, "studio.json"),
    JSON.stringify({ apps: ["home"], keep: { me: true } }),
  );
  const op = path.join(dir, "op");
  fs.writeFileSync(op, FAKE_OP, { mode: 0o755 });
  const log = path.join(dir, "op.log"),
    flag = path.join(dir, "in-window"),
    release = path.join(dir, "release");
  assert.ok((await connect({ studioDir: studio, token: OLD })).done);
  assert.ok(
    (await setReference({ studioDir: studio, name: "STRIPE_SECRET_KEY", reference: REF })).done,
  );
  const prior = JSON.parse(
    fs.readFileSync(path.join(studio, "studio.json"), "utf8"),
  ).projectSecrets;
  const nextGen = "g-rotation-window-new";
  // 1) The rotation starts and stops inside its window: new generation published, old token still stored.
  // The real writer, with only its token replace held (the test seam) until the release file appears; the lock stays held.
  const rotDone = configHelper(
    {
      file: path.join(studio, "studio.json"),
      expected: prior,
      projectSecrets: { ...prior, credentialGeneration: nextGen },
      tokenFile: path.join(studio, TOKEN_FILE),
      token: NEW,
    },
    {
      beforeTokenReplace: async () => {
        fs.writeFileSync(flag, "");
        await waitFor(release, 15000);
      },
    },
  );
  await waitFor(flag);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(studio, "studio.json"), "utf8")).projectSecrets
      .credentialGeneration,
    nextGen,
    "in the window: new generation published",
  );
  assert.equal(
    fs.readFileSync(path.join(studio, TOKEN_FILE), "utf8").trim(),
    OLD,
    "in the window: old token still stored",
  );
  // 2) A run starts in the window.
  let finished = false;
  const run = runWithSecrets({
    studioDir: studio,
    argv: [process.execPath, "-e", ""],
    opBin: op,
    stdio: "ignore",
    env: { ...process.env, FAKE_OP_LOG: log, FAKE_OP_EXPECT: expect },
  }).then((r) => {
    finished = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 400));
  const finishedInWindow = finished,
    usedInWindow = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
  // 3) The rotation completes.
  fs.writeFileSync(release, "");
  assert.equal((await rotDone).changed, true);
  const r = await run;
  const obs = JSON.parse(
    fs.readFileSync(path.join(studio, ".runtime/project-secrets.json"), "utf8"),
  );
  const state = (await createProjectSecrets({ studioDir: studio }).read()).state;
  return {
    finishedInWindow,
    usedInWindow,
    tokensUsed: fs.readFileSync(log, "utf8").trim().split("\n"),
    r,
    obs,
    state,
    nextGen,
  };
}

test("a run in the rotation window waits for it, uses the new token and names the new generation", async (t) => {
  const w = await windowRun(t, NEW);
  assert.equal(w.finishedInWindow, false, "the run did not complete inside the window");
  assert.deepEqual(w.usedInWindow, [], "op was not called inside the window");
  assert.deepEqual(w.tokensUsed, ["new", "new"], "probe and command both used the new token");
  assert.deepEqual(
    [w.r.resolution, w.r.use, w.obs.credentialGeneration, w.state],
    ["resolved", "succeeded", w.nextGen, "used"],
  );
});

test("the old token never succeeds under the new generation", async (t) => {
  const w = await windowRun(t, OLD); // a stand-in that would accept only the OLD token
  assert.ok(
    !w.tokensUsed.includes("old"),
    "the old token was not used after the new generation was published",
  );
  assert.notEqual(w.state, "used");
  assert.equal(w.obs.credentialGeneration, w.nextGen);
  assert.equal(w.r.resolution, "refused");
});
