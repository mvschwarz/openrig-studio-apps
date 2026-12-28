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
  NAME,
  designKey,
  teamProblems,
  teamToSpec,
  partsFrom,
  rigAsTeam,
  seatState,
  seatWhy,
} from "./team.mjs";

const MAX_BODY = 64 * 1024;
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

/** The provider's state and its calls out, made injectable for the tests. */
export function createRigArchitect({
  rig = rigJson,
  env = process.env,
  now = () => Date.now(),
  start = startDetached,
} = {}) {
  // The canvas's team is kept on disk, so a reload, another app and back, or a Studio restart finds it again.
  const canvasFile = path.join(teamsRoot(env), "canvas.json");
  let library = null,
    libraryAt = 0,
    team = null;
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
        return { ok: true, ready: false, problems: ["OpenRig couldn't check this team just now."] };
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
          why: "The team's name must be lowercase letters, digits and dashes, starting with a letter (40 at most).",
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
          body: { ok: false, why: `${t.name} isn't a stopped team started from here.` },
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
        body: { ok: false, why: "This team can't start yet.", problems: checkedTeam.problems },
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
        body: { ok: false, why: "No team by that name was started from here." },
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

  return {
    readLibrary,
    check,
    startTeam,
    progress,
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
      if (route === "GET /api/rig-architect/start") {
        const name = url.searchParams.get("name") ?? "";
        if (!/^[a-z][a-z0-9-]{0,39}$/.test(name))
          return send(res, 400, { ok: false, why: "Name the team." });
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
          return send(res, 413, { ok: false, why: "That team is too large to send." });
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
