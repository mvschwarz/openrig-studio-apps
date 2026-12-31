// Rig Architect's own agent, the architect: one seat in a rig of its own, started only by the person's click (it uses this machine's
// own Claude or Codex sign-in, as starting any rig does), woken once a day by its rig's own watchdog, and talked to beside the app. It
// looks after the shape of the rigs running here and changes one only through a proposal the person accepts.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_AGENT_ROLE, appAgent, reports, sharedDirOf, studioOf } from "../lib/app-agent.mjs";

// The parts every app's own agent shares live in ../lib/app-agent.mjs; Rig Architect's names, skill and daily look are here.
export { APP_AGENT_ROLE, reports, sharedDirOf, studioOf };

/** The architect's rig and seat: Your rigs leaves this rig out (it's the app's own). */
export const ARCHITECT_RIG = "rig-architect";
export const ARCHITECT_SEAT = `architect-lead@${ARCHITECT_RIG}`;
/** Once a day; the first wake comes a full day after it starts (Look now asks at once). */
export const DAILY_SECONDS = 86_400;
export const LOOK_MESSAGE =
  "Look at the running rigs, as your rig-architect skill says: read each one's signals for the last 7 days, propose only where what happened gives a reason, and report once for this look, even if you already reported earlier today. Finish this request with a fresh POST to /api/rig-architect/architect/report.";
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

const architect = appAgent({
  app: "Rig Architect",
  rig: ARCHITECT_RIG,
  agentName: "rig-architect-architect",
  description:
    "Rig Architect's architect: looks after the shape of the rigs running here and proposes changes the person accepts",
  summary: "Rig Architect's architect: looks after the shape of the rigs running here.",
  skill: "rig-architect",
  source: AGENT_SOURCE,
  pod: { id: "architect", label: "Architect" },
  member: { id: "lead", label: "Architect" },
  wake: { id: "daily-look", seconds: DAILY_SECONDS, message: lookMessage },
  example: "/api/rig-architect/running",
});

/** The architect as the shared runtime runs it (../lib/app-agent.mjs): its app, rig, seat and how it's prepared. */
export const architectAgent = architect;

/** The architect's agent spec: its role and skill (copied beside it), Core's shared resources by path. */
export const agentYaml = architect.agentYaml;
/** The architect's rig: one seat, working in its own folder, with its daily wake declared on the rig (so it follows up and down). */
export const rigYaml = architect.rigYaml;
/** What the architect is told when it starts: where this Studio answers (its routes are relative to it). */
export const contextMd = architect.contextMd;
/** Writes the architect's agent folder (role, skill, startup notes, agent.yaml) and its rig spec under `dir`. -> the spec's path. */
export const prepare = architect.prepare;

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
