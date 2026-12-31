#!/usr/bin/env node
// Waits until there's something for the agent that looks after Contacts, then prints it and exits, so an agent that runs this in the
// background is woken when the person asks for other words ("Say it differently") or, with --since, when the list changed.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// Usage: node wait.mjs [--studio <url>] [--since <marker>] [--every <seconds>] [--max <minutes>]
//   Exits 0 printing JSON once the open suggestion asks for other words ({ "reword": { ...suggestion } }) or, with --since, once the
//   list's marker moved ({ "changed": true, "marker": ... }). Exits 2 after --max minutes (default 60) with { "quiet": true }: run it
//   again. Exits 1 when Studio can't be found.
// The Studio's address comes from --studio, else $OPENRIG_STUDIO_URL, else `rig ui open --json` (which opens nothing), discovered once and asked again
// after a connection fails, because Studio's port can change.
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
const fixed = (arg("studio", "") || process.env.OPENRIG_STUDIO_URL || "").replace(/\/$/, "");
let found = "";
const studio = async () => fixed || found || (found = await rigUrl());
const get = async (base, path) => {
  try {
    const r = await fetch(`${base}${path}`, { cache: "no-store" });
    return r.ok ? await r.json() : null;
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
    const l = await get(base, "/api/contacts/list");
    if (l?.ok && l.suggestion?.reword) out(0, { studio: base, reword: l.suggestion });
    if (l?.ok && since && l.marker !== since)
      out(0, { studio: base, changed: true, marker: l.marker });
    if (!l && !fixed) found = "";
    misses = l ? 0 : misses + 1;
    if (misses >= 5)
      out(1, { error: `Contacts didn't answer at ${base}: is the app installed and on?` });
  }
  if (Date.now() > until) out(2, { quiet: true });
  await new Promise((r) => setTimeout(r, every));
}
