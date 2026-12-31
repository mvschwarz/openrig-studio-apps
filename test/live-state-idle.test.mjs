// The live rig state companion refreshes only while someone is looking (the runtime's .watched mark), and as before with no mark.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { startLiveState } from "../providers/studio-host/live-state.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const scratch = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "studio-idle-"));
  scratch.push(d);
  return d;
};
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const marker = (dir, ageMs) => {
  const f = path.join(dir, ".watched");
  fs.writeFileSync(
    f,
    JSON.stringify({
      version: 1,
      checkedAt: Date.now(),
      readers: 0,
      lastReadAt: ageMs === 0 ? Date.now() : null,
    }),
  );
  const t = new Date(Date.now() - ageMs);
  fs.utimesSync(f, t, t);
};

// A rig that answers from memory and counts how often it is asked for its seats.
const fakeRig = () => {
  const rig = { asked: 0 };
  rig.run = async (args) => {
    if (args[0] === "ps") rig.asked++;
    return {
      ok: true,
      value:
        args[0] === "ps" ? [{ rigName: "r", logicalId: "a.b", lifecycleState: "running" }] : [],
    };
  };
  return rig;
};

async function companion(ageMs, during) {
  const dir = tmp();
  if (ageMs !== null) marker(dir, ageMs);
  const rig = fakeRig();
  const live = startLiveState(dir, { rig: "r", runRig: rig.run }, { interval: 50 });
  try {
    await live.first;
    await during(rig, dir);
  } finally {
    live.stop();
  }
}

test("nobody looking: the first read only", () =>
  companion(3_600_000, async (rig) => {
    await sleep(500);
    assert.equal(rig.asked, 1);
  }));

test("someone starts looking: a new read within two seconds, and it keeps going", () =>
  companion(3_600_000, async (rig, dir) => {
    await sleep(200);
    marker(dir, 0);
    await sleep(2000);
    assert.ok(rig.asked >= 3, `asked ${rig.asked} times`);
  }));

test("a runtime that writes no marker: refreshed as before", () =>
  companion(null, async (rig) => {
    await sleep(500);
    assert.ok(rig.asked >= 3, `asked ${rig.asked} times`);
  }));
