// The Files provider's file operations: the bound folders, the one containment resolver, and the read, write, search, tag
// and go-to verbs built on it. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// The resolver is for robustness, not a threat model against the machine's own user: a malformed path from a page, an agent
// acting on a path it misread, or a forgotten symlink can damage files just as effectively as malice. Every read and every write
// goes through resolveInsideRoots, and verify-containment.mjs checks that nothing in this provider contains paths any other way.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";

// Where this Studio keeps its own state: the folder it runs from (the launcher starts providers there).
const STUDIO_DIR = path.resolve(process.env.OPENRIG_STUDIO_DIR || process.cwd());

// ---- roots -----------------------------------------------------------------
// The folders the Studio binds (studio.json's roots, passed as --root), plus any the owner added from the page. There are no
// fallback folders: a Studio that binds none shows none, and the page says so.
export function fileRoots(config = {}) {
  const home = os.homedir();
  return [...(config.filesRoots ?? []), ...readOverlay()]
    .map((p) => (p.startsWith("~") ? path.join(home, p.slice(1)) : p))
    .map((p) => path.resolve(p))
    .filter((p) => fs.existsSync(p))
    .filter((p, i, a) => a.indexOf(p) === i);
}

// ---- THE BOUNDARY ----------------------------------------------------------
// Both the path and the root resolve symlinks. Checking a plain path.resolve
// against the root would let a symlink INSIDE a root that points OUTSIDE it pass
// the check and be written through. One function, used by every read and every
// write, resolving the same way on both paths.
//
// Returns the REAL path when inside a root, else null. Callers must use the
// returned path — never the caller's original string.
export function resolveInsideRoots(p, roots) {
  if (typeof p !== "string" || !p) return null;
  const target = path.resolve(p);

  // Resolve as far as the filesystem allows. A path that does not exist yet — a new
  // file, or a whole directory chain about to be created — has no realpath, so walk up
  // to the deepest EXISTING ancestor, resolve THAT (defeating symlinks in the part that
  // exists), and re-attach the remaining segments.
  //
  // Resolving only the immediate parent is not enough: a write can create several
  // folders on the way, so the parent may not exist either.
  let real;
  try {
    real = fs.realpathSync(target);
  } catch {
    const segments = [];
    let probe = target;
    for (;;) {
      const parent = path.dirname(probe);
      if (parent === probe) return null; // walked to the filesystem root without finding one
      segments.unshift(path.basename(probe));
      probe = parent;
      let resolvedAncestor;
      try {
        resolvedAncestor = fs.realpathSync(probe);
      } catch {
        continue; // keep walking up
      }
      // `path.resolve` normalizes any `..` in the not-yet-existing tail, so a tail that
      // climbs back out is caught by the containment check below rather than slipping past.
      real = path.resolve(resolvedAncestor, ...segments);
      break;
    }
  }

  for (const root of roots) {
    let realRoot;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      continue;
    }
    // `root + sep` or exact match — never a bare prefix, so a sibling
    // directory like `<root>-evil` cannot masquerade as being inside `<root>`.
    if (real === realRoot || real.startsWith(realRoot + path.sep)) return real;
  }
  return null;
}

// ---- read verbs ------------------------------------------------------------
// /api/files/tree answers in the runtime's documented shape, { path, dirs, files },
// whoever serves it (contract/runtime-api.md). With no dir it lists the FIRST bound
// root, and the answer names its `path`, so a caller can see which root it got.
// The list of roots has its own verb, /api/files/roots.
export function filesTree(dirPath, roots) {
  const target = dirPath || roots[0];
  if (!target) return null; // no roots bound: nothing to answer with
  const r = resolveInsideRoots(target, roots);
  if (!r) return null;
  const dirs = [],
    files = [];
  let names;
  try {
    names = fs.readdirSync(r).sort();
  } catch {
    return null;
  } // missing, or not a folder: the route's plain answer, not the system's error with its path
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const full = path.join(r, name);
    try {
      const st = fs.statSync(full);
      if (st.isDirectory()) dirs.push({ name, path: full });
      else files.push({ name, path: full, size: st.size, mtime: st.mtimeMs, kind: fileKind(name) });
    } catch {
      /* unreadable entry is skipped, not fatal */
    }
  }
  return { path: r, dirs, files };
}

// Text comes back inline; anything else comes back as a raw URL the page puts in
// an img/video/audio tag (reading a video as utf8 would corrupt it).
export function filesRead(p, roots) {
  const r = resolveInsideRoots(p, roots);
  if (!r || !fs.existsSync(r)) return null;
  const st = fs.statSync(r);
  if (st.isDirectory()) return null;
  const kind = fileKind(r);
  // HTML returns its content, not a raw URL: the SDK's shared viewer renders it into
  // a sandboxed iframe through `srcdoc`, so a page from somewhere else never gets
  // this Studio's origin or its verbs. A file of an unknown type is shown as text
  // only when its bytes ARE text; anything with a NUL or bytes that aren't UTF-8
  // stays "other" and comes back as a raw URL to download.
  if (
    kind === "markdown" ||
    kind === "text" ||
    kind === "html" ||
    (kind === "other" && st.size < 512 * 1024)
  ) {
    const buf = fs.readFileSync(r);
    if (looksBinary(buf))
      return {
        kind: "other",
        raw: "/api/files/raw?path=" + encodeURIComponent(r),
        mtime: st.mtimeMs,
      };
    return {
      kind: kind === "other" ? "text" : kind,
      content: buf.toString("utf8"),
      mtime: st.mtimeMs,
    };
  }
  return { kind, raw: "/api/files/raw?path=" + encodeURIComponent(r), mtime: st.mtimeMs };
}

// ---- write verb ------------------------------------------------------------
// Same boundary function as every read. Backs up before replacing, and swaps
// atomically so a crash mid-write cannot truncate the original.
// backup: false in a versioned folder, where the commit that follows is the earlier version (no .files-backups copy beside it).
export function filesWrite(p, content, baseMtime, roots, { backup = true } = {}) {
  const r = resolveInsideRoots(p, roots);
  if (!r) throw new Error("path outside the pinned roots");
  if (notTextFile(r)) {
    const err = new Error(
      "This file isn't text, so it can't be saved from Files. Nothing was changed.",
    );
    err.notText = true;
    throw err;
  }

  // An edit (baseMtime given) saves over the file it was read from: if that file is gone, nothing is made in its place.
  if (baseMtime != null && !fs.existsSync(r)) {
    const err = new Error("That file isn't there, so nothing was saved. Open it again.");
    err.notFound = true;
    throw err;
  }
  if (fs.existsSync(r)) {
    const cur = fs.statSync(r).mtimeMs;
    if (baseMtime != null && Math.abs(cur - baseMtime) > 1) {
      const err = new Error("file changed since you loaded it");
      err.conflict = true;
      err.current = { content: fs.readFileSync(r, "utf8"), mtime: cur };
      throw err;
    }
    if (backup) {
      const bdir = path.join(path.dirname(r), ".files-backups");
      fs.mkdirSync(bdir, { recursive: true });
      fs.copyFileSync(r, path.join(bdir, `${path.basename(r)}.${Date.now()}`));
    }
  }

  const tmp = `${r}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, r);
  return fs.statSync(r).mtimeMs;
}

// The earlier versions of one file that a write through Files kept (filesWrite copies the previous bytes to .files-backups/<name>.<ms>
// before replacing them), newest first, at most 20. Each comes back with the path to read it by (/api/files/read) and when it was kept;
// the same path rules as a read. Null for a path outside the roots or not a file.
export function filesVersions(p, roots) {
  const r = resolveInsideRoots(p, roots);
  if (!r || !fs.existsSync(r) || fs.statSync(r).isDirectory()) return null;
  const dir = path.join(path.dirname(r), ".files-backups"),
    base = path.basename(r);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const shown = path.join(path.dirname(p), ".files-backups");
  return names
    .map((n) =>
      n.startsWith(base + ".") && /^\d{10,16}$/.test(n.slice(base.length + 1))
        ? { name: n, at: Number(n.slice(base.length + 1)) }
        : null,
    )
    .filter(Boolean)
    .sort((a, b) => b.at - a.at)
    .slice(0, 20)
    .map((v) => ({ path: path.join(shown, v.name), at: new Date(v.at).toISOString() }));
}

// The parent-supplied actor: who a write through Files was made by, as the Studio that started this provider on its private socket
// says (x-openrig-by). Attribution only, never permission: at most 512 bytes of JSON with exactly one of person or email as a short
// string; anything else is unknown (null), never a refusal, so attribution never blocks a write.
export function parentActor(header) {
  const v = smallObject(header);
  if (!v) return null;
  const keys = Object.keys(v);
  if (keys.length !== 1 || !["person", "email"].includes(keys[0])) return null;
  const s = v[keys[0]];
  // eslint-disable-next-line no-control-regex -- control characters are exactly what this refuses
  if (typeof s !== "string" || !s.trim() || s.length > 200 || /[\u0000-\u001f]/.test(s))
    return null;
  return { [keys[0]]: s.trim() };
}

// A header's value as a JSON object of at most 512 bytes, else null.
function smallObject(header) {
  if (typeof header !== "string" || !header || Buffer.byteLength(header) > 512) return null;
  let v;
  try {
    v = JSON.parse(header);
  } catch {
    return null;
  }
  return v && typeof v === "object" && !Array.isArray(v) ? v : null;
}

// The agent identity the Studio's admission wrote: who a write through Files was made by when it reached this provider through the
// Studio's apps runtime, x-openrig-identity: {"agent":"<member@rig>"}, from a seat admission checked. Attribution only, never
// permission: exactly one key, agent, one seat in the shape member@rig. Anything else (a person, an email, a second key) is unknown
// (null), so this header can never make a write a person's.
const AGENT_SEAT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}@[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
export function agentIdentity(header) {
  const v = smallObject(header);
  if (!v) return null;
  const keys = Object.keys(v);
  if (keys.length !== 1 || keys[0] !== "agent") return null;
  return typeof v.agent === "string" && AGENT_SEAT.test(v.agent) ? { agent: v.agent } : null;
}

// ---- write journal ---------------------------------------------------------
// Who saved what through /api/files/write: one JSON line per successful write, { at, root, path, mtime, by }, where path is relative
// to the root it was saved in and by is { agent } or { person: { email, sub } } (null when this provider wasn't told who). A Studio
// can run two of these providers (the UI's own and the apps runtime's), so each keeps its own file, <studio>/.runtime/files-writes/<instance>.jsonl (folder 0700, file 0600, one
// line per append). On open, and again as it grows, lines older than 7 days and all but the newest `keep` are dropped. Without
// a studio folder (the provider passes OPENRIG_STUDIO_DIR, or its private socket's folder) it lives in memory. A journal that can't be written never fails the write: the line is kept in memory instead.
export function createWriteJournal({
  studioDir = process.env.OPENRIG_STUDIO_DIR || "",
  instance = "files",
  keep = 5000,
  keepMs = 7 * 86400_000,
  now = Date.now,
} = {}) {
  const base = path.resolve(studioDir || ".");
  const dir = resolveInsideRoots(path.join(base, ".runtime", "files-writes"), [base]);
  const name =
    String(instance)
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .slice(0, 80) || "files";
  const file = studioDir && dir ? path.join(dir, `${name}.jsonl`) : null;
  const slack = Math.max(1, Math.ceil(keep / 10));
  let mem = [],
    lines = 0;
  const fresh = (e) => e && typeof e === "object" && Date.parse(e.at) >= now() - keepMs;
  const parse = (text) =>
    text.split("\n").flatMap((l) => {
      try {
        return l ? [JSON.parse(l)] : [];
      } catch {
        return [];
      }
    });
  const trim = (list) => list.filter(fresh).slice(-keep);
  // Rewrites this instance's file with only what it keeps, whole (a reader never sees half of it).
  function compact() {
    let kept = [];
    try {
      kept = trim(parse(fs.readFileSync(file, "utf8")));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, kept.map((e) => JSON.stringify(e) + "\n").join(""), { mode: 0o600 });
    fs.renameSync(tmp, file);
    lines = kept.length;
  }
  if (file)
    try {
      compact();
    } catch {
      /* the first record tries again */ lines = keep + slack;
    }
  // An instance that no longer runs (a port that changed) leaves a file nobody trims: past keepMs untouched, it goes.
  if (file)
    try {
      for (const n of fs
        .readdirSync(dir)
        .filter((n) => n.endsWith(".jsonl") && n !== `${name}.jsonl`))
        if (fs.statSync(path.join(dir, n)).mtimeMs < now() - keepMs)
          fs.rmSync(path.join(dir, n), { force: true });
    } catch {
      /* kept */
    }
  // The roots' own real paths, through the one resolver.
  const located = (real, roots) => {
    for (const root of roots) {
      const r = resolveInsideRoots(root, [root]);
      if (r && resolveInsideRoots(real, [r])) return { root: r, path: path.relative(r, real) };
    }
    return null;
  };
  return {
    record(p, mtime, roots, by = null) {
      try {
        const real = resolveInsideRoots(p, roots);
        const at = real && located(real, roots);
        if (!at) return;
        const entry = {
          at: new Date(now()).toISOString(),
          root: at.root,
          path: at.path,
          mtime,
          by: by ?? null,
        };
        if (!file) return void (mem = trim([...mem, entry]));
        try {
          if (lines >= keep + slack) compact();
          fs.appendFileSync(file, JSON.stringify(entry) + "\n", { mode: 0o600 });
          lines++;
        } catch {
          mem = trim([...mem, entry]);
        }
      } catch {
        /* never the write's failure */
      }
    },
    // This file's writes, newest first, across every instance's file in the folder, plus any this one kept in memory.
    history(p, roots, limit = 50) {
      const real = resolveInsideRoots(p, roots);
      if (!real) return null;
      const all = [...mem];
      if (file) {
        let names = [];
        try {
          names = fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl") && !n.startsWith("."));
        } catch {
          /* none yet */
        }
        for (const n of names)
          try {
            all.push(...parse(fs.readFileSync(path.join(dir, n), "utf8")));
          } catch {
            /* skipped */
          }
      }
      return all
        .filter(
          (e) =>
            fresh(e) &&
            typeof e.root === "string" &&
            typeof e.path === "string" &&
            path.join(e.root, e.path) === real,
        )
        .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : (b.mtime ?? 0) - (a.mtime ?? 0)))
        .slice(0, limit);
    },
  };
}

// ---- the rest of the Files app --------------------------------------------
// The kind vocabulary is a contract with the page: files.html maps exactly these
// names to how it renders a file, and anything else is "other".
const FILE_KINDS = {
  image: /\.(png|jpe?g|gif|webp|svg)$/i,
  video: /\.(mp4|mov|webm)$/i,
  audio: /\.(mp3|wav|m4a|flac)$/i,
  markdown: /\.(md|markdown)$/i,
  html: /\.html?$/i,
  pdf: /\.pdf$/i,
  text: /\.(txt|json|jsonl|yaml|yml|mjs|js|ts|css|py|sh|toml|csv|vtt)$/i,
};
// A text view must decode every byte without loss, including files named .txt or .md. A sampled prefix alone can miss binary
// data later in a file. A caller passing an incomplete prefix can explicitly keep a split UTF-8 sequence open with stream mode.
export function looksBinary(buf, truncated = false) {
  if (buf.includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf, { stream: truncated });
    return false;
  } catch {
    return true;
  }
}
// Never written as text from here: a media or PDF type, or an existing file whose bytes aren't text (a save over a .docx would
// otherwise replace it with the text of its bytes).
const NOT_TEXT = new Set(["image", "video", "audio", "pdf"]);
export function notTextFile(r) {
  if (NOT_TEXT.has(fileKind(r))) return true;
  // Only a regular file is opened: opening a named pipe for reading would block this server.
  let st;
  try {
    st = fs.statSync(r);
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
  if (!st.isFile()) return false;
  let fd;
  try {
    fd = fs.openSync(r, "r");
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return false;
    const decoder = new TextDecoder("utf-8", { fatal: true }),
      buf = Buffer.alloc(65536);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      const chunk = buf.subarray(0, n);
      if (chunk.includes(0)) return true;
      try {
        decoder.decode(chunk, { stream: true });
      } catch {
        return true;
      }
    }
    try {
      decoder.decode();
      return false;
    } catch {
      return true;
    }
  } finally {
    fs.closeSync(fd);
  }
}
export const fileKind = (name) =>
  Object.entries(FILE_KINDS).find(([, re]) => re.test(name))?.[0] || "other";

export const MIME = {
  // exported for test/files-raw-guard.test.mjs: every type that can run code has a sandbox
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".md": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  // A PDF is shown inline by the browser's own viewer; Office files are downloaded, so they keep their real type.
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".doc": "application/msword",
  ".xls": "application/vnd.ms-excel",
  ".ppt": "application/vnd.ms-powerpoint",
};
// A file an agent or anyone wrote must never run as this Studio when its raw URL is opened. HTML keeps running its
// own script, as Files' preview frame already allows, but in an opaque origin with no Studio access; SVG and XML run nothing, and XML
// downloads. A PDF gets neither (the browser's viewer won't render in a sandbox); images, media and text are unchanged.
const RAW_SANDBOX = {
  ".html": "sandbox allow-scripts",
  ".htm": "sandbox allow-scripts",
  ".xhtml": "sandbox allow-scripts",
  ".svg": "sandbox",
  ".xml": "sandbox",
  ".xsl": "sandbox",
  ".xslt": "sandbox",
};
const RAW_DOWNLOAD = new Set([".xml", ".xsl", ".xslt"]);
export function rawGuard(p) {
  const ext = path.extname(p).toLowerCase(),
    h = {};
  if (RAW_SANDBOX[ext]) h["content-security-policy"] = RAW_SANDBOX[ext];
  if (RAW_DOWNLOAD.has(ext)) h["content-disposition"] = "attachment";
  return h;
}
export const mimeFor = (p) => MIME[path.extname(p).toLowerCase()] || "application/octet-stream";

// Resolve for byte-serving. Returns the validated path plus what the front
// needs to stream it; the front owns ranges because that is an HTTP concern.
export function filesRaw(p, roots) {
  const r = resolveInsideRoots(p, roots);
  if (!r || !fs.existsSync(r)) return null;
  const st = fs.statSync(r);
  if (st.isDirectory()) return null;
  return { path: r, mime: mimeFor(r), size: st.size };
}

// Bounded filename search across the roots. Caps at 60 hits and depth 6 so a
// deep tree cannot stall the UI. Each hit is re-checked against the roots: the
// walk starts inside one, but a symlinked subdirectory could still leave it.
// within: one root (an absolute path that is one of the roots) to search only there; otherwise every root, in order.
// Bounded: at most 60 hits and about 2 s of walking; a search that stopped early says so (more: true on the array, sent as more).
export function filesSearch(q, roots, within = null, { budgetMs = 2000, now = Date.now } = {}) {
  const needle = String(q || "").toLowerCase();
  const hits = [],
    until = now() + budgetMs;
  const walk = (dir, depth) => {
    if (hits.length >= 60 || depth > 6) return;
    if (now() > until) {
      hits.more = true;
      return;
    }
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(".") || name === "node_modules" || name === "vendor") continue;
      const full = path.join(dir, name);
      let st;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!name.toLowerCase().includes(needle)) continue;
      if (!resolveInsideRoots(full, roots)) continue;
      hits.push({ name, path: full, kind: fileKind(name) });
      if (hits.length >= 60) {
        hits.more = true;
        return;
      }
    }
  };
  const only = within ? roots.find((r) => path.resolve(r) === path.resolve(within)) : null;
  if (within && !only) return null;
  for (const root of only ? [only] : roots) walk(root, 0);
  return hits;
}

// tags.jsonl is an append-only add/remove log; replay it into current state.
export function filesTags(rootDir, roots) {
  const r = resolveInsideRoots(rootDir, roots);
  if (!r) return null;
  const tagsPath = [path.join(r, "tags.jsonl")].find((p) => fs.existsSync(p));
  if (!tagsPath) return { tags: {} };
  const tags = {};
  for (const line of fs.readFileSync(tagsPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e.op === "add") (tags[e.tag] = tags[e.tag] || new Set()).add(e.asset);
      if (e.op === "remove") tags[e.tag]?.delete(e.asset);
    } catch {
      /* a malformed line is skipped, not fatal */
    }
  }
  return {
    tagsPath,
    tags: Object.fromEntries(
      Object.entries(tags)
        .filter(([, v]) => v.size)
        .map(([k, v]) => [k, [...v]]),
    ),
  };
}

// ---- agent-driven navigation ----------------------------------------------
// The agent in the sidebar POSTs a path and the open Files page jumps to it.
// In memory, per process.
let FILES_GOTO = null;
export function gotoGet() {
  return FILES_GOTO;
}
export function gotoSet(p, roots) {
  const r = resolveInsideRoots(p, roots);
  if (!r || !fs.existsSync(r)) return null;
  FILES_GOTO = { path: r, ts: Date.now() };
  return FILES_GOTO;
}

// ---- root overlay ----------------------------------------------------------
// The owner can add their own folders to the browsable set from the page, and
// they persist in the Studio's folder. rootAddable stops the owner exposing their
// own keys in a browsable pane by accident; it is a courtesy, not a security gate.
const OVERLAY_PATH = path.join(STUDIO_DIR, "studio.files-roots.json");
// Folders, relative to the home, where well-known tools keep keys and credentials. Neither one of these nor a folder that
// contains one (~/.config holds gcloud's) can be added.
export const CREDENTIAL_DIRS = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".config/gcloud",
  ".config/gh",
  ".config/rclone",
  ".password-store",
  ".secrets",
];

export function rootAddable(p) {
  let real, home;
  try {
    real = fs.realpathSync(p);
  } catch {
    return { ok: false, error: "That folder doesn't exist." };
  }
  try {
    home = fs.realpathSync(os.homedir());
  } catch {
    home = os.homedir();
  }
  if (!fs.statSync(real).isDirectory()) return { ok: false, error: "That's a file, not a folder." };
  if (real === home)
    return { ok: false, error: "Your whole home folder is too broad. Add a folder inside it." };
  if (!real.startsWith(home + path.sep))
    return { ok: false, error: "Add a folder inside your home folder." };
  for (const rel of CREDENTIAL_DIRS) {
    const d = path.join(home, rel);
    if (real === d || real.startsWith(d + path.sep))
      return { ok: false, error: `~/${rel} holds keys or credentials, so Files won't show it.` };
    if (d.startsWith(real + path.sep))
      return {
        ok: false,
        error: `That folder holds ~/${rel}, where keys or credentials live. Add a folder inside it instead.`,
      };
  }
  return { ok: true, real };
}

export function readOverlay() {
  try {
    return JSON.parse(fs.readFileSync(OVERLAY_PATH, "utf8")).add || [];
  } catch {
    return [];
  }
}

// The overlay path is the provider's own, and still goes through the resolver, so
// verify-containment's write rule holds without an exemption.
export function rootsMutate({ op, path: p }) {
  const dest = resolveInsideRoots(OVERLAY_PATH, [STUDIO_DIR]);
  if (!dest) return { ok: false, error: "the folder list isn't inside the Studio's folder" };
  const add = readOverlay();
  if (op === "add") {
    const v = rootAddable(p || "");
    if (!v.ok) return { ok: false, error: v.error };
    if (!add.includes(v.real)) add.push(v.real);
  } else if (op === "remove") {
    const i = add.indexOf(p);
    if (i > -1) add.splice(i, 1);
  } else {
    return { ok: false, error: "op must be add|remove" };
  }
  if (fs.existsSync(dest)) fs.copyFileSync(dest, `${dest}.${Date.now()}.bak`);
  fs.writeFileSync(dest, JSON.stringify({ add }, null, 2) + "\n");
  return { ok: true };
}

// ---- Versioned folders: Git is the one version store ------------------------------------------------------------------------------
// A folder the Studio marks as versioned (--versioned <folder>, one of this provider's roots) keeps each file's versions as Git commits:
// a save through Files commits exactly that one file (git commit --only), authored by the person the Studio says made it, else unknown;
// a watcher commits changes made outside Studio (an agent's own tools), authored unknown, its message quoting what the file says made it.
// Everywhere else, including a person's own repository that isn't marked, versions are the .files-backups copies as before. Git runs
// without a shell, its arguments a list, never a ref expression from a caller: a version is read only by a full commit id that this
// file's own history lists.
const GIT = process.env.OPENRIG_FILES_GIT || "git";
const GIT_ENV = {
  GIT_COMMITTER_NAME: "Studio",
  GIT_COMMITTER_EMAIL: "studio@localhost",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
};
// No hooks and no file-system monitor, whatever the repository's own config says (an agent's tools can write its .git/config).
const GIT_SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
const UNKNOWN = { name: "Unknown", email: "unknown@localhost" };
function git(top, args, { input } = {}) {
  const r = spawnSync(GIT, [...GIT_SAFE, "-C", top, ...args], {
    encoding: "buffer",
    env: { ...process.env, ...GIT_ENV },
    timeout: 15000,
    input,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { ok: r.status === 0, out: r.stdout ?? Buffer.alloc(0), err: String(r.stderr ?? "") };
}
const realOr = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};
const within = (base, p) => {
  const rel = path.relative(base, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/**
 * The versioned place of a file: { real, top, rel } when it's inside a versioned folder whose Git repository is that folder or inside
 * it, else null. A repository that starts ABOVE the versioned folder (a home folder or projects tree kept in Git) is the person's own,
 * never committed to: the file keeps .files-backups copies instead.
 */
export function versionedAt(p, versionedRoots) {
  if (!versionedRoots?.length) return null;
  const r = resolveInsideRoots(p, versionedRoots);
  if (!r) return null;
  const vroot = versionedRoots
    .map(realOr)
    .filter((v) => v && within(v, r))
    .sort((a, b) => b.length - a.length)[0];
  if (!vroot) return null;
  let dir = path.dirname(r);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  if (!within(vroot, dir)) dir = vroot;
  const t = git(dir, ["rev-parse", "--show-toplevel"]);
  if (!t.ok) return null;
  const top = realOr(String(t.out).trim());
  if (!top || !within(vroot, top)) return null;
  return { real: r, top, rel: path.relative(top, r).split(path.sep).join("/") };
}

// The repository's index lock, wherever its .git is (a folder, or a file pointing elsewhere for a worktree or submodule).
const indexLock = (top) => {
  const g = git(top, ["rev-parse", "--git-path", "index.lock"]);
  return g.ok ? path.resolve(top, String(g.out).trim()) : path.join(top, ".git", "index.lock");
};

// A save through Files that found the index locked: the watcher commits it once the lock is gone, still as that save (who made it),
// as long as the file is still what that save wrote.
const pendingSaves = new Map();
/** Remember who made a save that couldn't be committed yet (commitFile answered busy). */
export function pendingSave(at, actor) {
  let mtimeMs = null;
  try {
    mtimeMs = fs.statSync(at.real).mtimeMs;
  } catch {
    /* gone */
  }
  pendingSaves.set(at.real, { actor, mtimeMs });
}

// Who a commit is authored as: an agent as itself, by its seat, with an address that is no one's mailbox (never as a person or the
// owner); the person or e-mail the Studio says made it; else unknown. Never a file's own text.
const authorOf = (actor) =>
  actor?.agent
    ? { name: String(actor.agent), email: "agent@localhost" }
    : actor?.person
      ? { name: String(actor.person), email: "person@localhost" }
      : actor?.email
        ? { name: String(actor.email), email: String(actor.email) }
        : UNKNOWN;
const oneLine = (s, n = 80) =>
  String(s ?? "")
    // eslint-disable-next-line no-control-regex -- control characters are exactly what this removes
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, n);

/**
 * Commit exactly one file's current state (added, changed or deleted), never anything else staged. -> { ok, rev } | { ok: true, none }
 * (nothing changed) | { ok: false, busy } (the repository's index is locked: someone's own git is running; try again later) | { ok: false }.
 */
export function commitFile(at, { actor = null, message }) {
  // One file only: a folder is never committed as a whole (that would sweep in whatever else is in it).
  if (fs.existsSync(at.real) && !fs.statSync(at.real).isFile()) return { ok: false };
  if (fs.existsSync(indexLock(at.top))) return { ok: false, busy: true };
  const st = git(at.top, ["status", "--porcelain", "--", at.rel]);
  if (!st.ok) return { ok: false };
  if (!String(st.out).trim()) return { ok: true, none: true };
  const staged = fs.existsSync(at.real)
    ? git(at.top, ["add", "--", at.rel])
    : git(at.top, ["rm", "--cached", "--quiet", "--ignore-unmatch", "--", at.rel]);
  if (!staged.ok) return { ok: false };
  const a = authorOf(actor);
  const c = git(at.top, [
    "commit",
    "--quiet",
    "--no-verify",
    "--only",
    "-m",
    oneLine(message, 200) || "saved",
    "--author",
    `${oneLine(a.name, 120)} <${oneLine(a.email, 120)}>`,
    "--",
    at.rel,
  ]);
  if (!c.ok) return /index\.lock/.test(c.err) ? { ok: false, busy: true } : { ok: false };
  const h = git(at.top, ["rev-parse", "HEAD"]);
  return { ok: true, rev: String(h.out).trim() };
}

/** A versioned file's versions, newest first (at most `limit`): [{ rev, at, by, note }]; by is null when the author is unknown. Only
 * the versions under its current name (each is read as <rev>:<its path now>), so a renamed file starts a new history. */
export function gitVersions(at, limit = 50) {
  const r = git(at.top, [
    "log",
    `-n${Math.max(1, Math.min(200, limit))}`,
    "--format=%H%x1f%aI%x1f%an%x1f%s%x1e",
    "--",
    at.rel,
  ]);
  if (!r.ok) return [];
  return String(r.out)
    .split("\u001e")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [rev, when, name, note] = l.split("\u001f");
      return {
        rev,
        at: new Date(when).toISOString(),
        by: name && name !== UNKNOWN.name ? name : null,
        note: note ?? "",
      };
    })
    .filter((v) => /^[0-9a-f]{40}$/.test(v.rev));
}

/** One version's text: only a full commit id this file's history lists, and only when that commit has the file. -> string | null */
export function gitReadAt(at, rev) {
  if (typeof rev !== "string" || !/^[0-9a-f]{40}$/.test(rev)) return null;
  if (!gitVersions(at, 200).some((v) => v.rev === rev)) return null;
  const spec = `${rev}:${at.rel}`;
  if (!git(at.top, ["cat-file", "-e", spec]).ok) return null;
  const r = git(at.top, ["show", spec]);
  return r.ok ? r.out.toString("utf8") : null;
}

// What a Markdown file's header says made it (its by: line), as data: one line, at most 80 characters. Shown labelled as what the file
// says, never as the author.
export function fileSays(real) {
  try {
    const head = fs.readFileSync(real, "utf8").slice(0, 8192).split("\n");
    if (head[0].replace(/\r$/, "") !== "---") return null;
    for (let i = 1; i < head.length && head[i].replace(/\r$/, "") !== "---"; i++) {
      const m = head[i].match(/^by\s*:\s*(.+?)\s*$/);
      if (m) return oneLine(m[1].replace(/^["']|["']$/g, "")) || null;
    }
  } catch {
    /* gone, or not text */
  }
  return null;
}

/**
 * The watcher for versioned folders: a change made outside Studio is committed once the file has been quiet for quietMs (or, while it
 * keeps changing, after maxMs), so a burst of saves is one version. Dot folders (.git, .files-backups) are never committed. A locked
 * index is tried again later. On start, changes made while nobody was watching are committed too. -> { stop() }
 */
export function watchVersioned(
  versionedRoots,
  {
    quietMs = 20000,
    maxMs = 60000,
    sweepMs = Math.max(quietMs, 5000),
    watch = true,
    log = () => {},
  } = {},
) {
  const timers = new Map(),
    first = new Map(),
    watchers = [];
  const commitOutside = (file) => {
    const at = versionedAt(file, versionedRoots);
    if (!at) return;
    // A Studio save that found the index locked is committed as that save, if the file is still what it wrote.
    const pend = pendingSaves.get(at.real);
    pendingSaves.delete(at.real);
    let still = false;
    try {
      still = !!pend && fs.statSync(at.real).mtimeMs === pend.mtimeMs;
    } catch {
      /* gone */
    }
    const says = fs.existsSync(at.real) ? fileSays(at.real) : null;
    const r = still
      ? commitFile(at, { actor: pend.actor, message: "saved in Studio" })
      : commitFile(at, {
          actor: null,
          message: `changed outside Studio${says ? ` (file says: ${says})` : ""}`,
        });
    if (r.busy && still) pendingSaves.set(at.real, pend);
    if (r.busy) schedule(file);
    else if (r.rev) log(`committed ${at.rel}`);
  };
  const schedule = (file) => {
    clearTimeout(timers.get(file));
    if (!first.has(file)) first.set(file, Date.now());
    const wait = Math.max(0, Math.min(quietMs, first.get(file) + maxMs - Date.now()));
    timers.set(
      file,
      setTimeout(() => {
        timers.delete(file);
        first.delete(file);
        commitOutside(file);
      }, wait),
    );
  };
  // Every uncommitted change in a versioned folder, as Git sees it: on start (changes made while nobody watched), and again every
  // sweepMs, because the file-system watch can miss one (on Linux it watches each file, and a file replaced by a rename, as `sed -i`
  // or an editor's safe save does, drops out of it). A file already waiting for its quiet time is left to that timer.
  const sweep = (real) => {
    // A folder whose repository starts above it is never committed to (versionedAt), so it isn't scanned either: a home repository's
    // untracked files every sweep would be churn for nothing. Checked each time, so a folder that gets its own repository starts.
    const top = String(git(real, ["rev-parse", "--show-toplevel"]).out).trim();
    if (!top || !within(real, realOr(top) ?? top)) return;
    const st = git(real, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."]);
    if (!st.ok) return;
    const entries = String(st.out).split("\u0000");
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!e) continue;
      // A staged rename or copy is two entries ("R  new", then "old"): the old name is skipped, the new one is what to commit.
      if (/^[RC]/.test(e)) i++;
      const rel = e.slice(3),
        file = top && rel ? path.join(top, rel) : null;
      if (file && !rel.split("/").some((x) => x.startsWith(".")) && !timers.has(file))
        schedule(file);
    }
  };
  const reals = [];
  for (const root of versionedRoots) {
    const real = resolveInsideRoots(root, versionedRoots);
    if (!real) continue;
    reals.push(real);
    sweep(real);
    if (!watch) continue; // sweeps only (a folder whose file system can't be watched, a network mount say)
    try {
      watchers.push(
        fs.watch(real, { recursive: true }, (_e, name) => {
          if (
            !name ||
            String(name)
              .split(path.sep)
              .some((x) => x.startsWith("."))
          )
            return;
          schedule(path.join(real, String(name)));
        }),
      );
    } catch (e) {
      log(`can't watch ${root}: ${e.message}`);
    }
  }
  const sweeper = setInterval(() => {
    for (const real of reals) sweep(real);
  }, sweepMs);
  sweeper.unref?.();
  return {
    stop() {
      clearInterval(sweeper);
      for (const w of watchers) w.close();
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}
