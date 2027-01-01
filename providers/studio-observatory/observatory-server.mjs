#!/usr/bin/env node
// Observatory's provider: a team's seats now, its coordination overhead and what it finished, from this machine's OpenRig or a
// registered host's. The Studio starts it with the port in provider.json and routes the verbs it declares there to it, on the
// Studio's own origin.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// Usage: node observatory-server.mjs --port <n>
//
// Reads go through the `rig` command (../lib/local-daemon.mjs), so the provider sees the same teams the person does and needs
// no token of its own. A page polls every few seconds; answers are shared for a moment so several open pages, or a page and
// an agent, cost one read.
import http from "node:http";
import { checked } from "../lib/admit.mjs";
import { refuse } from "../lib/owner-check.mjs";
import {
  teams,
  team,
  overhead,
  outcomes,
  work,
  history,
  talkNow,
  hosts,
} from "../lib/run-signals.mjs";
import { listViews, removeView } from "./views-store.mjs";

const i = process.argv.indexOf("--port");
const port = Number(i > -1 ? process.argv[i + 1] : 0);

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

// One read per key at a time, and its answer reused for SHARE_MS.
const SHARE_MS = 2000;
const shared = new Map();
function once(key, read) {
  const hit = shared.get(key);
  if (hit && (hit.pending || Date.now() - hit.at < SHARE_MS)) return hit.promise;
  const entry = { at: Date.now(), pending: true, promise: null };
  entry.promise = read().finally(() => {
    entry.pending = false;
    entry.at = Date.now();
  });
  shared.set(key, entry);
  if (shared.size > 200) shared.delete(shared.keys().next().value);
  return entry.promise;
}

const statusOf = (body) =>
  body.ok
    ? 200
    : body.reason === "bad-request"
      ? 400
      : body.reason === "no-rig-cli"
        ? 503
        : body.reason === "cross-host-unavailable"
          ? 501
          : 502;

const server = http.createServer(async (req, res) => {
  // Every provider answers only this machine's own Studio (see ../lib/owner-check.mjs).
  const owner = await checked(req);
  if (!owner.ok) return refuse(res, owner.why);
  let url;
  try {
    url = new URL(req.url, "http://x");
  } catch {
    res.writeHead(400);
    return res.end();
  }
  // One write: removing a view the person asked to remove (the id in the query, no body). Everything else is a read.
  const removing = url.pathname === "/api/observatory/views/remove";
  if (removing ? req.method !== "POST" : req.method !== "GET")
    return send(res, 405, { ok: false, error: removing ? "POST only" : "GET only" });
  const q = (k) => url.searchParams.get(k) ?? undefined;
  // Cache keys from the parsed values, so an absent rig and a rig literally named "undefined" never share an answer.
  const key = (...parts) => JSON.stringify(parts.map((p) => p ?? null));
  // The host dimension of a request, read once. An absent host and "local" are this machine (and share its cache key); an
  // invalid one keeps its own key and is refused by the read layer before any rig call.
  const host = q("host");
  const hostKey = host === undefined || host === null || host === "local" ? null : host;
  let body;
  try {
    switch (url.pathname) {
      case "/api/observatory/hosts":
        body = await once("hosts", () => hosts());
        break;
      case "/api/observatory/teams":
        body = await once(key("teams", hostKey), () => teams({ host }));
        break;
      case "/api/observatory/team":
        body = await once(key("team", hostKey, q("rig")), () => team(q("rig"), { host }));
        break;
      case "/api/observatory/work":
        body = await once(key("work", hostKey, q("rig")), () => work(q("rig"), { host }));
        break;
      case "/api/observatory/overhead":
        body = await once(
          key("overhead", hostKey, q("rig"), q("since"), q("until"), q("buckets")),
          () =>
            overhead(
              q("rig"),
              { since: q("since"), until: q("until"), buckets: q("buckets") },
              { host },
            ),
        );
        break;
      case "/api/observatory/outcomes":
        body = await once(key("outcomes", hostKey, q("rig"), q("since")), () =>
          outcomes(q("rig"), { since: q("since") }, { host }),
        );
        break;
      case "/api/observatory/history":
        body = await once(
          key("history", hostKey, q("rig"), q("since"), q("until"), q("buckets")),
          () =>
            history(
              q("rig"),
              { since: q("since"), until: q("until"), buckets: q("buckets") },
              { host },
            ),
        );
        break;
      case "/api/observatory/talk":
        body = await once(key("talk", hostKey), () => talkNow({ host }));
        break;
      case "/api/observatory/views":
        body = await listViews();
        break;
      case "/api/observatory/views/remove":
        body = await removeView(q("id"));
        break;
      default:
        return send(res, 404, { ok: false, error: "unknown verb" });
    }
  } catch {
    body = { ok: false, reason: "provider-error", detail: "the read failed inside the provider" };
  }
  send(res, statusOf(body), body);
});

server.listen(port, "127.0.0.1", () =>
  console.log(
    `studio-observatory: http://127.0.0.1:${server.address().port}/api/observatory/teams`,
  ),
);
