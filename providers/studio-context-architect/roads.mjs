// The roads through a project's written knowledge, as Context Architect draws them. A dot is a Markdown file or a heading inside one.
// A road is a line in one file that tells an agent when to read another and where it is: a Markdown link, a path, a `rig context get`
// reference, or a skill named where skills load. reach() follows the roads out from the files an agent reads first (its trailhead),
// ride() gives one road stop by stop, broken() lists the roads that don't arrive, and diff() says what changed between two moments.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// Reading is bounded (files, bytes per file, total bytes) and stays inside the folders it was given: a road that leads elsewhere is
// kept and marked as leading out, never followed. Nothing here writes a file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The bounds of one scan. */
export const LIMITS = Object.freeze({
  files: 6000,
  fileBytes: 512 * 1024,
  totalBytes: 96 * 1024 * 1024,
  lineChars: 2000,
});
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  ".cache",
  "vendor",
  "__pycache__",
  ".venv",
  "venv",
]);
const isMd = (p) => /\.(md|markdown|mdx)$/i.test(p);

/** A path as it's shown: under the home folder it starts with ~. @param {string} p */
export const shown = (p) => {
  const home = os.homedir();
  return p === home || p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p;
};

/** Whether p is inside one of roots. @param {string} p @param {string[]} roots */
export const inside = (p, roots) =>
  roots.some((r) => p === r || p.startsWith(r.endsWith(path.sep) ? r : r + path.sep));

/**
 * Every Markdown file under the roots, bounded.
 * @param {string[]} roots absolute folders
 * @param {{ limits?: typeof LIMITS, extraFiles?: string[] }} [o]
 */
export function listFiles(roots, { limits = LIMITS, extraFiles = [] } = {}) {
  const out = [];
  let truncated = false;
  const seen = new Set();
  // Breadth first, a folder's own files before its subfolders, so a project's top-level knowledge is never what the bound cuts.
  const queue = [...roots];
  while (queue.length) {
    const dir = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isFile() && isMd(e.name) && !seen.has(p)) {
        if (out.length >= limits.files) {
          truncated = true;
          break;
        }
        seen.add(p);
        out.push(p);
      }
    }
    for (const e of entries)
      if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith("."))
        queue.push(path.join(dir, e.name));
    if (truncated) break;
  }
  for (const f of extraFiles)
    if (!seen.has(f) && isMd(f) && fs.existsSync(f)) {
      seen.add(f);
      out.push(f);
    }
  return { files: out, truncated };
}

/** A heading line's level and text, or null. @param {string} line */
export function headingOf(line) {
  const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
  return m ? { level: m[1].length, text: m[2].replace(/[`*_]/g, "").trim() } : null;
}

/**
 * The references one line makes. Each is { kind, written } where kind is "link" (a Markdown link target), "path" (an absolute,
 * home-relative or project-relative path in backticks or plain), "context" (a `rig context get` reference) or "skill" (a name in
 * backticks, checked against the skills the caller knows).
 * @param {string} line
 */
export function refsIn(line) {
  const refs = [];
  const add = (kind, written) => {
    if (written && !refs.some((r) => r.kind === kind && r.written === written))
      refs.push({ kind, written });
  };
  for (const m of line.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) add("link", m[1]);
  for (const m of line.matchAll(/rig context (?:get|profile)\s+([A-Za-z0-9._/@#:-]+)/g))
    add("context", m[1]);
  for (const m of line.matchAll(/`([^`\s]+)`/g)) {
    const w = m[1];
    // A single-folder absolute path ("/classic/", "/team/") is a web address on a page, not a file: only ~, or two folders or more, count.
    const route = /^\/[^/\s]+\/?$/.test(w);
    if (
      (/^(~|\/)[^\s]*[A-Za-z0-9/]/.test(w) && !route) ||
      /^[A-Za-z0-9._<>-]+\/[^\s]*$/.test(w) ||
      isMd(w)
    )
      add("path", w.replace(/[.,;:)]+$/, ""));
    else if (/^[a-z][a-z0-9-]{2,63}(:[a-z0-9-]+)?$/.test(w)) add("skill", w);
  }
  for (const m of line.matchAll(
    /(?:^|[\s(])((?:~|\/Users|\/home|\/Volumes|\/opt|\/etc)\/[^\s`'")\]]+)/g,
  ))
    add("path", m[1].replace(/[.,;:)]+$/, ""));
  // A Markdown file named in plain words ("read CONTRIBUTING.md", "see notes/permissions.md"), outside code and links: a road when it
  // resolves, a name it couldn't follow when it doesn't, as a written path is.
  const prose = line.replace(/`[^`]*`/g, " ").replace(/\[[^\]]*\]\([^)]*\)/g, " ");
  for (const m of prose.matchAll(
    /(?:^|[\s("'])((?:\.\.?\/)?(?:[A-Za-z0-9_.<>-]+\/)*[A-Za-z0-9_<>-][A-Za-z0-9_.<>-]*\.(?:md|markdown))(?=$|[\s,;:)!?"']|\.(?:\s|$))/g,
  ))
    if (!/^(~|\/)/.test(m[1])) add("path", m[1]);
  return refs;
}

/**
 * Fill in what a line leaves for the reader to fill: an agent's own `<rig>`, `<seat>`, `<pod>` (and any other bound name), and
 * expressions whose value the caller knows, such as `$(rig config get topology.root)`. Unbound placeholders stay, and become patterns.
 * @param {string} line @param {{ bind?: Record<string,string>, vars?: Record<string,string> }} env
 */
export function fill(line, env) {
  let out = line;
  for (const [expr, value] of Object.entries(env.vars ?? {})) out = out.split(expr).join(value);
  for (const [name, value] of Object.entries(env.bind ?? {}))
    out = out.split(`<${name}>`).join(value);
  return out;
}

/**
 * The file system reads one scan makes, each path read once: a scan asks whether the same folders and files exist many thousands of
 * times. Without it (one-off calls), the plain reads.
 */
export function memoFs() {
  const stats = new Map(),
    dirs = new Map();
  const stat = (p) => {
    if (!stats.has(p)) {
      let st = null;
      try {
        st = fs.statSync(p);
      } catch {
        /* missing */
      }
      stats.set(p, st);
    }
    return stats.get(p);
  };
  const readdir = (p) => {
    if (!dirs.has(p)) {
      let entries = [];
      try {
        entries = fs.readdirSync(p, { withFileTypes: true });
      } catch {
        /* not a folder */
      }
      dirs.set(p, entries);
    }
    return dirs.get(p);
  };
  // A folder's entry names (lower case, NFC), so a path whose first folder isn't there is ruled out without a stat. null when the folder
  // can't be listed (it may still let a known path be read): unknown, never empty, so nothing is ruled out on it.
  const names = new Map();
  const namesIn = (p) => {
    if (!names.has(p)) {
      let list;
      try {
        list = new Set(fs.readdirSync(p).map((e) => e.normalize("NFC").toLowerCase()));
      } catch {
        list = null;
      }
      names.set(p, list);
    }
    return names.get(p);
  };
  return { stat, exists: (p) => stat(p) !== null, readdir, namesIn };
}
const plainFs = {
  stat: (p) => {
    try {
      return fs.statSync(p);
    } catch {
      return null;
    }
  },
  exists: (p) => fs.existsSync(p),
  readdir: (p) => {
    try {
      return fs.readdirSync(p, { withFileTypes: true });
    } catch {
      return [];
    }
  },
};

/** A written path with `<placeholder>` segments, as a pattern over real folders. @param {string} p */
const hasPlaceholder = (p) => /<[^>]+>/.test(p);

/**
 * Resolve one written reference from a file. Returns { to: absolute path | null, kind: "file" | "folder" | "pattern" | "out" | "web",
 * reason?: why it doesn't arrive, matches?: for a pattern }.
 * @param {{kind:string, written:string}} ref @param {string} fromFile
 * @param {{ roots: string[], skills?: Map<string,string>, context?: Map<string,string>, available?: Set<string> | null }} env
 */
export function resolve(ref, fromFile, env) {
  const fx = env.fsx ?? plainFs;
  const { roots, skills = new Map(), context = new Map() } = env;
  if (ref.kind === "skill") {
    const file = skills.get(ref.written);
    if (!file) return null; // a backticked word that isn't a skill: not a road
    if (env.available && !env.available.has(ref.written))
      return { kind: "file", to: file, reason: "not-available" };
    return { kind: "file", to: file };
  }
  if (ref.kind === "context") {
    // A reference names a library entry (a file or a folder), or a path inside a folder entry: take the longest entry it starts with.
    const ref0 = ref.written.replace(/#.*$/, "").replace(/\/+$/, "");
    const parts = ref0.split("/");
    for (let n = parts.length; n > 0; n--) {
      const base = context.get(parts.slice(0, n).join("/"));
      if (!base) continue;
      const rest = parts.slice(n).join("/");
      const to = rest ? path.join(base, rest) : base;
      const st = fx.stat(to);
      if (!st) return { kind: "file", to, reason: "missing" };
      return { kind: st.isDirectory() ? "folder" : "file", to };
    }
    return { kind: "file", to: null, reason: "unknown-context" };
  }
  let w = ref.written;
  if (/^[a-z]+:\/\//i.test(w) || /^mailto:/i.test(w)) return { kind: "web", to: null };
  if (w.startsWith("#")) return null; // an anchor in the same file
  w = w.replace(/#.*$/, "").replace(/\?.*$/, "");
  if (!w) return null;
  // A shortened path ("…/cloud-build/", ".../x") names no place on its own: not a road to follow, never a broken one.
  if (/^(\.\.\.|\u2026)/.test(w)) return null;
  let abs;
  if (w.startsWith("~/") || w === "~") abs = path.join(os.homedir(), w.slice(1));
  else if (path.isAbsolute(w)) abs = w;
  else {
    // Relative: to the file first, then to each root (instructions often name paths from the project's top). A root that has no
    // entry named like the path's first folder can't hold it, so it isn't tried (with many library folders, trying each one cost
    // most of a big project's read); a path with a placeholder, or with a . or .. anywhere in it, is tried everywhere as before.
    const first = w.split("/")[0].normalize("NFC").toLowerCase();
    // Any . or .. in it ("gone/../docs/x.md") can leave its first folder behind, so it's tried everywhere.
    const plain =
      fx.namesIn &&
      first &&
      !w.split("/").some((x) => x === "." || x === "..") &&
      !hasPlaceholder(w);
    const cands = [
      path.resolve(path.dirname(fromFile), w),
      ...(env.bases ?? roots)
        .filter((r) => {
          if (!plain) return true;
          const here = fx.namesIn(r);
          return !here || here.has(first);
        })
        .map((r) => path.resolve(r, w)),
    ];
    abs =
      cands.find((c) => !hasPlaceholder(c) && fx.exists(c)) ??
      cands.find((c) => hasPlaceholder(c) && inside(c, roots)) ??
      cands[0];
    // A relative name found from none of those places: the line may mean a folder it named before, so it's "couldn't follow",
    // never "missing" (only a full path that isn't there is a sign pointing nowhere).
    if (!hasPlaceholder(abs) && !fx.exists(abs))
      return { kind: "file", to: path.normalize(abs), reason: "unclear" };
  }
  abs = path.normalize(abs);
  if (hasPlaceholder(abs)) {
    if (!inside(abs, roots)) return { kind: "out", to: abs };
    return { kind: "pattern", to: abs, matches: expand(abs, fx) };
  }
  if (!inside(abs, roots))
    return { kind: "out", to: abs, ...(fx.exists(abs) ? {} : { reason: "missing" }) };
  const st = fx.stat(abs);
  if (!st) return { kind: "file", to: abs, reason: "missing" };
  if (st.isDirectory()) return { kind: "folder", to: abs };
  return isMd(abs) ? { kind: "file", to: abs } : { kind: "other", to: abs };
}

/** The real folders and files a `<placeholder>` path names. @param {string} pattern */
export function expand(pattern, fx = plainFs) {
  const parts = pattern.split(path.sep);
  let level = [parts[0] === "" ? path.sep : parts[0]];
  const segs = parts.slice(1).filter(Boolean);
  segs.forEach((seg, k) => {
    const next = [];
    // A segment with placeholders matches names of its shape (`<pod>-<member>` needs the dash, `<name>.md` the extension); only the
    // last segment may be a file.
    const shape = /<[^>]+>/.test(seg)
      ? new RegExp(
          "^" +
            seg
              .split(/<[^>]+>/)
              .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
              .join("[^/]+") +
            "$",
        )
      : null;
    const last = k === segs.length - 1;
    for (const base of level) {
      if (shape) {
        for (const e of fx.readdir(base))
          if (
            !e.name.startsWith(".") &&
            !SKIP_DIRS.has(e.name) &&
            shape.test(e.name) &&
            (e.isDirectory() || (last && e.isFile()))
          )
            next.push(path.join(base, e.name));
      } else next.push(path.join(base, seg));
    }
    level = next.filter((p) => fx.exists(p)).slice(0, 400);
  });
  return level;
}

/** The Markdown files a folder road reaches: the folder's own top-level Markdown. @param {string} dir @param {Set<string>} known */
const folderFiles = (dir, known, fx = plainFs) =>
  fx
    .readdir(dir)
    .filter((e) => e.isFile() && isMd(e.name))
    .map((e) => path.join(dir, e.name))
    .filter((f) => known.has(f));

/**
 * One file's headings and the lines that might hold a road (each with the heading it sits under), skipping fenced code.
 * @param {string} text @param {typeof LIMITS} limits
 */
export function parseFile(text, limits = LIMITS) {
  const headings = [];
  const lines = [];
  let section = null;
  let fence = false;
  const all = text.split("\n");
  for (let i = 0; i < all.length; i++) {
    const raw = all[i].slice(0, limits.lineChars);
    if (/^\s*(```|~~~)/.test(raw)) fence = !fence;
    const h = fence ? null : headingOf(raw);
    if (h) {
      headings.push({ line: i + 1, ...h });
      section = h.text;
    } else if (/[`(/~]|rig context|[a-z0-9]-[a-z0-9]|\.(md|markdown)\b/i.test(raw))
      lines.push({ line: i + 1, section, raw });
  }
  const title = headings.find((h) => h.level === 1)?.text ?? null;
  return { headings, lines, title };
}

/**
 * Read the dots and roads under the roots.
 * @param {{ roots: string[], extraFiles?: string[], skills?: Map<string,string>, context?: Map<string,string>,
 *           available?: Set<string> | null, limits?: typeof LIMITS, bind?: Record<string,string>, vars?: Record<string,string>,
 *           cache?: Map<string, any> }} o  cache: kept between scans so an unchanged file isn't read again
 * @returns {{ dots: Map<string, {file:string, title:string, headings:{line:number, level:number, text:string}[], bytes:number}>,
 *             roads: {from:string, line:number, section:string|null, written:string, kind:string, when:string,
 *                     to:string|null, toKind:string, reason?:string, reaches:string[]}[], truncated:boolean, bytes:number }}
 */
export function scan(o) {
  const roots = o.roots.map((r) => path.resolve(r));
  const limits = o.limits ?? LIMITS;
  const skillFiles = [...(o.skills?.values() ?? [])];
  const contextFiles = [...(o.context?.values() ?? [])].filter((f) => isMd(f));
  const contextDirs = [...(o.context?.values() ?? [])].filter((f) => !isMd(f));
  const extra = [...(o.extraFiles ?? []), ...skillFiles, ...contextFiles];
  const { files, truncated } = listFiles([...roots, ...contextDirs], { limits, extraFiles: extra });
  const env = {
    roots: [...roots, ...contextDirs, ...extra.map((f) => path.dirname(f))],
    skills: o.skills,
    context: o.context,
    available: o.available ?? null,
    // Relative paths are read from the file's own folder, then the project's roots and the library's folders (instructions name
    // paths from those tops); never from a skill's own folder.
    bases: [...roots, ...contextDirs],
    fsx: memoFs(),
  };
  const known = new Set(files);
  const dots = new Map();
  const roads = [];
  // Names a line may give in plain words: skills and library entries with a distinctive name (a dash, six letters or more).
  const names = new Set(
    [...(o.skills?.keys() ?? []), ...(o.context?.keys() ?? [])].filter(
      (k) => !k.includes("/") && k.includes("-") && k.length >= 6,
    ),
  );
  let total = 0;
  let cut = truncated;
  for (const file of files) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    if (st.size > limits.fileBytes || total + st.size > limits.totalBytes) {
      cut = true;
      dots.set(file, {
        file,
        title: path.basename(file),
        headings: [],
        bytes: st.size,
        unread: true,
      });
      continue;
    }
    total += st.size;
    // A file read before and unchanged since (same size and modified time) isn't read again; its roads are still resolved afresh,
    // because a road breaks when the file it names moves, not when its own file changes.
    let parsed = o.cache?.get(file);
    if (!parsed || parsed.mtimeMs !== st.mtimeMs || parsed.size !== st.size) {
      let text;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      parsed = { mtimeMs: st.mtimeMs, size: st.size, ...parseFile(text, limits) };
      o.cache?.set(file, parsed);
    }
    let prevFolders = [],
      prevLine = -1;
    for (const at of parsed.lines) {
      // Folders this row or the row just above named: a later name in the row ("then 02-…/SPEC.md", "the same folder: X.md") is
      // read from them first.
      const lineFolders = [];
      const near = at.line === prevLine + 1 ? prevFolders : [];
      const raw = fill(at.raw, o);
      const refs = refsIn(raw);
      // A skill or library entry named in plain words (the router's "**openrig-user** — …") is a road too, when its name is
      // distinctive; it only counts if it resolves cleanly, since a passing mention promises nothing.
      const implicit = new Set();
      for (const t of raw.match(/[a-z0-9][a-z0-9-]{4,}[a-z0-9]/g) ?? [])
        if (names.has(t) && !refs.some((x) => x.written === t)) implicit.add(t);
      for (const t of implicit)
        refs.push({
          kind:
            env.skills?.has(t) && (!env.available || env.available.has(t)) ? "skill" : "context",
          written: t,
          implicit: true,
        });
      // The row's folders first, wherever they stand in it ("`LEARNED.md` in `<folder>/`" names the file before its folder).
      for (const ref of refs) {
        if (ref.implicit || ref.kind === "skill") continue;
        const f = resolve(ref, file, { ...env, bases: [...near, ...env.bases] });
        if (f?.kind === "folder" && !f.reason) lineFolders.push(f.to);
      }
      for (const ref of refs) {
        const r = resolve(ref, file, { ...env, bases: [...near, ...lineFolders, ...env.bases] });
        if (ref.implicit && (!r || r.reason)) continue;
        if (!r || r.kind === "web" || r.kind === "other") continue;
        let reaches = [];
        if (r.kind === "file" && r.to && !r.reason) reaches = known.has(r.to) ? [r.to] : [];
        else if (r.kind === "folder") reaches = folderFiles(r.to, known, env.fsx);
        else if (r.kind === "pattern")
          reaches = (r.matches ?? []).flatMap((m) =>
            known.has(m) ? [m] : folderFiles(m, known, env.fsx),
          );
        roads.push({
          from: file,
          line: at.line,
          section: at.section,
          written: ref.written,
          kind: ref.kind,
          when: at.raw.trim().slice(0, 240),
          to: r.to,
          toKind: r.kind,
          ...(r.reason ? { reason: r.reason } : {}),
          reaches,
        });
      }
      prevFolders = lineFolders;
      prevLine = at.line;
    }
    dots.set(file, {
      file,
      title: parsed.title ?? path.basename(file),
      headings: parsed.headings,
      bytes: st.size,
    });
  }
  return { dots, roads, truncated: cut, bytes: total };
}

/**
 * What an agent can reach from its trailhead, following roads. Returns each reached file with the road that first got there and
 * how many steps it took.
 * @param {ReturnType<typeof scan>} map @param {string[]} trailheads absolute files
 */
export function reach(map, trailheads) {
  const by = new Map(); // file -> { step, via: road | null }
  const out = new Map();
  for (const r of map.roads) {
    if (!out.has(r.from)) out.set(r.from, []);
    out.get(r.from).push(r);
  }
  const queue = [];
  for (const t of trailheads)
    if (!by.has(t)) {
      by.set(t, { step: 0, via: null });
      queue.push(t);
    }
  while (queue.length) {
    const f = queue.shift();
    const step = by.get(f).step;
    for (const r of out.get(f) ?? [])
      for (const to of r.reaches)
        if (!by.has(to)) {
          by.set(to, { step: step + 1, via: r });
          queue.push(to);
        }
  }
  const unreached = [...map.dots.keys()].filter((f) => !by.has(f));
  return { reached: by, unreached };
}

/**
 * One road from the trailhead to a file, stop by stop: each stop is the file and the line that led on to the next.
 * @param {ReturnType<typeof reach>} r @param {string} file
 */
export function ride(r, file) {
  if (!r.reached.has(file)) return null;
  const stops = [];
  let f = file;
  while (f) {
    const at = r.reached.get(f);
    stops.unshift({
      file: f,
      step: at.step,
      via: at.via
        ? { from: at.via.from, line: at.via.line, written: at.via.written, when: at.via.when }
        : null,
    });
    f = at.via ? at.via.from : null;
  }
  return stops;
}

/** The roads that don't arrive: a missing target, an unknown context reference, or a skill this agent can't open. */
/** The roads a line names relatively that couldn't be followed from anywhere: shown apart, folded, never called broken. */
export function unclear(map) {
  return map.roads.filter((r) => r.reason === "unclear");
}

export function broken(map) {
  const knowledge = (r) =>
    r.kind === "skill" ||
    r.kind === "context" ||
    r.kind === "link" ||
    isMd(r.written) ||
    /\/$/.test(r.written);
  return map.roads.filter((r) => r.reason && r.reason !== "unclear" && knowledge(r));
}

/** A road's identity across two scans. */
const key = (r) => `${r.from}:${r.written}`;

/**
 * What changed between two moments: roads that stopped arriving, roads that appeared or disappeared, and files no longer reached.
 * @param {{ map: ReturnType<typeof scan>, reach: ReturnType<typeof reach> }} before
 * @param {{ map: ReturnType<typeof scan>, reach: ReturnType<typeof reach> }} after
 */
export function diff(before, after) {
  const b = new Map(before.map.roads.map((r) => [key(r), r]));
  const a = new Map(after.map.roads.map((r) => [key(r), r]));
  const wentDark = [...a.values()].filter(
    (r) => r.reason && b.has(key(r)) && !b.get(key(r)).reason,
  );
  const gone = [...b.keys()].filter((k) => !a.has(k)).map((k) => b.get(k));
  const added = [...a.keys()].filter((k) => !b.has(k)).map((k) => a.get(k));
  const lost = [...before.reach.reached.keys()].filter((f) => !after.reach.reached.has(f));
  const gained = [...after.reach.reached.keys()].filter((f) => !before.reach.reached.has(f));
  return { wentDark, gone, added, lost, gained };
}

const MARK = /<!--\s*(BEGIN|END) OpenRig MANAGED BLOCK:\s*(.*?)\s*-->/;
/** The blocks still open after the first n lines, innermost last (a nested block's END closes only itself). @param {string[]} lines @param {number} n */
function openBlocks(lines, n) {
  const open = [];
  for (let i = 0; i < Math.min(lines.length, n); i++) {
    const m = MARK.exec(lines[i]);
    if (!m) continue;
    const name = m[2] || "OpenRig";
    if (m[1] === "BEGIN") open.push(name);
    else {
      const at = open.lastIndexOf(name);
      open.splice(at >= 0 ? at : Math.max(0, open.length - 1));
    }
  }
  return open;
}

/**
 * The OpenRig managed block a line sits in, by its name ("openrig-start.md"), or null; a BEGIN or END marker line is its block's own.
 * OpenRig writes those blocks into an agent's startup file between BEGIN and END markers and owns their text: a change made inside one
 * is overwritten at the next start, or stops that agent's copy from being updated, and every other agent given the block keeps the old
 * line. So a road is never written there. Blocks may nest: the innermost one is named.
 * @param {string[]} lines the file's lines @param {number} line 1-based
 */
export function managedBlockAt(lines, line) {
  const m = MARK.exec(lines[line - 1] ?? "");
  if (m) return m[2] || "OpenRig";
  return openBlocks(lines, line).at(-1) ?? null;
}

/** The managed block a line added after line n would land in (n = 0: before the first line), or null. @param {string[]} lines @param {number} n */
export function managedBlockAfter(lines, n) {
  return openBlocks(lines, n).at(-1) ?? null;
}

/**
 * A path as it really is: resolved (no "..") and through any symbolic link, the nearest existing folder's when the file isn't there
 * yet. "Inside the project" is decided on this, never on the string a line or a request wrote. @param {string} p
 */
export function realPath(p) {
  const r = path.resolve(p);
  try {
    return fs.realpathSync(r);
  } catch {
    const up = path.dirname(r);
    return up === r ? r : path.join(realPath(up), path.basename(r));
  }
}

/** Whether a path is really inside one of the roots (both resolved and followed through links). @param {string} p @param {string[]} roots */
export const reallyInside = (p, roots) => inside(realPath(p), roots.map(realPath));
