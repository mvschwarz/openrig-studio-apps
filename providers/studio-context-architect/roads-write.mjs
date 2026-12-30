// Building a road: one line added to one Markdown file, telling an agent when to read another and where it is. Context Architect proposes
// it (or the agent beside the app writes it), shows the line and what it would bring onto the agent's map, and writes it only when a person
// accepts. Apply checks the file is as it was when the road was proposed; undo puts the file back as it was before, if nobody changed it
// since. Nothing else here writes.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  fill,
  inside,
  managedBlockAfter,
  managedBlockAt,
  reach,
  realPath,
  refsIn,
  resolve,
  shown,
} from "./roads.mjs";

/** The longest road line, and how many proposals are kept. */
export const LINE_MAX = 400;
const KEEP = 50;
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const abs = (f) =>
  typeof f === "string" && f.startsWith("~/") ? path.join(os.homedir(), f.slice(2)) : f;

/**
 * A first road to suggest toward a file no road reaches: in the file whose line names it without a way in (the sign), right after that
 * line; else at the end of the agent's first file inside the project (a role's guidance comes with OpenRig, so a road can't go there).
 * Between two files of the project the road is written from the road's own folder, so it holds in every copy of the project. The words
 * say when to read it and how; the person (or the agent) can change them.
 * @param {{ start: string[], roots?: string[], map: any }} v @param {string} target @param {{ file: string, line: number } | null} sign
 */
export function suggest(v, target, sign) {
  const t = abs(target);
  const title = v.map.dots.get(t)?.title ?? path.basename(t);
  const roots = v.roots ?? [];
  const file = sign ? abs(sign.file) : (v.start.find((f) => inside(f, roots)) ?? v.start[0]);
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
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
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

export class Proposals {
  constructor() {
    this.all = new Map();
  }

  /** Keep a proposal; past KEEP the oldest unwritten one goes (a written one stays, so its Undo always works). */
  keep(p) {
    this.all.set(p.id, p);
    if (this.all.size <= KEEP) return;
    for (const [id, q] of this.all)
      if (!q.applied) {
        this.all.delete(id);
        return;
      }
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
    if (!typed || typed.length > LINE_MAX || /[\r\n]/.test(typed))
      return {
        ok: false,
        reason: "bad-request",
        detail: `a road is one line of at most ${LINE_MAX} characters`,
      };
    const content = utf8(fs.readFileSync(file));
    if (content === null)
      return {
        ok: false,
        reason: "bad-request",
        detail: "That file isn't UTF-8 text, so a road isn't written into it.",
      };
    const lines = content.split("\n");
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
    // A replaced line keeps its indent (a nested list item stays nested); either way the file's own line ending is kept.
    const text = replace !== null ? (/^[ \t]*/.exec(lines[replace - 1])?.[0] ?? "") + typed : typed;
    // Roads resolve from the file as the map knows it (the real path is only where it's written, and what "inside" is decided on).
    const from = v.map.dots.has(asked) ? asked : file;
    const reaches = reachesOf(v, from, typed);
    if (!reaches.length)
      return {
        ok: false,
        reason: "no-road",
        detail:
          "That line doesn't lead to any file on the map. Name the file, or `rig context get` its entry.",
      };
    // What it would bring onto the map: the same walk with this road added from its file (counted only if its file is reached itself).
    const extra = {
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
    const after2 = reach({ ...v.map, roads: [...kept, extra] }, v.start).reached.size;
    const id = crypto.randomUUID();
    this.keep({
      id,
      file,
      afterLine: after,
      replaceLine: replace,
      text,
      sha: sha(content),
      applied: null,
    });
    return {
      ok: true,
      id,
      file: shown(asked),
      afterLine: after,
      replaceLine: replace,
      text,
      reaches: reaches.map(shown),
      gained: after2 - before,
      onMap: v.reach.reached.has(from),
    };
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
    const lines = content.split("\n");
    const crlf = content.includes("\r\n");
    const at = p.replaceLine
      ? p.replaceLine - 1
      : (p.afterLine ?? (lines[lines.length - 1] === "" ? lines.length - 1 : lines.length));
    // The line ending the file uses: a replaced line keeps its own; a new one takes the file's.
    const eol = p.replaceLine ? (lines[at].endsWith("\r") ? "\r" : "") : crlf ? "\r" : "";
    lines.splice(at, p.replaceLine ? 1 : 0, p.text + eol);
    const next = lines.join("\n");
    writeWhole(p.file, next, fs.statSync(p.file).mode & 0o7777);
    p.applied = { before: content, sha: sha(next), at: new Date().toISOString(), line: at + 1 };
    return { ok: true, id: p.id, file: shown(p.file), line: at + 1 };
  }

  /** Take a written road out again: the file goes back to what it was, if nobody changed it since. */
  undo(id) {
    const p = this.all.get(String(id ?? ""));
    if (!p?.applied) return { ok: false, reason: "not-found", detail: "That road wasn't written." };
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
}
