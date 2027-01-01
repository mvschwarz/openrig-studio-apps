// Ideas' provider, its logic (ideas-server.mjs runs it): the person's ideas, the groups they sit in, the connections between them, and
// the talk they came from. It is the board's one writer: the page and the agent beside the app both change the board through it.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// The board lives in <home>/.openrig/ideas/ as plain JSON a person can read: board.json, and sessions/<id>.json for each piece of talk as
// it was said. These files stay on this machine; the browser's speech recognition may use an online service.
// Routes (all JSON, answered only to this Studio: ../lib/admit.mjs):
//   GET  /api/ideas/board[?since=<marker>]   the board: ideas, groups, connections, suggestions, research, views, and the marker
//   POST /api/ideas/talk {text}              a piece of talk, kept as it was said and waiting for the agent to turn it into ideas
//   GET  /api/ideas/talk                     the talk still waiting, oldest first (an agent beside the app reads it)
//   POST /api/ideas/change {ops, note?}      every change, as ops (below), applied in order and all or none
// The marker follows the SDK's change signal: server-minted, it moves with every change, and a caller compares it for equality only.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { checked } from "../lib/admit.mjs";
import { refuse } from "../lib/owner-check.mjs";

const MAX_BODY = 256 * 1024;
const MAX_TALK = 20_000;
const MAX_TITLE = 160;
const MAX_TEXT = 4_000;
const MAX_OPS = 200;
/** A connection is drawn when the person kept it, or when the agent is at least this sure of it: a weak link is worse than none. */
export const DRAW_AT = 0.7;
export const KINDS = Object.freeze(["same", "builds-on", "goes-with", "contradicts"]);
export const STATES = Object.freeze(["tentative", "kept", "merged", "dropped"]);
export const VIEWS = Object.freeze(["board", "map"]);

/** Where the board lives: <home>/.openrig/ideas/. */
export const ideasRoot = (env = process.env) =>
  path.join(env.OPENRIG_HOME || path.join(env.HOME || os.homedir(), ".openrig"), "ideas");

const empty = () => ({
  version: 1,
  rev: 0,
  ideas: [],
  groups: [],
  connections: [],
  suggestions: [],
  research: [],
  views: ["board"],
});
const id = (prefix) => `${prefix}-${crypto.randomBytes(6).toString("hex")}`;
const text = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const longText = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const when = (v, now) => {
  const t = typeof v === "string" || typeof v === "number" ? new Date(v) : null;
  if (!t || Number.isNaN(t.getTime())) return new Date(now).toISOString();
  // An old note can name a day without a clock time; keep that day instead of inventing midnight UTC.
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && t.toISOString().startsWith(v)
    ? v
    : t.toISOString();
};

/** The board store: reads board.json, applies ops in order, all or none, and writes by rename so a reader never sees half a board. */
export function createStore({ root = ideasRoot(), now = () => Date.now() } = {}) {
  const file = path.join(root, "board.json");
  const sessions = path.join(root, "sessions");
  let queue = Promise.resolve();
  /** One change at a time: the page and the agent can write at once, and neither may lose the other's change. */
  const serial = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };
  const read = () => {
    try {
      const b = JSON.parse(fs.readFileSync(file, "utf8"));
      return b && typeof b === "object" ? { ...empty(), ...b } : empty();
    } catch (e) {
      if (e?.code === "ENOENT") return empty();
      throw new Error("board.json isn't valid JSON. Nothing was changed.", { cause: e });
    }
  };
  const write = (b) => {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, `${JSON.stringify(b, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    // index.md beside it: one line an idea, so the agent checks a new idea against the list and opens only the close ones.
    const idx = path.join(root, "index.md"),
      itmp = `${idx}.${process.pid}`;
    fs.writeFileSync(itmp, indexOf(b), { mode: 0o600 });
    fs.renameSync(itmp, idx);
    // notes.md is the keeper's own file (its lessons about the person): kept as private as the rest, made if it isn't there yet, and
    // made 0600 again if the keeper wrote it with a looser mode. Its words are never touched.
    try {
      const n = path.join(root, "notes.md");
      fs.closeSync(fs.openSync(n, "a", 0o600));
      fs.chmodSync(n, 0o600);
    } catch {
      /* the rest is written */
    }
  };
  const marker = (b) => `r${b.rev}`;
  const pending = () => {
    const completed = new Set((read().completedTalks ?? []).map((s) => s.id));
    const errors = [],
      waiting = [];
    let names;
    try {
      names = fs.readdirSync(sessions).filter((n) => /^talk-[0-9a-f]+\.json$/.test(n));
    } catch (e) {
      if (e.code !== "ENOENT")
        errors.push("Saved input couldn't be read from the sessions folder.");
      names = [];
    }
    for (const name of names) {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(sessions, name), "utf8"));
        if (!s || s.id !== name.slice(0, -5) || typeof s.text !== "string")
          throw new Error("invalid session");
        if (s.waiting && !completed.has(s.id)) waiting.push(s);
      } catch {
        errors.push(`Saved input ${name} couldn't be read. Nothing was changed.`);
      }
    }
    waiting.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    return { waiting, errors, complete: !errors.length };
  };

  return {
    file,
    board: () => {
      const b = read();
      return { ...b, marker: marker(b) };
    },
    /** A piece of talk, kept as said; the agent turns it into ideas later (done-talk marks it). */
    talk: (said, by) =>
      serial(() => {
        const t = typeof said === "string" ? said.trim() : "";
        if (!t) return { ok: false, status: 400, error: "There's no talk in that: send { text }." };
        if (t.length > MAX_TALK)
          return {
            ok: false,
            status: 413,
            error: `Keep each piece of talk to ${MAX_TALK.toLocaleString("en-US")} characters. Your words haven't been shortened.`,
          };
        fs.mkdirSync(sessions, { recursive: true, mode: 0o700 });
        const s = {
          id: id("talk"),
          at: new Date(now()).toISOString(),
          by,
          text: t,
          ideas: [],
          waiting: true,
        };
        fs.writeFileSync(path.join(sessions, `${s.id}.json`), `${JSON.stringify(s, null, 2)}\n`, {
          mode: 0o600,
        });
        const b = read();
        b.rev += 1;
        write(b);
        return { ok: true, talk: s, marker: marker(b) };
      }),
    pending,
    waiting: () => {
      const r = pending();
      if (!r.complete) throw new Error(r.errors.join(" "));
      return r.waiting;
    },
    change: (ops, by, note, drive) =>
      serial(() => {
        const stored = read();
        const b = structuredClone(stored);
        // The provider, rather than any one page, decides whether this delivery already committed.
        const delivery = typeof drive === "string" && drive ? drive.slice(0, 120) : null;
        const receipt = delivery && (b.driveReceipts ?? []).find((r) => r.drive === delivery);
        if (receipt)
          return {
            ok: true,
            already: true,
            done: receipt.done,
            drive: delivery,
            marker: marker(b),
          };
        // A matching validation refusal proves the whole batch was rejected before the atomic commit.
        const reject = (error, extra = {}) => {
          if (delivery) {
            const prior = (stored.driveRejections ?? []).find((r) => r.drive === delivery);
            if (!prior) {
              // Keep proof beside the data, independently of a page's last focus publication. Never write partially applied ops.
              stored.rev += 1;
              (stored.driveRejections ??= []).push({
                drive: delivery,
                error,
                at: extra.at ?? null,
                rejectedAt: new Date(now()).toISOString(),
              });
              write(stored);
            }
          }
          return {
            ok: false,
            status: 400,
            error,
            ...extra,
            ...(delivery ? { rejected: true, drive: delivery } : {}),
          };
        };
        const refused =
          delivery && (stored.driveRejections ?? []).find((r) => r.drive === delivery);
        if (refused) return reject(refused.error, { at: refused.at });
        if (!Array.isArray(ops) || !ops.length)
          return reject("Send { ops: [...] }: nothing to change.");
        if (ops.length > MAX_OPS) return reject(`At most ${MAX_OPS} ops at once.`);
        const done = [];
        for (const [i, op] of ops.entries()) {
          const r = apply(b, op, { by, now: now(), sessions });
          if (!r.ok) return reject(`Op ${i + 1} (${String(op?.op ?? "?")}): ${r.error}`, { at: i });
          done.push(r.result);
        }
        b.rev += 1;
        if (note) b.note = { text: text(note, 300), by, at: new Date(now()).toISOString() };
        // The drive marker of the agent's change the page just applied, so a page that opens later doesn't apply it twice.
        if (delivery) {
          b.driveApplied = delivery;
          (b.driveReceipts ??= []).push({ drive: delivery, done, marker: marker(b) });
        }
        write(b);
        return { ok: true, done, marker: marker(b), ...(delivery ? { drive: delivery } : {}) };
      }),
  };
}

/** The board as one line an idea (index.md): its id, when it was said, its group, and its title; merged and dropped ones left out. */
export function indexOf(b) {
  const groupOf = new Map((b.groups ?? []).map((g) => [g.id, g.title]));
  const lines = (b.ideas ?? [])
    .filter((i) => i.state !== "merged" && i.state !== "dropped")
    .map(
      (i) =>
        `- ${i.id} · ${i.saidAt ? String(i.saidAt).slice(0, 10) : "no day"} · ${groupOf.get(i.group) ?? "no group"} · ${i.title}${i.state === "tentative" ? " (not settled)" : ""}`,
    );
  return `# Ideas, one line each (written by the board; don't edit)\n\n${lines.join("\n")}${lines.length ? "\n" : ""}`;
}

const find = (list, key) => list.find((x) => x.id === key);
const ideaOf = (b, key) => find(b.ideas, String(key ?? ""));

/** One op on the board (in memory; the store writes once all of them have applied). Answers { ok, result } or { ok: false, error }. */
export function apply(b, op, { by, now, sessions }) {
  const at = new Date(now).toISOString();
  switch (op?.op) {
    case "add-idea": {
      // An id that's already on the board is the same idea sent again (a change the agent retried): it's there, nothing to add.
      if (typeof op.id === "string" && ideaOf(b, op.id))
        return { ok: true, result: { op: "add-idea", id: op.id, already: true } };
      const title = text(op.title, MAX_TITLE);
      if (!title) return { ok: false, error: "an idea needs a title" };
      if (op.group && !find(b.groups, op.group))
        return { ok: false, error: `there's no group ${op.group}` };
      const idea = {
        id:
          typeof op.id === "string" && /^[a-z0-9-]{1,40}$/.test(op.id) && !ideaOf(b, op.id)
            ? op.id
            : id("idea"),
        title,
        // short: the map's label, a few words the keeper picks ("Two cooks", "Swap day"); the card shows the title.
        ...(text(op.short, 40) ? { short: text(op.short, 40) } : {}),
        body: longText(op.body, MAX_TEXT),
        // The day it was said, only when the source gives one: an undated old note keeps no day, never the day it was imported.
        ...(op.saidAt === undefined || op.saidAt === null || op.saidAt === ""
          ? {}
          : { saidAt: when(op.saidAt, now) }),
        source:
          op.source && typeof op.source === "object"
            ? { talk: text(op.source.talk, 60), excerpt: longText(op.source.excerpt, 600) }
            : null,
        group: op.group || null,
        state: STATES.includes(op.state) ? op.state : "kept",
        madeBy: by,
        at,
      };
      b.ideas.push(idea);
      return { ok: true, result: { op: "add-idea", id: idea.id } };
    }
    case "update-idea": {
      const idea = ideaOf(b, op.id);
      if (!idea) return { ok: false, error: `there's no idea ${op.id}` };
      if (op.title !== undefined) {
        const t = text(op.title, MAX_TITLE);
        if (!t) return { ok: false, error: "an idea's title can't be empty" };
        idea.title = t;
      }
      if (op.body !== undefined) idea.body = longText(op.body, MAX_TEXT);
      if (op.short !== undefined) {
        const sh = text(op.short, 40);
        if (sh) idea.short = sh;
        else delete idea.short;
      }
      if (op.state !== undefined) {
        if (!STATES.includes(op.state))
          return { ok: false, error: `state is one of ${STATES.join(", ")}` };
        idea.state = op.state;
      }
      if (op.state === "merged") {
        const into = ideaOf(b, op.into);
        if (!into || into.id === idea.id)
          return { ok: false, error: "a merged idea names the idea it went into (into)" };
        idea.into = into.id;
      }
      idea.changedBy = by;
      idea.changedAt = at;
      return { ok: true, result: { op: "update-idea", id: idea.id } };
    }
    case "move": {
      const idea = ideaOf(b, op.id);
      if (!idea) return { ok: false, error: `there's no idea ${op.id}` };
      if (op.group !== null && !find(b.groups, op.group))
        return { ok: false, error: `there's no group ${op.group}` };
      idea.group = op.group;
      idea.movedBy = by;
      idea.movedAt = at;
      return { ok: true, result: { op: "move", id: idea.id, group: idea.group } };
    }
    case "add-group": {
      const title = text(op.title, 80);
      if (!title) return { ok: false, error: "a group needs a title" };
      if (b.groups.some((g) => g.title.toLowerCase() === title.toLowerCase()))
        return { ok: false, error: `there's already a group called ${title}` };
      const g = { id: id("group"), title, at, by };
      b.groups.push(g);
      return { ok: true, result: { op: "add-group", id: g.id } };
    }
    case "link": {
      const from = ideaOf(b, op.from),
        to = ideaOf(b, op.to);
      if (!from || !to)
        return { ok: false, error: "a link joins two ideas that are on the board (from, to)" };
      if (from.id === to.id) return { ok: false, error: "an idea can't link to itself" };
      const why = text(op.why, 400);
      // A connection says why, from both sides: the words of each idea it rests on. Without them it's a guess, and a guess is worse
      // than no line at all.
      const ev = Array.isArray(op.evidence) ? op.evidence : [];
      const quote = (who) => longText(ev.find((e) => e?.idea === who.id)?.excerpt, 400);
      if (!why) return { ok: false, error: "a link says why (why)" };
      if (by === "agent" && (!quote(from) || !quote(to)))
        return {
          ok: false,
          error:
            "an agent's link quotes both ideas (evidence: [{ idea, excerpt }] for from and to)",
        };
      const kind = KINDS.includes(op.kind) ? op.kind : "goes-with";
      const sure = Math.max(0, Math.min(1, Number(op.sure ?? (by === "person" ? 1 : 0))));
      const was = b.connections.find(
        (c) => (c.from === from.id && c.to === to.id) || (c.from === to.id && c.to === from.id),
      );
      if (was?.state === "dismissed" && by === "agent")
        return { ok: false, error: "the person dismissed this link; it stays dismissed" };
      const c = {
        id: was?.id ?? id("link"),
        from: from.id,
        to: to.id,
        kind,
        why,
        evidence: [from, to]
          .map((x) => ({ idea: x.id, excerpt: quote(x) }))
          .filter((e) => e.excerpt),
        sure,
        state: by === "person" ? "kept" : "proposed",
        by,
        at,
      };
      if (was) Object.assign(was, c);
      else b.connections.push(c);
      return { ok: true, result: { op: "link", id: c.id } };
    }
    case "settle": {
      // The person keeps or dismisses a proposed link; a dismissed one is remembered, so the agent doesn't propose it again.
      const c = find(b.connections, String(op.id ?? ""));
      if (!c) return { ok: false, error: `there's no link ${op.id}` };
      if (op.state !== "kept" && op.state !== "dismissed")
        return { ok: false, error: "state is kept or dismissed" };
      c.state = op.state;
      c.settledBy = by;
      c.settledAt = at;
      return { ok: true, result: { op: "settle", id: c.id, state: c.state } };
    }
    case "suggest": {
      const words = text(op.text, 400);
      if (!words) return { ok: false, error: "a suggestion says something (text)" };
      const ideas = (Array.isArray(op.ideas) ? op.ideas : []).filter((k) => ideaOf(b, k));
      const s = {
        id: id("next"),
        text: words,
        why: text(op.why, 400),
        ideas,
        state: "open",
        by,
        at,
      };
      b.suggestions.push(s);
      return { ok: true, result: { op: "suggest", id: s.id } };
    }
    case "done-suggestion": {
      const s = find(b.suggestions, String(op.id ?? ""));
      if (!s) return { ok: false, error: `there's no suggestion ${op.id}` };
      s.state = op.state === "dismissed" ? "dismissed" : "done";
      s.doneAt = at;
      return { ok: true, result: { op: "done-suggestion", id: s.id } };
    }
    case "done-talk": {
      // The agent has turned a piece of talk into ideas: it stops waiting, and says which ideas came from it.
      const key = String(op.talk ?? "");
      if (!/^talk-[0-9a-f]+$/.test(key))
        return { ok: false, error: "done-talk names the talk (talk)" };
      const f = path.join(sessions, `${key}.json`);
      let s;
      try {
        s = JSON.parse(fs.readFileSync(f, "utf8"));
      } catch {
        return { ok: false, error: `there's no talk ${key}` };
      }
      if (s?.id !== key || typeof s.text !== "string")
        return { ok: false, error: `the talk ${key} couldn't be read` };
      // The original words are immutable. Completion lives beside the cards in the same atomic board commit.
      const completion = {
        id: key,
        ideas: (Array.isArray(op.ideas) ? op.ideas : []).filter((k) => ideaOf(b, k)),
        doneAt: at,
      };
      b.completedTalks = [...(b.completedTalks ?? []).filter((t) => t.id !== key), completion];
      return { ok: true, result: { op: "done-talk", talk: key } };
    }
    case "show-view": {
      // A view the board didn't have (the map): once it's there, it stays.
      if (!VIEWS.includes(op.view))
        return { ok: false, error: `a view is one of ${VIEWS.join(", ")}` };
      if (!b.views.includes(op.view)) b.views.push(op.view);
      return { ok: true, result: { op: "show-view", view: op.view } };
    }
    default:
      return { ok: false, error: "unknown op" };
  }
}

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

/**
 * Who's writing. A write with no Origin is a script on this machine: the agent's rules. One from the page (it names Studio's Origin) is
 * the person's, unless the page says it's carrying the agent's change (as: "agent"): the agent beside the app writes through the page's
 * drive channel, because Studio takes writes only from its page. The page can always choose the stricter rules, never loosen a script's.
 */
const whoOf = (req, body) => (!req.headers.origin || body?.as === "agent" ? "agent" : "person");

export function createServer({ store = createStore() } = {}) {
  return http.createServer(async (req, res) => {
    const gate = await checked(req);
    if (!gate.ok) return refuse(res, gate.why);
    const url = new URL(req.url, "http://x");
    try {
      if (url.pathname === "/api/ideas/board" && req.method === "GET") {
        const b = store.board();
        const since = url.searchParams.get("since");
        if (since && since === b.marker)
          return send(res, 200, { ok: true, changed: false, marker: b.marker });
        return send(res, 200, { ok: true, changed: true, ...b, drawAt: DRAW_AT });
      }
      if (url.pathname === "/api/ideas/talk" && req.method === "GET") {
        const r = store.pending();
        return send(res, r.complete ? 200 : 503, {
          ok: r.complete,
          ...r,
          ...(!r.complete ? { error: r.errors.join(" ") } : {}),
        });
      }
      if (
        (url.pathname === "/api/ideas/talk" || url.pathname === "/api/ideas/change") &&
        req.method === "POST"
      ) {
        const body = await readJson(req);
        if (body.tooBig) return send(res, 413, { ok: false, error: "That's too much at once." });
        if (body.bad) return send(res, 400, { ok: false, error: "That isn't JSON." });
        const v = body.value ?? {};
        const r =
          url.pathname === "/api/ideas/talk"
            ? await store.talk(v.text, whoOf(req, v))
            : await store.change(v.ops, whoOf(req, v), v.note, v.drive);
        return send(
          res,
          r.ok ? 200 : (r.status ?? 400),
          r.ok
            ? r
            : {
                ok: false,
                error: r.error,
                at: r.at,
                ...(r.rejected ? { rejected: true, drive: r.drive } : {}),
              },
        );
      }
      return send(res, url.pathname.startsWith("/api/ideas/") ? 405 : 404, {
        ok: false,
        error: "There's nothing here.",
      });
    } catch (e) {
      return send(res, 503, { ok: false, error: e.message });
    }
  });
}
