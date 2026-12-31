// Context Architect's own agent, the architect: the back end that keeps a team's map right. One seat in a rig of its own, started only
// by the person's click (it uses this machine's own Claude or Codex sign-in, as starting any rig does), woken once a day to walk the
// map, and asked by any agent on the team where something is or whether a road is broken. It changes a file only through a list of
// roads the person accepts in the app (the same check and Add as "Build me the roads").
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appAgent, appAgentRuntime, sharedDirOf } from "../lib/app-agent.mjs";
import { rigJson } from "../lib/local-daemon.mjs";
import { SESSION } from "./context-read.mjs";

export const ARCHITECT_RIG = "context-architect";
/** Once a day; the first walk comes a full day after it starts (Look now asks at once). */
export const DAILY_SECONDS = 86_400;
/** The road every agent's map gets once the architect runs: how to reach it. */
export const ASK_ROAD = (seat) =>
  `- Lost, or a road looks broken? Ask the architect: \`rig send ${seat} "<your question>"\`.`;
export const WALK_MESSAGE =
  "Walk the team's map, as your context-architect skill says: read each seat's gaps, propose only real fixes, and report once for this walk, even if you already reported earlier today. Finish this request with a fresh POST to /api/context-architect/architect/report.";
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

// A seat's session as the rest of the provider takes it (context-read.mjs), and a report's bare seat name with the same first part.
const SEAT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const names = (xs) =>
  (Array.isArray(xs) ? xs : [])
    .map(String)
    .filter((x) => SESSION.test(x) || SEAT_NAME.test(x))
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

/** A saved entry is one agent's list as setList keeps it: its session (the key), an id, and its roads, each with a file, a line to
 *  write and a whole-number place (or none, for the end). @param {string} session @param {any} l */
const savedList = (session, l) =>
  !!l &&
  typeof l === "object" &&
  l.session === session &&
  SESSION.test(session) &&
  typeof l.id === "string" &&
  !!l.id &&
  Array.isArray(l.roads) &&
  l.roads.length > 0 &&
  l.roads.every(
    (r) =>
      !!r &&
      typeof r.file === "string" &&
      typeof r.text === "string" &&
      (r.afterLine === null || (Number.isInteger(r.afterLine) && r.afterLine >= 0)) &&
      (r.replaceLine === null || (Number.isInteger(r.replaceLine) && r.replaceLine >= 1)),
  );

/**
 * The architect's lists, one per agent: the roads it proposes for that agent, kept as it sent them (never as checked proposals: those
 * don't outlive the provider). The page checks them again when the person opens one, and Add checks once more. A new list for an agent
 * replaces only that agent's; every other agent's list stays until the person is done with it, however many agents have one. Each list
 * has its own id, so finishing a review clears only the list that was reviewed, never a newer one sent meanwhile. A saved file that
 * can't be read is unknown, not empty: nothing is written over it, and each call says it couldn't be read.
 */
export function architectLists(dir) {
  const file = path.join(dir, "lists.json");
  /** -> every agent's list by session; {} when there's no file yet; null when the file is there but can't be read as lists. */
  const read = () => {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (e) {
      return /** @type {any} */ (e)?.code === "ENOENT" ? {} : null;
    }
    try {
      const all = JSON.parse(text);
      if (!all || typeof all !== "object" || Array.isArray(all)) return null;
      // Every entry is one agent's list as setList keeps it; one that isn't makes the file unknown, never half-read or rewritten.
      return Object.entries(all).every(([session, l]) => savedList(session, l)) ? all : null;
    } catch {
      return null;
    }
  };
  const write = (all) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const unread = { ok: false, unread: true };
  return {
    /** Every agent's list, newest first. */
    all() {
      const all = read();
      if (!all) return unread;
      return {
        ok: true,
        lists: Object.values(all).sort((a, b) => String(b.at).localeCompare(String(a.at))),
      };
    },
    /** @param {string} session */
    get(session) {
      const all = read();
      return all ? { ok: true, list: all[session] ?? null } : unread;
    },
    set(list) {
      const all = read();
      if (!all) return unread;
      all[list.session] = list;
      write(all);
      return { ok: true, list };
    },
    /** The person is done with the list they reviewed: it goes only if it's still that one. @param {string} session @param {string} id */
    done(session, id) {
      const all = read();
      if (!all) return unread;
      if (!all[session] || all[session].id !== id)
        return { ok: true, cleared: false, kept: !!all[session] };
      delete all[session];
      write(all);
      return { ok: true, cleared: true };
    },
  };
}

/** What every list call says while the saved lists can't be read: nothing was changed. */
const UNREAD =
  "The architect's saved lists couldn't be read just now, so nothing was changed. Try again in a moment.";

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
  // A line is a whole number, as a road's check takes it (after 0 or more, replace 1 or more): NaN, Infinity or 2.5 would save as
  // null and read back as "at the end", so such a list isn't kept. null still means the end.
  const line = (n, least) => n === null || (Number.isInteger(n) && n >= least);
  if (!roads.every((r) => line(r.afterLine, 0) && line(r.replaceLine, 1))) return null;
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
  const lists = architectLists(dir);
  const summary = (l) => ({
    session: l.session,
    id: l.id,
    roads: l.roads.length,
    at: l.at,
    ...(l.for ? { for: l.for } : {}),
  });
  return {
    ...runtime,
    // The page's card: whether it runs, its seat, its last report, and the lists it left for the person (each agent's, newest first).
    state: async () => {
      const s = await runtime.state();
      if (!s.ok) return s;
      const all = lists.all();
      return all.ok
        ? { ...s, lists: all.lists.map(summary) }
        : { ...s, lists: [], listsUnread: true };
    },
    /** @param {string} session */
    list: (session) => {
      if (!SESSION.test(String(session ?? ""))) return { ok: true, status: 200, list: null };
      const r = lists.get(String(session));
      return r.ok
        ? { ok: true, status: 200, list: r.list }
        : { ok: false, status: 503, why: UNREAD };
    },
    setList: (body) => {
      const l = cleanList(body, new Date(now()).toISOString());
      if (!l)
        return {
          ok: false,
          status: 400,
          why: `Send { session, roads: [{ file, afterLine or replaceLine, text, why }] }, at most ${LIST_MAX} roads.`,
        };
      const r = lists.set({ ...l, id: crypto.randomBytes(6).toString("hex") });
      return r.ok
        ? { ok: true, status: 200, list: r.list }
        : { ok: false, status: 503, why: UNREAD };
    },
    // The person is done with one agent's list (added, or Not now): the one they reviewed, by its id. A newer list for that agent stays.
    doneList: (body) => {
      const session = typeof body?.session === "string" ? body.session : "";
      const id = typeof body?.id === "string" ? body.id : "";
      if (!SESSION.test(session) || !id)
        return {
          ok: false,
          status: 400,
          why: "Send { session, id } of the list that was reviewed.",
        };
      const r = lists.done(session, id);
      return r.ok ? { status: 200, ...r } : { ok: false, status: 503, why: UNREAD };
    },
  };
}
