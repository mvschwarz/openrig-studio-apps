// Project credentials beside a legacy reference (invented values only):
// - adding a named reference beside a working single legacy reference keeps the legacy one runnable;
// (The Studio page's own reply handling is tested with that page.)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setReference, removeReference } from "../lib/project-secrets-setup.mjs";
import { loadBinding } from "../lib/project-secrets-run.mjs";

const legacy = {
  method: "1password-service-account",
  project: "p",
  consumer: "agents",
  custodian: "",
  credentialGeneration: "g-one",
  reference: "op://Invented/Original/field",
};
function studio(t, ps) {
  const s = fs.mkdtempSync(path.join(os.tmpdir(), "creds-legacy-"));
  t.after(() => fs.rmSync(s, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(s, "studio.json"),
    JSON.stringify({ apps: ["home"], projectSecrets: ps }),
  );
  return s;
}
const names = async (s) => (await loadBinding(s)).references.map((r) => r.name).sort();

test("adding a reference beside a legacy one keeps the legacy one runnable, under its env name or the default", async (t) => {
  const a = studio(t, { ...legacy, env: "QA_EXISTING" });
  assert.deepEqual(await names(a), ["QA_EXISTING"]);
  assert.ok(
    (await setReference({ studioDir: a, name: "QA_ADDED", reference: "op://Invented/Added/field" }))
      .done,
  );
  assert.deepEqual(await names(a), ["QA_ADDED", "QA_EXISTING"]);
  const ps = JSON.parse(fs.readFileSync(path.join(a, "studio.json"), "utf8")).projectSecrets;
  assert.equal(ps.reference, legacy.reference, "the legacy fields stay for an older reader");
  assert.equal(ps.env, "QA_EXISTING");
  const b = studio(t, { ...legacy });
  assert.ok(
    (await setReference({ studioDir: b, name: "QA_ADDED", reference: "op://Invented/Added/field" }))
      .done,
  );
  assert.deepEqual(await names(b), ["PROJECT_SECRET", "QA_ADDED"]);
  assert.ok(
    (
      await setReference({
        studioDir: b,
        name: "PROJECT_SECRET",
        reference: "op://Invented/Replaced/field",
      })
    ).done,
    "the same name still replaces",
  );
  assert.deepEqual(
    Object.fromEntries((await loadBinding(b)).references.map((r) => [r.name, r.reference])),
    { PROJECT_SECRET: "op://Invented/Replaced/field", QA_ADDED: "op://Invented/Added/field" },
  );
  const c = studio(t, { ...legacy, env: "QA_EXISTING" });
  assert.ok(
    (await removeReference({ studioDir: c, name: "QA_EXISTING" })).done,
    "the legacy one can be removed by its name",
  );
});
