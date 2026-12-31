#!/usr/bin/env node
// Context Architect's provider: what each agent of a team was told and where it came from, the team's check for gaps, and a
// repair put in front of a person in Needs you, all from this machine's OpenRig. The Studio starts it with the port in
// provider.json and routes the verbs it declares there to it, on the Studio's own origin.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// Usage: node context-architect-server.mjs --port <n>
//
// Reads go through the `rig` command (../lib/local-daemon.mjs), so the provider sees the same teams the person does and needs no
// token of its own. The one write, propose, only files a Needs you card: the person's Accept there is what changes a file.
import http from "node:http";
import { checked } from "../lib/admit.mjs";
import { refuse } from "../lib/owner-check.mjs";
import { teams, team, seat, check, repair, people, propose } from "./context-read.mjs";
import { Roads, roadQuery } from "./roads-read.mjs";
import { Proposals, gaps, suggest } from "./roads-write.mjs";
import { createArchitect } from "./architect.mjs";

// Roads a person may add (roads-write.mjs): proposed with what they'd bring onto the map, written only on their Accept.
const proposals = new Proposals();
// The app's own agent, the architect (architect.mjs): started only by the person's click; its list waits for their one Add.
const architect = createArchitect();
// Whether the architect runs, read at most every 30 s: while it does, the gaps include the road that says how to reach it.
let askRead = { at: 0, on: false };
async function askOn() {
  if (Date.now() - askRead.at < 30_000) return askRead.on;
  const s = await architect.state().catch(() => null);
  askRead = { at: Date.now(), on: !!s?.ok && s.state === "running" };
  return askRead.on;
}

// The roads: one reader keeps the parse cache, so a second read rereads only what changed; a page's ride or find uses the last read.
const roads = new Roads();
const ROADS_MS = 60_000;
const lastRead = new Map();
async function readRoads(rq) {
  const k = JSON.stringify(rq);
  const hit = lastRead.get(k);
  if (hit && Date.now() - hit.t < ROADS_MS) return hit.v;
  const v = await once(k, () => roads.read(rq));
  lastRead.set(k, { t: Date.now(), v });
  if (lastRead.size > 20) lastRead.delete(lastRead.keys().next().value);
  return v;
}

const i = process.argv.indexOf("--port");
const port = Number(i > -1 ? process.argv[i + 1] : 0);

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

/** Forget a roads read in both caches (the minute-long lastRead and the shared promise), so the next read walks the files as they are
 *  now: one query's (a person's Build), or every one (after a write or an Undo). A road query's key is its JSON object. */
function forgetRoads(k) {
  if (k !== undefined) {
    lastRead.delete(k);
    shared.delete(k);
    return;
  }
  lastRead.clear();
  for (const key of [...shared.keys()]) if (key.startsWith("{")) shared.delete(key);
}

// One read per key at a time, and its answer reused for SHARE_MS, so a page and the agent beside it cost one read.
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
    : body.reason === "bad-request" || body.reason === "no-road"
      ? 400
      : body.reason === "not-found"
        ? 404
        : body.reason === "changed" || body.reason === "batch"
          ? 409
          : body.reason === "no-rig-cli"
            ? 503
            : 502;

/** A JSON body, at most 4 KB (64 KB for a list of roads). */
const bodyOf = (req, max = 4096) =>
  new Promise((resolve) => {
    // Chunks are joined as bytes, then read as UTF-8 once: a character split across two chunks stays whole.
    const parts = [];
    let n = 0;
    req.on("data", (c) => {
      parts.push(c);
      n += c.length;
      if (n > max) req.destroy();
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(parts).toString("utf8");
        resolve(JSON.parse(raw || "{}"));
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
  });

const server = http.createServer(async (req, res) => {
  // Every provider answers only this machine's own Studio (see ../lib/owner-check.mjs); a write must be JSON from its own page.
  const owner = await checked(req);
  if (!owner.ok) return refuse(res, owner.why);
  let url;
  try {
    url = new URL(req.url, "http://x");
  } catch {
    res.writeHead(400);
    return res.end();
  }
  const q = (k) => url.searchParams.get(k) ?? undefined;
  const key = (...parts) => JSON.stringify(parts.map((p) => p ?? null));
  const get = req.method === "GET",
    post = req.method === "POST";
  let body;
  try {
    switch (url.pathname) {
      case "/api/context-architect/teams":
        if (!get) return send(res, 405, { ok: false, error: "GET only" });
        body = await once("teams", () => teams());
        break;
      case "/api/context-architect/team":
        if (!get) return send(res, 405, { ok: false, error: "GET only" });
        body = await once(key("team", q("rig")), () => team(q("rig")));
        break;
      case "/api/context-architect/seat":
        if (!get) return send(res, 405, { ok: false, error: "GET only" });
        body = await once(key("seat", q("session")), () => seat(q("session")));
        break;
      case "/api/context-architect/repair":
        if (!get) return send(res, 405, { ok: false, error: "GET only" });
        body = await repair(q("id"));
        break;
      case "/api/context-architect/people":
        if (!get) return send(res, 405, { ok: false, error: "GET only" });
        body = await once("people", () => people());
        break;
      case "/api/context-architect/check": {
        // A POST, because it runs the check now (a check reads the files as they are; it never changes one).
        if (!post) return send(res, 405, { ok: false, error: "POST only" });
        const b = await bodyOf(req);
        body = b
          ? await once(key("check", b.rig), () => check(b.rig))
          : { ok: false, reason: "bad-request", detail: "send JSON" };
        break;
      }
      case "/api/context-architect/propose": {
        if (!post) return send(res, 405, { ok: false, error: "POST only" });
        const b = await bodyOf(req);
        body = b
          ? await propose(b.repair, b.person)
          : { ok: false, reason: "bad-request", detail: "send JSON" };
        break;
      }
      case "/api/context-architect/roads":
      case "/api/context-architect/ride":
      case "/api/context-architect/find":
      case "/api/context-architect/ask": {
        if (!get) return send(res, 405, { ok: false, error: "GET only" });
        const rq = roadQuery(url.searchParams);
        if (!rq.ok) {
          body = rq;
          break;
        }
        const v = await readRoads(rq.query);
        body = url.pathname.endsWith("/roads")
          ? Roads.summary(v)
          : url.pathname.endsWith("/ride")
            ? Roads.ride(v, q("to"))
            : url.pathname.endsWith("/ask")
              ? Roads.ask(v, q("q"))
              : Roads.find(v, q("q"));
        break;
      }
      case "/api/context-architect/road/suggest": {
        if (!get) return send(res, 405, { ok: false, error: "GET only" });
        const rq = roadQuery(url.searchParams);
        if (!rq.ok) {
          body = rq;
          break;
        }
        const v = await readRoads(rq.query);
        if (!v.ok) {
          body = v;
          break;
        }
        const t = Roads.ride(v, q("to"));
        body =
          t.ok && !t.reached
            ? { ok: true, ...suggest(v, q("to"), t.sign ?? null) }
            : {
                ok: false,
                reason: "bad-request",
                detail: "a road is suggested toward a file no road reaches",
              };
        break;
      }
      case "/api/context-architect/road/gaps": {
        // "Build me the roads": the missing roads most worth building for one agent (nothing is kept or written).
        if (!get) return send(res, 405, { ok: false, error: "GET only" });
        const rq = roadQuery(url.searchParams);
        // A person's Build reads the files as they are now, never a read up to a minute old (a file put back just
        // before was missed).
        if (rq.ok) forgetRoads(JSON.stringify(rq.query));
        body = rq.ok ? gaps(await readRoads(rq.query), { ask: await askOn() }) : rq;
        break;
      }
      case "/api/context-architect/road/propose-many":
      case "/api/context-architect/road/gain":
      case "/api/context-architect/road/apply-many":
      case "/api/context-architect/road/undo-many": {
        // Many roads at once: checked and weighed (propose-many, gain) from the seat's own read, like propose; written and taken back
        // (apply-many, undo-many) on a person's one Accept and one Undo.
        if (!post) return send(res, 405, { ok: false, error: "POST only" });
        const b = await bodyOf(req, 65536);
        if (!b) {
          body = { ok: false, reason: "bad-request", detail: "send JSON" };
          break;
        }
        if (url.pathname.endsWith("/propose-many") || url.pathname.endsWith("/gain")) {
          const rq =
            typeof b.read?.session === "string"
              ? roadQuery(new URLSearchParams({ session: b.read.session }))
              : { ok: false, reason: "bad-request", detail: "name the agent the roads are for" };
          const v = rq.ok ? await readRoads(rq.query) : rq;
          body = !v.ok
            ? v
            : url.pathname.endsWith("/gain")
              ? { ok: true, ...proposals.gainOf(v, b.ids) }
              : proposals.proposeMany(v, b.roads);
        } else {
          body = url.pathname.endsWith("/apply-many")
            ? proposals.applyMany(b.ids)
            : proposals.undoMany(b.batch);
          if (body.ok) forgetRoads();
        }
        break;
      }
      case "/api/context-architect/road/propose":
      case "/api/context-architect/road/apply":
      case "/api/context-architect/road/undo": {
        // POSTs, JSON from the Studio's own page (checked above). Propose writes nothing; apply and undo are a person's Accept and Undo.
        if (!post) return send(res, 405, { ok: false, error: "POST only" });
        const b = await bodyOf(req);
        if (!b) {
          body = { ok: false, reason: "bad-request", detail: "send JSON" };
          break;
        }
        if (url.pathname.endsWith("/propose")) {
          // Where a road may go comes from the seat's own read (session), never from roots or start files the request names.
          const rq =
            typeof b.read?.session === "string"
              ? roadQuery(new URLSearchParams({ session: b.read.session }))
              : { ok: false, reason: "bad-request", detail: "name the agent the road is for" };
          body = rq.ok ? proposals.propose(await readRoads(rq.query), b) : rq;
        } else {
          body = url.pathname.endsWith("/apply") ? proposals.apply(b.id) : proposals.undo(b.id);
          if (body.ok) forgetRoads(); // the next read walks the files as they are now
        }
        break;
      }
      // The architect: its state and the list it left (GET), Start and Look now (the person's clicks), its report and its list.
      case "/api/context-architect/architect":
      case "/api/context-architect/architect/list": {
        if (!get) return send(res, 405, { ok: false, error: "GET only" });
        if (url.pathname.endsWith("/list")) {
          // One agent's list: the one the person opens, with the id its review finishes by.
          const { status, ...out } = architect.list(url.searchParams.get("session"));
          return send(res, status, out);
        }
        const { status, ...out } = await architect.state();
        return send(res, out.ok ? 200 : (status ?? 503), out);
      }
      case "/api/context-architect/architect/start":
      case "/api/context-architect/architect/look":
      case "/api/context-architect/architect/report":
      case "/api/context-architect/architect/roads":
      case "/api/context-architect/architect/list/done": {
        if (!post) return send(res, 405, { ok: false, error: "POST only" });
        const end = url.pathname.slice("/api/context-architect/architect/".length);
        if (end === "start" || end === "look") {
          const r =
            end === "start" ? await architect.start(req.headers.host) : await architect.look();
          const { status = r.ok ? 200 : 400, ...out } = r;
          return send(res, status, out);
        }
        const b = await bodyOf(req, end === "roads" ? 65536 : 4096);
        if (!b) return send(res, 400, { ok: false, why: "Send JSON." });
        if (end === "list/done") {
          const { status, ...out } = architect.doneList(b);
          return send(res, status, out);
        }
        if (end === "report") {
          const { status, ...out } = architect.report(b);
          return send(res, status, out);
        }
        // The architect's list: kept as it sent it, and checked now from that agent's own read, so it hears at once which roads would
        // be refused and why. The person's page checks them again when they open it, and Add once more.
        const kept = architect.setList(b);
        if (!kept.ok) {
          const { status, ...out } = kept;
          return send(res, status, out);
        }
        const rq = roadQuery(new URLSearchParams({ session: kept.list.session }));
        const v = rq.ok ? await readRoads(rq.query) : rq;
        // Checked on a store of its own: this answer is for the architect, and its checks never take a place in the person's
        // proposals (a few big lists would push out a review they have open).
        const m = v.ok ? new Proposals().proposeMany(v, kept.list.roads) : v;
        return send(res, 200, {
          ok: true,
          list: {
            session: kept.list.session,
            id: kept.list.id,
            roads: kept.list.roads.length,
            at: kept.list.at,
          },
          checked: m.ok
            ? m.roads.map((r) => ({
                ok: !!r.ok,
                file: r.file,
                text: r.text,
                ...(r.ok ? { gained: r.gained ?? 0 } : { reason: r.reason, detail: r.detail }),
              }))
            : null,
          ...(m.ok
            ? { gained: m.gained }
            : { why: m.detail ?? "That agent's roads couldn't be read just now." }),
        });
      }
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
    `studio-context-architect: http://127.0.0.1:${server.address().port}/api/context-architect/teams`,
  ),
);
