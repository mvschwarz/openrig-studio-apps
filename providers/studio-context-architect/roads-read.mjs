// What Context Architect's roads are read from on this machine: where an agent starts (Core's `rig context seat`: its working folder,
// its guidance file and the startup pieces it was given), the library `rig context get` serves (`rig context list`), the team's
// topology (`rig config get topology.root`) and the skills its runtime loads. roads.mjs does the reading; this module gathers what to
// read for one agent, keeps the parse cache between reads, and shapes the answers a page and the agent beside it use.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// Nothing here writes a file. Paths are shown under ~ the way a person reads them; an answer that couldn't be read says why.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rigJson, rigText } from "../lib/local-daemon.mjs";
import {
  LIMITS,
  broken,
  inside,
  managedBlockAt,
  reach,
  realPath,
  reallyInside,
  refsIn,
  ride,
  scan,
  shown,
  unclear,
} from "./roads.mjs";
import { OLDER_CORE, OLDER_CORE_WORDS, SESSION } from "./context-read.mjs";

/** The most dots one answer lists, and the most broken roads. */
export const DOTS_MAX = 2500;
/** The most dark dots one area lists (its count is always whole): the page draws the rest as that area's number. */
export const DARK_PER_AREA = 12;
export const BROKEN_MAX = 200;
const READ_MS = 15_000;

/** The library `rig context get` serves: each entry's reference and name, to its folder. */
export async function library({ run = rigJson } = {}) {
  const r = await run(["context", "list", "--json"], { timeout: READ_MS });
  const out = new Map();
  if (!r.ok || !Array.isArray(r.value)) return out;
  for (const e of r.value) {
    const dir = typeof e?.sourcePath === "string" ? e.sourcePath : null;
    if (!dir) continue;
    if (typeof e.relativePath === "string") out.set(e.relativePath, dir);
    if (typeof e.name === "string" && !out.has(e.name)) out.set(e.name, dir);
  }
  return out;
}

/** The team's topology root, or null. */
export async function topologyRoot({ runText = rigText } = {}) {
  const r = await runText(["config", "get", "topology.root"], { timeout: READ_MS });
  const v = r.ok ? String(r.value ?? r.text ?? "").trim() : "";
  return v && path.isAbsolute(v) ? v : null;
}

/** The skills a runtime loads by name, from its usual folders and the project's own. @param {string|null} runtime @param {string|null} cwd */
export function skillsFor(runtime, cwd) {
  const home = os.homedir();
  const dirs =
    runtime === "codex"
      ? [path.join(home, ".agents", "skills"), path.join(home, ".codex", "skills")]
      : [path.join(home, ".claude", "skills")];
  if (cwd) dirs.push(path.join(cwd, ".claude", "skills"), path.join(cwd, ".agents", "skills"));
  const out = new Map();
  for (const d of dirs) {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const f = path.join(d, e.name, "SKILL.md");
      if (!out.has(e.name) && fs.existsSync(f)) out.set(e.name, f);
    }
  }
  return out;
}

/** The project an agent works in: the nearest folder up from its working folder with project.yaml or .git. @param {string} cwd */
export function projectOf(cwd) {
  let d = cwd;
  while (d && d !== path.dirname(d)) {
    if (fs.existsSync(path.join(d, "project.yaml")) || fs.existsSync(path.join(d, ".git")))
      return d;
    d = path.dirname(d);
  }
  return cwd;
}

/**
 * Where one agent starts: its working folder, the files it reads first, and its own names (rig, seat, pod) to fill in.
 * @param {string} session @param {{ run?: typeof rigJson }} [o]
 */
export async function startOf(session, { run = rigJson } = {}) {
  if (!SESSION.test(String(session ?? "")))
    return { ok: false, reason: "bad-request", detail: "name an agent" };
  const r = await run(["context", "seat", session, "--json"], { timeout: READ_MS });
  if (!r.ok) {
    const older =
      r?.unknownCommand === true || r?.answer?.error?.code === "commander.unknownCommand";
    return older
      ? { ok: false, reason: OLDER_CORE, detail: OLDER_CORE_WORDS }
      : { ok: false, reason: r.reason, detail: r.detail };
  }
  const v = r.value ?? {};
  const files = new Set();
  // A skill given at start is told by its description, not read: its SKILL.md is one step out (opening the skill), never a start.
  const skills = new Set();
  if (typeof v.guidanceFile === "string") files.add(v.guidanceFile);
  for (const p of Array.isArray(v.pieces) ? v.pieces : [])
    if (typeof p?.file === "string" && /\.(md|markdown)$/i.test(p.file) && path.isAbsolute(p.file))
      (path.basename(p.file) === "SKILL.md" ? skills : files).add(p.file);
  const s = v.seat ?? {};
  const name = String(s.session ?? session).split("@")[0];
  const logical = typeof s.logicalId === "string" ? s.logicalId : "";
  return {
    ok: true,
    cwd: typeof s.cwd === "string" ? s.cwd : null,
    runtime: typeof s.runtime === "string" ? s.runtime : null,
    trailheads: [...files].filter((f) => fs.existsSync(f)),
    told: [...skills].filter((f) => fs.existsSync(f)),
    bind: {
      rig: String(s.rigName ?? ""),
      seat: name,
      ...(logical.includes(".") ? { pod: logical.split(".")[0] } : {}),
    },
  };
}

/**
 * A page's roads request, checked: an agent by its session name (Core 0.8.5+ says where it starts), or start files and roots under
 * the home folder (for an OpenRig that predates `rig context seat`), with the agent's own rig, seat and pod to fill in.
 * @param {URLSearchParams} p
 */
export function roadQuery(p) {
  // Under the home folder as the paths really are (resolved, through links), never as the request spelled them ("~/../../etc").
  const home = realPath(os.homedir());
  const under = (x) =>
    typeof x === "string" && path.isAbsolute(x) && !x.includes("\0") && inside(realPath(x), [home]);
  const list = (k) =>
    (p.get(k) ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 12);
  const session = p.get("session");
  if (session)
    return SESSION.test(session)
      ? { ok: true, query: { session } }
      : { ok: false, reason: "bad-request", detail: "name an agent" };
  const start = list("start"),
    roots = list("roots");
  // A start file is Markdown: the page shows lines from what an agent reads, never an arbitrary file named in the request (a .env).
  if (
    !start.length ||
    ![...start, ...roots].every(under) ||
    !start.every((f) => /\.(md|markdown)$/i.test(f))
  )
    return {
      ok: false,
      reason: "bad-request",
      detail: "name an agent, or its Markdown start files under your home folder",
    };
  const bind = {};
  for (const k of ["rig", "seat", "pod"])
    if (/^[A-Za-z0-9._-]{1,64}$/.test(p.get(k) ?? "")) bind[k] = p.get(k);
  return { ok: true, query: { start, roots, bind } };
}

/** Group a file under its folder two levels below its root, for the map's areas. @param {string} f @param {string[]} roots */
const areaOf = (f, roots) => {
  const root = roots
    .filter((r) => f.startsWith(r + path.sep))
    .sort((a, b) => b.length - a.length)[0];
  if (!root) return shown(path.dirname(f));
  const rest = f.slice(root.length + 1).split(path.sep);
  return shown(path.join(root, ...rest.slice(0, Math.min(2, rest.length - 1))));
};

/** Words too common to tell one line from another when someone asks for a piece of knowledge. */
const COMMON = new Set(
  (
    "the and how why what when where who whom did does doing done for with from into onto this that these those its are was were " +
    "can could would should will not you your our out all any some another other each every about over only just also than then " +
    "there their them they has have had get gets got make way use used using one two very more most such like need know find " +
    "here which while being been his her him she says said tell told want to of in on at by as is it be or if an so do no up we me my"
  ).split(" "),
);
/** A word's stem, so "commands" meets "command", "stopped" meets "stop" and "messaging" meets "message". @param {string} w */
export function stem(w) {
  let s = w;
  if (/(ing|ed)$/.test(s) && s.length > 5) s = s.replace(/(ing|ed)$/, "");
  else if (/es$/.test(s) && s.length > 4) s = s.slice(0, -2);
  else if (/[^s]s$/.test(s) && s.length > 3) s = s.slice(0, -1);
  if (s.length > 3 && /([b-df-hj-np-tv-z])\1$/.test(s) && !/(ll|ss|zz)$/.test(s))
    s = s.slice(0, -1);
  if (s.length > 3) s = s.replace(/e$/, "");
  return s;
}
/** The stems of a piece of text worth matching on. @param {string} text */
export const tokensOf = (text) =>
  String(text ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !COMMON.has(t))
    .map(stem);
/** The words of a question worth looking for. @param {string} words */
export const termsOf = (words) =>
  [...new Set(tokensOf(words).filter((t) => t.length > 2 || /\d/.test(t)))].slice(0, 8);

/** Where a line holds the words asked about (by stem): [start, end) ranges, for lighting them. @param {string} text @param {string[]} terms */
export function marksOf(text, terms) {
  const want = new Set(terms);
  const out = [];
  for (const m of String(text ?? "").matchAll(/[A-Za-z0-9]+/g)) {
    const w = m[0].toLowerCase();
    if (!COMMON.has(w) && want.has(stem(w))) out.push([m.index, m.index + m[0].length]);
  }
  return out;
}

/** The least of a question's weight an answer must carry (rare words weigh most), and how close to the best a nearer answer may be. */
export const COVER_MIN = 0.6;
export const NEARER = 0.9;

/**
 * What the agent already reads, as words: every line of each file its roads reach (nearest first), and how many of those files hold
 * each word, so a rare word ("sourdough") counts for more than a common one ("agent"). Built once per read.
 * @param {any} v
 */
function indexOf(v) {
  if (v.index) return v.index;
  const files = [];
  const df = new Map();
  const order = [...v.reach.reached.entries()].sort((a, b) => a[1].step - b[1].step).slice(0, 2000);
  for (const [file, at] of order) {
    // Only Markdown, within the scan's own bound on a file's size.
    if (!/\.(md|markdown)$/i.test(file)) continue;
    let text;
    try {
      if (fs.statSync(file).size > LIMITS.fileBytes) continue;
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n").slice(0, 5000);
    const toks = lines.map((l) => new Set(tokensOf(l)));
    const all = new Set();
    for (const t of toks) for (const w of t) all.add(w);
    for (const w of all) df.set(w, (df.get(w) ?? 0) + 1);
    files.push({ file, step: at.step, lines, toks });
  }
  v.index = { files, df, n: files.length };
  return v.index;
}

/** The OpenRig managed block a file's line sits in (managedBlockAt), or null; a file that can't be read is in none. @param {string} file @param {number} line */
const blockOf = (file, line) => {
  try {
    return managedBlockAt(fs.readFileSync(file, "utf8").split("\n"), line);
  } catch {
    return null;
  }
};

/** A file's name as a person says it: a skill's folder, else the file's name. @param {string} f */
const nameOf = (f) =>
  path.basename(f) === "SKILL.md"
    ? path.basename(path.dirname(f))
    : path.basename(f).replace(/\.(md|markdown)$/i, "");

/** File names many folders share: a line naming one could mean any of them. */
const COMMON_NAMES = new Set(
  (
    "readme index spec notes todo changelog changes claude agents learned recap progress proof plan overview license contributing " +
    "security summary guide design status context map start"
  ).split(" "),
);

/**
 * A one-line fix for a road to a moved file: the file it names isn't where the line says (or can't be found from there), but exactly one
 * file of that name is on the map.
 * -> { file, line, was, text, to } (the line as it is, the line fixed) or null.
 * @param {any} v @param {{ from: string, line: number, written: string, reason: string }} b
 */
export function fixFor(v, b) {
  if (!(b.reason === "missing" || b.reason === "unclear") || !v.lineAt) return null;
  const base = path.basename(
    String(b.written)
      .replace(/[#?].*$/, "")
      .replace(/\/+$/, ""),
  );
  if (!base || !/\.(md|markdown)$/i.test(base)) return null;
  v.byName ??= (() => {
    const m = new Map();
    for (const f of v.map.dots.keys()) {
      const k = path.basename(f);
      m.set(k, m.has(k) ? null : f);
    }
    return m;
  })();
  const to = v.byName.get(base);
  // Only a file it surely is: a distinctive name (handoff-checklist.md), or a common one (README.md) in a folder of the same name.
  const stem = base.replace(/\.(md|markdown)$/i, "");
  const sameFolder =
    to && path.basename(path.dirname(to)) === path.basename(path.dirname(String(b.written)));
  // A common name (README.md, SPEC.md) is many files' name, so it's a fix only in a folder of the same name; any other name, the one
  // file of that name on the map (permissions.md, which a length rule left out).
  if (!to || !(!COMMON_NAMES.has(stem.toLowerCase()) || sameFolder)) return null;
  const was = v.lineAt(b.from, b.line);
  if (!was || !was.includes(b.written)) return null;
  const block = blockOf(b.from, b.line);
  // The line as it is goes with it, so the page can still quote the sign it can't fix.
  if (block)
    return {
      cant: "managed",
      block,
      file: shown(b.from),
      line: b.line,
      was: was.trim(),
      to: shown(to),
      written: String(b.written),
    };
  const rel = /^[~/$]/.test(b.written)
    ? shown(to)
    : path.relative(path.dirname(b.from), to) || base;
  return {
    file: shown(b.from),
    line: b.line,
    was: was.trim(),
    text: was.replace(b.written, rel).trim(),
    to: shown(to),
    // The path as the sign wrote it, so the picture can say "it was messaging.md" under the file's new name.
    written: String(b.written),
  };
}

/**
 * How a file is named to a person: a library entry by the reference an agent loads it with (`rig context get openrig-user`),
 * never the install folder it happens to be served from; anything else under ~.
 * @param {any} v @param {string} file
 */
export function labelOf(v, file) {
  let best = null;
  for (const [ref, dir] of v.env?.context ?? []) {
    if (!(file === dir || file.startsWith(dir + path.sep))) continue;
    // The deepest folder that holds it, then the shortest name for it (a library entry is listed by its path and its name).
    if (
      !best ||
      dir.length > best.dir.length ||
      (dir.length === best.dir.length && ref.length < best.ref.length)
    )
      best = { ref, dir };
  }
  if (!best) return shown(file);
  const rest = file.slice(best.dir.length + 1);
  return `rig context get ${best.ref}${rest && rest !== "SKILL.md" ? ` (${rest})` : ""}`;
}

/**
 * A one-line fix for a sign that names an answer without a way in: the same line, with the way in written beside the name (the
 * library's `rig context get <ref>`, else the file's path from the sign's folder). Or why it can't be fixed here: the line isn't in a
 * file of this project (it comes with OpenRig or a skill, so it's changed where it comes from). -> { file, line, was, text, to } |
 * { cant, file, line } | null.
 * @param {any} v @param {{ file: string, line: number }} sign @param {string} target
 */
export function signFix(v, sign, target) {
  const from = sign.file.startsWith("~/") ? path.join(os.homedir(), sign.file.slice(2)) : sign.file;
  if (!reallyInside(from, v.roots))
    return { cant: "elsewhere", file: shown(from), line: sign.line };
  const block = blockOf(from, sign.line);
  if (block) return { cant: "managed", block, file: shown(from), line: sign.line };
  const was = v.lineAt?.(from, sign.line);
  const name = nameOf(target);
  if (!was || !was.includes(name)) return null;
  const label = labelOf(v, target);
  // A library entry by `rig context get <ref>`, or `<ref>/<file>` for a file inside it; anything else by its path from the sign's folder.
  const lib = /^rig context get (\S+)(?: \((.+)\))?$/.exec(label);
  const way = lib
    ? `rig context get ${lib[1]}${lib[2] ? `/${lib[2]}` : ""}`
    : path.relative(path.dirname(from), target);
  const text = was.includes(`\`${name}\``)
    ? was.replace(`\`${name}\``, `\`${name}\` (\`${way}\`)`)
    : was.replace(name, `${name} (\`${way}\`)`);
  return text === was
    ? null
    : { file: shown(from), line: sign.line, was: was.trim(), text: text.trim(), to: shown(target) };
}

/** Keeps the parse cache and the last read per agent, so a page, the agent beside it and a drift check share the work. */
export class Roads {
  constructor({ run = rigJson, runText = rigText } = {}) {
    this.run = run;
    this.runText = runText;
    this.cache = new Map();
    this.last = new Map();
  }

  /**
   * Read the roads for one agent. Either name the agent (Core 0.8.5+ says where it starts) or give start files and roots.
   * @param {{ session?: string, start?: string[], roots?: string[], bind?: Record<string,string> }} q
   */
  async read(q) {
    let start = q.start ?? [],
      told = [],
      bind = q.bind ?? {},
      cwd = null,
      runtime = null;
    if (q.session) {
      const s = await startOf(q.session, { run: this.run });
      if (!s.ok) return s;
      ({ cwd, runtime } = s);
      start = s.trailheads;
      told = s.told ?? [];
      bind = { ...s.bind, ...bind };
    }
    if (!start.length)
      return { ok: false, reason: "no-start", detail: "No file this agent reads first was found." };
    const topo = await topologyRoot({ runText: this.runText });
    const lib = await library({ run: this.run });
    // The project: from the agent's working folder, else from the deepest file it reads first (the home folder's CLAUDE.md is a
    // start file, never a root: the whole home folder isn't the project).
    const deepest = [...start].sort(
      (a, b) => b.split(path.sep).length - a.split(path.sep).length,
    )[0];
    const project = projectOf(cwd ?? path.dirname(deepest));
    const wide = (d) => d === path.sep || d === os.homedir();
    const roots = [
      ...new Set([
        ...(q.roots ?? []),
        project,
        ...(topo && bind.rig ? [path.join(topo, "rigs", bind.rig)] : []),
      ]),
    ].filter((d) => !wide(d));
    const skills = skillsFor(runtime, cwd);
    const vars = topo
      ? { "$(rig config get topology.root)": topo, $OPENRIG_HOME: path.dirname(topo) }
      : {};
    const map = scan({
      roots,
      extraFiles: start,
      skills,
      context: lib,
      available: new Set(skills.keys()),
      bind,
      vars,
      cache: this.cache,
    });
    // Each skill told at start: a road from the file it reads first, one step, the way the agent opens it.
    for (const f of told)
      map.roads.push({
        from: start[0],
        line: 0,
        written: path.basename(path.dirname(f)),
        kind: "skill",
        when: "Told this skill by its description when it starts; opening the skill reads the rest.",
        to: f,
        toKind: "file",
        reaches: [f],
      });
    for (const f of told)
      if (!map.dots.has(f))
        map.dots.set(f, { file: f, title: path.basename(path.dirname(f)), headings: [], bytes: 0 });
    const r = reach(map, start);
    const key = q.session ?? start.join("|");
    const at = new Date().toISOString();
    const prev = this.last.get(key) ?? null;
    this.last.set(key, { map, reach: r, at });
    const cache = this.cache;
    // Where the road stops before a file it doesn't reach: the nearest reached file that names it (its skill's or file's name) in a
    // line that gives no way in. That's the broken sign, the point where an agent would have had to already know.
    const sign = (abs) => {
      const name =
        path.basename(abs) === "SKILL.md"
          ? path.basename(path.dirname(abs))
          : path.basename(abs).replace(/\.(md|markdown)$/i, "");
      // Only a distinctive name makes a sign (a skill's folder, a named file); a common one (LEARNED, README, SPEC) is named everywhere.
      const skill = path.basename(abs) === "SKILL.md";
      if (!skill && !(name.includes("-") && name.length >= 8) && name.length < 12) return null;
      const re = new RegExp(
        `(^|[^A-Za-z0-9-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9-]|$)`,
      );
      const order = [...r.reached.entries()].sort((a, b) => a[1].step - b[1].step);
      for (const [file, at] of order) {
        const hit = cache.get(file)?.lines.find((l) => re.test(l.raw));
        if (hit)
          return {
            file: shown(file),
            title: map.dots.get(file)?.title ?? null,
            step: at.step,
            line: hit.line,
            when: hit.raw.trim().slice(0, 240),
          };
      }
      return null;
    };
    // What the scan resolved with, so a proposed road resolves the same way (roads-write.mjs).
    const env = { roots, skills, context: lib, available: new Set(skills.keys()), bind, vars };
    /** A road line as written (the parse cache keeps every line that might hold a road). */
    const lineAt = (file, line) => cache.get(file)?.lines.find((l) => l.line === line)?.raw ?? null;
    return { ok: true, key, at, roots, start, bind, map, reach: r, prev, sign, env, lineAt };
  }

  /** A read shaped for a page: counts, areas, dots (bounded), and the broken roads. @param {Awaited<ReturnType<Roads["read"]>>} v */
  static summary(v) {
    if (!v.ok) return v;
    const { map, reach: r } = v;
    const areas = new Map();
    const dots = [];
    for (const [file, d] of map.dots) {
      const at = r.reached.get(file);
      const area = areaOf(file, v.roots);
      const a = areas.get(area) ?? { area, reached: 0, dark: 0 };
      at ? a.reached++ : a.dark++;
      areas.set(area, a);
      const listed = at || a.dark <= DARK_PER_AREA;
      if (listed && dots.length < DOTS_MAX)
        dots.push({ file: shown(file), title: d.title, area, step: at ? at.step : null });
    }
    // Signs count only in files this agent reaches (a file no road reaches can't mislead it). A name it couldn't follow that is a
    // moved file (one file of that name is on the map) is a broken sign, with its fix.
    const onMap = (x) => r.reached.has(x.from);
    const u0 = unclear(map).filter(onMap);
    const moved = u0.filter((x) => fixFor(v, x));
    const b = [...broken(map).filter(onMap), ...moved];
    const u = u0.filter((x) => !moved.includes(x));
    return {
      ok: true,
      at: v.at,
      start: v.start.map(shown),
      counts: {
        files: map.dots.size,
        roads: map.roads.length,
        reached: r.reached.size,
        dark: r.unreached.length,
        broken: b.length,
        unclear: u.length,
        truncated: map.truncated,
      },
      areas: [...areas.values()].sort((x, y) => y.reached + y.dark - (x.reached + x.dark)),
      dots,
      broken: b.slice(0, BROKEN_MAX).map((x) => ({
        file: shown(x.from),
        label: labelOf(v, x.from),
        line: x.line,
        written: x.written,
        reason: x.reason === "unclear" ? "missing" : x.reason,
        when: x.when,
        fix: fixFor(v, x),
      })),
      tries: Roads.tries(v),
      // Names a line gives that couldn't be followed from anywhere: a separate, folded list, never called broken.
      unclear: u.slice(0, BROKEN_MAX).map((x) => ({
        file: shown(x.from),
        label: labelOf(v, x.from),
        line: x.line,
        written: x.written,
        fix: fixFor(v, x),
      })),
    };
  }

  /**
   * A few questions to start with, each checked against this agent's own roads: one it already knows (a heading in a file it reads
   * first), one it gets to (a titled file a few steps out), and one where a sign is broken but the long way works (a skill's name).
   * @param {Awaited<ReturnType<Roads["read"]>>} v
   */
  static tries(v) {
    if (!v.ok) return [];
    const plain = (t) => {
      const words = String(t ?? "")
        .trim()
        .split(/\s+/);
      return words.length >= 2 && words.length <= 6 && !/[\d@#/`_:()[\]|]/.test(t)
        ? t.trim()
        : null;
    };
    const reached = [...v.reach.reached.entries()].sort((a, b) => a[1].step - b[1].step);
    const want = [];
    // Already knows: a heading in a file it reads first.
    for (const [file, at] of reached) {
      if (at.step !== 0) break;
      for (const h of v.map.dots.get(file)?.headings ?? [])
        if (h.level >= 2 && plain(h.text)) want.push(["knows", plain(h.text)]);
    }
    // Gets there: a titled file two or three steps out.
    for (const [file, at] of reached)
      if (at.step >= 2 && at.step <= 3 && plain(v.map.dots.get(file)?.title))
        want.push(["reached", plain(v.map.dots.get(file).title)]);
    // The long way: a skill a few steps out that a nearer line names without a way in.
    for (const [file, at] of reached
      .filter(([f, a]) => path.basename(f) === "SKILL.md" && a.step >= 2)
      .slice(0, 40)) {
      const sg = v.sign(file);
      const title = plain(v.map.dots.get(file)?.title);
      if (sg && sg.step + 1 < at.step && title) want.push(["long-way", title]);
    }
    const out = [];
    for (const kind of ["knows", "reached", "long-way"]) {
      for (const [k, words] of want.filter((x) => x[0] === kind).slice(0, 4)) {
        if (Roads.ask(v, words).verdict === k) {
          // A title as written: lowering its first letter turned a name into "rig Architect".
          out.push(words);
          break;
        }
      }
    }
    return out;
  }

  /** One road to a file, stop by stop. @param {Awaited<ReturnType<Roads["read"]>>} v @param {string} file */
  static ride(v, file) {
    if (!v.ok) return v;
    const abs = file.startsWith("~/") ? path.join(os.homedir(), file.slice(2)) : file;
    const stops = ride(v.reach, abs);
    const sign = v.sign ? v.sign(abs) : null;
    const signOut = sign
      ? {
          ...sign,
          label: labelOf(
            v,
            sign.file.startsWith("~/") ? path.join(os.homedir(), sign.file.slice(2)) : sign.file,
          ),
        }
      : null;
    if (!stops)
      return {
        ok: true,
        reached: false,
        file: shown(abs),
        label: labelOf(v, abs),
        title: v.map.dots.get(abs)?.title ?? null,
        sign: signOut,
      };
    return {
      ok: true,
      reached: true,
      stops: stops.map((s) => ({
        file: shown(s.file),
        label: labelOf(v, s.file),
        title: v.map.dots.get(s.file)?.title ?? null,
        step: s.step,
        via: s.via
          ? { from: shown(s.via.from), line: s.via.line, written: s.via.written, when: s.via.when }
          : null,
      })),
      // A shorter sign that names it but gives no way in, nearer the start than the road that works: "the sign is broken; the long
      // way works", never on its own a reason to call the road broken.
      ...(signOut && signOut.step + 1 < stops.length - 1 ? { shorter: signOut } : {}),
    };
  }

  /**
   * What answers some words, best first. An answer is a line in a file the agent already reads, or a file whose name, title or headings
   * match; either must carry most of the question's weight (COVER_MIN; rare words weigh most), so a question about something nobody
   * wrote down finds nothing rather than a near miss. A file that is itself the answer beats a line that only names it, and of answers
   * nearly as good as the best (NEARER), the one nearest the start wins: an answer in its first file means it already knows.
   * @param {Awaited<ReturnType<Roads["read"]>>} v @param {string} words
   */
  static find(v, words) {
    if (!v.ok) return v;
    const terms = termsOf(words);
    if (!terms.length) return { ok: false, reason: "bad-request", detail: "say what to look for" };
    const X = indexOf(v);
    // A word in more than half of what it reads ("agent", "rig" on an OpenRig team) tells nothing apart: it weighs nothing, unless
    // every word of the question is that common.
    const rarity = (t) => Math.log((X.n + 1) / ((X.df.get(t) ?? 0) + 0.5));
    const common = (t) => (X.df.get(t) ?? 0) > X.n / 2;
    const allCommon = terms.every(common);
    const idf = (t) => (!allCommon && common(t) ? 0 : rarity(t));
    const total = terms.reduce((sum, t) => sum + idf(t), 0) || 1;
    const cover = (set) => terms.reduce((sum, t) => sum + (set.has(t) ? idf(t) : 0), 0) / total;
    const has = (set) => terms.filter((t) => set.has(t)).length;
    // Whether a line's words that matter sit close together: a loose match ("stop" early in a line, "ask" late) is only maybe the answer.
    const strong = terms.filter((t) => idf(t) > 0);
    const tight = (text) => {
      const seq = tokensOf(text);
      const want = strong.filter((t) => seq.includes(t));
      if (want.length <= 1) return true;
      let span = Infinity;
      for (let i = 0; i < seq.length; i++) {
        if (!want.includes(seq[i])) continue;
        const seen = new Set();
        for (let j = i; j < seq.length && j - i < span; j++) {
          if (want.includes(seq[j])) seen.add(seq[j]);
          if (seen.size === want.length) {
            span = j - i + 1;
            break;
          }
        }
      }
      return span <= Math.max(5, want.length + 3);
    };
    const asked = String(words ?? "")
      .trim()
      .toLowerCase();
    const lines = [];
    for (const f of X.files) {
      let best = null;
      for (let i = 0; i < f.toks.length; i++) {
        const c = cover(f.toks[i]);
        if (c >= COVER_MIN && (!best || c > best.cover + 1e-9))
          best = {
            cover: c,
            has: has(f.toks[i]),
            line: i + 1,
            text: f.lines[i].trim().slice(0, 240),
            full: f.lines[i],
          };
        else if (best && Math.abs(c - best.cover) < 1e-9 && has(f.toks[i]) > best.has)
          best = {
            cover: c,
            has: has(f.toks[i]),
            line: i + 1,
            text: f.lines[i].trim().slice(0, 240),
            full: f.lines[i],
          };
      }
      if (best) lines.push({ file: f.file, step: f.step, ...best });
    }
    // A file is the answer by its name or title; a heading is a line like any other (in a file no road reaches, it's the only line
    // read, since that file's text isn't on the agent's way).
    const names = [];
    for (const [file, d] of v.map.dots) {
      const name = nameOf(file);
      const step = v.reach.reached.get(file)?.step ?? null;
      const own = new Set(tokensOf(`${name} ${d.title ?? ""}`));
      const c = name.toLowerCase() === asked ? 1.01 : cover(own);
      if (c >= COVER_MIN) names.push({ file, step, cover: c, has: has(own) });
      if (step !== null) continue;
      let best = null;
      for (const h of d.headings) {
        const ht = new Set(tokensOf(h.text));
        const hc = cover(ht);
        if (hc >= COVER_MIN && (!best || hc > best.cover + 1e-9))
          best = { file, step, cover: hc, has: has(ht), line: h.line, text: h.text.slice(0, 240) };
      }
      if (best) lines.push(best);
    }
    // One pool: of the answers nearly as good as the best (NEARER), the one nearest the start comes first, so an answer in a file it
    // reads first means it already knows. Words that name a file exactly make that file the answer (a line that only names it is a sign).
    // A line that names a file which matches as well itself is a road or a sign to it, not the answer: the file is.
    const distinctive = (f) => {
      const n = nameOf(f);
      return (
        path.basename(f) === "SKILL.md" || (n.includes("-") && n.length >= 8) || n.length >= 12
      );
    };
    // So is a line whose written path leads to another file that answers as well ("Questions about permission prompts: `notes/x.md`"):
    // a start file's pointer is a road one step out, never "it already knows".
    const answers = [...lines, ...names];
    const pointsTo = (x) =>
      refsIn(x.full ?? x.text ?? "")
        .filter((r) => r.kind === "path" || r.kind === "link")
        .some((r) => {
          const w = r.written.replace(/#.*$/, "");
          const to = [path.dirname(x.file), ...v.roots].map((d) => path.resolve(d, w));
          return answers.some(
            (y) => y.file !== x.file && y.cover >= x.cover && to.includes(y.file),
          );
        });
    const mentions = (x) =>
      pointsTo(x) ||
      names.some(
        (n) =>
          n.file !== x.file &&
          n.cover >= x.cover &&
          distinctive(n.file) &&
          (x.text ?? "").toLowerCase().includes(nameOf(n.file).toLowerCase()),
      );
    const all = [...lines.filter((x) => !mentions(x)), ...names];
    const best = all.reduce((m, x) => Math.max(m, x.cover), 0);
    const exact = all.filter((x) => x.cover > 1);
    const rest = all.filter((x) => x.cover <= 1);
    // Nearest first; then the better match; then more of the words asked; then a heading (a section about it) before a passing mention; then the shorter line.
    const heading = (x) => (x.line && (/^#/.test(x.text ?? "") || x.step === null) ? 0 : 1);
    const near = (a, b) =>
      (a.step ?? 99) - (b.step ?? 99) ||
      b.cover - a.cover ||
      (b.has ?? 0) - (a.has ?? 0) ||
      heading(a) - heading(b) ||
      (a.text?.length ?? 0) - (b.text?.length ?? 0);
    const bar = Math.min(best, 1) * NEARER;
    // A loose line (its words far apart: only maybe the answer) comes after every close answer as good, however near it is: on a real
    // install the library one step out is full of long lines carrying any two words, and nearest-first let one hide the real answer.
    const loose = (x) => !!x.line && heading(x) === 1 && !tight(x.full ?? x.text ?? "");
    const ranked = [
      ...exact.sort(near),
      ...rest.filter((x) => x.cover >= bar && !loose(x)).sort(near),
      ...rest.filter((x) => x.cover >= bar && loose(x)).sort(near),
      ...rest.filter((x) => x.cover < bar).sort((a, b) => b.cover - a.cover),
    ];
    const seen = new Set();
    const hits = [];
    for (const x of ranked) {
      if (seen.has(x.file)) continue;
      seen.add(x.file);
      hits.push({
        file: shown(x.file),
        label: labelOf(v, x.file),
        title: v.map.dots.get(x.file)?.title ?? null,
        step: x.step,
        score: Math.round(x.cover * 100) / 100,
        ...(x.line
          ? {
              line: x.line,
              // The whole line (up to 600 characters), so a person can judge it and every word asked about can be lit.
              text: x.full ? x.full.trim().slice(0, 600) : x.text,
              tight: /^#/.test(x.text ?? "") || x.step === null || tight(x.full ?? x.text ?? ""),
            }
          : {}),
      });
      if (hits.length >= 30) break;
    }
    return { ok: true, terms, hits };
  }

  /**
   * One question, answered the way a person reads it: what the agent would find and how it gets there, as one verdict.
   * - knows: the answer is in a file it reads first;
   * - reached: it gets there in N steps;
   * - long-way: a sign nearer the start names it but gives no way in, and a longer road works;
   * - sign-broken: no road gets there, and a file it reads names it without a way in (with a one-line fix when the file only moved);
   * - maybe: the best match is a line whose words are far apart, so it's shown as a possible answer, never a confident one;
   * - none: nothing it can reach, nor anything written, answers it (or something written does, but nothing leads there).
   * Never "broken" without a sign that names the answer.
   * @param {Awaited<ReturnType<Roads["read"]>>} v @param {string} words
   */
  static ask(v, words) {
    const f = Roads.find(v, words);
    if (!f.ok) return f;
    const hit = f.hits[0];
    if (!hit) return { ok: true, verdict: "none", terms: f.terms, answer: null, stops: [] };
    const r = Roads.ride(v, hit.file);
    if (!r.ok) return r;
    const abs = (x) => (x.startsWith("~/") ? path.join(os.homedir(), x.slice(2)) : x);
    const answer = { ...hit, ...(hit.text ? { marks: marksOf(hit.text, f.terms) } : {}) };
    // A loose match in a line is shown as what it is: maybe the answer, with the line, never a confident verdict. So is one word
    // found in the middle of a sentence ("coffee"): only a heading or a file's own name makes a one-word question sure.
    const oneWord = f.terms.length === 1 && hit.text && !/^#/.test(hit.text);
    if (hit.text && (hit.tight === false || oneWord))
      return {
        ok: true,
        verdict: "maybe",
        loose: oneWord ? "one-word" : "apart",
        terms: f.terms,
        answer,
        stops: r.reached ? r.stops : [],
        steps: r.reached ? r.stops.length - 1 : null,
      };
    if (r.reached) {
      const steps = r.stops.length - 1;
      if (r.shorter) {
        const toSign = Roads.ride(v, r.shorter.file);
        return {
          ok: true,
          verdict: "long-way",
          terms: f.terms,
          answer,
          stops: r.stops,
          sign: r.shorter,
          signStops: toSign.ok && toSign.reached ? toSign.stops : [],
          steps,
          fix: signFix(v, r.shorter, abs(hit.file)),
        };
      }
      return {
        ok: true,
        verdict: steps === 0 ? "knows" : "reached",
        terms: f.terms,
        answer,
        stops: r.stops,
        steps,
      };
    }
    const target = abs(hit.file);
    // A road that points where the file used to be, from a file it reads: that's the sign, with its one-line fix. Else the nearest
    // line that names it without a way in.
    const fixes = v.map.roads
      .filter((b) => b.reason && v.reach.reached.has(b.from))
      .map((b) => ({ b, fx: fixFor(v, b) }))
      .filter((x) => x.fx && abs(x.fx.to) === target)
      .sort((x, y) => v.reach.reached.get(x.b.from).step - v.reach.reached.get(y.b.from).step);
    const fixed = fixes[0] ?? null;
    const sign = fixed
      ? {
          file: shown(fixed.b.from),
          label: labelOf(v, fixed.b.from),
          title: v.map.dots.get(fixed.b.from)?.title ?? null,
          step: v.reach.reached.get(fixed.b.from).step,
          line: fixed.b.line,
          when: fixed.fx.was,
        }
      : r.sign;
    const near = sign ? Roads.ride(v, sign.file) : null;
    const stops = near?.ok && near.reached ? near.stops : [];
    if (sign)
      return {
        ok: true,
        verdict: "sign-broken",
        terms: f.terms,
        answer,
        stops,
        sign,
        fix: fixed?.fx ?? null,
      };
    return { ok: true, verdict: "none", terms: f.terms, answer, stops: [] };
  }
}
