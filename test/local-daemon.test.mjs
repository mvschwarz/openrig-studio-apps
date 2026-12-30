// Windows command lookup with stand-ins for rig.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rigJson } from "../providers/lib/local-daemon.mjs";
import { buildLiveState } from "../providers/studio-host/live-state.mjs";

const windowsOnly = { skip: process.platform !== "win32" && "rig.cmd is a Windows npm shim" };
// npm's own shim for a package bin, as `npm install -g` writes it next to node_modules.
const SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openrig\\cli\\dist\\bin-wrapper.js" %*
`;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "local-daemon-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirs = { root, bin: path.join(root, "bin"), home: path.join(root, "home") };
  fs.mkdirSync(dirs.bin);
  fs.mkdirSync(dirs.home);
  return dirs;
}
function standIn(file, says) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `console.log(JSON.stringify({ says: ${JSON.stringify(says)}, argv: process.argv.slice(2) }));\n`,
  );
  return file;
}
// This process's environment without its PATH and OpenRig home, plus the ones given (Windows spells it "Path").
function environment(extra) {
  const own = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(path|openrig_home)$/i.test(k)),
  );
  return { ...own, ...extra };
}

test(
  "on Windows, a rig.cmd npm shim on PATH runs as node on the script it names",
  windowsOnly,
  async (t) => {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.bin, "rig.cmd"), SHIM);
    standIn(path.join(f.bin, "node_modules/@openrig/cli/dist/bin-wrapper.js"), "shim");
    const env = environment({ Path: f.home, PATH: f.bin, OPENRIG_HOME: f.home });
    assert.deepEqual(await rigJson(["ps", "--json"], { env }), {
      ok: true,
      value: { says: "shim", argv: ["ps", "--json"] },
    });
  },
);

for (const [line, expected] of [
  ['@node "%~dp0\\cli.js" %*', "first"],
  ['@node "%RIG_CLI%" %*', "recorded"],
  ['REM node "%dp0%\\cli.js" %*', "recorded"],
  // Red if `::` comments count as the reference.
  [':: node "%~dp0\\cli.js" %*', "recorded"],
  // Red if a space after `@` hides REM.
  ['@ REM node "%~dp0\\cli.js" %*', "recorded"],
  // Red if `%~dp0` must be followed by a backslash.
  ['@node "%~dp0cli.js" %*', "first"],
]) {
  test(`first rig.cmd with ${line} selects ${expected}`, windowsOnly, async (t) => {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.bin, "rig.cmd"), line);
    standIn(path.join(f.bin, "cli.js"), "first");
    fs.writeFileSync(path.join(f.root, "rig.cmd"), '@node "%dp0%\\cli.js" %*');
    standIn(path.join(f.root, "cli.js"), "later");
    const entry = standIn(path.join(f.home, "cli.js"), "recorded");
    fs.writeFileSync(
      path.join(f.home, "activity-endpoint.json"),
      JSON.stringify({ rigCommand: [process.execPath, entry] }),
    );
    const env = environment({ Path: [f.bin, f.root].join(path.delimiter), OPENRIG_HOME: f.home });
    assert.equal((await rigJson(["ps"], { env })).value?.says, expected);
  });
}

test(
  "on Windows, with no rig on PATH, the rig the daemon recorded in OpenRig's home runs",
  windowsOnly,
  async (t) => {
    const f = fixture(t);
    const entry = standIn(path.join(f.root, "cli/dist/bin-wrapper.js"), "recorded");
    fs.writeFileSync(
      path.join(f.home, "activity-endpoint.json"),
      JSON.stringify({
        baseUrl: "http://127.0.0.1:1",
        token: "t",
        rigCommand: [process.execPath, entry],
      }),
    );
    const env = environment({ Path: f.bin, OpenRig_Home: f.bin, OPENRIG_HOME: f.home });
    assert.deepEqual(await rigJson(["whoami", "--json"], { env }), {
      ok: true,
      value: { says: "recorded", argv: ["whoami", "--json"] },
    });
  },
);

test("USERPROFILE supplies the default OpenRig home", windowsOnly, async (t) => {
  const f = fixture(t);
  t.mock.method(os, "homedir", () => f.bin);
  const entry = standIn(path.join(f.home, ".openrig", "cli.js"), "profile");
  fs.writeFileSync(
    path.join(f.home, ".openrig", "activity-endpoint.json"),
    JSON.stringify({ rigCommand: [process.execPath, entry] }),
  );
  const env = { Path: f.bin, UserProfile: f.bin, USERPROFILE: f.home };
  assert.deepEqual(await rigJson(["ps"], { env }), {
    ok: true,
    value: { says: "profile", argv: ["ps"] },
  });
});

test("a recorded rig.cmd returns a launch error as data", windowsOnly, async (t) => {
  const f = fixture(t);
  const cmd = path.join(f.root, "rig.cmd");
  fs.writeFileSync(cmd, SHIM);
  const entry = standIn(path.join(f.root, "entry.js"), "recorded");
  fs.writeFileSync(
    path.join(f.home, "activity-endpoint.json"),
    JSON.stringify({ rigCommand: [cmd, entry] }),
  );
  const env = environment({ Path: f.bin, OPENRIG_HOME: f.home });
  assert.deepEqual(await rigJson(["ps"], { env }), {
    ok: false,
    reason: "rig-error",
    detail: "rig ps failed with EINVAL",
  });
});

test("live state uses one CLI per refresh", windowsOnly, async (t) => {
  const f = fixture(t);
  const original = process.env;
  process.env = environment({ Path: f.bin, OPENRIG_HOME: f.home });
  t.after(() => (process.env = original));

  const record = path.join(f.home, "activity-endpoint.json");
  const first = path.join(f.root, "first.cjs");
  const next = path.join(f.root, "next.cjs");
  fs.writeFileSync(record, JSON.stringify({ rigCommand: [process.execPath, first] }));
  fs.writeFileSync(
    first,
    `const fs = require("node:fs");
     const verb = process.argv[2];
     const name = require("node:path").basename(__filename, ".cjs");
     if (verb === "ps") {
       fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ rigCommand: [process.execPath, ${JSON.stringify(next)}] }));
     }
     fs.appendFileSync(__dirname + "/calls", name + " " + verb + "\\n");
     console.log(JSON.stringify(verb === "ps" ? [{ rigName: "lab", logicalId: "dev" }] : []));`,
  );
  fs.copyFileSync(first, next);
  await buildLiveState({ extend: ({ runRig }) => runRig(["extra"]) });
  await buildLiveState();
  assert.equal(
    fs.readFileSync(path.join(f.root, "calls"), "utf8"),
    "first ps\nfirst whoami\nfirst queue\nfirst extra\nnext ps\nnext whoami\nnext queue\n",
  );
});

test("a stalled PATH lookup times out before launch", windowsOnly, async (t) => {
  const f = fixture(t);
  const env = environment({ Path: f.bin, OPENRIG_HOME: f.home });
  const exe = path.join(f.bin, "rig.exe");
  fs.writeFileSync(exe, "");
  const stat = fs.promises.stat;
  const probe = Promise.withResolvers();
  t.mock.method(fs.promises, "stat", (p) => (p === exe ? probe.promise : stat(p)));
  const run = t.mock.fn((bin, args, opts, cb) => cb(null, "[]"));
  assert.deepEqual(await rigJson(["ps"], { env, run, timeout: 50 }), {
    ok: false,
    reason: "rig-error",
    detail: "rig ps timed out",
  });
  probe.resolve(fs.statSync(exe));
  await new Promise(setImmediate);
  assert.equal(run.mock.callCount(), 0);
});

test("PATH lookup time reduces the launch timeout", windowsOnly, async (t) => {
  const f = fixture(t);
  const env = environment({ Path: f.bin, OPENRIG_HOME: f.home });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  let launchTimeout;
  const run = (bin, args, opts, cb) => {
    launchTimeout = opts.timeout;
    cb(null, "[]");
  };
  const result = rigJson(["ps"], { env, run, timeout: 6000 });
  now += 125;
  await result;
  assert.equal(launchTimeout, 5875);
});

test("with no rig on PATH and none recorded, rig is said to be missing", async (t) => {
  const f = fixture(t);
  const env = environment({ PATH: f.bin, OPENRIG_HOME: f.home });
  assert.deepEqual(await rigJson(["ps"], { env }), {
    ok: false,
    reason: "no-rig-cli",
    detail: "the rig command isn't installed on this machine",
  });
});
