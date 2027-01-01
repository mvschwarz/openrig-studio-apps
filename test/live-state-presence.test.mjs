// Only a recent explicit no-reader observation can pause collection.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startLiveState, writeLiveState } from "../providers/studio-host/live-state.mjs";

const fixtures = async (run) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "state-presence-"));
  let asked = 0;
  const options = {
    runRig: async () => {
      asked++;
      return { ok: true, value: [] };
    },
  };
  const scheduled = [];
  const live = startLiveState(dir, options, {
    interval: 100,
    schedule: (fn) => {
      scheduled.push(fn);
      return fn;
    },
    cancel: () => {},
  });
  try {
    await live.first;
    await run({ dir, live, scheduled, options, asked: () => asked });
  } finally {
    live.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
const record = (dir, value) => {
  const file = path.join(dir, ".watched");
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  // An old mtime must not turn a current observation into an idle claim.
  fs.utimesSync(file, new Date(0), new Date(0));
};
const presence = (extra = {}) => ({
  version: 1,
  checkedAt: Date.now(),
  readers: 0,
  lastReadAt: null,
  ...extra,
});

for (const [name, value] of [
  ["legacy empty marker", ""],
  ["broken JSON", "{"],
  ["expired zero", presence({ checkedAt: Date.now() - 120000 })],
  ["invalid reader count", presence({ readers: -1 })],
  ["unknown protocol", presence({ version: 99 })],
  ["future observation", presence({ checkedAt: Date.now() + 120000 })],
])
  test(`${name} is unknown, so collection continues`, () =>
    fixtures(async (f) => {
      record(f.dir, value);
      await f.scheduled.shift()();
      assert.equal(f.asked(), 2);
    }));

test("fresh zero pauses, an open stream or a direct reader resumes, and a frozen record expires", () =>
  fixtures(async (f) => {
    record(f.dir, presence());
    await f.scheduled.shift()();
    assert.equal(f.asked(), 1, "known zero pauses");
    record(f.dir, presence({ readers: 1 }));
    await f.scheduled.shift()();
    assert.equal(f.asked(), 2, "a stream resumes");
    record(f.dir, presence({ lastReadAt: Date.now() }));
    await f.scheduled.shift()();
    assert.equal(f.asked(), 3, "a direct state consumer resumes");
    record(f.dir, presence({ checkedAt: Date.now() - 120000 }));
    await f.scheduled.shift()();
    assert.equal(f.asked(), 4, "unrenewable evidence expires to unknown");
  }));

test("a queued tick cannot restart collection after stop", () =>
  fixtures(async (f) => {
    const tick = f.scheduled.shift();
    f.live.stop();
    await tick();
    assert.equal(f.asked(), 1);
  }));

test("unchanged content keeps its mtime while the correlated collection time advances", () =>
  fixtures(async (f) => {
    const stateFile = path.join(f.dir, "factory-state.json");
    const before = fs.statSync(stateFile).mtimeMs;
    await writeLiveState(f.dir, f.options);
    const meta = JSON.parse(fs.readFileSync(path.join(f.dir, ".factory-state-observed"), "utf8"));
    assert.ok(Number.isFinite(Date.parse(meta.collectedAt)));
    assert.match(meta.sha256, /^[a-f0-9]{64}$/);
    assert.equal(fs.statSync(stateFile).mtimeMs, before);
  }));

test("unknown reconnect and startup presence keeps collecting with an expired last GET", () =>
  fixtures(async (f) => {
    const readAt = Date.now() - 120000;
    record(f.dir, presence({ readers: 1, lastReadAt: readAt }));
    await f.scheduled.shift()();
    assert.equal(f.asked(), 2, "an unchanged page holds a stream");
    record(f.dir, presence({ readers: null, lastReadAt: readAt }));
    await f.scheduled.shift()();
    assert.equal(f.asked(), 3, "a tick before polling fallback continues during reconnect grace");
    record(f.dir, presence({ readers: 1, lastReadAt: readAt }));
    await f.scheduled.shift()();
    assert.equal(f.asked(), 4, "the stream returns without inventing a GET");
    record(f.dir, presence({ readers: null, lastReadAt: null }));
    await f.scheduled.shift()();
    assert.equal(f.asked(), 5, "a replacement runtime has startup grace");
    record(f.dir, presence());
    await f.scheduled.shift()();
    assert.equal(f.asked(), 5, "confirmed quiet after grace still pauses");
  }));
