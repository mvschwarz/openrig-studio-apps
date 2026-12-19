// A fixture CLI (fixtures/bin/<name>) placed in a test's own folder with its first line naming this Node by absolute path, for a
// provider that runs its CLIs with a fixed PATH where `env node` would find no node.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "bin");

export function fixtureBin(name, dir) {
  const src = fs.readFileSync(path.join(BIN, name), "utf8");
  const out = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(out, `#!${process.execPath}\n${src.slice(src.indexOf("\n") + 1)}`, {
    mode: 0o755,
  });
  return out;
}
