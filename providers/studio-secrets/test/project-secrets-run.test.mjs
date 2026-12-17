// Project credentials setup / use / rotate / disconnect, against an INVENTED
// stand-in for the 1Password CLI (fixtures below; no real vault, account or token). The stand-in behaves like `op run --env-file F -- cmd`: it checks
// OP_SERVICE_ACCOUNT_TOKEN, resolves op:// lines from a fake vault file into the child's environment, and runs the command; it can also refuse or be
// unreachable. Values never reach observations, status or the launcher's own messages.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { runWithSecrets } from "../lib/project-secrets-run.mjs";
import {
  connect,
  disconnect,
  setReference,
  removeReference,
} from "../lib/project-secrets-setup.mjs";
import { createProjectSecrets, TOKEN_FILE } from "../lib/project-secrets.mjs";
import { OP_REFERENCE, MAX_REFERENCES } from "../lib/project-secrets-binding.mjs";

const FAKE_TOKEN = "ops_INVENTED_FIXTURE_TOKEN_not_a_real_credential_0001";
const OTHER_TOKEN = "ops_INVENTED_FIXTURE_TOKEN_not_a_real_credential_0002";
const FAKE_VALUE = "sk_test_INVENTED_FIXTURE_VALUE_0001";
const CLI = path.resolve("providers/studio-secrets/bin/openrig-credentials.mjs");
const FAKE_OP = `#!/usr/bin/env node
// INVENTED test stand-in for the 1Password CLI's \`op run --env-file F -- cmd\`. Not 1Password.
const fs = require('fs'), { spawnSync } = require('child_process');
const a = process.argv.slice(2), i = a.indexOf('--');
if (a[0] !== 'run' || a[1] !== '--env-file' || i < 0) { process.stderr.write('unsupported invocation'); process.exit(64); }
if (process.env.FAKE_OP_MODE === 'unreachable') { process.stderr.write('dial tcp: lookup my.1password.com: no such host'); process.exit(1); }
if (process.env.OP_SERVICE_ACCOUNT_TOKEN !== process.env.FAKE_OP_EXPECT) { process.stderr.write('[ERROR] unauthorized: invalid service account token'); process.exit(1); }
const vault = JSON.parse(fs.readFileSync(process.env.FAKE_OP_VAULT, 'utf8')), env = { ...process.env };
for (const line of fs.readFileSync(a[2], 'utf8').split('\\n').filter(Boolean)) {
  const [name, raw] = [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim()];
  // As 1Password's environment-file rules: quotes around a value are removed, and what they hold (spaces too) is kept.
  const ref = /^(['"]).*\\1$/.test(raw) ? raw.slice(1, -1) : raw;
  if (!(ref in vault)) { process.stderr.write('[ERROR] "' + ref + '" isn\\'t an item in this vault'); process.exit(1); }
  env[name] = vault[ref];
}
delete env.OP_SERVICE_ACCOUNT_TOKEN;
const r = spawnSync(a[i + 1], a.slice(i + 2), { env, stdio: 'inherit' });
process.exit(r.status ?? 1);
`;

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "credentials-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const studio = path.join(dir, "studio");
  await fs.mkdir(studio);
  await fs.writeFile(
    path.join(studio, "studio.json"),
    JSON.stringify({ apps: ["home", "connections"], keep: { me: true } }),
  );
  const op = path.join(dir, "op");
  await fs.writeFile(op, FAKE_OP, { mode: 0o755 });
  const vault = path.join(dir, "vault.json");
  await fs.writeFile(
    vault,
    JSON.stringify({
      "op://Invented/Stripe/secret": FAKE_VALUE,
      "op://Invented/GitHub/token": "ghp_INVENTED_FIXTURE",
      "op://Team Vault/Stripe Live/secret": FAKE_VALUE,
    }),
  );
  const marker = path.join(dir, "ran");
  // The "official CLI": checks it received the value, without printing it.
  const consumer = [
    process.execPath,
    "-e",
    `require('fs').writeFileSync(${JSON.stringify(marker)}, process.env.STRIPE_SECRET_KEY === ${JSON.stringify(FAKE_VALUE)} ? 'got-it' : 'missing'); process.exit(Number(process.env.EXIT_WITH || 0))`,
  ];
  const env = { ...process.env, FAKE_OP_VAULT: vault, FAKE_OP_EXPECT: FAKE_TOKEN };
  const reader = createProjectSecrets({ studioDir: studio });
  const run = (o = {}) =>
    runWithSecrets({
      studioDir: studio,
      argv: consumer,
      opBin: op,
      stdio: "ignore",
      ...o,
      env: { ...env, ...(o.env || {}) },
    });
  const all = async () =>
    [
      await fs.readFile(path.join(studio, "studio.json"), "utf8"),
      await fs.readFile(path.join(studio, ".runtime/project-secrets.json"), "utf8").catch(() => ""),
      JSON.stringify(await reader.read()),
    ].join("\n");
  return { dir, studio, op, env, marker, reader, run, all };
}

test("connect stores the token owner-only, never returns it, keeps other config, and a rotate bumps the generation", async (t) => {
  const f = await fixture(t);
  assert.equal((await connect({ studioDir: f.studio, token: "not-a-token" })).done, false);
  const c = await connect({
    studioDir: f.studio,
    token: FAKE_TOKEN,
    project: "garden",
    custodian: "Invented owner",
  });
  assert.deepEqual([c.done, c.rotated], [true, false]);
  assert.ok(!JSON.stringify(c).includes(FAKE_TOKEN));
  const st = await fs.stat(path.join(f.studio, TOKEN_FILE)),
    dirSt = await fs.stat(path.dirname(path.join(f.studio, TOKEN_FILE)));
  assert.equal(st.mode & 0o777, 0o600);
  assert.equal(dirSt.mode & 0o777, 0o700);
  const cfg = JSON.parse(await fs.readFile(path.join(f.studio, "studio.json"), "utf8"));
  assert.deepEqual(
    [cfg.apps, cfg.keep],
    [["home", "connections"], { me: true }],
    "other config is kept exactly",
  );
  const s1 = await f.reader.read();
  assert.deepEqual([s1.state, s1.connected, s1.references], ["unverified", true, []]);
  const r = await connect({ studioDir: f.studio, token: OTHER_TOKEN });
  assert.equal(r.rotated, true);
  assert.notEqual(r.credentialGeneration, c.credentialGeneration);
  assert.ok(
    !(await f.all()).includes(FAKE_TOKEN) && !(await f.all()).includes(OTHER_TOKEN),
    "no token in config, observation or status",
  );
});

test("references: only named op:// pointers; status lists them; a malformed one changes nothing", async (t) => {
  const f = await fixture(t);
  await connect({ studioDir: f.studio, token: FAKE_TOKEN });
  for (const [n, ref] of [
    ["lower", "op://V/I/f"],
    ["STRIPE", "sk_live_value"],
    ["STRIPE", "https://x"],
  ])
    assert.equal(
      (await setReference({ studioDir: f.studio, name: n, reference: ref })).done,
      false,
      `${n} ${ref}`,
    );
  assert.equal(
    (
      await setReference({
        studioDir: f.studio,
        name: "STRIPE_SECRET_KEY",
        reference: "op://Invented/Stripe/secret",
      })
    ).count,
    1,
  );
  assert.equal(
    (
      await setReference({
        studioDir: f.studio,
        name: "GITHUB_TOKEN",
        reference: "op://Invented/GitHub/token",
      })
    ).count,
    2,
  );
  const s = await f.reader.read();
  assert.deepEqual(
    s.references.map((r) => r.name),
    ["GITHUB_TOKEN", "STRIPE_SECRET_KEY"],
  );
  assert.equal(s.state, "unverified");
  assert.equal((await removeReference({ studioDir: f.studio, name: "GITHUB_TOKEN" })).count, 1);
  assert.equal((await removeReference({ studioDir: f.studio, name: "GITHUB_TOKEN" })).done, false);
});

test("use: the official command gets the value through op run; the observation says resolved/used with no value; temp files are gone", async (t) => {
  const f = await fixture(t);
  await connect({ studioDir: f.studio, token: FAKE_TOKEN });
  await setReference({
    studioDir: f.studio,
    name: "STRIPE_SECRET_KEY",
    reference: "op://Invented/Stripe/secret",
  });
  // This test's own temp folder: other test files running in parallel make and remove the same kind of folder in the shared one.
  const own = await fs.mkdtemp(path.join(os.tmpdir(), "psr-own-")),
    prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = own;
  t.after(async () => {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
    await fs.rm(own, { recursive: true, force: true });
  });
  const before = (await fs.readdir(os.tmpdir())).filter((x) =>
    x.startsWith("openrig-credentials-"),
  ).length;
  const r = await f.run();
  assert.deepEqual([r.exit, r.resolution, r.use], [0, "resolved", "succeeded"]);
  assert.equal(
    await fs.readFile(f.marker, "utf8"),
    "got-it",
    "the consumer received the credential",
  );
  const s = await f.reader.read();
  assert.equal(s.state, "used");
  assert.ok(
    !(await f.all()).includes(FAKE_VALUE),
    "the value is nowhere in config, observation or status",
  );
  assert.equal(
    (await fs.readdir(os.tmpdir())).filter((x) => x.startsWith("openrig-credentials-")).length,
    before,
    "the env-file folder is removed",
  );
  // The command's own failure is the use outcome, not a refusal.
  const failed = await f.run({ env: { EXIT_WITH: "5" } });
  assert.deepEqual([failed.exit, failed.resolution, failed.use], [5, "resolved", "failed"]);
  assert.equal((await f.reader.read()).state, "use_failed");
});

test("refused, unreachable, not connected, unsafe token file and missing op: nothing runs, the reason is recorded, never a value or op message", async (t) => {
  const f = await fixture(t);
  await connect({ studioDir: f.studio, token: FAKE_TOKEN });
  await setReference({
    studioDir: f.studio,
    name: "STRIPE_SECRET_KEY",
    reference: "op://Invented/Stripe/secret",
  });
  for (const [o, resolution, state] of [
    [{ env: { FAKE_OP_EXPECT: "ops_someone_else_INVENTED_00000000" } }, "refused", "refused"],
    [{ env: { FAKE_OP_MODE: "unreachable" } }, "unreachable", "unreachable"],
    [{ opBin: path.join(f.dir, "no-such-op") }, "unsupported", "unsupported"],
  ]) {
    await fs.rm(f.marker, { force: true });
    const r = await f.run(o);
    assert.deepEqual([r.resolution, r.use], [resolution, "not-run"]);
    assert.notEqual(r.exit, 0);
    await assert.rejects(fs.readFile(f.marker), "the command never ran");
    assert.equal((await f.reader.read()).state, state);
    const obs = await fs.readFile(path.join(f.studio, ".runtime/project-secrets.json"), "utf8");
    assert.doesNotMatch(
      obs,
      /unauthorized|no such host|ERROR|INVENTED_FIXTURE/,
      "no op message or value in the observation",
    );
  }
  await fs.chmod(path.join(f.studio, TOKEN_FILE), 0o644);
  assert.match((await f.run()).error, /owner only/);
  await disconnect({ studioDir: f.studio });
  const r = await f.run();
  assert.deepEqual([r.resolution, r.use], ["refused", "not-run"]);
  assert.match(r.error, /no 1Password service account is connected/);
});

test("disconnect removes the token and bumps the generation, so an earlier success no longer counts", async (t) => {
  const f = await fixture(t);
  await connect({ studioDir: f.studio, token: FAKE_TOKEN });
  await setReference({
    studioDir: f.studio,
    name: "STRIPE_SECRET_KEY",
    reference: "op://Invented/Stripe/secret",
  });
  await f.run();
  assert.equal((await f.reader.read()).state, "used");
  const d = await disconnect({ studioDir: f.studio });
  assert.ok(d.credentialGeneration);
  await assert.rejects(fs.stat(path.join(f.studio, TOKEN_FILE)));
  const s = await f.reader.read();
  assert.deepEqual(
    [s.connected, s.state],
    [false, "unverified"],
    "the old observation is for another generation",
  );
  assert.deepEqual(
    s.references.map((x) => x.name),
    ["STRIPE_SECRET_KEY"],
    "references stay for a reconnect",
  );
});

test("--only runs a subset; an unknown name runs nothing; the CLI never prints a value", async (t) => {
  const f = await fixture(t);
  await connect({ studioDir: f.studio, token: FAKE_TOKEN });
  await setReference({
    studioDir: f.studio,
    name: "STRIPE_SECRET_KEY",
    reference: "op://Invented/Stripe/secret",
  });
  await setReference({
    studioDir: f.studio,
    name: "GITHUB_TOKEN",
    reference: "op://Invented/Missing/token",
  });
  assert.equal(
    (await f.run({ only: ["STRIPE_SECRET_KEY"] })).use,
    "succeeded",
    "the missing GitHub item is not asked for",
  );
  assert.equal((await f.run({ only: ["NOPE"] })).exit, 2);
  const cli = spawnSync(
    process.execPath,
    [
      CLI,
      "run",
      "--only",
      "STRIPE_SECRET_KEY",
      "--",
      process.execPath,
      "-e",
      'process.stdout.write(process.env.STRIPE_SECRET_KEY ? "present" : "absent")',
    ],
    { env: { ...f.env, OPENRIG_STUDIO_DIR: f.studio, OPENRIG_OP_BIN: f.op }, encoding: "utf8" },
  );
  assert.deepEqual([cli.status, cli.stdout], [0, "present"]);
  assert.ok(!cli.stderr.includes(FAKE_VALUE) && !cli.stderr.includes(FAKE_TOKEN));
  const status = spawnSync(process.execPath, [CLI, "status"], {
    env: { ...f.env, OPENRIG_STUDIO_DIR: f.studio },
    encoding: "utf8",
  });
  assert.equal(JSON.parse(status.stdout).state, "used");
  assert.ok(!status.stdout.includes(FAKE_TOKEN));
  const conn = spawnSync(process.execPath, [CLI, "connect"], {
    env: { ...f.env, OPENRIG_STUDIO_DIR: f.studio },
    input: `${OTHER_TOKEN}\n`,
    encoding: "utf8",
  });
  assert.equal(conn.status, 0);
  assert.match(conn.stderr, /replaced the stored token/);
  assert.ok(!conn.stderr.includes(OTHER_TOKEN) && !conn.stdout.includes(OTHER_TOKEN));
});

test("write API: the three routes do connect/references/disconnect, never echo the token, and refuse anything else plainly", async (t) => {
  const { handleProjectSecretsWrite, WRITE_ROUTES, MAX_BODY_BYTES } =
    await import("../lib/project-secrets-api.mjs");
  const f = await fixture(t);
  const call = (route, body, raw) =>
    handleProjectSecretsWrite({
      studioDir: f.studio,
      path: route,
      rawBody: raw ?? JSON.stringify(body),
    });
  assert.equal((await call("/api/hosts/project-secrets/other", {})).status, 404);
  assert.equal(
    (await handleProjectSecretsWrite({ studioDir: "", path: WRITE_ROUTES.connect, rawBody: "{}" }))
      .status,
    503,
  );
  assert.equal((await call(WRITE_ROUTES.connect, null, "not json")).status, 400);
  assert.equal(
    (await call(WRITE_ROUTES.connect, null, "x".repeat(MAX_BODY_BYTES + 1))).status,
    413,
  );
  const bad = await call(WRITE_ROUTES.connect, { token: "nope" });
  assert.equal(bad.status, 400);
  assert.match(bad.body.why, /starts with ops_/);
  const ok = await call(WRITE_ROUTES.connect, { token: FAKE_TOKEN, project: "garden" });
  assert.deepEqual([ok.status, ok.body.done, ok.body.rotated], [200, true, false]);
  assert.ok(!JSON.stringify(ok).includes(FAKE_TOKEN), "the answer never carries the token");
  assert.equal(
    (
      await call(WRITE_ROUTES.references, {
        action: "set",
        name: "STRIPE_SECRET_KEY",
        reference: "op://Invented/Stripe/secret",
      })
    ).body.count,
    1,
  );
  assert.equal(
    (
      await call(WRITE_ROUTES.references, {
        action: "set",
        name: "STRIPE_SECRET_KEY",
        reference: "sk_live_raw_value",
      })
    ).status,
    400,
    "a raw value is never a reference",
  );
  assert.equal((await call(WRITE_ROUTES.references, { action: "drop", name: "X" })).status, 400);
  assert.equal(
    (await call(WRITE_ROUTES.references, { action: "remove", name: "STRIPE_SECRET_KEY" })).body
      .count,
    0,
  );
  const off = await call(WRITE_ROUTES.disconnect, {});
  assert.deepEqual([off.status, off.body.done], [200, true]);
  assert.equal((await f.reader.read()).connected, false);
});

test("names with spaces (1Password allows them): accepted, written quoted, and resolved by op run; the refusals say what to do", async (t) => {
  // Vault and item names often have spaces ('Team Vault'), and the refusal used to say only "must be an op:// reference".
  // 1Password's secret-reference syntax allows spaces in names; anything else special needs the ID.
  for (const ok of [
    "op://Team Vault/Stripe Live/secret",
    "op://abcd1234efgh/ijkl5678/credential",
    "op://V/I/my section/field name",
    "op://Invented/Login/one-time password?attribute=otp",
    "op://V/I/f",
  ])
    assert.ok(OP_REFERENCE.test(ok), ok);
  for (const bad of [
    "op://Team  Vault/I/f",
    "op:// V/I/f",
    "op://V /I/f",
    "op://V/I/f ",
    "op://V/It's/f",
    'op://V/"I"/f',
    "op://V/I\\x/f",
    "op://V/I/f\tx",
    "op://V//f",
    "op://V/I",
    "op://V/I/s/f/g",
  ])
    assert.ok(!OP_REFERENCE.test(bad), bad);
  const f = await fixture(t);
  await connect({ studioDir: f.studio, token: FAKE_TOKEN });
  assert.equal(
    (
      await setReference({
        studioDir: f.studio,
        name: "STRIPE_SECRET_KEY",
        reference: "op://Team Vault/Stripe Live/secret",
      })
    ).count,
    1,
  );
  const r = await f.run();
  assert.deepEqual([r.exit, r.resolution, r.use], [0, "resolved", "succeeded"]);
  assert.equal(
    await fs.readFile(f.marker, "utf8"),
    "got-it",
    "the spaced name reached op run whole",
  );
  const why = (
    await setReference({ studioDir: f.studio, name: "X_KEY", reference: "Team Vault/Stripe" })
  ).why;
  assert.match(why, /op:\/\/Vault\/Item\/field/);
  assert.match(why, /may contain spaces/);
  assert.match(why, /use its ID/);
  // The limit's refusal explains itself (each run reads every reference against the service account's hourly limit).
  for (let i = 1; i < MAX_REFERENCES; i++)
    await setReference({ studioDir: f.studio, name: `K_${i}`, reference: `op://V/I${i}/f` });
  const full = await setReference({
    studioDir: f.studio,
    name: "ONE_MORE",
    reference: "op://V/I/f",
  });
  assert.equal(full.done, false);
  assert.match(full.why, /^at most 32 references\. Only secrets need one/);
  assert.match(full.why, /hourly limit/);
});
