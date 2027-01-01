// Contacts' provider, its logic (contacts-server.mjs runs it): the people who matter to a person, when they last talked, what's worth
// remembering about each, and the agent's one suggestion a day at most. It is the list's one writer: the page and the agent beside the
// app both change it through it.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// The list lives in <home>/.openrig/contacts/ as plain JSON a person can read: contacts.json, and index.md (one line a person) for the agent.
// Nothing leaves this machine, and nothing here sends a message to anyone: a suggestion is words the person copies. Routes (all JSON,
// answered only to this Studio: ../lib/admit.mjs):
//   GET  /api/contacts/list[?since=<marker>]   the people, the open suggestion, and the marker
//   POST /api/contacts/change {ops, note?}     every change, as ops (below), applied in order and all or none
// The marker follows the SDK's change signal: server-minted, it moves with every change, and a caller compares it for equality only.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { checked } from "../lib/admit.mjs";
import { refuse } from "../lib/owner-check.mjs";

const MAX_BODY = 256 * 1024;
const MAX_NAME = 120;
const MAX_TEXT = 2_000;
const MAX_OPS = 200;
const DAY = 86_400_000;
/** At most one suggestion a day: a new one is refused within this long of the last. */
export const SUGGEST_EVERY_MS = DAY;

/** Where the list lives: <home>/.openrig/contacts/. */
export const contactsRoot = (env = process.env) =>
  path.join(env.OPENRIG_HOME || path.join(env.HOME || os.homedir(), ".openrig"), "contacts");

const empty = () => ({ version: 1, rev: 0, people: [], suggestion: null, lastSuggestedAt: null });
const id = (prefix) => `${prefix}-${crypto.randomBytes(6).toString("hex")}`;
const text = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const longText = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const when = (v, now) => {
  const t = typeof v === "string" || typeof v === "number" ? new Date(v) : null;
  return t && !Number.isNaN(t.getTime()) ? t.toISOString() : new Date(now).toISOString();
};
const days = (v) =>
  Number.isFinite(Number(v)) && Number(v) >= 1 ? Math.min(3650, Math.round(Number(v))) : undefined;

/** The list as one line a person (index.md): id, name, who, last talked, and their usual gap. */
export function indexOf(l) {
  const lines = (l.people ?? []).map(
    (p) =>
      `- ${p.id} · ${p.name}${p.who ? ` · ${p.who}` : ""} · last talked ${p.lastTalked ? String(p.lastTalked).slice(0, 10) : "never noted"}${p.cadenceDays ? ` · every ${p.cadenceDays} days` : ""}`,
  );
  return `# Contacts, one line each (written by the list; don't edit)\n\n${lines.join("\n")}${lines.length ? "\n" : ""}`;
}

/** The list store: reads contacts.json, applies ops in order, all or none, and writes by rename so a reader never sees half a list. */
export function createStore({ root = contactsRoot(), now = () => Date.now() } = {}) {
  const file = path.join(root, "contacts.json");
  let queue = Promise.resolve();
  const serial = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };
  const read = () => {
    try {
      const l = JSON.parse(fs.readFileSync(file, "utf8"));
      return l && typeof l === "object" ? { ...empty(), ...l } : empty();
    } catch (e) {
      if (e?.code === "ENOENT") return empty();
      throw new Error("contacts.json isn't valid JSON. Nothing was changed.", { cause: e });
    }
  };
  const put = (name, body) => {
    const f = path.join(root, name),
      tmp = `${f}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, f);
  };
  const write = (l) => {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    put("contacts.json", `${JSON.stringify(l, null, 2)}\n`);
    put("index.md", indexOf(l));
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
  const marker = (l) => `r${l.rev}`;
  return {
    file,
    list: () => {
      const l = read();
      return { ...l, marker: marker(l) };
    },
    change: (ops, by, note, drive) =>
      serial(() => {
        const stored = read();
        const l = structuredClone(stored);
        const delivery = typeof drive === "string" && drive ? drive.slice(0, 120) : null;
        const receipt = delivery && (l.driveReceipts ?? []).find((r) => r.drive === delivery);
        if (receipt)
          return {
            ok: true,
            already: true,
            done: receipt.done,
            drive: delivery,
            marker: marker(l),
          };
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
          const r = apply(l, op, { by, now: now() });
          if (!r.ok) return reject(`Op ${i + 1} (${String(op?.op ?? "?")}): ${r.error}`, { at: i });
          done.push(r.result);
        }
        l.rev += 1;
        if (note) l.note = { text: text(note, 300), by, at: new Date(now()).toISOString() };
        if (delivery) {
          l.driveApplied = delivery;
          (l.driveReceipts ??= []).push({ drive: delivery, done, marker: marker(l) });
        }
        write(l);
        return { ok: true, done, marker: marker(l), ...(delivery ? { drive: delivery } : {}) };
      }),
  };
}

const personOf = (l, key) => (l.people ?? []).find((p) => p.id === String(key ?? ""));

/** One op on the list (in place). -> { ok, result } | { ok: false, error }. */
export function apply(l, op, { by, now }) {
  switch (op?.op) {
    case "add-person": {
      const name = text(op.name, MAX_NAME);
      if (!name) return { ok: false, error: "a person needs a name" };
      const key = text(op.id, 80) || id("person");
      if (personOf(l, key)) return { ok: false, error: `there's already a person ${key}` };
      const p = { id: key, name, addedAt: new Date(now).toISOString(), by };
      if (text(op.who, 160)) p.who = text(op.who, 160);
      if (days(op.cadenceDays)) p.cadenceDays = days(op.cadenceDays);
      if (op.lastTalked) p.lastTalked = when(op.lastTalked, now);
      p.talks = [];
      p.notes = [];
      l.people.push(p);
      return { ok: true, result: { id: key } };
    }
    case "update-person": {
      const p = personOf(l, op.id);
      if (!p) return { ok: false, error: "no such person" };
      if (op.name !== undefined) {
        const n = text(op.name, MAX_NAME);
        if (!n) return { ok: false, error: "a person needs a name" };
        p.name = n;
      }
      if (op.who !== undefined) {
        const w = text(op.who, 160);
        if (w) p.who = w;
        else delete p.who;
      }
      if (op.cadenceDays !== undefined) {
        if (days(op.cadenceDays)) p.cadenceDays = days(op.cadenceDays);
        else delete p.cadenceDays;
      }
      return { ok: true, result: { id: p.id } };
    }
    // They talked: when, how ("text", "call", "in person"), and a line of what was said. Moves lastTalked forward only.
    case "talked": {
      const p = personOf(l, op.id);
      if (!p) return { ok: false, error: "no such person" };
      const at = when(op.at, now);
      p.talks = [
        ...(p.talks ?? []),
        {
          at,
          ...(text(op.how, 40) ? { how: text(op.how, 40) } : {}),
          ...(text(op.said, 400) ? { said: text(op.said, 400) } : {}),
        },
      ].slice(-50);
      if (!p.lastTalked || at > p.lastTalked) p.lastTalked = at;
      return { ok: true, result: { id: p.id, lastTalked: p.lastTalked } };
    }
    // Something worth remembering: a promise ("You said you'd send her the photos"), a date ("Her show opens Saturday"), a fact.
    case "remember": {
      const p = personOf(l, op.id);
      if (!p) return { ok: false, error: "no such person" };
      const t = longText(op.text, MAX_TEXT);
      if (!t) return { ok: false, error: "nothing to remember" };
      const n = {
        id: id("note"),
        text: t,
        at: new Date(now).toISOString(),
        ...(op.on ? { on: when(op.on, now) } : {}),
      };
      p.notes = [...(p.notes ?? []), n];
      return { ok: true, result: { id: n.id } };
    }
    case "forget": {
      const p = personOf(l, op.id);
      if (!p) return { ok: false, error: "no such person" };
      const before = (p.notes ?? []).length;
      p.notes = (p.notes ?? []).filter((n) => n.id !== op.note);
      return p.notes.length === before
        ? { ok: false, error: "no such note" }
        : { ok: true, result: { id: p.id } };
    }
    case "remove-person": {
      const before = l.people.length;
      l.people = l.people.filter((p) => p.id !== String(op.id ?? ""));
      if (l.people.length === before) return { ok: false, error: "no such person" };
      if (l.suggestion?.person === op.id) l.suggestion = null;
      return { ok: true, result: { id: op.id } };
    }
    // The agent's suggestion: at most one open, and at most one a day. A draft the person copies; nothing is ever sent from here.
    case "suggest": {
      if (by !== "agent") return { ok: false, error: "suggestions are the agent's" };
      const p = personOf(l, op.person);
      if (!p) return { ok: false, error: "no such person" };
      const ask = text(op.ask, 120),
        draft = longText(op.draft, 600),
        why = text(op.why, 300);
      if (!ask || !draft) return { ok: false, error: "a suggestion needs an ask and a draft" };
      const redo =
        typeof op.rewordOf === "string" &&
        l.suggestion?.id === op.rewordOf &&
        l.suggestion.person === p.id &&
        l.suggestion.reword === true;
      if ((op.rewordOf !== undefined || op.again === true) && !redo)
        return {
          ok: false,
          error: "rewording needs the outstanding request's suggestion id in rewordOf",
        };
      if (!redo && l.lastSuggestedAt && now - Date.parse(l.lastSuggestedAt) < SUGGEST_EVERY_MS)
        return {
          ok: false,
          error: "one suggestion a day at most: the last was less than a day ago",
        };
      l.suggestion = {
        id: id("sug"),
        person: p.id,
        ask,
        draft,
        ...(why ? { why } : {}),
        at: new Date(now).toISOString(),
      };
      if (!redo) l.lastSuggestedAt = l.suggestion.at;
      return { ok: true, result: { id: l.suggestion.id } };
    }
    // The person's answer to it: copied (they'll send it themselves), reworded (asked for another), or dismissed.
    case "answer-suggestion": {
      if (!l.suggestion || l.suggestion.id !== op.id)
        return { ok: false, error: "that suggestion isn't open" };
      const outcome = ["copied", "reworded", "dismissed"].includes(op.outcome) ? op.outcome : null;
      if (!outcome) return { ok: false, error: "outcome is copied, reworded or dismissed" };
      if (outcome === "reworded") {
        l.suggestion.reword = true;
        return { ok: true, result: { id: op.id, outcome } };
      }
      l.answered = [
        ...(l.answered ?? []),
        { ...l.suggestion, outcome, answeredAt: new Date(now).toISOString() },
      ].slice(-30);
      l.suggestion = null;
      return { ok: true, result: { id: op.id, outcome } };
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

/** Who's writing: a write with no Origin is a script on this machine (the agent's); one from the page is the person's, unless it carries
 *  the agent's change through the page's drive channel (as: "agent"). */
const whoOf = (req, body) => (!req.headers.origin || body?.as === "agent" ? "agent" : "person");

export function createServer({ store = createStore() } = {}) {
  return http.createServer(async (req, res) => {
    const gate = await checked(req);
    if (!gate.ok) return refuse(res, gate.why);
    const url = new URL(req.url, "http://x");
    try {
      if (url.pathname === "/api/contacts/list" && req.method === "GET") {
        const l = store.list();
        const since = url.searchParams.get("since");
        if (since && since === l.marker)
          return send(res, 200, { ok: true, changed: false, marker: l.marker });
        return send(res, 200, { ok: true, changed: true, ...l });
      }
      if (url.pathname === "/api/contacts/change" && req.method === "POST") {
        const body = await readJson(req);
        if (body.tooBig) return send(res, 413, { ok: false, error: "That's too much at once." });
        if (body.bad) return send(res, 400, { ok: false, error: "That isn't JSON." });
        const v = body.value ?? {};
        const r = await store.change(v.ops, whoOf(req, v), v.note, v.drive);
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
      return send(res, url.pathname.startsWith("/api/contacts/") ? 405 : 404, {
        ok: false,
        error: "There's nothing here.",
      });
    } catch (e) {
      return send(res, 503, { ok: false, error: e.message });
    }
  });
}
