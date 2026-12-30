// The local OpenRig, read through its own `rig` command: one JSON answer per call, never a shell.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// `rig` picks this user's own daemon from its own configuration, so a provider reads the same team the person sees in their
// terminal. Each call is bounded in time and output, and every failure comes back as data with a reason a page can show:
//   no-rig-cli   the rig command isn't installed (or isn't on this provider's PATH and has no usable recorded fallback)
//   rig-error    it couldn't start, ran and failed, timed out, or didn't answer with JSON
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** -> { ok: true, value } or { ok: false, reason, detail }. A failed run also says whether `rig` didn't know the command
 *  (unknownCommand: true, an older OpenRig) and carries the JSON it printed, if any (answer: a daemon's own error, e.g. { code, error }). */
export function rigJson(args, options) {
  return createRigRunner(options)(args);
}

/** A rigJson that finds the command once, on its first call, and reuses it for every later call. */
export function createRigRunner({ timeout = 6000, env = process.env, run = execFile } = {}) {
  let command = process.platform === "win32" ? null : ["rig"];
  return async (args) => {
    let remaining = timeout;
    if (!command) {
      // The first call pays for lookup. A late lookup can never start a child.
      const start = performance.now();
      let timer;
      try {
        const lookup = windowsRigCommand(env);
        command = timeout
          ? await Promise.race([
              lookup,
              new Promise((resolve) => (timer = setTimeout(resolve, timeout))),
            ])
          : await lookup;
      } finally {
        clearTimeout(timer);
      }
      if (timeout) {
        remaining -= Math.floor(performance.now() - start);
        if (!command || remaining <= 0)
          return { ok: false, reason: "rig-error", detail: `rig ${args[0]} timed out` };
      }
    }
    return runCommand(command, args, { timeout: remaining, env, run });
  };
}

function runCommand(command, args, { timeout, env, run }) {
  const [bin, ...before] = command;
  return new Promise((resolve) => {
    const options = { timeout, maxBuffer: 8 * 1024 * 1024, env, windowsHide: true };
    function done(err, stdout, stderr) {
      if (err?.code === "ENOENT")
        return resolve({
          ok: false,
          reason: "no-rig-cli",
          detail: "the rig command isn't installed on this machine",
        });
      if (err) {
        const outcome = err.killed ? "timed out" : `failed with ${err.code || "an unknown error"}`;
        let answer;
        try {
          answer = JSON.parse(String(stdout ?? ""));
        } catch {
          answer = undefined;
        }
        return resolve({
          ok: false,
          reason: "rig-error",
          detail: `rig ${args[0]} ${outcome}`,
          ...(!err.killed && /unknown command/i.test(String(stderr ?? ""))
            ? { unknownCommand: true }
            : {}),
          ...(answer && typeof answer === "object" ? { answer } : {}),
        });
      }
      try {
        resolve({ ok: true, value: JSON.parse(stdout) });
      } catch {
        resolve({ ok: false, reason: "rig-error", detail: `rig ${args[0]} returned invalid JSON` });
      }
    }
    try {
      run(bin, [...before, ...args], options, done);
    } catch (err) {
      // On Windows a .cmd file given to execFile throws EINVAL instead of starting.
      if (process.platform !== "win32") throw err;
      done(err);
    }
  });
}

// Run a shim's script with Node because execFile can't launch the .cmd directly.
async function windowsRigCommand(env) {
  // Node sorts keys before dropping case-insensitive duplicates on Windows.
  const keys = Object.keys(env).sort();
  const value = (name) => env[keys.find((k) => k.toUpperCase() === name) ?? name];
  const file = async (p) => {
    try {
      return (await fs.stat(p)).isFile();
    } catch {
      return false;
    }
  };
  const dirs = (value("PATH") ?? "").split(path.delimiter).map((d) => d.replace(/^"(.*)"$/, "$1"));
  for (const dir of dirs.filter((d) => path.isAbsolute(d))) {
    const exe = path.join(dir, "rig.exe");
    if (await file(exe)) return [exe];
    const shim = path.join(dir, "rig.cmd");
    if (!(await file(shim))) continue;
    let named;
    try {
      const text = await fs.readFile(shim, "utf8");
      named =
        /^(?![ \t]*(?:::|@?[ \t]*rem\b)).*?"%(?:dp0%\\|~dp0\\?)([^"]+\.[cm]?js)"\s+%\*/im.exec(
          text,
        )?.[1];
    } catch {}
    if (named && (await file(path.join(dir, named))))
      return [process.execPath, path.join(dir, named)];
    break;
  }
  // The command OpenRig's daemon records for its own rig each time it starts.
  try {
    const home =
      value("OPENRIG_HOME") || path.join(value("USERPROFILE") || os.homedir(), ".openrig");
    const recorded = JSON.parse(
      await fs.readFile(path.join(home, "activity-endpoint.json"), "utf8"),
    ).rigCommand;
    if (
      Array.isArray(recorded) &&
      recorded.length === 2 &&
      recorded.every((p) => typeof p === "string" && path.isAbsolute(p)) &&
      (await file(recorded[0])) &&
      (await file(recorded[1]))
    )
      return recorded;
  } catch {}
  return ["rig"];
}
