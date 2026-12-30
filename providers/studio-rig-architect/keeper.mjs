// Rig Architect's own agent, the architect: one seat in a rig of its own, started only by the person's click (it uses this machine's
// own Claude or Codex sign-in, as starting any rig does), woken once a day by its rig's own watchdog, and talked to beside the app. It
// looks after the shape of the rigs running here and changes one only through a proposal the person accepts.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The architect's rig and seat: Your rigs leaves this rig out (it's the app's own). */
export const ARCHITECT_RIG = "rig-architect";
export const ARCHITECT_SEAT = `architect-lead@${ARCHITECT_RIG}`;
/** Once a day; the first wake comes a full day after it starts (Look now asks at once). */
export const DAILY_SECONDS = 86_400;
/** The role that marks a seat as a Studio app's own agent, declared in its rig spec: Studio counts no such rig as one of the person's teams. */
export const APP_AGENT_ROLE = "studio-app";
export const LOOK_MESSAGE =
  "Look at the running rigs, as your rig-architect skill says: read each one's signals for the last 7 days, propose only where what happened gives a reason, and report once.";
/** The look, with where Studio answers: a conversation that resumed remembers the address it was first told, and Studio's internal
 *  one changes when Studio restarts, so every look says it again (Studio's own address doesn't change). */
export const lookMessage = (studio) =>
  studio
    ? `${LOOK_MESSAGE} This machine's Studio answers at ${studio}; send each POST with -H 'Origin: ${studio}'.`
    : LOOK_MESSAGE;
/** The architect's own files, shipped with this provider: its role and its skill. */
export const AGENT_SOURCE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "architect-agent",
);

const q = (s) => JSON.stringify(String(s));

/** Core's shared agent resources (the openrig plugin, its hooks, default settings), next to the library's agent specs: from any
 *  library part's folder (`.../specs/agents/<group>/<agent>`), its `.../specs/agents/shared`. null when none can be found. */
export function sharedDirOf(partDirs, exists = fs.existsSync) {
  for (const dir of partDirs ?? []) {
    const i = String(dir ?? "").lastIndexOf("/specs/agents/");
    if (i < 0) continue;
    const shared = `${String(dir).slice(0, i)}/specs/agents/shared`;
    if (exists(shared)) return shared;
  }
  return null;
}

/** The architect's agent spec: its role and skill (copied beside it), Core's shared resources by path. */
export function agentYaml(sharedDir) {
  return [
    "name: rig-architect-architect",
    'version: "1.0"',
    `description: ${q("Rig Architect's architect: looks after the shape of the rigs running here and proposes changes the person accepts")}`,
    "",
    "defaults:",
    "  runtime: claude-code",
    "",
    "imports:",
    `  - ref: ${q(`path:${sharedDir}`)}`,
    "",
    "profiles:",
    "  default:",
    "    uses:",
    "      skills: [rig-architect]",
    "      guidance: []",
    "      subagents: []",
    "      plugins: [shared:openrig-core]",
    "      runtime_resources: [shared:claude-default-settings, shared:claude-default-mcp, shared:codex-default-config, shared:claude-activity-hooks]",
    "",
    "resources:",
    "  guidance:",
    "    - id: role",
    "      path: guidance/role.md",
    "  skills:",
    "    - id: rig-architect",
    "      path: skills/rig-architect",
    "",
    "startup:",
    "  files:",
    "    - path: guidance/role.md",
    "      orientation: role",
    "      delivery_hint: send_text",
    "      required: true",
    "    - path: startup/context.md",
    "      delivery_hint: send_text",
    "      required: true",
    "  actions: []",
    "",
  ].join("\n");
}

/** The architect's rig: one seat, working in its own folder, with its daily wake declared on the rig (so it follows up and down). */
export function rigYaml({ agentDir, cwd, runtime = "claude-code", studio = null }) {
  return [
    'version: "0.2"',
    `name: ${q(ARCHITECT_RIG)}`,
    'summary: "Rig Architect\'s architect: looks after the shape of the rigs running here."',
    "pods:",
    '  - id: "architect"',
    '    label: "Architect"',
    "    members:",
    '      - id: "lead"',
    '        label: "Architect"',
    // An app's own agent, not one of the person's teams: Studio leaves it out of the Press (no daily post, never the front page).
    `        role: ${q(APP_AGENT_ROLE)}`,
    `        agent_ref: ${q(`path:${agentDir}`)}`,
    `        runtime: ${q(runtime)}`,
    '        profile: "default"',
    `        cwd: ${q(cwd)}`,
    "edges: []",
    "watchdogs:",
    '  - id: "daily-look"',
    '    policy: "periodic-reminder"',
    '    target: "architect.lead"',
    `    interval_seconds: ${DAILY_SECONDS}`,
    `    message: ${q(lookMessage(studio))}`,
    "",
  ].join("\n");
}

/** What the architect is told when it starts: where this Studio answers (its routes are relative to it). */
export const contextMd = (studio) =>
  [
    "# Where Rig Architect answers",
    "",
    `This machine's Studio answers at ${studio}. Rig Architect's routes in your rig-architect skill are on it, for example`,
    `\`curl -s ${studio}/api/rig-architect/running\`. Send JSON bodies with \`-H 'content-type: application/json'\`.`,
    `Studio takes a POST only from its own page, so every POST also carries \`-H 'Origin: ${studio}'\`.`,
    "",
  ].join("\n");

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/;
/**
 * A Studio address the architect can call, else null. Studio's own loopback origin (STUDIO_ALLOWED_ORIGINS, the address the person's
 * page uses, kept across restarts) comes first: the Host a click arrives with is Studio's internal port for this app, which changes
 * every time Studio starts, so an architect told that one can't reach Studio after a restart. That Host is the fallback.
 */
export function studioOf(host, allowedOrigins = "") {
  for (const o of String(allowedOrigins ?? "").split(",")) {
    const m = /^http:\/\/([^/]+)$/.exec(o.trim());
    if (m && LOOPBACK.test(m[1])) return `http://${m[1]}`;
  }
  const h = String(host ?? "");
  if (!LOOPBACK.test(h)) return null;
  return `http://${h}`;
}

/** Writes the architect's agent folder (role, skill, startup notes, agent.yaml) and its rig spec under `dir`. -> the spec's path. */
export function prepare({ dir, sharedDir, studio, source = AGENT_SOURCE }) {
  const agentDir = path.join(dir, "agent"),
    work = path.join(dir, "work");
  fs.mkdirSync(path.join(agentDir, "startup"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  fs.cpSync(path.join(source, "guidance"), path.join(agentDir, "guidance"), { recursive: true });
  fs.cpSync(path.join(source, "skills"), path.join(agentDir, "skills"), { recursive: true });
  fs.writeFileSync(path.join(agentDir, "startup", "context.md"), contextMd(studio), {
    mode: 0o600,
  });
  fs.writeFileSync(path.join(agentDir, "agent.yaml"), agentYaml(sharedDir), { mode: 0o600 });
  const spec = path.join(dir, "rig.yaml");
  fs.writeFileSync(spec, rigYaml({ agentDir, cwd: work, studio }), { mode: 0o600 });
  return spec;
}

/** The architect's reports of its looks, newest last, in `dir/reports.jsonl`. */
export function reports(dir) {
  const file = path.join(dir, "reports.jsonl");
  const read = () => {
    try {
      return fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  };
  return {
    last: () => read().at(-1) ?? null,
    add(r) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.appendFileSync(file, JSON.stringify(r) + "\n", { mode: 0o600 });
      return r;
    },
  };
}

/** A report as the architect sends it, kept to what the page shows: the rigs it looked at, the proposals it made, and its one line. */
export function cleanReport(body, at) {
  const names = (xs) =>
    (Array.isArray(xs) ? xs : [])
      .map(String)
      .filter((x) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(x))
      .slice(0, 50);
  const line =
    typeof body?.line === "string" ? body.line.replace(/\s+/g, " ").trim().slice(0, 300) : "";
  if (!line) return null;
  return { at, looked: names(body.looked), proposed: names(body.proposed), line };
}
