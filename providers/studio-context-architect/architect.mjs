// Context Architect's own agent, the architect: the back end that keeps a team's map right. One seat in a rig of its own, started only
// by the person's click (it uses this machine's own Claude or Codex sign-in, as starting any rig does), woken once a day to walk the
// map, and asked by any agent on the team where something is or whether a road is broken. It changes a file only through a list of
// roads the person accepts in the app (the same check and Add as "Build me the roads").
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appAgent, appAgentRuntime, sharedDirOf } from "../lib/app-agent.mjs";
import { rigJson } from "../lib/local-daemon.mjs";

export const ARCHITECT_RIG = "context-architect";
/** Once a day; the first walk comes a full day after it starts (Look now asks at once). */
export const DAILY_SECONDS = 86_400;
/** The road every agent's map gets once the architect runs: how to reach it. */
export const ASK_ROAD = (seat) =>
  `- Lost, or a road looks broken? Ask the architect: \`rig send ${seat} "<your question>"\`.`;
export const WALK_MESSAGE =
  "Walk the team's map, as your context-architect skill says: read each seat's gaps, propose only real fixes, and report once.";
/** The walk, with where Studio answers: a conversation that resumed remembers the address it was first told, and Studio's internal one
 *  changes when Studio restarts, so every walk says it again. */
export const walkMessage = (studio) =>
  studio
    ? `${WALK_MESSAGE} This machine's Studio answers at ${studio}; send each POST with -H 'Origin: ${studio}'.`
    : WALK_MESSAGE;
/** The architect's own files, shipped with this provider: its role and its skill. */
export const AGENT_SOURCE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "architect-agent",
);

export const architectAgent = appAgent({
  app: "Context Architect",
  rig: ARCHITECT_RIG,
  agentName: "context-architect-architect",
  description:
    "Context Architect's architect: keeps the team's map right, answers any agent's where-is and broken-road questions, and proposes roads the person accepts",
  summary: "Context Architect's architect: keeps the team's map right.",
  skill: "context-architect",
  source: AGENT_SOURCE,
  pod: { id: "architect", label: "Context Architect" },
  // A role inside this app, lowercase: Rig Architect's own agent is named "Architect", and one machine never shows two.
  member: { id: "lead", label: "Context Architect's architect" },
  wake: { id: "daily-walk", seconds: DAILY_SECONDS, message: walkMessage },
  example: "/api/context-architect/teams",
});
export const ARCHITECT_SEAT = architectAgent.seat;

/** Where the architect's rig, start log, reports and list live: <home>/.openrig/context-architect/.architect/. */
export const architectDir = (env = process.env) =>
  path.join(
    env.OPENRIG_HOME || path.join(env.HOME || os.homedir(), ".openrig"),
    "context-architect",
    ".architect",
  );

const SESSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const names = (xs) =>
  (Array.isArray(xs) ? xs : [])
    .map(String)
    .filter((x) => SESSION.test(x) || /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(x))
    .slice(0, 50);

/** A report as the architect sends it, kept to what the page shows: whose maps it walked, whose it proposed roads for, and its line. */
export function cleanReport(body, at) {
  const line =
    typeof body?.line === "string" ? body.line.replace(/\s+/g, " ").trim().slice(0, 300) : "";
  if (!line) return null;
  return { at, looked: names(body.looked), proposed: names(body.proposed), line };
}

/** The most roads one list from the architect carries (as "Build me the roads"). */
export const LIST_MAX = 60;

/**
 * The architect's list: the roads it proposes for one agent, kept as it sent them (never as checked proposals: those don't outlive the
 * provider). The page checks them again when the person opens the list, and Add checks once more. The newest list replaces the last.
 */
export function architectList(dir) {
  const file = path.join(dir, "list.json");
  return {
    get() {
      try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        return null;
      }
    },
    set(list) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(list), { mode: 0o600 });
      fs.renameSync(tmp, file);
      return list;
    },
    clear() {
      fs.rmSync(file, { force: true });
    },
  };
}

/** A list as the architect sends it: one agent's session, its roads (only the fields a road has), and who asked, if anyone. -> null if
 *  it isn't one. */
export function cleanList(body, at) {
  const session = typeof body?.session === "string" ? body.session.trim() : "";
  if (!SESSION.test(session)) return null;
  if (!Array.isArray(body?.roads) || !body.roads.length || body.roads.length > LIST_MAX)
    return null;
  const roads = body.roads.map((r) => ({
    file: String(r?.file ?? ""),
    afterLine: r?.replaceLine == null ? (r?.afterLine == null ? null : Number(r.afterLine)) : null,
    replaceLine: r?.replaceLine == null ? null : Number(r.replaceLine),
    text: String(r?.text ?? ""),
    why: typeof r?.why === "string" ? r.why.trim().slice(0, 240) : "",
  }));
  const asker =
    typeof body?.for === "string" && SESSION.test(body.for.trim()) ? body.for.trim() : null;
  return { at, session, roads, ...(asker ? { for: asker } : {}) };
}

/** The agent spec library's folders, for Core's shared agent resources (sharedDirOf). */
async function sharedFrom(rig) {
  const agents = await rig(["specs", "ls", "--kind", "agent", "--json"]);
  if (!agents.ok || !Array.isArray(agents.value)) return null;
  const dirs = agents.value
    .map((r) => r?.resolvedSourcePath || r?.sourcePath)
    .filter((p) => typeof p === "string" && p)
    .map((p) => path.dirname(p));
  return sharedDirOf(dirs);
}

/**
 * The architect as the provider runs it: its state, Start (the person's click), Look now and reports (../lib/app-agent.mjs), and its
 * list. Everything it reads goes through the `rig` command, as the rest of the provider's reads do.
 */
export function createArchitect({
  rig = rigJson,
  env = process.env,
  now = () => Date.now(),
  start,
  team,
} = {}) {
  const dir = architectDir(env);
  const runtime = appAgentRuntime({
    agent: architectAgent,
    dir,
    sharedDir: () => sharedFrom(rig),
    lookMessage: walkMessage,
    cleanReport,
    rig,
    env,
    now,
    ...(start ? { start } : {}),
    ...(team ? { team } : {}),
  });
  const list = architectList(dir);
  return {
    ...runtime,
    // The page's card: whether it runs, its seat, its last report, and the list it left for the person (its agent and how many roads).
    state: async () => {
      const s = await runtime.state();
      if (!s.ok) return s;
      const l = list.get();
      return {
        ...s,
        list: l
          ? {
              session: l.session,
              roads: l.roads.length,
              at: l.at,
              ...(l.for ? { for: l.for } : {}),
            }
          : null,
      };
    },
    list: () => list.get(),
    setList: (body) => {
      const l = cleanList(body, new Date(now()).toISOString());
      if (!l)
        return {
          ok: false,
          status: 400,
          why: `Send { session, roads: [{ file, afterLine or replaceLine, text, why }] }, at most ${LIST_MAX} roads.`,
        };
      return { ok: true, status: 200, list: list.set(l) };
    },
    clearList: () => {
      list.clear();
      return { ok: true, status: 200 };
    },
  };
}
