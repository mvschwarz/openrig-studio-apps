// A Studio app's own agent: one seat in a rig of its own, started only by the person's click (it uses this machine's own Claude or
// Codex sign-in, as starting any rig does), with its role and skill shipped in the app's provider, and talked to beside the app or by
// its address. An app gives its names, its skill and, if it has one, its regular wake; this writes the agent's folder and rig spec.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { rigJson } from "./local-daemon.mjs";
import { team as liveTeam } from "./run-signals.mjs";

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
 *   pod: { id: string, label: string },     // its one pod and member: the seat is `<pod>-<member>@<rig>`
 *   member: { id: string, label: string },
 *   wake?: { id: string, seconds: number, message: (studio: string | null) => string } | null,
 *   example: string,        // a route to show in its startup notes ("/api/rig-architect/running")
 * }} o
 */
export function appAgent(o) {
  const { pod, member } = o;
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

  return {
    app: o.app,
    rig: o.rig,
    seat,
    logicalId: `${pod.id}.${member.id}`,
    agentYaml,
    rigYaml,
    contextMd,
    prepare,
  };
}

// `rig up` waits 120 s by default and then stops waiting (the launch goes on): an agent's rig can take longer, so it waits longer here.
export const UP_FLAGS = ["--yes", "--json", "--timeout", "600"];
/** How long an unended start log still means "starting" (longer than rig up's own wait above). */
export const START_HELD_MS = 15 * 60_000;
/** How long after a Look now a second one answers that it's already looking. */
export const LOOK_HELD_MS = 5 * 60_000;

/** How a start process ended, from its log: null while it runs; { ok } or { ok: false, why } once `rig up` answered. `fallback` is
 *  the why when rig up gave none (an app says what it started). */
export function endedOf(logFile, fallback = "OpenRig couldn't start this agent.") {
  let text;
  try {
    text = fs.readFileSync(logFile, "utf8");
  } catch {
    return null;
  }
  const done = text.match(/\nEXIT (\d+)\s*$/);
  if (!done) return null;
  const json = text.slice(0, done.index).trim();
  let answer = null;
  try {
    answer = JSON.parse(json.slice(json.indexOf("{")));
  } catch {
    /* not JSON: the exit code says enough */
  }
  if (done[1] === "0" && (!answer || answer.status !== "failed")) return { ok: true };
  // OpenRig's error is a sentence, or { fact, consequence, ... } whose fact is the sentence.
  const e = answer?.error;
  const why =
    (typeof e === "string" ? e : typeof e?.fact === "string" ? e.fact : null) ??
    (answer?.errors ?? []).find((x) => typeof x === "string") ??
    fallback;
  // partial: the rig is up and some seats wait on the person; it isn't a start that failed.
  return {
    ok: false,
    ...(answer?.status === "partial" ? { partial: true } : {}),
    why: why.slice(0, 300),
  };
}

/** `rig <args>` (an up) as its own process (it outlives the provider), its answer and exit code appended to the log. `label` names
 *  the process in a process list. */
export function startDetached({ args, log, cwd, env, label = "app-agent-start" }) {
  const out = fs.openSync(log, "w", 0o600);
  const child = spawn("/bin/sh", ["-c", 'rig "$@"; printf "\\nEXIT %s\\n" "$?"', label, ...args], {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", out, out],
  });
  // A launch that fails (no /bin/sh, too many open files) is said in the log as a failed end, never an uncaught error that takes the
  // provider down, nor a log left empty that reads as still starting.
  child.on("error", (err) => {
    try {
      fs.appendFileSync(
        log,
        `${JSON.stringify({ status: "failed", errors: [`The start couldn't run: ${err?.code || err?.message || "an error"}.`] })}\nEXIT 127\n`,
      );
    } catch {
      // The log can't be written either: the next Start tries again.
    }
  });
  child.unref();
  fs.closeSync(out);
}

/** What the runtime says about an app's agent, in an app's words when it gives its own (`words`). @param {string} app */
export const agentWords = (app) => ({
  starting: `${app}'s agent is already starting.`,
  startHere: `Start it from the ${app} page in this Studio.`,
  noSpecs: "OpenRig's agent specs couldn't be found here, so the agent can't be made.",
  noFiles: "The agent's files couldn't be written.",
  notRunning: `${app}'s agent isn't running. Start it first.`,
  unreachable: `${app}'s agent couldn't be reached just now.`,
});

/**
 * An app's own agent as it runs: whether it's absent, starting, running or stopped (and why a Start failed, and whether its seat waits
 * at a prompt or a sign-in), its one-at-a-time start by the person's click, Look now, and its reports.
 * @param {{ agent: ReturnType<typeof appAgent>, dir: string, sharedDir: () => Promise<string | null>, lookMessage: (studio: string | null) => string,
 *   cleanReport: (body: any, at: string) => any, rig?: typeof rigJson, env?: any, now?: () => number, start?: typeof startDetached,
 *   team?: typeof liveTeam, ended?: typeof endedOf, words?: Partial<ReturnType<typeof agentWords>> }} o
 */
export function appAgentRuntime({
  agent,
  dir,
  sharedDir,
  lookMessage,
  cleanReport,
  rig = rigJson,
  env = process.env,
  now = () => Date.now(),
  start = startDetached,
  team = liveTeam,
  ended: endedFrom = endedOf,
  words = {},
}) {
  const log = path.join(dir, "start.log");
  const startedFile = path.join(dir, "started.json");
  const w = { ...agentWords(agent.app), ...words };
  function begun() {
    const ended = endedFrom(log);
    if (ended) return { ended };
    try {
      return { starting: now() - fs.statSync(log).mtimeMs < START_HELD_MS };
    } catch {
      return { starting: false }; // never started from here
    }
  }
  async function state() {
    const ps = await rig(["ps", "--json"]);
    if (!ps.ok) return { ok: false, status: 503, why: "OpenRig couldn't read the rigs just now." };
    const row = (Array.isArray(ps.value) ? ps.value : []).find(
      (x) => (x?.name ?? x?.rigName) === agent.rig && !x?.isArchived,
    );
    const up = !row
      ? "absent"
      : row.status === "running" || row.status === "partial"
        ? "running"
        : "stopped";
    let started = null;
    try {
      started = JSON.parse(fs.readFileSync(startedFile, "utf8"));
    } catch {
      // Never started from here.
    }
    // Seen running since this Start: a later stop is a stop, never "didn't start".
    if (up === "running" && started && !started.ran) {
      try {
        fs.writeFileSync(startedFile, JSON.stringify({ ...started, ran: true }), { mode: 0o600 });
      } catch {
        // Not kept this time: the next read while it runs tries again.
      }
    }
    const b = up === "running" ? {} : begun();
    const st = b.starting ? "starting" : up;
    const failed =
      up !== "running" && !started?.ran && b.ended && !b.ended.ok ? { why: b.ended.why } : null;
    // Its seat as Agents reads it: held at a sign-in or another prompt, the card says so, never just "running".
    let needs = null;
    if (st === "running") {
      const t = await team(agent.rig, { run: rig });
      const s = t.ok
        ? t.seats.find((x) => x.session === agent.seat || x.logicalId === agent.logicalId)
        : null;
      if (s?.state?.kind === "prompt") needs = s.state.signIn ? "sign-in" : "prompt";
    }
    return {
      ok: true,
      state: st,
      ...(failed ? { failed } : {}),
      needs,
      seat: agent.seat,
      startedAt: started?.at ?? null,
      last: reports(dir).last(),
    };
  }
  let starting = false;
  async function startOnce(host) {
    const now0 = await state();
    if (!now0.ok) return now0;
    if (now0.state === "running") return { ok: true, status: 200, started: false, ...now0 };
    if (now0.state === "starting") return { ok: false, status: 409, why: w.starting };
    const studio = studioOf(host, env.STUDIO_ALLOWED_ORIGINS);
    if (!studio) return { ok: false, status: 400, why: w.startHere };
    const shared = await sharedDir();
    if (!shared) return { ok: false, status: 503, why: w.noSpecs };
    let spec;
    try {
      spec = agent.prepare({ dir, sharedDir: shared, studio });
    } catch {
      return { ok: false, status: 500, why: w.noFiles };
    }
    fs.writeFileSync(startedFile, JSON.stringify({ at: new Date(now()).toISOString() }), {
      mode: 0o600,
    });
    start({
      args:
        now0.state === "stopped"
          ? ["up", agent.rig, "--existing", ...UP_FLAGS]
          : ["up", spec, ...UP_FLAGS],
      log,
      cwd: dir,
      env,
    });
    return { ok: true, status: 202, started: true, seat: agent.seat };
  }
  let lookedAt = 0;
  let looking = false;
  return {
    state,
    // Started only by the person's click; `host` is the loopback Host the Studio forwarded the click with.
    start: async (host) => {
      if (starting) return { ok: false, status: 409, why: w.starting };
      starting = true;
      try {
        return await startOnce(host);
      } finally {
        starting = false;
      }
    },
    // Look now: a message into its conversation, as its regular wake sends; one at a time. A second click within a few minutes of
    // the last ask answers that it's already looking, but only while that look hasn't reported: once it has, the next click asks again.
    look: async () => {
      if (looking) return { ok: true, status: 200, already: true };
      looking = true;
      try {
        const st = await state();
        if (!st.ok) return st;
        if (st.state !== "running") return { ok: false, status: 409, why: w.notRunning };
        const reportedAt = Date.parse(st.last?.at ?? "") || 0;
        if (now() - lookedAt < LOOK_HELD_MS && reportedAt < lookedAt)
          return { ok: true, status: 200, already: true, needs: st.needs };
        const askedAt = now();
        const r = await rig(
          ["send", agent.seat, lookMessage(studioOf(null, env.STUDIO_ALLOWED_ORIGINS)), "--json"],
          { timeout: 30_000 },
        );
        if (r.ok) lookedAt = askedAt;
        return r.ok
          ? { ok: true, status: 200, needs: st.needs }
          : { ok: false, status: 503, why: w.unreachable };
      } finally {
        looking = false;
      }
    },
    // Its report of a look: kept, and shown on the page.
    report: (body) => {
      const r = cleanReport(body, new Date(now()).toISOString());
      if (!r)
        return { ok: false, status: 400, why: "A report says what was found, in one line (line)." };
      return { ok: true, status: 200, report: reports(dir).add(r) };
    },
  };
}
