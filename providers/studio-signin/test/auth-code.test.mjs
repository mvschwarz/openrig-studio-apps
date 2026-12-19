// The code-return module's own lock: consume and sweep share it, so a code is claimed or expired, never both. Node has no flock,
// so this is a lock file that exists only while held; these tests hold it to flock's promises: one holder at a time across
// processes, a dead holder's lock taken over, a live holder's never.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as FAC from "../vendor/auth-code.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODULE = pathToFileURL(path.join(HERE, "..", "vendor", "auth-code.mjs")).href;
const tmpDir = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "signin-lock-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
// A process that takes the lock `rounds` times, writing "in"/"out" lines around a short hold.
const taker = (lock, log, rounds) =>
  spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import fs from "node:fs"; const F = await import(${JSON.stringify(MODULE)});
       for (let i = 0; i < ${rounds}; i++) {
         const l = new F.ExclusiveLock(${JSON.stringify(lock)}).acquire();
         fs.appendFileSync(${JSON.stringify(log)}, "in " + process.pid + "\\n");
         F.sleep(0.003);
         fs.appendFileSync(${JSON.stringify(log)}, "out " + process.pid + "\\n");
         l.release();
       }`,
    ],
    { stdio: "ignore" },
  );
const holderRecord = (pid, at = Date.now()) =>
  JSON.stringify({ schema: "openrig.signin-lock.v1", pid, token: `${pid}.feedfacefeedface`, at });
const deadPid = () => {
  for (let p = 4_000_000; p < 4_000_100; p++) if (!FAC.pidAlive(p)) return p;
  return null;
};

test("takers in several processes never hold the lock at once", async (t) => {
  const d = tmpDir(t),
    lock = path.join(d, ".lock"),
    log = path.join(d, "log");
  const kids = [1, 2, 3, 4].map(() => taker(lock, log, 25));
  await Promise.all(kids.map((k) => new Promise((r) => k.on("exit", r))));
  const lines = fs.readFileSync(log, "utf8").trim().split("\n");
  assert.equal(lines.length, 4 * 25 * 2);
  for (let i = 0; i < lines.length; i += 2) {
    const [a, pa] = lines[i].split(" "),
      [b, pb] = lines[i + 1].split(" ");
    assert.deepEqual([a, b, pa], ["in", "out", pb], `line ${i}: one holder at a time`);
  }
  assert.ok(!fs.existsSync(lock), "released: the lock file is gone");
  assert.deepEqual(
    fs.readdirSync(d).filter((n) => n.endsWith(".claim") || n.endsWith(".break")),
    [],
    "no claim or guard left behind",
  );
});

test("a lock whose holder is gone is taken over", (t) => {
  const pid = deadPid();
  if (pid === null) return t.skip("no free process id found");
  const d = tmpDir(t),
    lock = path.join(d, ".lock");
  fs.writeFileSync(lock, holderRecord(pid), { mode: 0o600 });
  const started = Date.now();
  const l = new FAC.ExclusiveLock(lock).acquire();
  assert.ok(Date.now() - started < 2000, "taken over, not waited out");
  assert.match(fs.readFileSync(lock, "utf8"), new RegExp(`"pid":${process.pid}`));
  l.release();
  assert.ok(!fs.existsSync(lock));
});

test("an empty lock file an earlier controller left (not a holder record) is taken over", (t) => {
  const d = tmpDir(t),
    lock = path.join(d, ".lock");
  fs.writeFileSync(lock, "", { mode: 0o600 });
  new FAC.ExclusiveLock(lock).acquire().release();
  assert.ok(!fs.existsSync(lock));
});

test("CONTROL a live holder's lock is never taken over or removed", (t) => {
  const d = tmpDir(t),
    lock = path.join(d, ".lock");
  const record = holderRecord(process.pid); // this very process: alive
  fs.writeFileSync(lock, record, { mode: 0o600 });
  const r = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const F = await import(${JSON.stringify(MODULE)}); new F.ExclusiveLock(${JSON.stringify(lock)}).acquire(); console.log("took it");`,
    ],
    { encoding: "utf8", timeout: 1500, killSignal: "SIGKILL" },
  );
  assert.notEqual(r.stdout.trim(), "took it", "it waited");
  assert.equal(fs.readFileSync(lock, "utf8"), record, "and the live holder's lock is untouched");
});

test("a lock held past the longest any holder can hold it is taken over (a reused process id)", (t) => {
  const d = tmpDir(t),
    lock = path.join(d, ".lock");
  fs.writeFileSync(
    lock,
    holderRecord(process.pid, Date.now() - (FAC.LOCK_MAX_HOLD_S + 60) * 1000),
    { mode: 0o600 },
  );
  new FAC.ExclusiveLock(lock).acquire().release();
  assert.ok(!fs.existsSync(lock));
});

test("release removes only this holder's own lock", (t) => {
  const d = tmpDir(t),
    lock = path.join(d, ".lock");
  const l = new FAC.ExclusiveLock(lock).acquire();
  fs.rmSync(lock);
  const other = holderRecord(process.pid);
  fs.writeFileSync(lock, other, { mode: 0o600 }); // taken over and taken again by someone else meanwhile
  l.release();
  assert.equal(fs.readFileSync(lock, "utf8"), other);
});

test("an inbox sweep never mistakes a waiting taker's claim for an orphan temp file", (t) => {
  const d = tmpDir(t),
    handoff = path.join(d, "handoff.json"),
    inbox = FAC.inboxDir(handoff);
  fs.mkdirSync(inbox, { mode: 0o700 });
  const claim = path.join(inbox, `.lock.${process.pid}.0123456789abcdef.claim`);
  fs.writeFileSync(claim, holderRecord(process.pid), { mode: 0o600 });
  const out = FAC.sweep({ handoff });
  assert.deepEqual(out.malformed, []);
  assert.ok(fs.existsSync(claim));
});

test("a killed waiter's claim is removed by the next holder, and a live waiter's is kept", (t) => {
  const pid = deadPid();
  if (pid === null) return t.skip("no free process id found");
  const d = tmpDir(t),
    lock = path.join(d, ".lock");
  const dead = `${lock}.${pid}.00112233aabbccdd.claim`,
    live = `${lock}.${process.pid}.44556677eeff0011.claim`;
  fs.writeFileSync(dead, holderRecord(pid));
  fs.writeFileSync(live, holderRecord(process.pid));
  new FAC.ExclusiveLock(lock).acquire().release();
  assert.ok(!fs.existsSync(dead));
  assert.ok(fs.existsSync(live));
});

test("a holder's age counts from when it took the lock, never from when it began to wait", (t) => {
  const d = tmpDir(t),
    lock = path.join(d, ".lock");
  const mine = new FAC.ExclusiveLock(lock).acquire();
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import fs from "node:fs"; const F = await import(${JSON.stringify(MODULE)});
       const t0 = Date.now(); const l = new F.ExclusiveLock(${JSON.stringify(lock)}).acquire();
       const at = JSON.parse(fs.readFileSync(${JSON.stringify(lock)}, "utf8")).at; l.release();
       process.stdout.write(String(at - t0));`,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  let out = "";
  child.stdout.on("data", (b) => (out += b));
  FAC.sleep(0.4); // the child waits on this hold
  mine.release();
  return new Promise((resolve) =>
    child.on("exit", () => {
      assert.ok(
        Number(out) >= 300,
        `the lock's at was stamped when taken (${out} ms after the wait began)`,
      );
      resolve();
    }),
  );
});

test("a take-over removes only the stale lock it saw: one replaced meanwhile is left alone", (t) => {
  const d = tmpDir(t),
    lock = path.join(d, ".lock");
  fs.writeFileSync(lock, holderRecord(deadPid()), { mode: 0o600 });
  const seen = FAC._lockHolder(lock);
  fs.rmSync(lock);
  const fresh = holderRecord(process.pid);
  fs.writeFileSync(lock, fresh, { mode: 0o600 }); // released and taken again by a live holder before the take-over
  FAC._breakStale(lock, seen);
  assert.equal(fs.readFileSync(lock, "utf8"), fresh, "the new holder's lock is untouched");
});
