// What Context Architect shows, read from this machine's OpenRig through its own `rig` command: each agent of a team and what it
// was told, piece by piece, with where each piece came from (`rig context seat`); the team's check for gaps (`rig context check`);
// one repair (`rig context repair show`); and a repair put in front of a person in Needs you (`rig context repair propose`), whose
// Accept there applies it. This module never applies a repair itself. Pure shaping lives here so tests can drive it with recorded
// answers; context-architect-server.mjs only routes requests to it.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// Every answer comes from OpenRig's own reads, unchanged in meaning, so this page and `rig context check` always say the same thing.
// Anything that couldn't be read comes back as a reason, never as an empty list that looks like an answer.
import { rigJson, rigText } from "../lib/local-daemon.mjs";
import { RIG_NAME, team as teamSeats } from "../lib/run-signals.mjs";

export { teams } from "../lib/run-signals.mjs";

/** A seat's session name as OpenRig writes it (`builder@acme`), so a request can never put anything else on the command line. */
export const SESSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}@[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A repair's id, as `rig context check` prints it. */
export const REPAIR_ID = /^[0-9a-f]{16}$/;
/** A person's id in OpenRig's people list (`rig gateway human list`). */
export const PERSON_ID = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;

/** How many agents' context reads run at once, and the most agents one team read covers. */
const AT_ONCE = 4;
export const TEAM_MAX = 40;
const SEAT_READ_MS = 15_000;
const CHECK_READ_MS = 60_000;

/** The reason a page shows when this OpenRig predates what Context Architect reads (Core 0.8.5 added `rig context seat` and `check`). */
export const OLDER_CORE = "older-core";
export const OLDER_CORE_WORDS =
  "This OpenRig is older than the one Context Architect needs. Update it to 0.8.5 or later to see what each agent was told.";

const older = (r) =>
  r?.unknownCommand === true || r?.answer?.error?.code === "commander.unknownCommand";
const failed = (r) =>
  older(r)
    ? { ok: false, reason: OLDER_CORE, detail: OLDER_CORE_WORDS }
    : { ok: false, reason: r.reason, detail: r.detail, ...(r.said ? { said: r.said } : {}) };
const str = (v, max = 300) => (typeof v === "string" ? v.slice(0, max) : null);
const int = (v) => (Number.isInteger(v) ? v : null);

/** One piece as the page lists it: what it is and where it came from, without its text (the seat read carries the text). */
export function pieceOf(p) {
  const s = p?.source && typeof p.source === "object" ? p.source : {};
  return {
    order: int(p?.order),
    channel: str(p?.channel, 40),
    kind: str(p?.kind, 40),
    title: str(p?.title) ?? "",
    source: { layer: str(s.layer, 40), path: str(s.path, 1000), describe: str(s.describe) ?? "" },
    file: str(p?.file, 1000),
    ...(p?.lines && int(p.lines.start) !== null && int(p.lines.end) !== null
      ? { lines: { start: p.lines.start, end: p.lines.end } }
      : {}),
    bytes: Number.isFinite(p?.bytes) ? p.bytes : 0,
    notes: Array.isArray(p?.notes) ? p.notes.filter((n) => typeof n === "string").slice(0, 10) : [],
    ...(p?.truncated === true ? { truncated: true } : {}),
  };
}

/** The count of an agent's pieces by where they came from (OpenRig's own layers), for the team strip. */
export function layersOf(pieces) {
  const out = {};
  for (const p of pieces) {
    const layer = p.source.layer ?? "unknown";
    out[layer] = (out[layer] ?? 0) + 1;
  }
  return out;
}

/** One agent's context, in the order it meets it, each piece with where it came from. full: each piece keeps its text. */
export async function seat(session, { full = true, run = rigJson } = {}) {
  if (!SESSION.test(String(session ?? "")))
    return { ok: false, reason: "bad-request", detail: "name an agent" };
  const r = await run(["context", "seat", session, "--json"], { timeout: SEAT_READ_MS });
  if (!r.ok) return failed(r);
  const v = r.value;
  if (!v || typeof v !== "object" || !Array.isArray(v.pieces))
    return {
      ok: false,
      reason: "rig-error",
      detail: "rig context seat answered without its pieces",
    };
  const pieces = v.pieces.map((p) => ({
    ...pieceOf(p),
    ...(full ? { text: typeof p?.text === "string" ? p.text : null } : {}),
  }));
  return {
    ok: true,
    seat: {
      session: str(v.seat?.session, 200) ?? session,
      logicalId: str(v.seat?.logicalId, 200),
      rigName: str(v.seat?.rigName, 64),
      runtime: str(v.seat?.runtime, 40),
    },
    launchedAt: str(v.launchedAt, 40),
    guidanceFile: str(v.guidanceFile, 1000),
    pieces,
    notes: Array.isArray(v.notes) ? v.notes.filter((n) => typeof n === "string").slice(0, 20) : [],
    ...(v.missingGuidance && typeof v.missingGuidance.file === "string"
      ? { missingGuidance: { file: v.missingGuidance.file.slice(0, 1000) } }
      : {}),
    totals: { pieces: pieces.length, bytes: Number(v.totals?.bytes) || 0 },
    observedAt: new Date().toISOString(),
  };
}

/** Run `todo` over `items`, at most `n` at a time, keeping their order. */
async function inTurns(items, n, todo) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await todo(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

/** A team's agents, each with its pieces (no text) and their count by layer: the team strip. An agent whose read failed says why. */
export async function team(rig, { run = rigJson } = {}) {
  if (!RIG_NAME.test(String(rig ?? "")))
    return { ok: false, reason: "bad-request", detail: "name a team" };
  const t = await teamSeats(rig, { run });
  if (!t.ok) return t;
  const seats = t.seats.filter((s) => SESSION.test(String(s.session ?? "")));
  const shown = seats.slice(0, TEAM_MAX);
  const reads = await inTurns(shown, AT_ONCE, (s) => seat(s.session, { full: false, run }));
  // An OpenRig too old for the read says so once for the team, never once per agent.
  if (reads.length && reads.every((r) => !r.ok && r.reason === OLDER_CORE))
    return { ok: false, reason: OLDER_CORE, detail: OLDER_CORE_WORDS };
  return {
    ok: true,
    rig,
    agents: shown.map((s, i) => {
      const r = reads[i];
      const base = {
        session: s.session,
        logicalId: s.logicalId,
        displayName: s.displayName,
        runtime: s.runtime,
        state: s.state,
      };
      return r.ok
        ? {
            ...base,
            pieces: r.pieces,
            layers: layersOf(r.pieces),
            totals: r.totals,
            notes: r.notes,
            ...(r.missingGuidance ? { missingGuidance: r.missingGuidance } : {}),
          }
        : { ...base, unreadable: { reason: r.reason, detail: r.detail } };
    }),
    ...(seats.length > shown.length ? { bounded: { shown: shown.length, of: seats.length } } : {}),
    observedAt: new Date().toISOString(),
  };
}

/** One finding as OpenRig wrote it: its words, where it is, and its repair when there is one (the diff, never applied here). */
export function findingOf(f) {
  const rep = f?.repair && typeof f.repair === "object" ? f.repair : null;
  return {
    id: str(f?.id, 64),
    severity: f?.severity === "gap" ? "gap" : "note",
    kind: str(f?.kind, 40),
    message: str(f?.message, 1000) ?? "",
    ...(typeof f?.decide === "string" ? { decide: f.decide.slice(0, 600) } : {}),
    piece:
      f?.piece && typeof f.piece === "object"
        ? {
            order: int(f.piece.order),
            title: str(f.piece.title) ?? "",
            source: str(f.piece.source) ?? "",
          }
        : null,
    ref: str(f?.ref, 1000) ?? "",
    ...(f?.at && typeof f.at.file === "string"
      ? { at: { file: f.at.file.slice(0, 1000), line: int(f.at.line) } }
      : {}),
    ...(rep && REPAIR_ID.test(String(rep.id ?? ""))
      ? {
          repair: {
            id: rep.id,
            file: str(rep.file, 1000),
            line: int(rep.line),
            diff: str(rep.diff, 4000) ?? "",
            summary: str(rep.summary, 600) ?? "",
            ...(rep.effectAt === "next-start" || rep.effectAt === "rig-up"
              ? { effectAt: rep.effectAt }
              : {}),
          },
        }
      : {}),
    ...(Array.isArray(f?.candidates)
      ? { candidates: f.candidates.filter((c) => typeof c === "string").slice(0, 5) }
      : {}),
  };
}

/** The team's check: every agent's gaps and notes in OpenRig's own words, and its routing evals, exactly as `rig context check
 *  --rig <rig> --all --json` gives them. The command exits 1 when it finds a gap; that answer is still the answer. */
export async function check(rig, { run = rigJson } = {}) {
  if (!RIG_NAME.test(String(rig ?? "")))
    return { ok: false, reason: "bad-request", detail: "name a team" };
  const r = await run(["context", "check", "--rig", rig, "--all", "--json"], {
    timeout: CHECK_READ_MS,
  });
  const v = r.ok ? r.value : r.answer && Array.isArray(r.answer.seats) ? r.answer : null;
  if (!v) return failed(r);
  const seats = (Array.isArray(v.seats) ? v.seats : []).map((s) => ({
    seat: { session: str(s?.seat?.session, 200), logicalId: str(s?.seat?.logicalId, 200) },
    checkedAt: str(s?.checkedAt, 40),
    findings: (Array.isArray(s?.findings) ? s.findings : []).map(findingOf),
    routing: {
      file: str(s?.routing?.file, 1000),
      cases: (Array.isArray(s?.routing?.cases) ? s.routing.cases : []).slice(0, 50).map((c) => ({
        task: str(c?.task, 600) ?? "",
        expect: str(c?.expect, 200) ?? "",
        picked: str(c?.picked, 200),
        pass: c?.pass === true,
        why: str(c?.why, 600) ?? "",
      })),
    },
    counts: {
      gaps: Number(s?.counts?.gaps) || 0,
      notes: Number(s?.counts?.notes) || 0,
      repairs: Number(s?.counts?.repairs) || 0,
    },
  }));
  return {
    ok: true,
    rig: str(v.rig?.name, 64) ?? rig,
    seats,
    counts: {
      gaps: Number(v.counts?.gaps) || 0,
      notes: Number(v.counts?.notes) || 0,
      repairs: Number(v.counts?.repairs) || 0,
    },
    ms: Number.isFinite(v.ms) ? v.ms : null,
    observedAt: new Date().toISOString(),
  };
}

/** One repair, as `rig context repair show <id> --json` gives it: the file, the line and its one-line diff. */
export async function repair(id, { run = rigJson } = {}) {
  if (!REPAIR_ID.test(String(id ?? "")))
    return { ok: false, reason: "bad-request", detail: "name a repair the check offered" };
  const r = await run(["context", "repair", "show", id, "--json"], { timeout: SEAT_READ_MS });
  if (!r.ok) return failed(r);
  const v = r.value && typeof r.value === "object" ? r.value : {};
  return {
    ok: true,
    repair: {
      ...findingOf({ repair: { ...v, id } }).repair,
      ...(typeof v.status === "string" ? { status: v.status.slice(0, 40) } : {}),
    },
  };
}

/** The people a repair can wait for in Needs you: OpenRig's own list, by id and name only. */
export async function people({ run = rigJson } = {}) {
  const r = await run(["gateway", "human", "list", "--json"], { timeout: SEAT_READ_MS });
  if (!r.ok) return failed(r);
  const list = Array.isArray(r.value?.humans) ? r.value.humans : [];
  return {
    ok: true,
    people: list
      .filter((h) => PERSON_ID.test(String(h?.entityId ?? "")))
      .slice(0, 50)
      .map((h) => ({ id: h.entityId, name: str(h.displayName, 120) || h.entityId })),
  };
}

/** A repair put in front of a person in Needs you: OpenRig files the card, and that person's Accept there applies it. -> the card's
 *  queue id, and whether one was already waiting (OpenRig keeps one open card per repair). */
export async function propose(id, person, { run = rigText } = {}) {
  if (!REPAIR_ID.test(String(id ?? "")))
    return { ok: false, reason: "bad-request", detail: "name a repair the check offered" };
  if (!PERSON_ID.test(String(person ?? "")))
    return { ok: false, reason: "bad-request", detail: "choose who decides" };
  const r = await run(["context", "repair", "propose", id, "--to", person], {
    timeout: SEAT_READ_MS,
  });
  if (!r.ok) return failed(r);
  const qitemId = /\((qitem-[A-Za-z0-9-]{1,80})\)/.exec(r.text)?.[1] ?? null;
  return {
    ok: true,
    qitemId,
    existing: /\bwas already waiting\b/.test(r.text),
    said: r.text.split("\n")[0].slice(0, 300),
  };
}
