// Rig Architect's provider, its logic (rig-architect-server.mjs runs it): the public rig and agent specs as parts, the team on
// the canvas, and starting that team on this machine.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// It reaches OpenRig only through the person's own `rig` command (../lib/local-daemon.mjs), so it sees the library and rigs they see
// in their terminal. Routes (all JSON, answered only to this Studio: ../lib/admit.mjs):
//   GET  /api/rig-architect/library        the public rigs (each drawable as a team) and the parts (agent specs, their one-line jobs)
//   GET  /api/rig-architect/team           the team the canvas shows now (an agent beside the app reads it before changing it)
//   POST /api/rig-architect/team {team}    the page saves the canvas's team here as it changes
//   POST /api/rig-architect/check {team}   what's wrong with it, by our rules and by Core's own plan (`rig up --plan`); nothing starts
//   POST /api/rig-architect/start {team, folder?}
//                                          folder: the project every seat works in (none: the team's own new folder). Saves it as a rig spec and starts it (`rig up --yes`) as its own process; answers at once.
//                                          {team, again: true}: a stopped team started from here comes back (`rig up --existing`)
//   GET  /api/rig-architect/start?name=    each seat's state while it starts (waiting, starting, ready, failed) and how the start ended
//   GET  /api/rig-architect/running[?team=]  the teams running here, or one as the canvas draws it (its pods, seats and their states)
//   GET  /api/rig-architect/signals?team=&days=  how a running team's work moves (waits, blocks, holds, handoffs per seat), with each request
//   GET  /api/rig-architect/effort?team=&since=&until=&buckets=  "How it's running": the team's model spend over time, as Observatory reads it
//                                          (the shared reader's overhead, its buckets for a chart); the page marks its accepted changes on it
//   GET  /api/rig-architect/proposal?team=  the team's open proposal (null when none) and its versions
//   POST /api/rig-architect/proposal {team, proposal: {team, reason: {line, evidence}, id?}}  a proposal (the newest replaces the open one)
//   POST /api/rig-architect/decline {team, id}   "Not now": the proposal closes, nothing changes
//   POST /api/rig-architect/accept {team, id, hash, accepted}  the person's go on what was shown (hash): their click (accepted: {via:
//                                          "click"}) or their own words in the chat beside the app ({via: "chat", by, words}); made with
//                                          Core's own verbs, recorded as a version. Refused when the rig changed since the proposal.
//   POST /api/rig-architect/undo {team}          the last version put back the same way
//   GET  /api/rig-architect/architect           the app's own agent: absent / stopped / running, its seat, its last report
//   POST /api/rig-architect/architect/start     the person's click: write its rig (keeper.mjs) and start it with this machine's rig up
//   POST /api/rig-architect/architect/look      ask it to look at the running rigs now
//   POST /api/rig-architect/architect/report {looked, proposed, line}  the architect's report of a look
// A start runs as its own process because Core answers `rig up` only once every seat is up, and starting a machine's first rig can
// restart the Studio and this provider with it: the start goes on, and the page asks again.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { checked } from "../lib/admit.mjs";
import { refuse } from "../lib/owner-check.mjs";
import { rigJson } from "../lib/local-daemon.mjs";
import {
  overhead,
  queueSignals,
  teams as runningTeams,
  team as liveTeam,
  seatAddress,
  isOpenRigNotice,
} from "../lib/run-signals.mjs";
import {
  summarize,
  cleanWatch,
  compare,
  effectLine,
  dueRead,
  watchingUntil,
  AFTER_DAYS,
  lessons as lessonsIn,
} from "./outcomes.mjs";
import { createHash, randomBytes } from "node:crypto";
import {
  ARCHITECT_RIG,
  ARCHITECT_SEAT,
  lookMessage,
  cleanReport,
  prepare as prepareArchitect,
  reports as architectReports,
  sharedDirOf,
  studioOf,
} from "./keeper.mjs";
import {
  PROPOSAL_ID,
  applySteps,
  rigKey,
  canvasOfRunning,
  markBackups,
  inverseSteps,
  planSteps,
  teamFiles,
} from "./running.mjs";

import {
  NAME,
  designKey,
  teamProblems,
  teamToSpec,
  partsFrom,
  rigAsTeam,
  seatState,
  seatWhy,
} from "./team.mjs";

export { canvasOfRunning } from "./running.mjs";

const MAX_BODY = 64 * 1024;
const RUNNING_FRESH_MS = 30_000;
/** A step's own name across runs (an Undo's steps are rebuilt each time): its verb and the seat or seats it touches. */
const stepId = (step) => `${step.verb}:${step.key ?? (step.keys ?? []).join(",")}`;
/** What a proposal shows a person: its next rig and its reason. Accept carries this hash, so it makes exactly what was shown. */
const proposalHash = (team, reason) =>
  createHash("sha256").update(JSON.stringify({ team, reason })).digest("hex").slice(0, 16);
const LIBRARY_MS = 60_000;
/** Where started teams' specs and start logs live: <home>/.openrig/rig-architect/<name>/. */
export const teamsRoot = (env = process.env) =>
  path.join(env.OPENRIG_HOME || path.join(env.HOME || os.homedir(), ".openrig"), "rig-architect");

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};
const readJson = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        req.destroy();
        resolve({ tooBig: true });
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve({ value: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") });
      } catch {
        resolve({ bad: true });
      }
    });
    req.on("error", () => resolve({ bad: true }));
  });

/** A message compared as a person reads it: case, spacing and end punctuation ignored ("Go ahead!" is "go ahead"). */
const plainWords = (v) =>
  String(v ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s.!?,;:…]+$/u, "");

/** The provider's state and its calls out, made injectable for the tests. */
export function createRigArchitect({
  rig = rigJson,
  env = process.env,
  now = () => Date.now(),
  start = startDetached,
  // The backups' watch runs on a timer that never keeps the provider alive on its own; the tests run it by hand.
  every = (fn, ms) => setInterval(fn, ms).unref?.(),
} = {}) {
  // The canvas's team is kept on disk, so a reload, another app and back, or a Studio restart finds it again.
  const canvasFile = path.join(teamsRoot(env), "canvas.json");
  let library = null,
    libraryAt = 0,
    team = null,
    runningRead = null;
  /** The teams running here, each drawn: its seats from the same read, its label from its spec. */
  async function readRunning() {
    const r = await runningTeams({ run: rig });
    if (!r.ok) return r;
    return {
      ...r,
      // The architect's own rig is the app's, not one of the person's rigs.
      teams: r.teams
        .filter((t) => t.name !== ARCHITECT_RIG)
        .map(({ members, ...t }) => ({
          ...t,
          // An open proposal waits on this rig: the first screen says so on its card.
          proposal: !!teamFiles(teamsRoot(env), t.name).open(),
          team: {
            ...canvasOfRunning(t.name, members),
            ...(t.displayName ? { label: t.displayName } : {}),
          },
        })),
    };
  }
  try {
    team = JSON.parse(fs.readFileSync(canvasFile, "utf8")).team ?? null;
  } catch {
    team = null;
  }

  async function readLibrary() {
    if (library && now() - libraryAt < LIBRARY_MS) return library;
    const [agents, rigs] = await Promise.all([
      rig(["specs", "ls", "--kind", "agent", "--json"]),
      rig(["specs", "ls", "--kind", "rig", "--json"]),
    ]);
    if (!agents.ok)
      return {
        ok: false,
        why:
          agents.reason === "no-rig-cli"
            ? "OpenRig's rig command isn't installed where this Studio runs."
            : "OpenRig's spec library couldn't be read just now.",
      };
    if (!rigs.ok) return { ok: false, why: "OpenRig's spec library couldn't be read just now." };
    const previews = [];
    for (const r of Array.isArray(rigs.value) ? rigs.value : []) {
      const p = await rig(["specs", "preview", "--kind", "rig", "--json", "--", r.name]);
      if (p.ok && Array.isArray(p.value?.pods))
        previews.push({
          ...p.value,
          file: r.resolvedSourcePath || r.sourcePath,
          source: r.sourceType,
        });
    }
    const parts = partsFrom(Array.isArray(agents.value) ? agents.value : [], previews);
    library = {
      ok: true,
      parts,
      rigs: previews.map((p) => ({
        name: p.name,
        summary: p.summary,
        source: p.source,
        team: rigAsTeam(p, parts),
      })),
    };
    libraryAt = now();
    return library;
  }
  const agentDirs = (lib) => new Map(lib.parts.map((p) => [p.agent, p.dir]));
  // This Core takes a rig spec's top-level label when its library reports one for any rig (the starter has one).
  const takesRigLabel = (lib) =>
    lib.rigs.some((r) => typeof r.team?.label === "string" && r.team.label);

  /** The rigs on this machine, by name: "running" or "stopped" (null when `rig ps` didn't answer). */
  async function rigsOnMachine() {
    const ps = await rig(["ps", "--json"]);
    if (!ps.ok || !Array.isArray(ps.value)) return null;
    return new Map(
      ps.value.map((r) => [
        r.name ?? r.rigName,
        String(r.status ?? r.lifecycleState ?? "").toLowerCase() === "stopped"
          ? "stopped"
          : "running",
      ]),
    );
  }
  const startedHere = (name) => fs.existsSync(path.join(teamsRoot(env), name, "team.json"));

  async function check(t) {
    const lib = await readLibrary();
    if (!lib.ok) return { ok: false, why: lib.why };
    const problems = teamProblems(t, new Set(lib.parts.map((p) => p.agent)));
    if (problems.length) return { ok: true, ready: false, problems };
    // A rig of that name, running or stopped, would make `rig up` refuse: said here, so Start isn't offered for it, with a free
    // name to take in one click (a second copy of a public rig needs one).
    const onMachine = await rigsOnMachine();
    if (onMachine?.has(t.name)) {
      // The base is cut so "-<n>" still fits the 40-character name rule (and never ends in a dash): never the taken name itself.
      let n = 2;
      const free = (k) => `${t.name.slice(0, 40 - `-${k}`.length).replace(/-+$/, "")}-${k}`;
      while (onMachine.has(free(n)) || startedHere(free(n))) n++;
      return {
        ok: true,
        ready: false,
        problems: [
          `A rig called ${t.name} is already on this machine. Give this team another name.`,
        ],
        rename: free(n),
      };
    }
    // Core's own plan, on a scratch copy of the file: the canvas never offers to start a team Core would refuse.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rig-architect-check-"));
    try {
      const file = path.join(dir, "rig.yaml");
      fs.writeFileSync(
        file,
        teamToSpec(t, agentDirs(lib), undefined, { rigLabel: takesRigLabel(lib) }),
        { mode: 0o600 },
      );
      const plan = await rig(["up", file, "--plan", "--json"], { timeout: 30_000 });
      if (!plan.ok)
        return { ok: true, ready: false, problems: ["OpenRig couldn't check this rig just now."] };
      const errors = [
        ...(plan.value?.errors ?? []),
        ...(plan.value?.error ? [plan.value.error] : []),
      ].map(String);
      return { ok: true, ready: errors.length === 0, problems: errors };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // One start per team name at a time: a second click or call while the first is still on its way answers "already starting",
  // so two `rig up` runs never race on the same spec and log.
  const starting = new Set();
  async function startTeam(t, { again = false, folder = "" } = {}) {
    // The name goes into a folder path and `rig up`'s arguments: the name rule holds on every path, again included.
    if (!NAME.test(String(t?.name ?? "")))
      return {
        status: 400,
        body: {
          ok: false,
          why: "The rig's name must be lowercase letters, digits and dashes, starting with a letter (40 at most).",
        },
      };
    if (starting.has(t.name))
      return { status: 409, body: { ok: false, why: `${t.name} is already starting.` } };
    starting.add(t.name);
    try {
      return await startOnce(t, { again, folder });
    } finally {
      starting.delete(t.name);
    }
  }
  async function startOnce(t, { again, folder }) {
    // A start of this name still running from an earlier answer (its `rig up` hasn't written how it ended): not a second one. A log
    // left unended for longer than any start takes (a machine that went down mid-start) doesn't hold the name for ever.
    const priorLog = path.join(teamsRoot(env), t.name, "start.log");
    try {
      if (endedOf(priorLog) === null && now() - fs.statSync(priorLog).mtimeMs < START_HELD_MS)
        return { status: 409, body: { ok: false, why: `${t.name} is already starting.` } };
    } catch {
      // No log: never started from here.
    }
    // Again: the person's own team, started from here and stopped since (`rig down`), comes back as the same rig with its seats.
    if (again) {
      const onMachine = await rigsOnMachine();
      if (!startedHere(t.name) || onMachine?.get(t.name) !== "stopped")
        return {
          status: 409,
          body: { ok: false, why: `${t.name} isn't a stopped rig started from here.` },
        };
      const dir = path.join(teamsRoot(env), t.name);
      const saved = JSON.parse(fs.readFileSync(path.join(dir, "team.json"), "utf8"));
      // Again starts the seats saved at the first start: a design changed since (same name, other seats) isn't what would start.
      if (designKey(t) !== designKey(saved.team))
        return {
          status: 409,
          body: {
            ok: false,
            why: `This design changed since ${t.name} was started. To start the new design, give it a new name.`,
          },
        };
      fs.writeFileSync(
        path.join(dir, "team.json"),
        JSON.stringify({ ...saved, startedAt: new Date(now()).toISOString() }),
        { mode: 0o600 },
      );
      start({
        args: ["up", t.name, "--existing", ...UP_FLAGS],
        log: path.join(dir, "start.log"),
        cwd: dir,
        env,
      });
      return {
        status: 202,
        body: {
          ok: true,
          name: t.name,
          seats: seatsOf(saved.team).map((s) => ({ seat: s, state: "waiting" })),
        },
      };
    }
    const place = workFolder(folder, env);
    if (!place.ok) return { status: 400, body: { ok: false, field: "folder", why: place.why } };
    const checkedTeam = await check(t);
    if (!checkedTeam.ok) return { status: 503, body: { ok: false, why: checkedTeam.why } };
    if (!checkedTeam.ready)
      return {
        status: 409,
        body: { ok: false, why: "This rig can't start yet.", problems: checkedTeam.problems },
      };
    const lib = await readLibrary();
    const dir = path.join(teamsRoot(env), t.name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, "rig.yaml"),
      log = path.join(dir, "start.log");
    // No project folder: a new, empty one of its own, beside (not among) the spec, saved team and start log this app reads.
    const work = place.dir || emptyFolder(dir);
    fs.writeFileSync(file, teamToSpec(t, agentDirs(lib), work, { rigLabel: takesRigLabel(lib) }), {
      mode: 0o600,
    });
    fs.writeFileSync(
      path.join(dir, "team.json"),
      JSON.stringify({ team: t, folder: work, startedAt: new Date(now()).toISOString() }),
      { mode: 0o600 },
    );
    start({ args: ["up", file, ...UP_FLAGS], log, cwd: dir, env });
    return {
      status: 202,
      body: {
        ok: true,
        name: t.name,
        seats: seatsOf(t).map((s) => ({ seat: s, state: "waiting" })),
      },
    };
  }

  async function progress(name) {
    const dir = path.join(teamsRoot(env), name);
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(path.join(dir, "team.json"), "utf8"));
    } catch {
      return {
        status: 404,
        body: { ok: false, why: "No rig by that name was started from here." },
      };
    }
    const [ps, onMachine] = await Promise.all([
      rig(["ps", "--nodes", "--rig", name, "--json"]),
      rigsOnMachine(),
    ]);
    const rows = ps.ok && Array.isArray(ps.value) ? ps.value : [];
    const byId = new Map(rows.map((r) => [r.logicalId, r]));
    const runtimeOf = new Map(
      (saved.team?.pods ?? []).flatMap((p) =>
        (p.members ?? []).map((m) => [`${p.id}.${m.id}`, m.runtime]),
      ),
    );
    // A rig stopped on purpose (rig down) has stopped seats, not ones that didn't start.
    const stopped = onMachine?.get(name) === "stopped";
    const seats = seatsOf(saved.team).map((s) => {
      const row = byId.get(s),
        state = stopped ? "stopped" : seatState(row);
      return {
        seat: s,
        state,
        session: row?.canonicalSessionName ?? null,
        ...(state === "attention" || state === "failed"
          ? { why: seatWhy(row, runtimeOf.get(s)) }
          : {}),
      };
    });
    return {
      status: 200,
      body: {
        ok: true,
        name,
        seats,
        ended: endedOf(path.join(dir, "start.log")),
        startedAt: saved.startedAt,
        endedAt: endedAt(path.join(dir, "start.log")),
        folder: homeShort(saved.folder, env),
        // The design that was started, so the page follows this start only while it shows the same design.
        team: saved.team,
        // running, stopped (rig down since: it can start again) or gone (removed: start it as new); unknown when `rig ps` didn't answer.
        rig: onMachine ? (onMachine.get(name) ?? "gone") : "unknown",
      },
    };
  }

  // One change at a time per team: a second click while one runs is told so, never run twice.
  const changing = new Set();
  /** Accept (id) or Undo (null): the steps from the live team, run with Core's own verbs, recorded as a version. */
  /** Accept (id, with the hash of what was shown) or Undo (null): the steps from the live rig, run with Core's own verbs, recorded
   *  as a version before they run and after each step, so a restart midway still knows what was done. */
  async function change(name, id, accepted = null, hash = "") {
    if (changing.has(name))
      return { ok: false, status: 409, why: "A change to this rig is still being made." };
    changing.add(name);
    try {
      const f = teamFiles(teamsRoot(env), name);
      const live = await liveTeam(name, { run: rig });
      if (!live.ok)
        return { ok: false, status: 503, why: "OpenRig couldn't read the rig just now." };
      const rigId = live.seats.find((x) => x.rigId)?.rigId ?? null;
      let steps,
        last = null;
      if (id !== null) {
        const proposal = f.get(id);
        if (!proposal || proposal.state !== "open")
          return { ok: false, status: 409, why: "That proposal isn't open." };
        // Accept makes exactly what was shown: the proposal as it was drawn (its hash), against the rig as it was then.
        if (!hash || hash !== proposal.hash)
          return {
            ok: false,
            status: 409,
            why: "That proposal changed since it was shown. Look at it again.",
          };
        if (proposal.base !== rigKey(live.seats))
          return {
            ok: false,
            status: 409,
            why: "This rig has changed since the proposal was made, so it would undo that change too. Ask for a fresh proposal.",
          };
        const lib = await readLibrary();
        const dirs = lib.ok ? agentDirs(lib) : new Map();
        const p = planSteps({
          rig: name,
          rigId,
          now: canvasOfRunning(name, live.seats),
          next: proposal.team,
          seats: live.seats,
          agents: dirs,
          specs: dirs,
        });
        if (!p.ok) return { ok: false, status: 409, why: p.why };
        steps = p.steps;
      } else {
        // The last change made from a proposal that made something and isn't wholly undone (an undo is never itself undone: that
        // would redo it). A partial Undo before left some of its steps done: only the rest run now.
        last = f
          .versions()
          .findLast((v) => v.proposal && !v.undone && (v.steps ?? []).some((x) => x.ok));
        if (!last) return { ok: false, status: 409, why: "There's no change to undo." };
        const inv = inverseSteps(
          last.steps.filter((x) => x.ok).map((x) => x.step),
          { rigId },
        );
        if (!inv.ok) return { ok: false, status: 409, why: inv.why };
        const done = new Set(last.undoneSteps ?? []);
        steps = inv.steps.filter((x) => !done.has(stepId(x)));
        if (!steps.length) return { ok: false, status: 409, why: "There's no change to undo." };
      }
      if (!rigId && steps.some((x) => x.verb === "remove" || x.verb === "shrink"))
        return { ok: false, status: 503, why: "OpenRig didn't say which rig this is." };
      // The numbers before an accepted change are read now, on the rig as it is before the change: read after, a removed seat's rows
      // would be gone from them and a merged seat's would count on the seat that took them. A failed read leaves the change unmeasured.
      const before =
        id !== null
          ? await queueSignals(name, { days: 7 }, { run: rig, now }).catch(() => null)
          : null;
      const n = f.record({
        at: new Date(now()).toISOString(),
        ...(id !== null ? { proposal: id, accepted } : { undoes: last.n }),
        steps: [],
        planned: steps.length,
        running: true,
      });
      const r = await applySteps(steps, {
        rig: name,
        run: rig,
        dir: f.dir,
        onStep: (ran) => f.markVersion(n, { steps: ran }),
      });
      f.markVersion(n, { steps: r.ran, ok: r.ok, running: false });
      if (id !== null) f.mark(id, r.ok ? "accepted" : "failed", { version: n, accepted });
      else {
        const doneNow = [
          ...(last.undoneSteps ?? []),
          ...r.ran.filter((x) => x.ok).map((x) => stepId(x.step)),
        ];
        f.markVersion(last.n, { undoneSteps: doneNow, ...(r.ok ? { undone: n } : {}) });
      }
      // The numbers before it, per day over the last 7 days (read above, before the change), to compare with the days after (outcomes).
      if (id !== null && r.ok && before?.ok)
        f.markVersion(n, {
          before: { at: new Date(now()).toISOString(), ...summarize(before, 7) },
        });
      return {
        ok: r.ok,
        status: r.ok ? 200 : 502,
        version: n,
        ran: r.ran.map(({ step, ok, why }) => ({
          verb: step.verb,
          key: step.key ?? step.keys?.join(", "),
          ok,
          ...(why ? { why } : {}),
        })),
      };
    } finally {
      changing.delete(name);
    }
  }

  // ---- what a change did (outcomes.mjs): the numbers before it, the reads 3 and 7 days after, and the lessons kept
  /** Each accepted change on this rig with what it did: its reads come due 3 and 7 days after it and are kept on its version. */
  async function outcomes(name) {
    const f = teamFiles(teamsRoot(env), name);
    const out = [];
    for (const v of f.versions()) {
      if (!v.proposal || v.undoes || !v.ok) continue;
      const proposal = f.get(v.proposal) ?? {};
      // Each checkpoint read on its day (within a day after it); one whose day has passed is kept as missed, never filled from today's
      // window, which would put a later stretch in its place. An undone change gets no new reads (dueRead).
      let due = dueRead(v, now());
      while (due && v.before) {
        let after;
        if (due.missed)
          after = {
            missed: true,
            due: new Date((Date.parse(v.at) || 0) + due.days * 86_400_000).toISOString(),
          };
        else {
          const s = await queueSignals(name, { days: due.days }, { run: rig, now });
          if (!s.ok) break;
          after = { at: new Date(now()).toISOString(), ...summarize(s, due.days) };
        }
        f.markVersion(v.n, { [`after${due.days}`]: after });
        v[`after${due.days}`] = after;
        due = dueRead(v, now());
      }
      const watch = proposal.reason?.watch ?? null;
      const read = (x) => (x && !x.missed ? x : null);
      const latest = read(v.after7) ?? read(v.after3);
      const c = compare(watch, v.before, latest);
      out.push({
        version: v.n,
        at: v.at,
        proposal: v.proposal,
        line: proposal.reason?.line ?? "",
        watch,
        undone: !!v.undone,
        measured: {
          before: !!v.before,
          after3: !!read(v.after3),
          after7: !!read(v.after7),
          // A checkpoint whose day passed with no read: said as missed, not as measured.
          ...(v.after3?.missed || v.after7?.missed
            ? { missed: AFTER_DAYS.filter((d) => v[`after${d}`]?.missed) }
            : {}),
        },
        ...(c ? { change: c, effect: effectLine(c, (seat) => seatWords(name, seat)) } : {}),
        watchingUntil: watchingUntil(v),
        watching: !v.undone && now() < Date.parse(watchingUntil(v)),
      });
    }
    return { ok: true, team: name, outcomes: out };
  }
  // A seat as the card says it: its member name from its address ("tester" from dev-tester@crew).
  const seatWords = (name, seat) =>
    String(seat ?? "")
      .replace(new RegExp(`@${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), "")
      .replace(/^[^-]+-/, "");
  /** The rigs with a change accepted in the last 7 days (the architect watches them first), each with its latest line. */
  function watchingNow() {
    let names;
    try {
      names = fs
        .readdirSync(teamsRoot(env), { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => d.name);
    } catch {
      return [];
    }
    const out = [];
    // Every rig: each costs only a read of its own files until it has a watch or backups, and a cut-off would miss later rigs for good.
    for (const name of names) {
      const f = teamFiles(teamsRoot(env), name);
      const v = f.versions().findLast((x) => x.proposal && x.ok && !x.undoes && !x.undone);
      if (!v || now() >= Date.parse(watchingUntil(v))) continue;
      const watch = f.get(v.proposal)?.reason?.watch ?? null;
      const c = compare(watch, v.before, v.after7 ?? v.after3 ?? null);
      out.push({
        team: name,
        since: v.at,
        ...(c ? { effect: effectLine(c, (s) => seatWords(name, s)) } : {}),
      });
    }
    return out;
  }

  // ---- owners and backups: a backup stays down until its owner is gone, then takes its owner's waiting work (Core's move-work)
  /** The rig's backups as its accepted changes made them (a `standby` step that ran, in a version not undone): [{ backup, owner }]. */
  function backupsOf(name) {
    const out = [];
    for (const v of teamFiles(teamsRoot(env), name).versions()) {
      if (!v.proposal || v.undone) continue;
      for (const r of v.steps ?? [])
        if (r.ok && r.step?.verb === "standby")
          out.push(...(r.step.backups ?? []).map((b) => ({ ...b, rigId: r.step.rigId })));
    }
    return out;
  }
  const movesFile = (name) => path.join(teamsRoot(env), name, "moves.jsonl");
  // The handovers the card shows: the records, never the lines that mark a notice as told.
  const readMoves = (name) => readMoveLines(name).filter((m) => !m.told);
  const readMoveLines = (name) => {
    let text;
    try {
      text = fs.readFileSync(movesFile(name), "utf8");
    } catch {
      return [];
    }
    // One line that doesn't read (a write cut short) is skipped, never every move with it.
    return text
      .split("\n")
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l)];
        } catch {
          return [];
        }
      });
  };
  const goneSince = new Map(), // owner address -> when it was first seen gone
    holdUntil = new Map(), // owner address -> no new try before this time (a move or a start that failed is said once, then retried later)
    saidFail = new Set(); // owners whose current failure the card and the architect have been told of
  let watching = false; // one pass at a time: a slow read or start never lets a second pass move and start the same work again
  const FAIL_RETRY_MS = 30 * 60_000;
  // A backup that isn't up: by its session, not by what it's doing (Core may not read a running seat's activity: that's "unknown"). One
  // with no session status is up only when its activity says so (an older Core, or a seat never started).
  const isOff = (s) =>
    !s ||
    s.state?.kind === "offline" ||
    (s.sessionStatus ? s.sessionStatus !== "running" : s.state?.kind === "unknown");
  /** A handover's record, for the card (moves.jsonl beside the rig's proposals; Core keeps its own record of each moved row). */
  const keepMove = (name, record) => {
    try {
      fs.mkdirSync(path.dirname(movesFile(name)), { recursive: true, mode: 0o700 });
      fs.appendFileSync(movesFile(name), JSON.stringify(record) + "\n", { mode: 0o600 });
    } catch {
      // The card loses this line; Core's own records of the move stay.
    }
  };
  // The architect hears of each handover (or a failure, once) and tells the person (its conversation), as it does a change it watches.
  // The notice is kept in the handover's own record (its id and words), and a line marks it told once it went. A notice that didn't go
  // is sent again on a later pass, from the record, so a restart between the two never loses it; once the work has moved, nothing else
  // would bring it back. Notices older than a day aren't sent again: the card has said them.
  const sendNotice = async (text) => {
    const r = await rig(["send", ARCHITECT_SEAT, `${text} Tell the person.`, "--json"], {
      timeout: 30_000,
    }).catch(() => null);
    return !!(r?.ok && r.value?.ok !== false);
  };
  const told = (name, id) => keepMove(name, { told: id, at: new Date(now()).toISOString() });
  const noteMove = async (name, record, text) => {
    const id = randomBytes(6).toString("hex");
    keepMove(name, { ...record, id, notice: text });
    if (await sendNotice(text)) told(name, id);
  };
  const resendNotices = async (name) => {
    const lines = readMoveLines(name);
    const done = new Set(lines.filter((m) => m.told).map((m) => m.told));
    for (const m of lines)
      if (m.id && m.notice && !done.has(m.id) && now() - (Date.parse(m.at) || 0) < 86_400_000)
        if (await sendNotice(m.notice)) told(name, m.id);
  };
  /**
   * One pass over every rig with backups. An owner gone (its seat exited, failed or detached, not stopped by the person) for GONE_MS with
   * work waiting has that work moved to its backup, started first if it's down. Work that comes to the owner while it stays gone is moved
   * too, each move said once. A team with none of its own seats running (stopped by the person, or a machine that came back with its
   * seats down) never starts its backups: a stopped team isn't an owner gone.
   */
  async function watchBackups() {
    if (watching) return;
    watching = true;
    try {
      await watchOnce();
    } finally {
      watching = false;
    }
  }
  async function watchOnce() {
    let names;
    try {
      names = fs
        .readdirSync(teamsRoot(env), { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => d.name);
    } catch {
      return;
    }
    // Every rig: each costs only a read of its own files until it has a watch or backups, and a cut-off would miss later rigs for good.
    for (const name of names) {
      await resendNotices(name);
      const pairs = backupsOf(name);
      if (!pairs.length) continue;
      const live = await liveTeam(name, { run: rig });
      if (!live.ok) continue;
      const backupSeats = new Set(pairs.map((x) => x.backup));
      // Gone: its seat exited, failed or detached. A seat the person stopped on purpose isn't (its work waits for them), nor is a sign-in
      // hold (the person can fix it), nor any seat of a team that isn't running at all (the team runs when any of its own seats isn't
      // offline; a seat Core can't read, "unknown", isn't taken as down). Judged again on a fresh read before a start and before a move.
      const goneIn = (seats, owner) => {
        const teamUp = seats.some(
          (x) => !backupSeats.has(seatAddress(name, x)) && x.state?.kind !== "offline",
        );
        const o = seats.find((x) => seatAddress(name, x) === owner);
        return teamUp && !!o && o.state?.kind === "offline" && !o.state?.stopped;
      };
      const stillGone = async (owner) => {
        const fresh = await liveTeam(name, { run: rig });
        return fresh.ok && goneIn(fresh.seats, owner);
      };
      for (const { backup, owner, rigId } of pairs) {
        const b = live.seats.find((x) => seatAddress(name, x) === backup);
        const gone = goneIn(live.seats, owner);
        if (!gone) {
          goneSince.delete(owner);
          holdUntil.delete(owner);
          saidFail.delete(owner);
          continue;
        }
        if (!goneSince.has(owner)) goneSince.set(owner, now());
        if (now() - goneSince.get(owner) < GONE_MS || !b || now() < (holdUntil.get(owner) ?? 0))
          continue;
        const waiting = await rig([
          "queue",
          "list",
          // Every rig's rows: a Studio started from one agent's terminal still reads this team's (as queueSignals does).
          "--all-rigs",
          "--destination",
          owner,
          "--state",
          "pending,in-progress,blocked",
          "--limit",
          "20",
          "--json",
        ]);
        // OpenRig's own roster notice isn't work: an owner with only that open has nothing for a backup (Core doesn't move it).
        const rows = (
          waiting.ok
            ? Array.isArray(waiting.value)
              ? waiting.value
              : (waiting.value?.items ?? [])
            : []
        ).filter((r) => !isOpenRigNotice(r));
        if (!rows.length) continue;
        const who = seatWords(name, owner);
        const goneWords = `${who} has been offline for ${Math.round(GONE_MS / 60_000)} minutes with work waiting`;
        const fail = (stage, why, extra = {}) => {
          holdUntil.set(owner, now() + FAIL_RETRY_MS);
          if (saidFail.has(owner)) return;
          saidFail.add(owner);
          const again = `Rig Architect tries again in ${FAIL_RETRY_MS / 60_000} minutes.`;
          return noteMove(
            name,
            {
              at: new Date(now()).toISOString(),
              owner,
              backup,
              moved: 0,
              started: false,
              failed: stage,
              why,
              ...extra,
            },
            stage === "start"
              ? `${goneWords}, but its backup couldn't start (${why}), so the work stays with ${who}. ${again}`
              : stage === "none"
                ? `${goneWords}, but none of it can move to its backup (${why})${extra.running ? "; the backup is running with nothing to do" : ", so the backup wasn't started"}. ${again}`
                : `${goneWords}, but it couldn't be moved to its backup (${why})${extra.running ? "; the backup is running with nothing to do" : ""}. ${again}`,
          );
        };
        // Core's own plan first (a dry run changes nothing): some open rows never move (a fenced transfer, a held wake, a seat's own
        // prompt escalation …), and a backup is started only for work that will.
        // Core wants a sender for the plan as for the move (outside a managed seat it refuses: actor_required).
        const dry = await rig(
          [
            "seat",
            "move-work",
            owner,
            "--to",
            backup,
            "--dry-run",
            "--operator",
            ARCHITECT_SEAT,
            "--json",
          ],
          { timeout: 60_000 },
        );
        if (!dry.ok) {
          await fail(
            "move",
            String(
              dry.answer?.error ??
                dry.answer?.message ??
                dry.detail ??
                "the move couldn't be planned",
            ),
          );
          continue;
        }
        const members = Array.isArray(dry.value?.members) ? dry.value.members : [];
        if (!members.some((x) => x?.action?.kind === "move")) {
          const reasons = [
            ...members.map((x) => x?.action?.reason),
            ...(Array.isArray(dry.value?.omitted) ? dry.value.omitted.map((x) => x?.reason) : []),
          ].filter((x) => typeof x === "string" && x);
          await fail(
            "none",
            reasons.length ? [...new Set(reasons)].join("; ") : "Core moves none of it",
          );
          continue;
        }
        // The owner may have come back, or the person stopped it or the team, while the plan was read: then nothing starts.
        if (!(await stillGone(owner))) continue;
        // The backup starts first, so work is never moved to a seat that can't take it. Launch can answer not-ok about its startup
        // prompt ("Input target changed while waiting; no input written") with the seat up and working: what counts is whether it runs.
        let started = false;
        if (isOff(b)) {
          const l = await rig(["launch", rigId ?? name, b.logicalId, "--json"], {
            timeout: 120_000,
          });
          let up = l.ok;
          if (!up) {
            const after = await liveTeam(name, { run: rig });
            up = after.ok && !isOff(after.seats.find((x) => seatAddress(name, x) === backup));
          }
          if (!up) {
            await fail(
              "start",
              String(l.answer?.error ?? l.answer?.message ?? l.detail ?? "the backup didn't start"),
            );
            continue;
          }
          started = true;
        }
        // And again before the move: a start takes a while.
        if (!(await stillGone(owner))) continue;
        const reason = `${goneWords}, so Rig Architect moved it to ${who}'s backup.`;
        // Exactly what the dry run showed (its plan): a row that changed since is skipped and reported, never moved blind.
        const planFile = path.join(teamsRoot(env), name, `.move-plan-${process.pid}.json`);
        let moved;
        try {
          fs.writeFileSync(planFile, JSON.stringify(dry.value), { mode: 0o600 });
          moved = await rig(
            [
              "seat",
              "move-work",
              owner,
              "--to",
              backup,
              "--plan",
              planFile,
              "--operator",
              ARCHITECT_SEAT,
              "--reason",
              reason,
              "--json",
            ],
            { timeout: 60_000 },
          );
        } finally {
          fs.rmSync(planFile, { force: true });
        }
        if (!moved.ok) {
          await fail(
            "move",
            String(
              moved.answer?.error ?? moved.answer?.message ?? moved.detail ?? "the move didn't run",
            ),
            started ? { running: true } : {},
          );
          continue;
        }
        // What Core moved: its answer's outcomes (each row "moved", or left as it was), not the list read before the move.
        const count = Array.isArray(moved.value?.outcomes)
          ? moved.value.outcomes.filter((x) => x?.outcome === "moved").length
          : Number(moved.value?.moved ?? moved.value?.movedCount ?? moved.value?.rows?.length) ||
            rows.length;
        // Nothing moved (every row changed since the plan): not a handover. Said once and held like a failure, with whether the backup runs.
        if (!count) {
          await fail(
            "none",
            "every row changed since Core's plan",
            started || !isOff(b) ? { running: true } : {},
          );
          continue;
        }
        holdUntil.delete(owner);
        saidFail.delete(owner);
        await noteMove(
          name,
          {
            at: new Date(now()).toISOString(),
            owner,
            backup,
            moved: count,
            started: true,
            ...(started ? {} : { already: true }),
          },
          `${reason} ${count} request(s) moved${started ? ", and the backup started" : " to the backup, already running"}.`,
        );
      }
    }
  }
  const GONE_MS = 10 * 60_000;
  every(() => {
    watchBackups().catch(() => {});
  }, 2 * 60_000);
  /** The handovers in the last day, newest last: the card says each. */
  function recentMoves() {
    let names;
    try {
      names = fs
        .readdirSync(teamsRoot(env), { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => d.name);
    } catch {
      return [];
    }
    return names
      .flatMap((name) => readMoves(name).map((m) => ({ team: name, ...m })))
      .filter((m) => now() - (Date.parse(m.at) || 0) < 86_400_000)
      .sort((x, y) => String(x.at).localeCompare(String(y.at)))
      .slice(-5)
      .map((m) => ({ ...m, ownerWords: seatWords(m.team, m.owner) }));
  }

  // ---- the architect: the app's own agent (keeper.mjs)
  const architectDir = path.join(teamsRoot(env), ".architect");
  // Its start, from its start log: under way (no end written yet, and recent), or how it ended. As startTeam reads a team's.
  const architectLog = path.join(architectDir, "start.log");
  function architectStart() {
    const ended = endedOf(architectLog);
    if (ended) return { ended };
    try {
      return { starting: now() - fs.statSync(architectLog).mtimeMs < START_HELD_MS };
    } catch {
      return { starting: false }; // never started from here
    }
  }
  // One Start at a time: set before the first await, so two clicks (or two tabs) never both reach rig up.
  let architectStarting = false;
  async function architectState() {
    const ps = await rig(["ps", "--json"]);
    if (!ps.ok) return { ok: false, status: 503, why: "OpenRig couldn't read the rigs just now." };
    const row = (Array.isArray(ps.value) ? ps.value : []).find(
      (x) => (x?.name ?? x?.rigName) === ARCHITECT_RIG && !x?.isArchived,
    );
    const up = !row
      ? "absent"
      : row.status === "running" || row.status === "partial"
        ? "running"
        : "stopped";
    // Not running yet: a start under way says "starting"; one that ended without the rig up says why (a failed Start).
    let started = null;
    try {
      started = JSON.parse(fs.readFileSync(path.join(architectDir, "started.json"), "utf8"));
    } catch {
      // Never started from here: no first-look time to say.
    }
    const startedAt = started?.at ?? null;
    // Seen running since this Start: its rig up came up, whatever its exit said, so a later stop is a stop, never "didn't start".
    if (up === "running" && started && !started.ran) {
      try {
        fs.writeFileSync(
          path.join(architectDir, "started.json"),
          JSON.stringify({ ...started, ran: true }),
          { mode: 0o600 },
        );
      } catch {
        // Not kept this time: the next read while it runs tries again.
      }
    }
    const begun = up === "running" ? {} : architectStart();
    const state = begun.starting ? "starting" : up;
    const failed =
      up !== "running" && !started?.ran && begun.ended && !begun.ended.ok
        ? { why: begun.ended.why }
        : null;
    // Its seat as Agents reads it: a seat held at its start or stopped by its provider's sign-in error "Needs a sign-in" there, and one
    // at any other prompt is "Waiting at a prompt". Then the card says so, never just "running" (it can't look while held).
    let needs = null;
    if (state === "running") {
      const t = await liveTeam(ARCHITECT_RIG, { run: rig });
      const s = t.ok
        ? t.seats.find((x) => x.session === ARCHITECT_SEAT || x.logicalId === "architect.lead")
        : null;
      if (s?.state?.kind === "prompt") needs = s.state.signIn ? "sign-in" : "prompt";
    }
    return {
      ok: true,
      state,
      ...(failed ? { failed } : {}),
      needs,
      seat: ARCHITECT_SEAT,
      startedAt,
      last: architectReports(architectDir).last(),
      // Rigs it changed in the last 7 days: it looks at them first, and the card says so with what the numbers show so far.
      watching: watchingNow(),
      // Work it handed from a gone owner to its backup in the last day.
      moves: recentMoves(),
    };
  }

  async function startArchitectOnce(host) {
    const now0 = await architectState();
    if (!now0.ok) return now0;
    if (now0.state === "running") return { ok: true, status: 200, started: false, ...now0 };
    // A start from an earlier answer still under way (its rig up hasn't ended): not a second one.
    if (now0.state === "starting")
      return { ok: false, status: 409, why: "Architect is already starting." };
    const studio = studioOf(host, env.STUDIO_ALLOWED_ORIGINS);
    if (!studio)
      return {
        ok: false,
        status: 400,
        why: "Start Architect from the Rig Architect page in this Studio.",
      };
    const lib = await readLibrary();
    const shared = lib.ok ? sharedDirOf(lib.parts.map((p) => p.dir)) : null;
    if (!shared)
      return {
        ok: false,
        status: 503,
        why: "OpenRig's agent specs couldn't be found here, so Architect can't be made.",
      };
    let spec;
    try {
      spec = prepareArchitect({ dir: architectDir, sharedDir: shared, studio });
    } catch {
      return { ok: false, status: 500, why: "Architect's files couldn't be written." };
    }
    // When it started: its first daily look is a full day later (the card says when).
    fs.writeFileSync(
      path.join(architectDir, "started.json"),
      JSON.stringify({ at: new Date(now()).toISOString() }),
      { mode: 0o600 },
    );
    start({
      args:
        now0.state === "stopped"
          ? ["up", ARCHITECT_RIG, "--existing", ...UP_FLAGS]
          : ["up", spec, ...UP_FLAGS],
      log: architectLog,
      cwd: architectDir,
      env,
    });
    return { ok: true, status: 202, started: true, seat: ARCHITECT_SEAT };
  }
  /**
   * The person's go, from Core's own record of what was sent to the architect (each registered person's send log): the LATEST message a
   * person sent it since `since` must be, as a whole, the words the architect quotes (ignoring case, spacing and end punctuation), so a
   * "no, don't go ahead" or a "yes, but not today" never reads as yes. -> { name, words } (their message as they wrote it) or null.
   * Human-class senders only (Core's people, `<x>@external`); the architect's own sends and other seats' never count.
   */
  async function personSaid(words, since) {
    const want = plainWords(words);
    if (want.length < 2) return null;
    const after = Date.parse(since) || 0;
    const humans = await rig(["gateway", "human", "list", "--json"]);
    const people = humans.ok && Array.isArray(humans.value?.humans) ? humans.value.humans : [];
    let latest = null;
    for (const h of people.slice(0, 20)) {
      const address = typeof h?.address === "string" ? h.address : "";
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*@external$/.test(address)) continue;
      const sent = await rig(["queue", "outbox-list", address, "--limit", "50", "--json"]);
      const rows = sent.ok
        ? Array.isArray(sent.value)
          ? sent.value
          : (sent.value?.entries ?? sent.value?.items ?? [])
        : [];
      for (const r of rows) {
        const at = Date.parse(r?.tsDispatched) || 0;
        if (r?.senderSession !== address || r?.destinationSession !== ARCHITECT_SEAT || at < after)
          continue;
        if (!latest || at > latest.at) latest = { at, body: String(r?.body ?? ""), h, address };
      }
    }
    if (!latest || plainWords(latest.body) !== want) return null;
    const name =
      typeof latest.h.displayName === "string" && latest.h.displayName.trim()
        ? latest.h.displayName.trim()
        : latest.address.split("@")[0];
    return { name: name.slice(0, 80), words: latest.body.trim().slice(0, 300) };
  }

  // Look now's last ask, so a second click doesn't send a second look while the first is under way.
  let lookedAskedAt = 0;
  const LOOK_HELD_MS = 5 * 60_000;

  return {
    // The architect: whether it runs, its seat (the page opens its conversation beside the app), and what it last said it did.
    architect: () => architectState(),
    // Started only by the person's click: its rig is written under ~/.openrig/rig-architect/.architect/ and started with this machine's
    // own rig up, as Start does. `host` is the loopback Host the Studio forwarded the click with: where the architect calls the app.
    startArchitect: async (host) => {
      if (architectStarting)
        return { ok: false, status: 409, why: "Architect is already starting." };
      architectStarting = true;
      try {
        return await startArchitectOnce(host);
      } finally {
        architectStarting = false;
      }
    },
    // Look now: the architect is asked at once, as its daily wake would (a message into its conversation).
    lookNow: async () => {
      const st = await architectState();
      if (!st.ok) return st;
      if (st.state !== "running")
        return { ok: false, status: 409, why: "Architect isn't running. Start it first." };
      // One look at a time: a second click within a few minutes of the last ask answers that it's already looking, but only
      // while that look hasn't reported. Once it has, the person's next click asks again (else the page says "already looking"
      // for minutes after the look ended, and nothing is asked).
      const reportedAt = Date.parse(st.last?.at ?? "") || 0;
      if (now() - lookedAskedAt < LOOK_HELD_MS && reportedAt < lookedAskedAt)
        return { ok: true, status: 200, already: true, needs: st.needs };
      const r = await rig(
        ["send", ARCHITECT_SEAT, lookMessage(studioOf(null, env.STUDIO_ALLOWED_ORIGINS)), "--json"],
        { timeout: 30_000 },
      );
      if (r.ok) lookedAskedAt = now();
      // Sent either way (Core delivers it once the seat can take it), but the answer says when it can't look yet.
      return r.ok
        ? { ok: true, status: 200, needs: st.needs }
        : { ok: false, status: 503, why: "Architect couldn't be reached just now." };
    },
    // The architect's report of a look: kept, and shown on the page.
    reportLook: (body) => {
      const r = cleanReport(body, new Date(now()).toISOString());
      if (!r)
        return { ok: false, status: 400, why: "A report says what was found, in one line (line)." };
      return { ok: true, status: 200, report: architectReports(architectDir).add(r) };
    },
    readLibrary,
    check,
    startTeam,
    progress,
    // How a running team's work moves, from the queue's own records (run-signals.mjs, the reader Observatory shares): the architect reads
    // it to propose a change, and every number names the requests it came from.
    signals: (team, days) => queueSignals(team, { days }, { run: rig, now }),
    // How the team's spend went over time (working, and keeping up with each other), the same read Observatory charts: "How it's running".
    effort: (team, { since, until, buckets } = {}) =>
      overhead(team, { since, until, buckets }, { run: rig }),
    // The teams running here, and one of them as the canvas draws it (the opening screen shows your teams as they run).
    // Each team comes drawn (its seats from the same read), so the opening screen needs one read for all of them.
    // Every team's seats is a long read on a big machine (tens of seconds on a large machine): callers share one read, and its answer
    // stands for 30 s. A failed read isn't kept.
    running: () => {
      if (runningRead && now() - runningRead.at < RUNNING_FRESH_MS) return runningRead.answer;
      const answer = readRunning();
      runningRead = { at: now(), answer };
      answer.then((r) => {
        if (!r.ok && runningRead?.answer === answer) runningRead = null;
      });
      return answer;
    },
    runningTeam: async (name) => {
      const t = await liveTeam(name, { run: rig });
      return t.ok
        ? {
            ok: true,
            // Its backups marked (they stand by, greyed, until their owner is gone).
            team: markBackups(canvasOfRunning(name, t.seats), backupsOf(name), t.seats),
            observedAt: t.observedAt,
          }
        : t;
    },
    outcomes: (name) => outcomes(name),
    moves: (name) => ({ ok: true, team: name, backups: backupsOf(name), moves: readMoves(name) }),
    watchBackups: () => watchBackups(),
    // A rig's lessons (its LEARNED.md beside its proposals), or with no rig the architect's own: what has held across rigs.
    lessons: (name = "") => ({
      ok: true,
      team: name || null,
      lessons: lessonsIn(name ? path.join(teamsRoot(env), name) : architectDir).all(),
    }),
    learn: (name = "", line = "") => {
      const stored = lessonsIn(name ? path.join(teamsRoot(env), name) : architectDir).add(
        line,
        new Date(now()).toISOString(),
      );
      return stored
        ? { ok: true, lesson: stored }
        : { ok: false, status: 400, why: "A lesson is one line (line)." };
    },
    proposal: (name) => {
      const f = teamFiles(teamsRoot(env), name);
      return {
        ok: true,
        proposal: f.open(),
        declined: f.declined(),
        versions: f.versions().slice(-5),
        // The accepted changes still in place, from every version (the last five can be undos and failed tries): the chart's marks.
        inPlace: f
          .versions()
          .filter((v) => v.proposal != null && v.ok === true && !v.undoes && !v.undone)
          .slice(-4)
          .map(({ n, at, proposal, ok }) => ({ n, at, proposal, ok })),
      };
    },
    propose: async (name, p) => {
      const f = teamFiles(teamsRoot(env), name);
      // A proposal's id names what the person saw: it's never reused (a re-post can't turn "add a seat" into "remove two").
      if (p?.id !== undefined && (typeof p.id !== "string" || !PROPOSAL_ID.test(p.id)))
        return {
          ok: false,
          status: 400,
          why: "A proposal id is lowercase letters, digits and dashes.",
        };
      if (typeof p?.id === "string" && f.get(p.id))
        return {
          ok: false,
          status: 409,
          why: "That proposal id is taken. Propose with a new id, or none.",
        };
      let id = p?.id;
      while (!id || f.get(id)) id = `p${now().toString(36)}${randomBytes(2).toString("hex")}`;
      const line = typeof p?.reason?.line === "string" ? p.reason.line.trim().slice(0, 300) : "";
      if (!p?.team || !Array.isArray(p.team.pods))
        return {
          ok: false,
          status: 400,
          why: "A proposal carries the whole next rig: pods, each with its members.",
        };
      if (!line)
        return { ok: false, status: 400, why: "A proposal says why, in one line (reason.line)." };
      const evidence = Array.isArray(p.reason?.evidence)
        ? p.reason.evidence.slice(0, 20).map(String)
        : [];
      // Checked now against the rig as it runs, so a proposal Accept couldn't make (an agent not in the library, a seat that couldn't
      // come back on Undo, work with nowhere to go, a name Core won't take, nothing at all) is refused to its agent at once. The rig as it
      // runs is kept with it: Accept is refused if the rig changes in between.
      const live = await liveTeam(name, { run: rig });
      if (!live.ok)
        return {
          ok: false,
          status: 503,
          why: "OpenRig couldn't read the rig just now, so the proposal can't be checked. Propose again in a moment.",
        };
      const lib = await readLibrary();
      const dirs = lib.ok ? agentDirs(lib) : new Map();
      const plan = planSteps({
        rig: name,
        rigId: live.seats.find((x) => x.rigId)?.rigId ?? null,
        now: canvasOfRunning(name, live.seats),
        next: p.team,
        seats: live.seats,
        agents: dirs,
        specs: dirs,
      });
      if (!plan.ok) return { ok: false, status: 409, why: plan.why };
      if (!plan.steps.length)
        return {
          ok: false,
          status: 409,
          why: "That proposal is the rig as it runs now: nothing would change.",
        };
      // What it says it will change, to read again after: a seat's wait or blocked time, or the rig's handoffs (outcomes.mjs).
      const watch = cleanWatch(
        p.reason?.watch,
        live.seats.map((x) => seatAddress(name, x)),
      );
      const team = { ...p.team, name },
        reason = { line, evidence, ...(watch ? { watch } : {}) };
      const saved = f.propose({
        id,
        team,
        reason,
        hash: proposalHash(team, reason),
        base: rigKey(live.seats),
        at: new Date(now()).toISOString(),
        state: "open",
      });
      return { ok: true, proposal: saved };
    },
    decline: (name, id) => {
      // Not while a change to this rig is being made: it may be this proposal's Accept.
      if (changing.has(name))
        return { ok: false, status: 409, why: "A change to this rig is still being made." };
      const f = teamFiles(teamsRoot(env), name);
      const p = f.get(id);
      if (!p || p.state !== "open")
        return { ok: false, status: 409, why: "That proposal isn't open." };
      return { ok: true, proposal: f.mark(id, "declined", { why: "not now" }) };
    },
    // Accepted with the hash of what was shown, recorded as what's true about who said go:
    // - a click: the person a sign-in door verified, else "on this machine's Studio page" (a Studio with no door verifies no one);
    // - the chat: the person's own message to the architect, found in Core's record of what was sent to it after the proposal, with
    //   the words it quotes; who said it comes from that record, never from the architect's word. None found: refused.
    // The architect's own requests (its seat's session header) are never a click.
    accept: async (name, id, by = {}, hash = "", from = {}) => {
      const fromArchitect = String(from?.session ?? "") === ARCHITECT_SEAT;
      if (by?.via === "click" && !fromArchitect)
        return change(
          name,
          id,
          from?.person ? { via: "click", by: from.person } : { via: "click", where: "page" },
          hash,
        );
      if (by?.via !== "chat") return change(name, id, { via: "api" }, hash);
      const words = typeof by.words === "string" ? by.words.trim().slice(0, 300) : "";
      if (!words)
        return {
          ok: false,
          status: 400,
          why: "Accepting from the chat quotes the person's own words (words).",
        };
      const p = teamFiles(teamsRoot(env), name).get(id);
      const said = p ? await personSaid(words, p.at) : null;
      if (!said)
        return {
          ok: false,
          status: 409,
          why: "Those words aren't the person's latest message to Architect since this proposal, so nothing was changed. Ask them to say it in this conversation.",
        };
      return change(name, id, { via: "chat", by: said.name, words: said.words }, hash);
    },
    undo: (name) => change(name, null),
    getTeam: () => team,
    setTeam: (t) => {
      team = t;
      try {
        fs.mkdirSync(path.dirname(canvasFile), { recursive: true, mode: 0o700 });
        fs.writeFileSync(`${canvasFile}.tmp`, JSON.stringify({ team: t }), { mode: 0o600 });
        fs.renameSync(`${canvasFile}.tmp`, canvasFile);
      } catch {
        // Not kept on disk this time: the canvas still has it, and the next change tries again.
      }
    },
  };
}

const seatsOf = (t) =>
  (t?.pods ?? []).flatMap((p) => (p.members ?? []).map((m) => `${p.id}.${m.id}`));

/** The folder a team works in, as the person typed it: "" is none; otherwise a folder that exists on this machine, "~" and all. */
export function workFolder(typed, env = process.env) {
  const said = String(typed ?? "").trim();
  if (!said) return { ok: true, dir: "" };
  const full = said.replace(/^~(?=$|\/)/, env.HOME || os.homedir());
  if (!path.isAbsolute(full))
    return { ok: false, why: "Give the folder's full path, starting with / or ~." };
  try {
    // The folder that was checked, its links resolved by the system as stat resolves them (Node's JS realpath collapses ".." as text
    // first): "a/link/../b" names the folder stat found, not the one the text spells.
    if (fs.statSync(full).isDirectory()) return { ok: true, dir: fs.realpathSync.native(full) };
  } catch {
    // Said below: it isn't there, or this Studio can't see it.
  }
  return { ok: false, why: `There's no folder at ${said} on this machine.` };
}

/** The team's own new folder when no project was chosen: <dir>/project, or project-2, -3… when an earlier team of that name left
 *  files there (the agents' work is never reused or removed). Made empty, 0700. */
export function emptyFolder(dir) {
  for (let n = 1; n < 1000; n++) {
    const p = path.join(dir, n === 1 ? "project" : `project-${n}`);
    try {
      fs.mkdirSync(p, { mode: 0o700 });
      return p;
    } catch {
      try {
        if (fs.statSync(p).isDirectory() && fs.readdirSync(p).length === 0) return p;
      } catch {
        // Not readable as a folder: the next name.
      }
    }
  }
  throw new Error("No empty folder could be made for this team.");
}

/** A folder as a person writes it: their home is "~". */
const homeShort = (dir, env) => {
  const home = env.HOME || os.homedir(),
    d = String(dir ?? "");
  return d === home || d.startsWith(`${home}/`) ? `~${d.slice(home.length)}` : d;
};

/** When the start ended (its log's last write), or null while it runs. */
function endedAt(logFile) {
  try {
    return endedOf(logFile) ? fs.statSync(logFile).mtime.toISOString() : null;
  } catch {
    return null;
  }
}

/** How the start process ended, from its log: null while it runs; { ok } or { ok: false, why } once `rig up` answered. */
export function endedOf(logFile) {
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
  // OpenRig's error is a sentence, or { fact, consequence, … } whose fact is the sentence.
  const e = answer?.error;
  const why =
    (typeof e === "string" ? e : typeof e?.fact === "string" ? e.fact : null) ??
    (answer?.errors ?? []).find((x) => typeof x === "string") ??
    "OpenRig couldn't start this team.";
  // partial: the rig is up and some seats wait on the person; it isn't a team that didn't start.
  return {
    ok: false,
    ...(answer?.status === "partial" ? { partial: true } : {}),
    why: why.slice(0, 300),
  };
}

// `rig up` waits 120 s by default and then stops waiting (the launch goes on): a bigger team can take longer, so it waits longer here.
const UP_FLAGS = ["--yes", "--json", "--timeout", "600"];
/** How long an unended start log still means "starting" (longer than rig up's own wait above). */
const START_HELD_MS = 15 * 60_000;

/** `rig <args>` (an up) as its own process (it outlives this provider), its answer and exit code appended to the log. */
export function startDetached({ args, log, cwd, env }) {
  const out = fs.openSync(log, "w", 0o600);
  const child = spawn(
    "/bin/sh",
    ["-c", 'rig "$@"; printf "\\nEXIT %s\\n" "$?"', "rig-architect-start", ...args],
    {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", out, out],
    },
  );
  // A launch that fails (no /bin/sh, too many open files) is an error event on the child: said in the log as a failed end, never
  // an uncaught error that takes the provider down, nor a log left empty that reads as still starting.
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

export function createServer(architect = createRigArchitect()) {
  return http.createServer(async (req, res) => {
    const owner = await checked(req);
    if (!owner.ok) return refuse(res, owner.why);
    let url;
    try {
      url = new URL(req.url, "http://x");
    } catch {
      res.writeHead(400);
      return res.end();
    }
    const route = `${req.method} ${url.pathname}`;
    try {
      if (route === "GET /api/rig-architect/library") {
        const lib = await architect.readLibrary();
        return send(res, lib.ok ? 200 : 503, lib);
      }
      if (route === "GET /api/rig-architect/team")
        return send(res, 200, { ok: true, team: architect.getTeam() });
      if (route === "GET /api/rig-architect/running") {
        const name = url.searchParams.get("team");
        const r = name === null ? await architect.running() : await architect.runningTeam(name);
        return send(res, r.ok ? 200 : r.reason === "bad-request" ? 400 : 503, r);
      }
      if (route === "GET /api/rig-architect/signals") {
        const s = await architect.signals(
          url.searchParams.get("team") ?? "",
          Number(url.searchParams.get("days") ?? 7),
        );
        return send(res, s.ok ? 200 : s.reason === "bad-request" ? 400 : 503, s);
      }
      if (route === "GET /api/rig-architect/effort") {
        const q = (k) => url.searchParams.get(k) ?? undefined;
        const e = await architect.effort(q("team") ?? "", {
          since: q("since"),
          until: q("until"),
          buckets: q("buckets"),
        });
        return send(res, e.ok ? 200 : e.reason === "bad-request" ? 400 : 503, e);
      }
      if (route === "GET /api/rig-architect/architect") {
        const { status, ...out } = await architect.architect();
        return send(res, out.ok ? 200 : (status ?? 503), out);
      }
      if (
        route === "POST /api/rig-architect/architect/start" ||
        route === "POST /api/rig-architect/architect/look"
      ) {
        const r = url.pathname.endsWith("/start")
          ? await architect.startArchitect(req.headers.host)
          : await architect.lookNow();
        const { status = r.ok ? 200 : 400, ...out } = r;
        return send(res, status, out);
      }
      if (route === "POST /api/rig-architect/architect/report") {
        const body = await readJson(req);
        if (body.tooBig || body.bad)
          return send(res, 400, { ok: false, why: "Send { looked, proposed, line }." });
        const r = architect.reportLook(body.value);
        const { status = 200, ...out } = r;
        return send(res, status, out);
      }
      if (route === "GET /api/rig-architect/outcomes") {
        const name = url.searchParams.get("team") ?? "";
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name))
          return send(res, 400, { ok: false, why: "Name the rig." });
        return send(res, 200, await architect.outcomes(name));
      }
      if (route === "GET /api/rig-architect/moves") {
        const name = url.searchParams.get("team") ?? "";
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name))
          return send(res, 400, { ok: false, why: "Name the rig." });
        return send(res, 200, architect.moves(name));
      }
      if (route === "GET /api/rig-architect/lessons") {
        const name = url.searchParams.get("team") ?? "";
        if (name && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name))
          return send(res, 400, {
            ok: false,
            why: "Name the rig, or none for what holds across rigs.",
          });
        return send(res, 200, architect.lessons(name));
      }
      if (route === "POST /api/rig-architect/lesson") {
        const body = await readJson(req);
        if (body.tooBig) return send(res, 413, { ok: false, why: "That's too large to send." });
        const v = body.value ?? {};
        const name = typeof v.team === "string" ? v.team : "";
        if (body.bad || (name && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)))
          return send(res, 400, {
            ok: false,
            why: "Name the rig, or none for what holds across rigs.",
          });
        const r = architect.learn(name, v.line);
        const { status = r.ok ? 200 : 400, ...out } = r;
        return send(res, status, out);
      }
      if (route === "GET /api/rig-architect/proposal") {
        const name = url.searchParams.get("team") ?? "";
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name))
          return send(res, 400, { ok: false, why: "Name the rig." });
        return send(res, 200, architect.proposal(name));
      }
      if (
        [
          "POST /api/rig-architect/proposal",
          "POST /api/rig-architect/decline",
          "POST /api/rig-architect/accept",
          "POST /api/rig-architect/undo",
        ].includes(route)
      ) {
        const body = await readJson(req);
        if (body.tooBig) return send(res, 413, { ok: false, why: "That's too large to send." });
        const v = body.value ?? {};
        const name = typeof v.team === "string" ? v.team : "";
        if (body.bad || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name))
          return send(res, 400, { ok: false, why: "Name the rig." });
        const verb = url.pathname.split("/").pop();
        const r =
          verb === "proposal"
            ? await architect.propose(name, v.proposal)
            : verb === "decline"
              ? architect.decline(name, String(v.id ?? ""))
              : verb === "accept"
                ? await architect.accept(
                    name,
                    String(v.id ?? ""),
                    v.accepted,
                    typeof v.hash === "string" ? v.hash : "",
                    { person: owner.person ?? "", session: req.headers["x-openrig-session"] },
                  )
                : await architect.undo(name);
        const { status = r.ok ? 200 : 400, ...out } = r;
        return send(res, status, out);
      }
      if (route === "GET /api/rig-architect/start") {
        const name = url.searchParams.get("name") ?? "";
        if (!/^[a-z][a-z0-9-]{0,39}$/.test(name))
          return send(res, 400, { ok: false, why: "Name the rig." });
        const p = await architect.progress(name);
        return send(res, p.status, p.body);
      }
      if (
        [
          "POST /api/rig-architect/team",
          "POST /api/rig-architect/check",
          "POST /api/rig-architect/start",
        ].includes(route)
      ) {
        const body = await readJson(req);
        if (body.tooBig)
          return send(res, 413, { ok: false, why: "That rig is too large to send." });
        if (body.bad || !body.value || typeof body.value.team !== "object")
          return send(res, 400, { ok: false, why: "Send { team }." });
        const t = body.value.team;
        if (url.pathname.endsWith("/team")) {
          architect.setTeam(t);
          return send(res, 200, { ok: true });
        }
        if (url.pathname.endsWith("/check")) {
          const c = await architect.check(t);
          return send(res, c.ok ? 200 : 503, c);
        }
        const s = await architect.startTeam(t, {
          again: body.value.again === true,
          folder: typeof body.value.folder === "string" ? body.value.folder : "",
        });
        return send(res, s.status, s.body);
      }
      return send(res, 404, { ok: false, why: "unknown verb" });
    } catch {
      return send(res, 500, { ok: false, why: "Rig Architect couldn't do that just now." });
    }
  });
}
