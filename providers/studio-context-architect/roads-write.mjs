// Building a road: one line added to one Markdown file, telling an agent when to read another and where it is. Context Architect proposes
// it (or the agent beside the app writes it), shows the line and what it would bring onto the agent's map, and writes it only when a person
// accepts. Apply checks the file is as it was when the road was proposed; undo puts the file back as it was before, if nobody changed it
// since. "Build me the roads" is the same, many at once: the missing roads worth building (gaps), each checked (proposeMany), written
// together on one Accept, each file checked (applyMany), and one Undo for them all (undoMany). Nothing else here writes.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fixFor, signFix } from "./roads-read.mjs";
import { ARCHITECT_SEAT, ASK_ROAD } from "./architect.mjs";
import {
  broken,
  fill,
  inside,
  managedBlockAfter,
  managedBlockAt,
  reach,
  realPath,
  refsIn,
  resolve,
  shown,
  unclear,
} from "./roads.mjs";

/** The longest road line, and how many proposals are kept. */
export const LINE_MAX = 400;
const KEEP = 200;
/** The most roads checked or written in one go. */
export const MANY_MAX = 60;
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const abs = (f) =>
  typeof f === "string" && f.startsWith("~/") ? path.join(os.homedir(), f.slice(2)) : f;

/**
 * A first road to suggest toward a file no road reaches: in the file whose line names it without a way in (the sign), right after that
 * line; else at the end of the agent's first file inside the project (a role's guidance comes with OpenRig, so a road can't go there).
 * Between two files of the project the road is written from the road's own folder, so it holds in every copy of the project. The words
 * say when to read it and how; the person (or the agent) can change them.
 * @param {{ start: string[], roots?: string[], map: any }} v @param {string} target @param {{ file: string, line: number } | null} sign
 * @param {string | null} [home] the file it goes at the end of, in place of the first file inside the project
 */
export function suggest(v, target, sign, home = null) {
  const t = abs(target);
  const title = v.map.dots.get(t)?.title ?? path.basename(t);
  const roots = v.roots ?? [];
  const file = sign
    ? abs(sign.file)
    : (home ?? v.start.find((f) => inside(f, roots)) ?? v.start[0]);
  const where =
    inside(t, roots) && inside(file, roots)
      ? path.relative(path.dirname(file), t)
      : t.replace(os.homedir(), "~");
  const way =
    path.basename(t) === "SKILL.md"
      ? `load the \`${path.basename(path.dirname(t))}\` skill: \`${where}\``
      : `read \`${where}\``;
  // The title leads, as written (a name keeps its capitals), then how to get there: "- Release steps: read `docs/RELEASE-STEPS.md`."
  return { file, afterLine: sign ? sign.line : null, text: `- ${title}: ${way}.` };
}

/** What one road line reaches on this read's map: the files its references resolve to. */
function reachesOf(v, file, text) {
  const out = new Set();
  for (const ref of refsIn(fill(text, v.env))) {
    const r = resolve(ref, file, { ...v.env, bases: v.roots });
    if (!r || r.reason || !r.to) continue;
    if (r.kind === "file" && v.map.dots.has(r.to)) out.add(r.to);
    else if (r.kind === "folder")
      for (const f of v.map.dots.keys()) if (path.dirname(f) === r.to) out.add(f);
  }
  return [...out];
}

/** A file's text, only when it's UTF-8 (a road is written as text: anything else would be changed by the write), else null. @param {Buffer} buf */
const utf8 = (buf) => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return null;
  }
};
/** Write a file whole, by a temporary file and a rename, keeping its mode; the temporary file never stays. @param {string} file @param {string} text @param {number} mode */
function writeWhole(file, text, mode) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

/** The most roads "Build me the roads" proposes at once, and how many places it weighs to choose them. */
export const GAPS_MAX = 30;
const WEIGH_MAX = 400;
/** A folder's own index, in the order a person would look for it (never an agent's startup file: that's another agent's guidance). */
const INDEX = ["readme.md", "index.md", "spec.md", "overview.md"];
/** A folder named for one day (run-20200101) is the record of one run, not a place an agent keeps coming back to. */
const DATED = /(^|[^0-9])20[0-9]{6}([^0-9]|$)/;
const isMd = (f) => /\.(md|markdown)$/i.test(f);
/** A name worth a sign: a skill, or a distinctive file name (handoff-checklist.md), never a common one (README, SPEC). @param {string} f */
const distinctive = (f) => {
  if (path.basename(f) === "SKILL.md") return true;
  const n = path.basename(f).replace(/\.(md|markdown)$/i, "");
  return (n.includes("-") && n.length >= 8) || n.length >= 12;
};

/** Each file's roads out, once per read. @param {any} v */
const outOf = (v) => {
  if (v.out) return v.out;
  const out = new Map();
  for (const r of v.map.roads) {
    if (!r.reaches?.length) continue;
    if (!out.has(r.from)) out.set(r.from, []);
    out.get(r.from).push(r);
  }
  return (v.out = out);
};
/** What a road to t would newly bring onto the map: t and everything its roads reach that isn't on it yet. */
function newly(out, t, have) {
  const got = new Set();
  if (have.has(t)) return got;
  got.add(t);
  const todo = [t];
  while (todo.length) {
    const f = /** @type {string} */ (todo.pop());
    for (const r of out.get(f) ?? [])
      for (const to of r.reaches)
        if (!have.has(to) && !got.has(to)) {
          got.add(to);
          todo.push(to);
        }
  }
  return got;
}

/**
 * Where a road toward t goes when no line names it: the nearest reached Markdown file inside the project, in t's own folder or the
 * nearest folder above it (that folder's index first), else the agent's first file inside the project.
 * @param {any} v @param {string} t
 */
export function homeFor(v, t) {
  v.byDir ??= (() => {
    const m = new Map();
    for (const [f, at] of v.reach.reached)
      if (isMd(f) && inside(f, v.roots)) {
        const d = path.dirname(f);
        if (!m.has(d)) m.set(d, []);
        m.get(d).push({ f, step: at.step });
      }
    return m;
  })();
  for (let d = path.dirname(t); inside(d, v.roots); d = path.dirname(d)) {
    const here = v.byDir.get(d) ?? [];
    const rank = (x) => {
      const i = INDEX.indexOf(path.basename(x.f).toLowerCase());
      return i < 0 ? INDEX.length : i;
    };
    const best = here.sort((a, b) => rank(a) - rank(b) || a.step - b.step)[0];
    if (best) return best.f;
    if (v.roots.includes(d) || d === path.dirname(d)) break;
  }
  return v.start.find((f) => inside(f, v.roots)) ?? null;
}

/**
 * The missing roads most worth building for one agent, at most max, most useful first:
 * - a sign to a moved file (one line names a file that isn't there, and exactly one file of that name is on the map): the line fixed;
 * - a sign that names a file without a way in: the same line, with the way in written beside the name;
 * - a place no road reaches: a road to its folder's index (or a skill of the project), at the end of the nearest reached file above it;
 *   never another agent's startup file, nor a folder named for one day (the record of one run).
 * Each is weighed by what it newly brings onto the map, and chosen one at a time against what the ones before it already brought, so two
 * don't bring the same files. A fixed sign is kept even when its file is reached another way: it points nowhere as it is. Nothing is
 * written or kept here; each still goes through propose.
 * -> { ok, roads: [{ kind, file, afterLine, replaceLine, text, was?, to, title, gained, why, tick? }], counts } (tick false: offered unticked)
 * @param {any} v a Roads read @param {{ max?: number }} [o]
 */
export function gaps(v, { max = GAPS_MAX, ask = false } = {}) {
  if (!v?.ok) return v ?? { ok: false, reason: "bad-request", detail: "read the roads first" };
  const out = outOf(v);
  const reached = v.reach.reached;
  const title = (f) =>
    v.map.dots.get(f)?.title ?? path.basename(f).replace(/\.(md|markdown)$/i, "");
  /** @type {any[]} */
  const cands = [];
  const lines = new Set();
  const targets = new Set();
  const roots = v.roots.map(realPath);
  const add = (c) => {
    const at = `${c.file}:${c.replaceLine ?? "end"}`;
    if (targets.has(c.to) || (c.replaceLine && lines.has(at))) return;
    // Only what propose would take: a line inside the project as it really is, one line of a road's length.
    if (!inside(realPath(c.file), roots) || !c.text || c.text.length > LINE_MAX) return;
    // A line propose would refuse as unsafe (a comment or block marker, a fence, a direction mark) never takes a place in the list.
    if (UNSAFE.test(c.text) || /[\r\n]/.test(c.text)) return;
    // And it leads somewhere on the map: a line propose would refuse isn't offered.
    if (!reachesOf(v, c.file, c.text.trim()).length) return;
    if (c.replaceLine) lines.add(at);
    targets.add(c.to);
    cands.push(c);
  };
  // Signs to moved files, in files the agent reads.
  for (const b of [...broken(v.map), ...unclear(v.map)]) {
    if (!reached.has(b.from)) continue;
    const fx = fixFor(v, b);
    if (!fx?.text) continue;
    add({
      kind: "fix",
      file: b.from,
      replaceLine: b.line,
      text: fx.text,
      was: fx.was,
      to: abs(fx.to),
      // Surely the moved file (sureMove) is ticked; a name alone, ./x.md or a folder that isn't here is offered as a guess, unticked.
      ...(sureMove(b.from, String(b.written), v.roots)
        ? {
            why: `It points to ${path.basename(String(b.written).replace(/[#?].*$/, ""))}, which moved.`,
          }
        : {
            tick: false,
            why: `It names ${path.basename(String(b.written).replace(/[#?].*$/, ""))}, and the only file of that name is ${shown(abs(fx.to)).split("/").slice(-2).join("/")}. Tick it if that's the one.`,
          }),
    });
  }
  // Signs that name a file and give no way in, and the places nothing reaches.
  const dark = v.reach.unreached;
  for (const t of dark.filter(distinctive).slice(0, WEIGH_MAX / 2)) {
    const sg = v.sign?.(t);
    if (!sg) continue;
    // The name on its own in the line, not a piece of a path or a command (".../rigs/<rig>/..." doesn't name the rigs skill).
    const name =
      path.basename(t) === "SKILL.md"
        ? path.basename(path.dirname(t))
        : path.basename(t).replace(/\.(md|markdown)$/i, "");
    const alone = new RegExp(
      `(^|[\\s\`'"(\\[*_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([\\s\`'".,:;!?)\\]*_]|$)`,
    );
    if (!alone.test(sg.when)) continue;
    const fx = signFix(v, sg, t);
    if (!fx?.text) continue;
    add({
      kind: "sign",
      file: abs(fx.file),
      replaceLine: fx.line,
      text: fx.text,
      was: fx.was,
      to: t,
      why: `It names ${title(t)} but doesn't say where it is.`,
    });
  }
  // A place: its folder's index, else a skill of the project; the folders with the most unreached files first.
  const byDir = new Map();
  for (const f of dark)
    if (isMd(f) && inside(f, v.roots)) {
      const d = path.dirname(f);
      if (!byDir.has(d)) byDir.set(d, []);
      byDir.get(d).push(f);
    }
  // A file's folders below the root it's in (a dated root's own name doesn't count against it).
  const within = (f) => {
    const r = v.roots.filter((x) => inside(f, [x])).sort((a, b) => b.length - a.length)[0] ?? "";
    return path.dirname(f).slice(r.length);
  };
  const places = [...byDir.entries()].sort((a, b) => b[1].length - a[1].length);
  for (const [, files] of places) {
    if (cands.length >= WEIGH_MAX) break;
    const idx = files
      .filter(
        (f) =>
          (INDEX.includes(path.basename(f).toLowerCase()) || path.basename(f) === "SKILL.md") &&
          !DATED.test(within(f)),
      )
      // A folder's own index first, in INDEX's order; a skill only when the folder has no index.
      .sort((a, b) => indexRank(a) - indexRank(b))[0];
    if (!idx) continue;
    const home = homeFor(v, idx);
    if (!home) continue;
    const s = suggest(v, idx, null, home);
    add({
      kind: "road",
      file: s.file,
      afterLine: null,
      text: s.text,
      to: idx,
      why: `Nothing this agent reads leads to ${within(idx).replace(/^\//, "") || shown(path.dirname(idx))} yet.`,
    });
  }
  // Most useful first, each weighed against the ones already chosen.
  const have = new Set(reached.keys());
  for (const c of cands) c.gained = newly(out, c.to, have).size;
  const picked = [];
  const left = [...cands];
  while (left.length && picked.length < max) {
    left.sort((a, b) => b.gained - a.gained || (a.kind === "fix" ? -1 : b.kind === "fix" ? 1 : 0));
    const c = left.shift();
    const g = newly(out, c.to, have);
    if (g.size < c.gained) {
      c.gained = g.size;
      left.push(c);
      continue;
    }
    if (!g.size && c.kind !== "fix") continue;
    for (const f of g) have.add(f);
    picked.push(c);
  }
  // While the architect runs: how to reach it, at the end of the agent's first file inside the project, once (a file that already names
  // it gets none). It brings no file onto the map; it's how any agent asks where something is, or says a road looks broken.
  if (ask && picked.length < max) {
    // Inside the project where it really is (through any link), as propose checks it: a startup file linked to outside isn't offered.
    const roots = (v.roots ?? []).map(realPath);
    const home = v.start.find((f) => inside(realPath(f), roots));
    let text = null;
    try {
      if (home) text = fs.readFileSync(home, "utf8");
    } catch {
      // Unreadable now: no road offered into it.
    }
    if (home && text !== null && !text.includes(ARCHITECT_SEAT))
      picked.push({
        kind: "ask",
        file: home,
        afterLine: null,
        text: ASK_ROAD(ARCHITECT_SEAT),
        to: null,
        gained: 0,
        why: "How this agent reaches the architect, when it's lost or finds a road that looks broken.",
      });
  }
  return {
    ok: true,
    roads: picked.map((c) => ({
      kind: c.kind,
      file: shown(c.file),
      afterLine: c.replaceLine ? null : (c.afterLine ?? null),
      replaceLine: c.replaceLine ?? null,
      text: c.text,
      ...(c.was ? { was: c.was } : {}),
      to: c.to ? shown(c.to) : null,
      title: c.to ? title(c.to) : "the architect",
      gained: c.gained,
      why: c.why,
      ...(c.tick === false ? { tick: false } : {}),
    })),
    counts: { files: v.map.dots.size, reached: reached.size, weighed: cands.length },
  };
}

/**
 * Whether a fix that rewrites the path a line wrote is surely the moved file (ticked): the path names a folder, and the nearest folder on
 * it that's still there is inside the project but isn't the line's own folder ("../../notes/old/x.md" with notes/ there). A name alone
 * ("FORMAT.md"), "./x.md", or a folder that doesn't exist from here ("vendor-repo/x.md", another checkout) is a guess, offered unticked.
 * @param {string} from the file the line is in @param {string} written the path as the line wrote it @param {string[]} roots
 */
export function sureMove(from, written, roots) {
  const w = String(written ?? "").replace(/[#?].*$/, "");
  if (!w.includes("/")) return false;
  const base = w.startsWith("~/")
    ? path.join(os.homedir(), w.slice(2))
    : path.isAbsolute(w)
      ? w
      : path.resolve(path.dirname(from), w);
  let d = path.dirname(base);
  // The nearest existing folder: a file of that name on the way (old.md beside the source) isn't one.
  const isDir = (x) => {
    try {
      return fs.statSync(x).isDirectory();
    } catch {
      return false;
    }
  };
  while (!isDir(d) && d !== path.dirname(d)) d = path.dirname(d);
  return inside(realPath(d), roots.map(realPath)) && realPath(d) !== realPath(path.dirname(from));
}
/** Why a file couldn't be written, in a person's words: an error code means nothing to them. @param {any} error */
const unwritable = (error) => {
  const why = {
    EACCES: "there's no permission to change it",
    EPERM: "there's no permission to change it",
    EROFS: "it's on a read-only disk",
    ENOSPC: "the disk is full",
  }[error?.code];
  return `That file couldn't be written${why ? ` (${why})` : ""}`;
};

/** Where a file ranks as a folder's way in: an index by INDEX's order, then a skill. @param {string} f */
const indexRank = (f) => {
  const i = INDEX.indexOf(path.basename(f).toLowerCase());
  return i < 0 ? INDEX.length : i;
};
/** Text a road line may not carry: a comment or OpenRig block marker, a code fence (``` or ~~~), or a direction mark (it would change how
 *  the file reads). */
const UNSAFE = /<!--|-->|```|~~~|MANAGED BLOCK|[\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
/** The front matter's last line (1-based), or 0 when the file has none. @param {string[]} lines */
const frontMatterEnd = (lines) => {
  if ((lines[0] ?? "").replace(/\r$/, "").trim() !== "---") return 0;
  const i = lines.findIndex((l, k) => k > 0 && l.replace(/\r$/, "").trim() === "---");
  return i > 0 ? i + 1 : 0;
};
/** Insert or replace one line, keeping the file's line endings: a line added after a last line with no newline in a CRLF file ends that
 *  line with \r rather than leaving a stray one on the new line. @param {string[]} lines @param {number} k @param {boolean} replace */
function place(lines, k, replace, text, crlf) {
  if (replace) {
    lines.splice(k, 1, text + (lines[k].endsWith("\r") ? "\r" : ""));
    return;
  }
  if (crlf && k === lines.length && k > 0 && !lines[k - 1].endsWith("\r")) {
    lines[k - 1] += "\r";
    lines.splice(k, 0, text);
    return;
  }
  lines.splice(k, 0, text + (crlf ? "\r" : ""));
}

export class Proposals {
  constructor() {
    this.all = new Map();
  }

  /** Keep a proposal. Only open proposals count toward KEEP, and past it the oldest open one goes: a written one always stays, so its Undo
   *  always works, and a list of up to MANY_MAX roads never pushes out its own proposals however many were written before. */
  keep(p) {
    this.all.set(p.id, p);
    const open = [...this.all].filter(([, q]) => !q.applied);
    for (const [id] of open.slice(0, Math.max(0, open.length - KEEP))) this.all.delete(id);
  }

  /**
   * Check a road and keep it as a proposal: the file is UTF-8 Markdown really inside the read's roots (resolved, and through any link,
   * which is where it's written, so a linked startup file stays a link), the line is one line, outside any OpenRig managed block, and it
   * reaches at least one file on the map. -> { ok, id, file, afterLine, text, reaches, gained } (gained: files newly on the agent's map
   * with it) or why not. With replaceLine, the road takes that line's place (a fix to a sign that points nowhere), keeping its indent.
   * @param {any} v a Roads read @param {{ file: string, afterLine?: number | null, replaceLine?: number | null, text: string }} p
   */
  propose(v, p) {
    if (!v?.ok) return v ?? { ok: false, reason: "bad-request", detail: "read the roads first" };
    const asked = abs(String(p?.file ?? ""));
    const file = realPath(asked);
    const bad = {
      ok: false,
      reason: "bad-request",
      detail: "a road goes in a Markdown file inside the project",
    };
    if (
      !/\.(md|markdown)$/i.test(file) ||
      !inside(file, v.roots.map(realPath)) ||
      !fs.existsSync(file)
    )
      return bad;
    const typed = String(p?.text ?? "").trim();
    if (UNSAFE.test(typed))
      return {
        ok: false,
        reason: "bad-request",
        detail:
          "A road is a plain line: no comment or block markers, code fences or direction marks.",
      };
    if (!typed || typed.length > LINE_MAX || /[\r\n]/.test(typed))
      return {
        ok: false,
        reason: "bad-request",
        detail: `a road is one line of at most ${LINE_MAX} characters`,
      };
    const content = utf8(fs.readFileSync(file));
    // A BOM belongs to the file, not to its first line: it's set apart, so line 1 and "before line 1" mean the text.
    if (content === null)
      return {
        ok: false,
        reason: "bad-request",
        detail: "That file isn't UTF-8 text, so a road isn't written into it.",
      };
    const lines = content.replace(/^\uFEFF/, "").split("\n");
    const after = p.afterLine == null ? null : Number(p.afterLine);
    if (after !== null && !(Number.isInteger(after) && after >= 0 && after <= lines.length))
      return { ok: false, reason: "bad-request", detail: "that line isn't in the file" };
    const replace = p.replaceLine == null ? null : Number(p.replaceLine);
    if (
      replace !== null &&
      !(Number.isInteger(replace) && replace >= 1 && replace <= lines.length && after === null)
    )
      return { ok: false, reason: "bad-request", detail: "that line isn't in the file" };
    // Never inside an OpenRig managed block, nor on one of its markers: OpenRig owns that text (managedBlockAt), so a road written there
    // wouldn't last. Replacing line N: N's block. Adding after line N (or at the end): the block still open after N.
    const block =
      replace !== null
        ? managedBlockAt(lines, replace)
        : managedBlockAfter(lines, after ?? lines.length);
    if (block)
      return {
        ok: false,
        reason: "managed",
        detail: `That line is in the block OpenRig writes from ${block}, so it has to be fixed there.`,
      };
    // Never in a file's front matter (a skill's name and description sit there, and a line in it breaks the file).
    const fm = frontMatterEnd(lines);
    if (fm && ((replace !== null && replace <= fm) || (after !== null && after < fm)))
      return {
        ok: false,
        reason: "bad-request",
        detail: "That's in the file's front matter, at its top. Put the road after it.",
      };
    // A road already there changes nothing: the same line added again, or a line replaced with what it already says.
    const same = (/** @type {string} */ l) => l.replace(/\r$/, "").trim() === typed;
    if (replace !== null ? same(lines[replace - 1]) : lines.some(same))
      return {
        ok: false,
        reason: "bad-request",
        detail:
          replace !== null ? "That line already says this." : "That line is already in this file.",
      };
    // A replaced line keeps its indent (a nested list item stays nested); either way the file's own line ending is kept.
    const text = replace !== null ? (/^[ \t]*/.exec(lines[replace - 1])?.[0] ?? "") + typed : typed;
    // Roads resolve from the file as the map knows it (the real path is only where it's written, and what "inside" is decided on).
    const from = v.map.dots.has(asked) ? asked : file;
    // The one line that leads to no file and is still a road: how to reach the app's own architect (gaps' `ask` road), exactly as
    // written. It brings nothing onto the map, so it isn't weighed with the others.
    const ask = typed === ASK_ROAD(ARCHITECT_SEAT);
    // It's only ever added: in place of another line it could take a road away while saying it brings nothing.
    if (ask && replace !== null)
      return {
        ok: false,
        reason: "bad-request",
        detail:
          "The line that says how to reach the architect is added, never put in place of another line.",
      };
    const reaches = ask ? [] : reachesOf(v, from, typed);
    if (!reaches.length && !ask)
      return {
        ok: false,
        reason: "no-road",
        detail:
          "That line doesn't lead to any file on the map. Name the file, or `rig context get` its entry.",
      };
    // What it would bring onto the map: the same walk with this road added from its file (counted only if its file is reached itself).
    const extra = ask
      ? null
      : {
          from,
          line: replace ?? (after ?? lines.length) + 1,
          written: typed,
          kind: "path",
          when: typed,
          to: reaches[0],
          toKind: "file",
          reaches,
        };
    const before = v.reach.reached.size;
    const kept = v.map.roads.filter(
      (r) => !(replace !== null && r.from === from && r.line === replace),
    );
    const after2 = ask
      ? before
      : reach({ ...v.map, roads: [...kept, extra] }, v.start).reached.size;
    const id = crypto.randomUUID();
    this.keep({
      id,
      file,
      afterLine: after,
      replaceLine: replace,
      text,
      sha: sha(content),
      applied: null,
      // The road as the map would have it, so several together can be weighed at once (proposeMany, gainOf).
      extra,
    });
    return {
      ok: true,
      id,
      file: shown(asked),
      afterLine: after,
      replaceLine: replace,
      text,
      ...(ask ? { ask: true } : {}),
      // The line it takes the place of, so the person sees both.
      ...(replace !== null ? { was: lines[replace - 1].replace(/\r$/, "").trim() } : {}),
      // A fix that rewrites a path is offered ticked only when it's surely the moved file (sureMove), decided here so a list from
      // anywhere, the agent's too, gets the same answer.
      ...(replace !== null && this.guess(from, lines[replace - 1], typed, v.roots)
        ? { tick: false }
        : {}),
      reaches: reaches.map(shown),
      gained: after2 - before,
      onMap: v.reach.reached.has(from),
    };
  }

  /** Whether a fix's rewritten paths include a guess: a path the old line wrote that the new one drops, which isn't surely moved. */
  guess(file, was, typed, roots) {
    const now = new Set(refsIn(typed).map((r) => r.written));
    const dropped = refsIn(String(was ?? "")).filter(
      (r) => r.kind !== "skill" && !now.has(r.written),
    );
    return dropped.some((r) => !sureMove(file, r.written, roots));
  }

  /** Write a proposed road, a person having accepted it. The file must be as it was when proposed. */
  apply(id) {
    const p = this.all.get(String(id ?? ""));
    if (!p)
      return {
        ok: false,
        reason: "not-found",
        detail: "That road isn't proposed any more. Propose it again.",
      };
    if (p.applied) return { ok: true, id: p.id, already: true };
    let content;
    try {
      content = utf8(fs.readFileSync(p.file));
    } catch {
      return { ok: false, reason: "changed", detail: "The file isn't there any more." };
    }
    if (content === null || sha(content) !== p.sha)
      return {
        ok: false,
        reason: "changed",
        detail: "The file changed since this road was proposed. Propose it again.",
      };
    const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
    const lines = content.slice(bom.length).split("\n");
    const crlf = content.includes("\r\n");
    const at = p.replaceLine
      ? p.replaceLine - 1
      : (p.afterLine ?? (lines[lines.length - 1] === "" ? lines.length - 1 : lines.length));
    // The line ending the file uses: a replaced line keeps its own; a new one takes the file's (place).
    place(lines, at, !!p.replaceLine, p.text, crlf);
    const next = bom + lines.join("\n");
    writeWhole(p.file, next, fs.statSync(p.file).mode & 0o7777);
    p.applied = { before: content, sha: sha(next), at: new Date().toISOString(), line: at + 1 };
    return { ok: true, id: p.id, file: shown(p.file), line: at + 1 };
  }

  /** Take a written road out again: the file goes back to what it was, if nobody changed it since. */
  undo(id) {
    const p = this.all.get(String(id ?? ""));
    if (!p?.applied) return { ok: false, reason: "not-found", detail: "That road wasn't written." };
    if (p.applied.batch)
      return {
        ok: false,
        reason: "batch",
        detail: "That road was added with others; Undo takes them all back.",
      };
    let content;
    try {
      content = fs.readFileSync(p.file, "utf8");
    } catch {
      return { ok: false, reason: "changed", detail: "The file isn't there any more." };
    }
    if (sha(content) !== p.applied.sha)
      return {
        ok: false,
        reason: "changed",
        detail: "The file changed since the road was written, so it isn't put back.",
      };
    writeWhole(p.file, p.applied.before, fs.statSync(p.file).mode & 0o7777);
    p.applied = null;
    return { ok: true, id: p.id, file: shown(p.file) };
  }
  /**
   * Check many roads at once ("Build me the roads"): each one as propose does, plus what all the good ones would bring together. Two
   * roads in the list that change the same line: the second is refused. Nothing is written.
   * -> { ok, roads: [propose's answer, with the road's why], gained, reached, files }
   * @param {any} v a Roads read @param {any[]} roads
   */
  proposeMany(v, roads) {
    if (!v?.ok) return v ?? { ok: false, reason: "bad-request", detail: "read the roads first" };
    if (!Array.isArray(roads) || !roads.length || roads.length > MANY_MAX)
      return {
        ok: false,
        reason: "bad-request",
        detail: `send between 1 and ${MANY_MAX} roads`,
      };
    const lines = new Set();
    const results = roads.map((p) => {
      const why = typeof p?.why === "string" ? p.why.trim().slice(0, 240) : "";
      // A refused road still says where it would have gone (its line, or after which), so the list names it rightly.
      const place = {
        replaceLine: p?.replaceLine != null ? Number(p.replaceLine) : null,
        afterLine: p?.replaceLine == null && p?.afterLine != null ? Number(p.afterLine) : null,
      };
      // Two roads changing one line, or adding the same line to one file: the second is refused.
      const where = realPath(abs(String(p?.file ?? "")));
      const at =
        p?.replaceLine != null
          ? `${where}:${Number(p.replaceLine)}`
          : `${where}:+${String(p?.text ?? "").trim()}`;
      if (lines.has(at))
        return {
          ok: false,
          reason: "bad-request",
          detail:
            p?.replaceLine != null
              ? "Another road in this list changes that line."
              : "Another road in this list adds that line to this file.",
          ...place,
          file: String(p?.file ?? ""),
          text: String(p?.text ?? ""),
          ...(why ? { why } : {}),
        };
      // A file that can't be read now (it went, or lost its permission, after the map was read) refuses only its own road.
      let r;
      try {
        r = this.propose(v, p);
      } catch {
        r = { ok: false, reason: "bad-request", detail: "That file couldn't be read just now." };
      }
      if (r.ok) lines.add(at);
      return r.ok
        ? { ...r, ...(why ? { why } : {}) }
        : {
            ...r,
            ...place,
            file: String(p?.file ?? ""),
            text: String(p?.text ?? ""),
            ...(why ? { why } : {}),
          };
    });
    const ids = results.filter((r) => r.ok).map((r) => r.id);
    return { ok: true, roads: results, ...this.gainOf(v, ids) };
  }

  /**
   * What these proposed roads would bring onto the agent's map together (the page asks again when the person unticks one).
   * -> { gained, reached, files }
   * @param {any} v a Roads read @param {string[]} ids
   */
  gainOf(v, ids) {
    // As Add does: a second road changing the same line of the same file isn't counted (applyMany refuses it).
    const seen = new Set();
    const ps = (Array.isArray(ids) ? ids : [])
      .map((id) => this.all.get(String(id)))
      .filter((p) => {
        if (!p?.replaceLine) return true;
        const k = `${realPath(p.file)}:${Number(p.replaceLine)}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .filter((p) => p?.extra);
    const replaced = new Set(
      ps.filter((p) => p.replaceLine).map((p) => `${p.extra.from}:${p.replaceLine}`),
    );
    const kept = v.map.roads.filter((r) => !replaced.has(`${r.from}:${r.line}`));
    const before = v.reach.reached.size;
    const after = ps.length
      ? reach({ ...v.map, roads: [...kept, ...ps.map((p) => p.extra)] }, v.start).reached.size
      : before;
    return { gained: after - before, reached: before, files: v.map.dots.size };
  }

  /**
   * Write many proposed roads, a person having accepted them once. One write per file, and only if that file is as it was when its roads
   * were proposed; a file that changed is refused with words, and the rest go on. One Undo (undoMany) takes them all back.
   * -> { ok, batch, written: [{ id, file, line }], refused: [{ id, reason, detail }] }
   * @param {string[]} ids
   */
  applyMany(ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > MANY_MAX)
      return { ok: false, reason: "bad-request", detail: `send between 1 and ${MANY_MAX} roads` };
    const refused = [];
    /** @type {Map<string, any[]>} */
    const byFile = new Map();
    for (const id of new Set(ids.map(String))) {
      const p = this.all.get(id);
      if (!p)
        refused.push({
          id,
          reason: "not-found",
          detail: "That road isn't proposed any more. Propose it again.",
        });
      else if (p.applied)
        refused.push({ id, reason: "already", detail: "That road is already written." });
      else {
        if (!byFile.has(p.file)) byFile.set(p.file, []);
        byFile.get(p.file).push(p);
      }
    }
    const batch = crypto.randomUUID();
    const files = [];
    const written = [];
    const refuse = (ps, reason, detail) => {
      for (const p of ps) refused.push({ id: p.id, reason, detail });
    };
    for (const [file, all] of byFile) {
      // Two roads changing one line: only the first is written; the other is refused, never reported written and lost.
      const seen = new Set();
      const ps = all.filter((p) => {
        if (!p.replaceLine) return true;
        const k = Number(p.replaceLine);
        if (seen.has(k)) {
          refuse([p], "bad-request", "Another road in this list changes that line.");
          return false;
        }
        seen.add(k);
        return true;
      });
      let content;
      try {
        content = utf8(fs.readFileSync(file));
      } catch {
        content = null;
      }
      const now = content === null ? null : sha(content);
      if (now === null || ps.some((p) => p.sha !== now)) {
        refuse(ps, "changed", "The file changed since this road was proposed. Propose it again.");
        continue;
      }
      // A BOM stays at byte zero, apart from the lines it comes before.
      const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
      const lines = content.slice(bom.length).split("\n");
      const crlf = content.includes("\r\n");
      // Where each goes in the file as it is; then in order down the file (added lines before a replaced one at the same place), each
      // shifted by the lines added above it.
      const end = lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
      const edits = ps
        .map((p, i) => ({ p, i, at: p.replaceLine ? p.replaceLine - 1 : (p.afterLine ?? end) }))
        .sort(
          (a, b) =>
            a.at - b.at || (a.p.replaceLine ? 1 : 0) - (b.p.replaceLine ? 1 : 0) || a.i - b.i,
        );
      let shift = 0;
      const lineOf = new Map();
      for (const { p, at } of edits) {
        const k = at + shift;
        place(lines, k, !!p.replaceLine, p.text, crlf);
        lineOf.set(p.id, k + 1);
        if (!p.replaceLine) shift++;
      }
      const next = bom + lines.join("\n");
      // One file that can't be written (no permission, a full disk) refuses its own roads, said so; the files written before it stay
      // written, and Undo can take them back (the batch is kept as each file lands, never only at the end).
      try {
        writeWhole(file, next, fs.statSync(file).mode & 0o7777);
      } catch (error) {
        refuse(ps, "unwritable", `${unwritable(error)}, so nothing in it changed.`);
        continue;
      }
      files.push({ file, before: content, sha: sha(next) });
      const at = new Date().toISOString();
      for (const p of ps) {
        p.applied = { batch, at, line: lineOf.get(p.id) };
        written.push({ id: p.id, file: shown(file), line: lineOf.get(p.id) });
      }
      this.batches ??= new Map();
      this.batches.set(batch, { files, ids: written.map((w) => w.id) });
    }
    return { ok: true, batch: files.length ? batch : null, written, refused };
  }

  /**
   * Take back every road one Accept wrote: each file goes back to what it was, if nobody changed it since; a file that changed stays as
   * it is, said with words. -> { ok, restored: [file], refused: [{ file, reason, detail }] }
   * @param {string} batch
   */
  undoMany(batch) {
    const b = this.batches?.get(String(batch ?? ""));
    if (!b) return { ok: false, reason: "not-found", detail: "Those roads weren't written." };
    const restored = [],
      refused = [];
    const back = new Set();
    for (const f of b.files) {
      let content;
      try {
        content = fs.readFileSync(f.file, "utf8");
      } catch {
        refused.push({
          file: shown(f.file),
          reason: "changed",
          detail: "The file isn't there any more.",
        });
        continue;
      }
      if (sha(content) !== f.sha) {
        refused.push({
          file: shown(f.file),
          reason: "changed",
          detail: "The file changed since the roads were written, so it isn't put back.",
        });
        continue;
      }
      try {
        writeWhole(f.file, f.before, fs.statSync(f.file).mode & 0o7777);
      } catch (error) {
        refused.push({
          file: shown(f.file),
          reason: "unwritable",
          detail: `${unwritable(error)}, so its roads stay.`,
        });
        continue;
      }
      restored.push(shown(f.file));
      back.add(f.file);
    }
    for (const id of b.ids) {
      const p = this.all.get(id);
      if (p && back.has(p.file)) p.applied = null;
    }
    b.files = b.files.filter((f) => !back.has(f.file));
    if (!b.files.length) this.batches.delete(String(batch));
    return { ok: true, restored, refused };
  }
}
