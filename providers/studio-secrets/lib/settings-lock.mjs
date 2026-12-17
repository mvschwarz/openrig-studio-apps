// The Studio's settings lock for studio.json, the same protocol the Studio SDK's own settings writer uses (its contract/release.md).
// A writer prepares owner.json { pid, token } (0600) inside a unique sibling <studio.json>.lock.d.pending-* folder (0700) and renames
// that populated folder to <studio.json>.lock.d, so no live lock is ever empty. Release renames its own lock back to its sibling, then
// removes it. A busy writer waits up to five seconds. A lock is reclaimed only when its owner's local PID is definitely gone (ESRCH),
// by renaming it to <studio.json>.lock.d.reaped-<token>, which is kept: a second, paused reclaimer then can't move a newer writer's
// lock. Anything uncertain (an alive PID, unreadable or malformed ownership) stays busy for a person to inspect; age never counts.
// This is a same-host protocol. Every writer of a studio.json field holds the lock while it re-reads, compares and replaces the file.
// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export const lockPath = (file) => file + ".lock.d";
const TOKEN = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

function reap(lock) {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8"));
    if (
      !Number.isSafeInteger(owner.pid) ||
      owner.pid <= 0 ||
      typeof owner.token !== "string" ||
      !TOKEN.test(owner.token)
    )
      return;
    try {
      process.kill(owner.pid, 0);
      return; // alive
    } catch (e) {
      if (e.code !== "ESRCH") return; // uncertain (another user's process, for one)
    }
    fs.renameSync(lock, lock + ".reaped-" + owner.token); // kept, never deleted here
  } catch {
    // missing, unreadable or uncertain ownership never justifies moving a lock
  }
}

/** Run action() holding the settings lock. Answers { busy: true } (and runs nothing) when another live writer holds it past timeoutMs. */
export async function withSettingsLock(file, action, { timeoutMs = 5000 } = {}) {
  const lock = lockPath(file),
    staged = fs.mkdtempSync(lock + ".pending-"),
    token = randomUUID();
  let acquired = false;
  try {
    fs.chmodSync(staged, 0o700);
    fs.writeFileSync(
      path.join(staged, "owner.json"),
      JSON.stringify({ pid: process.pid, token }) + "\n",
      { flag: "wx", mode: 0o600 },
    );
    const until = performance.now() + timeoutMs;
    while (!acquired) {
      try {
        fs.renameSync(staged, lock);
        acquired = true;
      } catch (e) {
        if (!["EEXIST", "ENOTEMPTY"].includes(e.code)) throw e;
        reap(lock);
        if (performance.now() >= until) return { busy: true };
        await delay(Math.min(40, Math.max(1, until - performance.now())));
      }
    }
    return await action();
  } finally {
    if (acquired) {
      let own = false;
      try {
        own = JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8")).token === token;
      } catch {
        /* ownership unknown: leave the lock for a person to inspect */
      }
      if (own) {
        fs.renameSync(lock, staged);
        fs.rmSync(staged, { recursive: true });
      }
    } else {
      fs.rmSync(staged, { recursive: true, force: true });
    }
  }
}
