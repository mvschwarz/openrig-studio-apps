// The observation-file filter must ship in every SDK admitted by the Apps package, not just beside the source checkout.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { writeLiveState } from "../providers/studio-host/live-state.mjs";

const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const sdk = process.env.STUDIO_SDK_MINIMUM_DIR;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(read, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await read()) return;
    await wait(25);
  }
  throw new Error("the runtime control did not become ready");
}

test("Apps requires an SDK release containing the observation-file filter", () => {
  assert.equal(manifest.openrig.requires.studioSdk, ">=0.9.0-pre.7 <0.10.0");
});

test(
  "unchanged collections cause no change event at the declared minimum packed SDK",
  {
    skip: !sdk && "set STUDIO_SDK_MINIMUM_DIR to the extracted minimum-version SDK tarball",
  },
  async (t) => {
    const require = createRequire(path.join(sdk, "package.json"));
    const semver = require("semver");
    const pkg = JSON.parse(fs.readFileSync(path.join(sdk, "package.json"), "utf8"));
    const range = manifest.openrig.requires.studioSdk;
    assert.equal(pkg.name, "@openrig/studio");
    assert.equal(
      pkg.version,
      semver.minVersion(range).version,
      "exercise the minimum, not a newer checkout",
    );
    assert.equal(semver.satisfies("0.9.0-pre.5", range), false);
    assert.equal(semver.satisfies("0.9.0-pre.6", range), false);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdk-minimum-state-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const options = { runRig: async () => ({ ok: true, value: [] }) };
    await writeLiveState(dir, options);
    const state = path.join(dir, "factory-state.json");
    const before = fs.readFileSync(state, "utf8");
    const child = spawn(
      process.execPath,
      [path.join(sdk, "app/serve-studio.mjs"), "--port", "0", "--fixtures", dir, "--mark-watched"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    t.after(async () => {
      if (child.exitCode !== null) return;
      const stopped = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await stopped;
    });
    let port,
      output = "";
    child.stdout.on("data", (bytes) => {
      output += bytes;
      port = /runtime: http:\/\/127\.0\.0\.1:(\d+)\//.exec(output)?.[1];
    });
    child.stderr.on("data", (bytes) => {
      output += bytes;
    });
    await until(() => {
      assert.equal(child.exitCode, null, output);
      return port;
    });
    let seen = "";
    const stream = http.get(`http://127.0.0.1:${port}/api/events`, (res) =>
      res.on("data", (bytes) => {
        seen += bytes;
      }),
    );
    stream.on("error", () => {});
    t.after(() => stream.destroy());
    await until(() => seen.includes(": connected"));
    await wait(200);
    const changes = () => (seen.match(/data: change/g) || []).length;
    const initial = changes();
    for (let i = 0; i < 3; i++) {
      await writeLiveState(dir, options);
      await wait(150);
    }
    assert.equal(fs.readFileSync(state, "utf8"), before, "the provider collected identical state");
    assert.equal(changes(), initial, "observation renewals must not trigger refetches");
    fs.writeFileSync(state, JSON.stringify({ rig: "changed", seats: [], queue: [] }));
    await until(() => changes() > initial);
  },
);
