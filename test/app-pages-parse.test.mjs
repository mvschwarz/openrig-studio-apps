// Every app page's inline module scripts parse as whole modules. The other tests lift parts of a page into a vm, so a page that can't
// load at all (a name declared twice at the top of one module, as Writing's diffHtml was in its replies round) passed them.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const appsDir = new URL("../apps/", import.meta.url);
const pages = fs
  .readdirSync(appsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .flatMap((d) => {
    const dir = new URL(`${d.name}/app/`, appsDir);
    return fs.existsSync(dir)
      ? fs
          .readdirSync(dir)
          .filter((f) => f.endsWith(".html"))
          .map((f) => new URL(f, dir))
      : [];
  });

test("there are app pages to check (the folder layout this test reads hasn't moved)", () => {
  assert.ok(
    pages.some((u) => u.pathname.endsWith("/content/app/content.html")),
    "Writing's page is among them",
  );
});

for (const page of pages) {
  const html = fs.readFileSync(page, "utf8");
  const modules = [...html.matchAll(/<script\b[^>]*\btype="module"[^>]*>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .filter((s) => s.trim());
  if (!modules.length) continue;
  test(`${path.relative(new URL("..", appsDir).pathname, page.pathname)}: each inline module script parses (node --check)`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-page-parse-"));
    try {
      modules.forEach((src, n) => {
        const file = path.join(dir, `module-${n}.mjs`);
        fs.writeFileSync(file, src);
        const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
        assert.equal(r.status, 0, `module script ${n + 1} doesn't parse:\n${r.stderr}`);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
