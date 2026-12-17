// Project credentials writes under concurrency: they keep newer credential state and other writers' settings. The schedules: a
// save held after its read while a rotation or another settings writer completes; two saves at once in one process; two rotations at
// the same clock instant. Invented tokens and references only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { lockPath } from "../lib/settings-lock.mjs";
import {
  connect,
  disconnect,
  setReference,
  removeReference,
} from "../lib/project-secrets-setup.mjs";
import { loadBinding } from "../lib/project-secrets-run.mjs";
import { createProjectSecrets, TOKEN_FILE } from "../lib/project-secrets.mjs";

const T0 = Date.parse("2026-11-06T07:00:00Z");
const A = "ops_INVENTED_FIXTURE_TOKEN_A_000000000000000000",
  B = "ops_INVENTED_FIXTURE_TOKEN_B_000000000000000000";
const REF = "op://InventedVault/Item/field";
const cfg = (s) => JSON.parse(fs.readFileSync(path.join(s, "studio.json"), "utf8"));
async function studio(t) {
  const s = fs.mkdtempSync(path.join(os.tmpdir(), "creds-conc-"));
  t.after(() => fs.rmSync(s, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(s, "studio.json"),
    JSON.stringify({ apps: ["home"], keep: { owned: true } }),
  );
  assert.ok((await connect({ studioDir: s, token: A, now: () => T0 })).done);
  assert.ok((await setReference({ studioDir: s, name: "FIRST", reference: REF })).done);
  return s;
}
// A recorded success for the binding as it is now.
async function succeeded(s) {
  const b = await loadBinding(s);
  assert.ok(b.binding);
  fs.mkdirSync(path.join(s, ".runtime"), { recursive: true });
  fs.writeFileSync(
    path.join(s, ".runtime/project-secrets.json"),
    JSON.stringify({
      ...b.binding,
      configDigest: b.configDigest,
      observedAt: new Date(T0 + 100).toISOString(),
      resolution: "resolved",
      use: "succeeded",
    }),
  );
  assert.equal(
    (await createProjectSecrets({ studioDir: s, now: () => T0 + 200 }).read()).state,
    "used",
  );
}
// Hold the next read of studio.json after it returns its bytes, run `meanwhile`, then let the held call continue.
async function heldAfterRead(s, call, meanwhile) {
  const original = fs.promises.readFile,
    file = path.join(s, "studio.json");
  let armed = true,
    release,
    entered;
  const gate = new Promise((r) => {
      release = r;
    }),
    inside = new Promise((r) => {
      entered = r;
    });
  fs.promises.readFile = async function (p, ...a) {
    const v = await original.call(this, p, ...a);
    if (armed && String(p) === file) {
      armed = false;
      entered();
      await gate;
    }
    return v;
  };
  syncBuiltinESMExports();
  try {
    const pending = call();
    await inside;
    fs.promises.readFile = original;
    syncBuiltinESMExports();
    await meanwhile();
    release();
    return await pending;
  } finally {
    release();
    fs.promises.readFile = original;
    syncBuiltinESMExports();
  }
}
// Another settings writer on the Studio SDK's protocol (the studio.json.lock.d lock, re-read, one field, atomic replace), in its own process.
const LOCK = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "lib", "settings-lock.mjs"),
).href;
const enableApp = (s, app) =>
  spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    `
import fs from "node:fs";
import { withSettingsLock } from ${JSON.stringify(LOCK)};
const [p, app] = process.argv.slice(1);
const r = await withSettingsLock(p, () => {
  const d = JSON.parse(fs.readFileSync(p, "utf8"));
  d.apps = [...(d.apps ?? []), app];
  fs.writeFileSync(p + ".tmp", JSON.stringify(d, null, 2) + "\\n");
  fs.renameSync(p + ".tmp", p);
  return { ok: true };
});
process.exit(r.ok ? 0 : 4);`,
    path.join(s, "studio.json"),
    app,
  ]);

test("a save held after its read cannot restore an older generation over a newer rotation", async (t) => {
  const s = await studio(t);
  await succeeded(s);
  const before = cfg(s).projectSecrets.credentialGeneration;
  let rotated;
  const saved = await heldAfterRead(
    s,
    () => setReference({ studioDir: s, name: "SECOND", reference: REF }),
    async () => {
      rotated = await connect({ studioDir: s, token: B, now: () => T0 + 300 });
      assert.ok(rotated.done);
    },
  );
  assert.ok(saved.done);
  const ps = cfg(s).projectSecrets;
  assert.equal(
    ps.credentialGeneration,
    rotated.credentialGeneration,
    "the newer generation stands",
  );
  assert.notEqual(ps.credentialGeneration, before);
  assert.deepEqual(
    ps.references.map((r) => r.name),
    ["FIRST", "SECOND"],
    "the held save applied on top of the rotation, not instead of it",
  );
  assert.equal(fs.readFileSync(path.join(s, TOKEN_FILE), "utf8").trim(), B);
  assert.notEqual(
    (await createProjectSecrets({ studioDir: s, now: () => T0 + 400 }).read()).state,
    "used",
    "the old success no longer counts",
  );
});

test("a save held after its read keeps another writer's setting saved meanwhile", async (t) => {
  const s = await studio(t);
  const saved = await heldAfterRead(
    s,
    () => removeReference({ studioDir: s, name: "FIRST" }),
    async () => {
      assert.equal(enableApp(s, "files").status, 0);
      assert.ok(cfg(s).apps.includes("files"));
    },
  );
  assert.ok(saved.done);
  assert.deepEqual(cfg(s).apps, ["home", "files"]);
  assert.deepEqual(cfg(s).keep, { owned: true });
  assert.deepEqual(cfg(s).projectSecrets.references, []);
});

test("two saves at once in one process both land", async (t) => {
  for (let i = 0; i < 5; i++) {
    const s = await studio(t);
    const r = await Promise.all([
      setReference({ studioDir: s, name: "SECOND", reference: REF }),
      setReference({ studioDir: s, name: "THIRD", reference: REF }),
      connect({ studioDir: s, token: B, now: () => T0 + 1 }),
    ]);
    assert.ok(
      r.every((x) => x.done),
      JSON.stringify(r),
    );
    const ps = cfg(s).projectSecrets;
    assert.deepEqual(ps.references.map((x) => x.name).sort(), ["FIRST", "SECOND", "THIRD"]);
    assert.equal(ps.credentialGeneration, r[2].credentialGeneration);
    assert.deepEqual(cfg(s).keep, { owned: true });
    assert.deepEqual(
      fs.readdirSync(s).filter((f) => f.includes(".tmp") || f.startsWith(".project-secrets-")),
      [],
      "no temporary file left behind",
    );
  }
});

test("rotations and a disconnect at the same clock instant each get a new generation", async (t) => {
  const s = await studio(t);
  await succeeded(s);
  const g0 = cfg(s).projectSecrets.credentialGeneration;
  const g1 = (await connect({ studioDir: s, token: B, now: () => T0 })).credentialGeneration;
  const g2 = (await connect({ studioDir: s, token: A, now: () => T0 })).credentialGeneration;
  const g3 = (await disconnect({ studioDir: s, now: () => T0 })).credentialGeneration;
  assert.equal(new Set([g0, g1, g2, g3]).size, 4);
  assert.notEqual(
    (await createProjectSecrets({ studioDir: s, now: () => T0 + 400 }).read()).state,
    "used",
  );
});

test("the token file stays owner-only and the settings file keeps its mode", async (t) => {
  const s = await studio(t);
  fs.chmodSync(path.join(s, "studio.json"), 0o640);
  await connect({ studioDir: s, token: B, now: () => T0 + 5 });
  assert.equal(fs.statSync(path.join(s, TOKEN_FILE)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(path.join(s, TOKEN_FILE))).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(s, "studio.json")).mode & 0o777, 0o640);
});

const owned = (lock, owner) => {
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify(owner) + "\n");
};
const deadPid = () => {
  const r = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]);
  return Number(String(r.stdout));
};

test("a live writer holding the Studio's settings lock makes a save answer busy and change nothing; its lock is never taken over", async (t) => {
  const s = await studio(t);
  const file = path.join(s, "studio.json"),
    lock = lockPath(file),
    token = randomUUID();
  const before = fs.readFileSync(file);
  owned(lock, { pid: process.pid, token });
  t.after(() => fs.rmSync(lock, { recursive: true, force: true }));
  const r = await setReference({ studioDir: s, name: "SECOND", reference: REF });
  assert.equal(r.done, false);
  assert.match(r.why, /busy/);
  assert.ok(fs.readFileSync(file).equals(before), "nothing was written");
  assert.equal(JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8")).token, token);
  assert.deepEqual(
    fs.readdirSync(s).filter((n) => n.includes(".lock.d.")),
    [],
    "no staged or reaped folder left behind",
  );
});

test("a lock whose writer's process is gone is reclaimed: the save lands and the dead writer's lock is kept aside, not deleted", async (t) => {
  const s = await studio(t);
  const file = path.join(s, "studio.json"),
    lock = lockPath(file),
    token = randomUUID();
  owned(lock, { pid: deadPid(), token });
  const r = await setReference({ studioDir: s, name: "SECOND", reference: REF });
  assert.ok(r.done, JSON.stringify(r));
  assert.ok(!fs.existsSync(lock), "released after the save");
  assert.ok(
    fs.existsSync(path.join(lock + ".reaped-" + token, "owner.json")),
    "the reclaimed lock is kept, per token",
  );
});

test("an empty leftover lock folder is replaced; malformed ownership stays busy for a person to inspect", async (t) => {
  const s = await studio(t);
  const file = path.join(s, "studio.json"),
    lock = lockPath(file);
  fs.mkdirSync(lock, { mode: 0o700 });
  assert.ok((await setReference({ studioDir: s, name: "SECOND", reference: REF })).done);
  owned(lock, { pid: 1, token: "not-a-token" });
  t.after(() => fs.rmSync(lock, { recursive: true, force: true }));
  const r = await removeReference({ studioDir: s, name: "SECOND" });
  assert.equal(r.done, false);
  assert.match(r.why, /busy/);
});

test("a studio.json that isn't valid UTF-8 is refused, not rewritten", async (t) => {
  const s = await studio(t);
  const file = path.join(s, "studio.json");
  const bad = Buffer.concat([
    Buffer.from('{"note":"'),
    Buffer.from([0xff]),
    Buffer.from('","apps":[]}\n'),
  ]);
  fs.writeFileSync(file, bad);
  await assert.rejects(
    connect({ studioDir: s, token: B, now: () => T0 + 1 }),
    /could not be saved/,
  );
  assert.ok(fs.readFileSync(file).equals(bad), "the file is untouched");
});
