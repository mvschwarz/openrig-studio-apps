#!/usr/bin/env node
// Waits until there's something for the agent that looks after Ideas, then prints it and exits. Background completion can notify
// Claude Code; it does not resume an idle Codex conversation. See SKILL.md's Waiting for work section. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// Usage: node wait.mjs [--studio <url>] [--since <marker>] [--every <seconds>] [--max <minutes>]
//   Exits 0 printing JSON once talk is waiting ({ "talk": [...] }) or, with --since, once the board's marker moved ({ "changed": true,
//   "marker": ... }). Exits 2 after --max minutes (default 60) with { "quiet": true }: run it again. Exits 1 when Studio can't be found.
// The Studio's address comes from --studio, else $OPENRIG_STUDIO_URL, else `rig ui open --json` (which opens nothing), asked again each
// time, because Studio's port can change.
import { execFile } from "node:child_process";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : dflt;
};
const every = Math.max(1, Number(arg("every", 3))) * 1000;
const until = Date.now() + Math.max(1, Number(arg("max", 60))) * 60_000;
const since = arg("since", "");

const rigUrl = () =>
  new Promise((resolve) => {
    execFile("rig", ["ui", "open", "--json"], { timeout: 15_000 }, (err, out) => {
      if (err) return resolve("");
      try {
        const j = JSON.parse(out);
        const url = j?.studio?.url || (j?.studio?.state === "ready" ? j.url : "") || "";
        resolve(String(url).replace(/\/$/, ""));
      } catch {
        resolve("");
      }
    });
  });
const studio = async () =>
  (arg("studio", "") || process.env.OPENRIG_STUDIO_URL || (await rigUrl())).replace(/\/$/, "");
const get = async (base, path) => {
  try {
    const r = await fetch(`${base}${path}`, { cache: "no-store" });
    return await r.json();
  } catch {
    return null;
  }
};
const out = (code, body) => {
  process.stdout.write(`${JSON.stringify(body)}\n`);
  process.exit(code);
};

let misses = 0;
for (;;) {
  const base = await studio();
  if (!base) {
    if (++misses >= 5)
      out(1, {
        error:
          "Studio couldn't be found: is OpenRig running? Pass --studio <url> to say where it is.",
      });
  } else {
    const talk = await get(base, "/api/ideas/talk");
    if (talk?.waiting?.length)
      out(0, { studio: base, talk: talk.waiting, ...(!talk.ok ? { warning: talk.error } : {}) });
    if (talk && !talk.ok)
      out(1, {
        studio: base,
        error: talk.error ?? "Saved input couldn't all be read. It isn't quiet.",
      });
    if (since) {
      const b = await get(base, `/api/ideas/board?since=${encodeURIComponent(since)}`);
      if (b?.ok && b.changed) out(0, { studio: base, changed: true, marker: b.marker });
    }
    misses = talk?.ok ? 0 : misses + 1;
    if (misses >= 5)
      out(1, { error: `Ideas didn't answer at ${base}: is the app installed and on?` });
  }
  if (Date.now() > until) out(2, { quiet: true });
  await new Promise((r) => setTimeout(r, every));
}
