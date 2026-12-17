#!/usr/bin/env node
// Run an official CLI or SDK script with this workspace's project credentials (the provider's README.md).
//   openrig-credentials run [--only NAME,NAME] -- <command> [args…]   resolve the configured op:// references with the official `op run`, then run it
//   openrig-credentials status                                       the nonsecret status the Connections page shows (JSON)
//   openrig-credentials connect [--project P] [--custodian NAME]      store a 1Password service-account token read from stdin (never an argument)
//   openrig-credentials disconnect                                   remove the stored token (revoke the service account in 1Password too)
//   openrig-credentials references set NAME op://Vault/Item/field | references remove NAME
// The Studio folder is OPENRIG_STUDIO_DIR (or --studio <dir>). Values never print from here; op masks them in the command's own output.
// Exit: the command's own exit code; 2 when nothing ran (not connected, malformed, refused), 127 when op isn't installed.
import { runWithSecrets } from "../lib/project-secrets-run.mjs";
import { createProjectSecrets } from "../lib/project-secrets.mjs";
import {
  connect,
  disconnect,
  setReference,
  removeReference,
} from "../lib/project-secrets-setup.mjs";

// The token from stdin: piped, or typed at a terminal with echo off. It is never an argument (arguments show in process lists).
async function readSecretInput() {
  const tty = process.stdin.isTTY;
  if (tty) {
    process.stderr.write(
      "Paste the 1Password service-account token, then press Enter (it will not be shown): ",
    );
    process.stdin.setRawMode(true);
  }
  let buf = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    if (tty) {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          process.stdin.setRawMode(false);
          process.stderr.write("\n");
          return buf;
        }
        if (ch === "\u0003") process.exit(130);
        buf += ch;
      }
    } else buf += chunk;
  }
  return buf;
}

const args = process.argv.slice(2),
  dash = args.indexOf("--");
const head = dash >= 0 ? args.slice(0, dash) : args,
  cmd = dash >= 0 ? args.slice(dash + 1) : [];
const opt = (k) => {
  const i = head.indexOf(`--${k}`);
  return i >= 0 ? head[i + 1] : undefined;
};
const studioDir = opt("studio") || process.env.OPENRIG_STUDIO_DIR || "";
const say = (o) => process.stderr.write(`openrig-credentials: ${o}\n`);
if (!studioDir) {
  say("set OPENRIG_STUDIO_DIR (or --studio <dir>) to the workspace Studio folder");
  process.exit(2);
}
if (head[0] === "status") {
  process.stdout.write(`${JSON.stringify(await createProjectSecrets({ studioDir }).read())}\n`);
} else if (head[0] === "run") {
  const only = opt("only")
    ? opt("only")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : null;
  const r = await runWithSecrets({
    studioDir,
    argv: cmd,
    only,
    opBin: process.env.OPENRIG_OP_BIN || "op",
  });
  if (r.error) say(`${r.error}${r.resolution ? ` (recorded: ${r.resolution})` : ""}`);
  process.exit(typeof r.exit === "number" ? r.exit : 1);
} else if (head[0] === "connect") {
  const r = await connect({
    studioDir,
    token: await readSecretInput(),
    project: opt("project"),
    custodian: opt("custodian"),
  });
  if (!r.done) {
    say(r.why);
    process.exit(2);
  }
  say(
    `${r.rotated ? "replaced the stored token" : "connected"}; credential generation ${r.credentialGeneration}. Earlier checks no longer count; the next run checks again.`,
  );
} else if (head[0] === "disconnect") {
  const r = await disconnect({ studioDir });
  say(
    `the stored token is removed${r.credentialGeneration ? ` (generation ${r.credentialGeneration})` : ""}. Revoke the service account in 1Password to end access everywhere it was used.`,
  );
} else if (head[0] === "references" && (head[1] === "set" || head[1] === "remove")) {
  const r =
    head[1] === "set"
      ? await setReference({ studioDir, name: head[2], reference: head[3] })
      : await removeReference({ studioDir, name: head[2] });
  if (!r.done) {
    say(r.why);
    process.exit(2);
  }
  say(
    `${head[1] === "set" ? "set" : "removed"} ${head[2]}; ${r.count} reference${r.count === 1 ? "" : "s"} configured.`,
  );
} else {
  say(
    "usage: openrig-credentials run [--only NAME,NAME] -- <command> [args…] | status | connect | disconnect | references set NAME op://… | references remove NAME",
  );
  process.exit(2);
}
