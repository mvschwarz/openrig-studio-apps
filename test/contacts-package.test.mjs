// Check what npm will actually ship, including the provider the Contacts manifest requires.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

test("the npm payload carries Contacts and its provider, without examples or tests", () => {
  const packed = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: root,
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(packed.status, 0, "npm pack --dry-run succeeds");
  const [payload] = JSON.parse(packed.stdout);
  const files = new Set(payload.files.map((file) => file.path));
  for (const file of [
    "apps/contacts/app.json",
    "apps/contacts/app/contacts.html",
    "apps/contacts/skills/contacts/SKILL.md",
    "apps/contacts/skills/contacts/wait.mjs",
    "apps/contacts/vendor/contacts/contacts.css",
    "apps/contacts/vendor/contacts/view.mjs",
    "providers/studio-contacts/package.json",
    "providers/studio-contacts/provider.json",
    "providers/studio-contacts/contacts-server.mjs",
    "providers/studio-contacts/contacts.mjs",
  ])
    assert.ok(files.has(file), `npm payload includes ${file}`);
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(pkg.openrig.apps.includes("contacts"), "Contacts is declared for package discovery");
  for (const file of files) {
    assert.ok(
      !file.startsWith("apps/hello/") && !file.startsWith("providers/studio-hello/"),
      "Hello stays example-only",
    );
    assert.ok(
      !/(^|\/)(test|fixtures)\/|\.test\.mjs$/.test(file),
      `test material stays out: ${file}`,
    );
  }
});
