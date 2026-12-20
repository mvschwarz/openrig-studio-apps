#!/usr/bin/env node
// The Files provider: browse, read, search, tag and edit the folders this Studio binds, plus the go-to channel an agent uses to
// open a file in the Files page. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// Every request passes the local owner check (../lib/owner-check.mjs): a loopback Host, and a browser write must be same-origin
// JSON. Every path a request names goes through the one resolver in host-backend.mjs, so nothing outside the bound folders is
// read or written.
//
// Usage: node host-server.mjs (--port <n> | --socket <path> [--by-from-parent]) [--root <dir> ...]
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import {
  filesTree,
  filesRead,
  filesWrite,
  filesVersions,
  parentActor,
  agentIdentity,
  filesRaw,
  filesSearch,
  filesTags,
  gotoGet,
  gotoSet,
  rootsMutate,
  fileRoots,
  rawGuard,
  createWriteJournal,
  resolveInsideRoots,
  versionedAt,
  commitFile,
  pendingSave,
  gitVersions,
  gitReadAt,
  watchVersioned,
} from "./host-backend.mjs";
import { checked } from "../lib/admit.mjs";
import { refuse } from "../lib/owner-check.mjs";
import { sendFile } from "../lib/send-file.mjs";

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(n);
  return i > -1 && argv[i + 1] ? argv[i + 1] : d;
};
const PORT = Number(arg("--port", 8797));
const SOCKET = arg("--socket", "");
// --by-from-parent: the Studio that starts this provider on its own private socket says who made each write (x-openrig-by on
// /api/files/write), and the write journal records that. Only on that socket: on a TCP port any client could claim any author, so the
// flag there stops the start.
const BY_FROM_PARENT = argv.includes("--by-from-parent");
if (BY_FROM_PARENT && !SOCKET) {
  console.error(
    "studio-host: --by-from-parent needs --socket (the Studio's own private socket); not starting on a TCP port with it.",
  );
  process.exit(2);
}
// OPENRIG_STUDIO_IDENTITY_HEADER names the header the Studio's admission writes who is asking in (x-openrig-identity, with
// {"agent":"<member@rig>"}). It's read only when that's set AND this process runs under the Studio's per-boot child key (its marker
// on globalThis): every request then came through the Studio, so the header is what admission wrote, not what a client sent. Set
// that way, a write with no usable identity is unknown (null), never the caller's word. Otherwise the header is ignored.
const CHILD_MARKER = Symbol.for("openrig.studio.childKey");
const STUDIO_IDENTITY = (() => {
  const name = String(process.env.OPENRIG_STUDIO_IDENTITY_HEADER || "")
    .toLowerCase()
    .trim();
  return /^[a-z0-9-]{1,64}$/.test(name) && globalThis[CHILD_MARKER] === true ? name : null;
})();
// Exactly one value of a header, else nothing: a header sent twice names no one.
const oneValue = (req, name) => {
  const all = req.headersDistinct?.[name];
  return Array.isArray(all) && all.length === 1 ? all[0] : undefined;
};
const ROOTS = argv.reduce(
  (a, v, i) => (v === "--root" && argv[i + 1] ? [...a, argv[i + 1]] : a),
  [],
);
const roots = () => fileRoots({ filesRoots: ROOTS });
// --versioned <folder>: a root whose files keep their versions as Git commits (it must be one of the roots, or inside one, and a Git
// work tree). Only folders named here: a person's own repository elsewhere is never committed to.
const VERSIONED = argv
  .reduce((a, v, i) => (v === "--versioned" && argv[i + 1] ? [...a, argv[i + 1]] : a), [])
  .filter((v) => resolveInsideRoots(v, ROOTS));
// One journal file per instance, named by its port or socket (never its pid), so it stays the same across restarts. Its folder: the
// Studio's (OPENRIG_STUDIO_DIR), else, on a private socket, the socket's own folder (0700, kept across restarts: a Studio restarts this
// provider on every change of Files folders, and a journal in memory forgot who saved what each time). Never inside a Files folder,
// where it would show in Files and travel with the person's repository.
const journal = createWriteJournal({
  studioDir: process.env.OPENRIG_STUDIO_DIR || (SOCKET ? path.dirname(path.resolve(SOCKET)) : ""),
  instance: SOCKET ? `socket-${path.basename(SOCKET)}` : `port-${PORT}`,
});

const json = (res, code, obj) => {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
};
// A request's body as text: the bytes are gathered first and decoded once, so a character split across two chunks arrives whole (each
// chunk decoded alone turned it into U+FFFD, written to disk). Bounded by bytes: past BODY_MAX it is refused.
const BODY_MAX = 16 * 1024 * 1024;
const body = (req) =>
  new Promise((ok, no) => {
    const parts = [];
    let n = 0;
    req.on("data", (c) => {
      n += c.length;
      if (n > BODY_MAX) {
        req.destroy();
        return no(Object.assign(new Error("too large"), { tooLarge: true }));
      }
      parts.push(c);
    });
    req.on("end", () => ok(Buffer.concat(parts).toString("utf8")));
    req.on("error", no);
  });

const server = http.createServer(async (req, res) => {
  // A request target that isn't a URL (`//x:99999/a`) is refused here; thrown, it would end this provider.
  let url;
  try {
    url = new URL(req.url, "http://x");
  } catch {
    res.writeHead(400);
    return res.end();
  }
  const p = url.pathname;
  const R = roots();
  try {
    const owner = await checked(req);
    if (!owner.ok) return refuse(res, owner.why);
    if (p === "/") return json(res, 200, { ok: true, provider: "@openrig/studio-host", roots: R });

    // versioned: the folders whose saves are Git commits here, so another machine's Core can send their saves and version reads to this
    // provider (and keep the versioning rules in one place).
    if (p === "/api/files/roots" && req.method === "GET")
      return json(res, 200, {
        ok: true,
        roots: R,
        versioned: VERSIONED.map((v) => path.resolve(v)),
      });
    if (p === "/api/files/roots" && req.method === "POST") {
      const r = rootsMutate(JSON.parse((await body(req)) || "{}"));
      return json(res, r.ok ? 200 : 400, r.ok ? { ok: true, roots: roots() } : r);
    }
    if (p === "/api/files/tree") {
      const t = filesTree(url.searchParams.get("dir"), R);
      // A person reads these. Null means missing or outside the roots, and this route can't say which, so it says both.
      return t
        ? json(res, 200, { ok: true, ...t })
        : json(res, 400, {
            ok: false,
            error: "That folder wasn't found, or this machine can't open it. Check the path.",
          });
    }
    // A versioned file's earlier version: ?rev=<full commit id> that its versions list. Text only.
    if (p === "/api/files/read" && url.searchParams.get("rev")) {
      const at = versionedAt(url.searchParams.get("path") || "", VERSIONED);
      if (!at)
        return json(res, 400, {
          ok: false,
          error: "That file doesn't keep its versions in Git here.",
        });
      const content = gitReadAt(at, url.searchParams.get("rev"));
      return content == null
        ? json(res, 404, { ok: false, error: "That version of the file wasn't found." })
        : json(res, 200, { ok: true, kind: "text", content, rev: url.searchParams.get("rev") });
    }
    if (p === "/api/files/read") {
      const f = filesRead(url.searchParams.get("path") || "", R);
      return f
        ? json(res, 200, { ok: true, ...f })
        : json(res, 400, {
            ok: false,
            error: "That file wasn't found, or this machine can't open it. Check the path.",
          });
    }
    if (p === "/api/files/write" && req.method === "POST") {
      const { path: fp, content, baseMtime } = JSON.parse((await body(req)) || "{}");
      let mtime;
      const at = versionedAt(fp, VERSIONED);
      try {
        mtime = filesWrite(fp, content ?? "", baseMtime, R, { backup: !at });
      } catch (e) {
        if (e.conflict) return json(res, 409, { ok: false, conflict: true, ...e.current });
        if (e.notFound) return json(res, 404, { ok: false, gone: true, error: String(e.message) });
        return json(res, e.notText ? 415 : 400, { ok: false, error: String(e.message) });
      }
      // Who made it: with --by-from-parent, the actor the parent Studio sent (unknown when none or unusable); else, with the Studio's
      // identity header read (above), the agent it names (unknown when none or unusable); otherwise the check's own.
      const actor = BY_FROM_PARENT
        ? parentActor(req.headers["x-openrig-by"])
        : STUDIO_IDENTITY
          ? agentIdentity(oneValue(req, STUDIO_IDENTITY))
          : owner.by;
      journal.record(fp, mtime, R, actor);
      // In a versioned folder the save is a commit of this one file, authored by who the Studio says made it (else unknown). A locked
      // index (someone's own git running) leaves it to the watcher, which commits it once the lock is gone, still as this save.
      const c = at ? commitFile(at, { actor, message: "saved in Studio" }) : null;
      if (c?.busy) pendingSave(at, actor);
      return json(res, 200, { ok: true, mtime, ...(c?.rev ? { rev: c.rev } : {}) });
    }
    // Who saved this file through the route above, newest first (at most 50); the same path rules as a read.
    if (p === "/api/files/history" && req.method === "GET") {
      const writes = journal.history(url.searchParams.get("path") || "", R);
      return writes
        ? json(res, 200, { ok: true, writes })
        : json(res, 400, {
            ok: false,
            error: "That file wasn't found, or this machine can't open it. Check the path.",
          });
    }
    // The earlier versions Files kept of this file (newest first, at most 20), each read through /api/files/read.
    if (p === "/api/files/versions" && req.method === "GET") {
      // A versioned file's versions are its commits ({ rev, at, by, note }; read with ?rev=); elsewhere the .files-backups copies.
      const at = versionedAt(url.searchParams.get("path") || "", VERSIONED);
      if (at && filesRead(url.searchParams.get("path") || "", R))
        return json(res, 200, { ok: true, store: "git", versions: gitVersions(at) });
      const versions = filesVersions(url.searchParams.get("path") || "", R);
      return versions
        ? json(res, 200, { ok: true, versions })
        : json(res, 400, {
            ok: false,
            error: "That file wasn't found, or this machine can't open it. Check the path.",
          });
    }
    // Range matters: without 206 an mp4 will not play in a browser at all.
    if (p === "/api/files/raw") {
      const f = filesRaw(url.searchParams.get("path") || "", R);
      if (!f) {
        res.writeHead(404);
        return res.end();
      }
      // The type is the file's own, never sniffed; rawGuard sandboxes anything that could run as this Studio.
      const base = {
        "content-type": f.mime,
        "x-content-type-options": "nosniff",
        ...rawGuard(f.path),
        "accept-ranges": "bytes",
      };
      // An unsatisfiable range is a 416 and an unreadable file a plain refusal; neither ends this provider.
      return sendFile(res, f.path, base, req.headers.range);
    }
    if (p === "/api/files/search") {
      const q = (url.searchParams.get("q") || "").trim();
      // root: search only that one of the roots (an unknown root is refused, never widened to all).
      const within = url.searchParams.get("root") || null,
        hits = q.length < 2 ? [] : filesSearch(q, R, within);
      return hits
        ? json(res, 200, { ok: true, hits, ...(hits.more ? { more: true } : {}) })
        : json(res, 400, {
            ok: false,
            error: "That folder isn't one of this machine's Files folders.",
          });
    }
    if (p === "/api/files/tags") {
      const t = filesTags(url.searchParams.get("root") || "", R);
      return t
        ? json(res, 200, { ok: true, ...t })
        : json(res, 400, { ok: false, error: "root outside pins" });
    }
    if (p === "/api/files/goto" && req.method === "GET")
      return json(res, 200, { ok: true, goto: gotoGet() });
    if (p === "/api/files/goto" && req.method === "POST") {
      const { path: gp } = JSON.parse((await body(req)) || "{}");
      return gotoSet(gp || "", R)
        ? json(res, 200, { ok: true })
        : json(res, 400, { ok: false, error: "not found or outside roots" });
    }
    res.writeHead(404);
    res.end();
  } catch (e) {
    // Headers already sent means the answer is under way; a second writeHead would end this provider.
    if (res.headersSent) return res.destroy();
    if (e?.tooLarge)
      return json(res, 413, {
        ok: false,
        error: "That's too large to save here. Nothing was changed.",
      });
    json(res, 500, { ok: false, error: String(e.message || e) });
  }
});
// --socket <path>: listen on a unix socket instead of a loopback port. A host that runs this provider for a Studio reached from
// elsewhere keeps it in a private folder, since loopback is no boundary between accounts on one machine. The socket is created
// 0600 (owner only) from the start. Its folder must be this account's and not writable by anyone else (or another account could swap
// the socket). A leftover entry at the path is replaced only if it is a socket nothing answers on (a crashed run's); a socket another
// instance is serving, anything else, or a path that can't be read refuses to start.
if (SOCKET) {
  const stop = (why) => {
    console.error(`studio-host: ${why}`);
    process.exit(1);
  };
  try {
    const parent = fs.statSync(path.dirname(path.resolve(SOCKET)));
    if (typeof process.getuid === "function" && parent.uid !== process.getuid())
      stop(`${path.dirname(SOCKET)} isn't this account's folder`);
    if (parent.mode & 0o022)
      stop(`${path.dirname(SOCKET)} is writable by others; keep the socket in a private folder`);
  } catch (e) {
    stop(`${path.dirname(SOCKET)}: ${e.message}`);
  }
  let leftover = null;
  try {
    leftover = fs.lstatSync(SOCKET);
  } catch (e) {
    if (e?.code !== "ENOENT") stop(`${SOCKET}: ${e.message}`);
  }
  if (leftover && !leftover.isSocket()) stop(`${SOCKET} exists and isn't a socket`);
  if (leftover) {
    const live = await new Promise((resolve) => {
      const c = net.connect(SOCKET, () => {
        c.destroy();
        resolve(true);
      });
      c.on("error", () => resolve(false));
    });
    if (live) stop(`${SOCKET} is in use by another running instance`);
    fs.unlinkSync(SOCKET);
  }
  const mask = process.umask(0o177);
  server.listen(SOCKET, () => {
    fs.chmodSync(SOCKET, 0o600);
    console.log(`studio-host: unix:${SOCKET} roots=${roots().length}`);
  });
  process.umask(mask);
} else
  server.listen(PORT, "127.0.0.1", () =>
    console.log(`studio-host: http://127.0.0.1:${PORT}/ roots=${roots().length}`),
  );

// Versioned folders: commit changes made outside Studio (an agent's own tools), a burst of saves as one version.
if (VERSIONED.length)
  watchVersioned(VERSIONED, {
    quietMs: Number(process.env.OPENRIG_FILES_QUIET_MS) || 20000,
    maxMs: Number(process.env.OPENRIG_FILES_MAX_MS) || 60000,
    ...(Number(process.env.OPENRIG_FILES_SWEEP_MS) > 0
      ? { sweepMs: Number(process.env.OPENRIG_FILES_SWEEP_MS) }
      : {}),
    watch: process.env.OPENRIG_FILES_WATCH !== "0",
    log: (m) => console.error(`studio-host: versions: ${m}`),
  });
