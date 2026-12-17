// The project credentials provider: which 1Password references a Studio's agents use (never a value), and connect, disconnect and
// references for them. The Studio's connections page reads and changes them here.
// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
//
//   GET  /api/hosts/project-secrets                 the nonsecret status (lib/project-secrets.mjs)
//   POST /api/hosts/project-secrets/connect         { token, project?, custodian? }   store or replace the service-account token
//   POST /api/hosts/project-secrets/disconnect      {}                                remove the stored token
//   POST /api/hosts/project-secrets/references      { action: "set", name, reference } | { action: "remove", name }
// Usage: node secrets-server.mjs --port <n>. The Studio folder is OPENRIG_STUDIO_DIR. A token never leaves this machine: nothing here
// returns it, logs a request body or echoes one.
//
// Who may: the owner check every provider here runs first (../lib/admit.mjs over ../lib/owner-check.mjs, the one module a deployment
// replaces): this machine's own Studio, and for a write from a browser its own address, as JSON. Every refusal answers { why }, the
// field the Studio's page shows.
import fs from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { checked } from "../lib/admit.mjs";
import { createProjectSecrets, ROUTE } from "./lib/project-secrets.mjs";
import {
  handleProjectSecretsWrite,
  WRITE_ROUTES,
  MAX_BODY_BYTES,
} from "./lib/project-secrets-api.mjs";

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(n);
  return i > -1 && argv[i + 1] ? argv[i + 1] : d;
};
const PORT = Number(arg("--port", 0));
const studioDir = () => process.env.OPENRIG_STUDIO_DIR || "";
export const TOO_LARGE = "that request is too large; nothing was changed";

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(JSON.stringify(body));
};
// Too large: answered at once, then the rest of the body is read and dropped, so a client still uploading finishes its send and reads
// the 413 rather than a reset. Past DRAIN_LIMIT bytes, or DRAIN_MS, the connection is closed instead.
const DRAIN_LIMIT = 16 * 1024 * 1024,
  DRAIN_MS = 10_000;
const tooLarge = (req, res) => {
  let drained = 0;
  const stop = () => req.destroy();
  const timer = setTimeout(stop, DRAIN_MS);
  timer.unref();
  req.on("data", (c) => {
    drained += c.length;
    if (drained > DRAIN_LIMIT) stop();
  });
  req.once("end", () => clearTimeout(timer));
  req.once("close", () => clearTimeout(timer));
  req.resume();
  send(res, 413, { why: TOO_LARGE });
};
// The body, as text; TOO_BIG once it passes MAX_BODY_BYTES (the rest is left for tooLarge to drain); null if it can't be read.
const TOO_BIG = Symbol("too big");
const readBody = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    const done = (v) => {
      req.off("data", onData).off("end", onEnd).off("error", onError);
      resolve(v);
    };
    const onData = (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        req.pause();
        done(TOO_BIG);
      } else chunks.push(c);
    };
    const onEnd = () => done(Buffer.concat(chunks).toString("utf8"));
    const onError = () => done(null);
    req.on("data", onData).on("end", onEnd).on("error", onError);
  });
const secrets = createProjectSecrets({ studioDir: studioDir() });
const writes = new Set(Object.values(WRITE_ROUTES));

export const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, "http://localhost");
  } catch {
    return send(res, 400, { why: "That request couldn't be read." });
  }
  if (writes.has(url.pathname)) {
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return send(res, 405, { why: "POST only" });
    }
    const owner = await checked(req);
    if (!owner.ok) return send(res, 403, { why: owner.why });
    if (url.search) return send(res, 400, { why: "no query here" });
    if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) return tooLarge(req, res);
    const body = await readBody(req);
    if (body === TOO_BIG) return tooLarge(req, res);
    if (body === null)
      return send(res, 400, { why: "the request couldn't be read; nothing was changed" });
    const r = await handleProjectSecretsWrite({
      studioDir: studioDir(),
      path: url.pathname,
      rawBody: body,
    });
    return send(res, r.status, r.body);
  }
  if (url.pathname === ROUTE) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("allow", "GET, HEAD");
      return send(res, 405, { why: "read only: GET" });
    }
    const owner = await checked(req);
    if (!owner.ok) return send(res, 403, { why: owner.why });
    if ([...url.searchParams.keys()].length) return send(res, 400, { why: "no query here" });
    return send(res, 200, await secrets.read());
  }
  return send(res, 404, { why: "not found" });
});

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, "127.0.0.1", () =>
    console.log(`studio-secrets: http://127.0.0.1:${server.address().port}`),
  );
}
