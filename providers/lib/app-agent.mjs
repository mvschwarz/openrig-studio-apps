// A Studio app's own agent: one seat in a rig of its own, started only by the person's click (it uses this machine's own Claude or
// Codex sign-in, as starting any rig does), with its role and skill shipped in the app's provider, and talked to beside the app or by
// its address. An app gives its names, its skill and, if it has one, its regular wake; this writes the agent's folder and rig spec.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import fs from "node:fs";
import path from "node:path";

/** The role that marks a seat as a Studio app's own agent, declared in its rig spec: Studio counts no such rig as one of the person's
 *  teams, and the Press skips it (no daily post, never the front page). Core's and Studio's Press match this exact string. */
export const APP_AGENT_ROLE = "studio-app";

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

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/;
/**
 * A Studio address the agent can call, else null. Studio's own loopback origin (STUDIO_ALLOWED_ORIGINS, the address the person's
 * page uses, kept across restarts) comes first: the Host a click arrives with is Studio's internal port for this app, which changes
 * every time Studio starts, so an agent told that one can't reach Studio after a restart. That Host is the fallback.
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

/** An agent's reports, newest last, in `dir/reports.jsonl`. */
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

/**
 * One app's agent.
 * @param {{
 *   app: string,            // the app's name, as people see it ("Rig Architect")
 *   rig: string,            // its rig's name; the seat is `<pod>-<member>@<rig>`
 *   agentName: string,      // agent.yaml's name
 *   description: string,    // agent.yaml's description
 *   summary: string,        // the rig's summary
 *   skill: string,          // the one skill it uses, shipped under `skills/<skill>` in `source`
 *   source: string,         // the folder with its `guidance/` and `skills/`
 *   pod?: { id: string, label: string }, member?: { id: string, label: string },
 *   wake?: { id: string, seconds: number, message: (studio: string | null) => string } | null,
 *   example: string,        // a route to show in its startup notes ("/api/rig-architect/running")
 * }} o
 */
export function appAgent(o) {
  const pod = o.pod ?? { id: "architect", label: "Architect" };
  const member = o.member ?? { id: "lead", label: "Architect" };
  const seat = `${pod.id}-${member.id}@${o.rig}`;

  /** Its agent spec: its role and skill (copied beside it), Core's shared resources by path. */
  const agentYaml = (sharedDir) =>
    [
      `name: ${o.agentName}`,
      'version: "1.0"',
      `description: ${q(o.description)}`,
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
      `      skills: [${o.skill}]`,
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
      `    - id: ${o.skill}`,
      `      path: skills/${o.skill}`,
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

  /** Its rig: one seat, working in its own folder, with its regular wake (if any) declared on the rig, so it follows up and down. */
  const rigYaml = ({ agentDir, cwd, runtime = "claude-code", studio = null }) =>
    [
      'version: "0.2"',
      `name: ${q(o.rig)}`,
      `summary: ${q(o.summary)}`,
      "pods:",
      `  - id: ${q(pod.id)}`,
      `    label: ${q(pod.label)}`,
      "    members:",
      `      - id: ${q(member.id)}`,
      `        label: ${q(member.label)}`,
      // An app's own agent, not one of the person's teams: Studio leaves it out of the Press (no daily post, never the front page).
      `        role: ${q(APP_AGENT_ROLE)}`,
      `        agent_ref: ${q(`path:${agentDir}`)}`,
      `        runtime: ${q(runtime)}`,
      '        profile: "default"',
      `        cwd: ${q(cwd)}`,
      "edges: []",
      ...(o.wake
        ? [
            "watchdogs:",
            `  - id: ${q(o.wake.id)}`,
            '    policy: "periodic-reminder"',
            `    target: ${q(`${pod.id}.${member.id}`)}`,
            `    interval_seconds: ${o.wake.seconds}`,
            `    message: ${q(o.wake.message(studio))}`,
          ]
        : []),
      "",
    ].join("\n");

  /** What it's told when it starts: where this Studio answers (its routes are relative to it). */
  const contextMd = (studio) =>
    [
      `# Where ${o.app} answers`,
      "",
      `This machine's Studio answers at ${studio}. ${o.app}'s routes in your ${o.skill} skill are on it, for example`,
      `\`curl -s ${studio}${o.example}\`. Send JSON bodies with \`-H 'content-type: application/json'\`.`,
      `Studio takes a POST only from its own page, so every POST also carries \`-H 'Origin: ${studio}'\`.`,
      "",
    ].join("\n");

  /** Writes its agent folder (role, skill, startup notes, agent.yaml) and its rig spec under `dir`. -> the spec's path. */
  function prepare({ dir, sharedDir, studio, source = o.source }) {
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

  return { seat, agentYaml, rigYaml, contextMd, prepare };
}
