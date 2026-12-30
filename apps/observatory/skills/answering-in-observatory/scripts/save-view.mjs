#!/usr/bin/env node
// Save a view for Observatory: checks its shape and writes it where Observatory reads views (<OpenRig home>/observatory/views/<id>.json),
// atomically, so the page never reads half a file. Observatory checks it again when it draws it and says why if it can't.
//   node save-view.mjs - <<'VIEW'
//   { "id": "...", ... }
//   VIEW
// (the view on stdin, so a person's words in it need no quoting), or node save-view.mjs '<view json>'.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const MEASURES = [
  "share:P",
  "share:C",
  "share:O",
  "share:H",
  "share:T",
  "share:W",
  "calls",
  "finished",
  "handoffs",
];
export const WINDOWS = ["hour", "day", "week", "month", "half", "start"];
export const KINDS = ["line", "bars", "seats"];
const TEAM_ONLY = new Set(["finished", "handoffs"]);
// What each share counts, as Observatory's page reads it: a stack of shares may not count the same part twice.
const PARTS = {
  "share:P": ["P"],
  "share:C": ["C"],
  "share:O": ["O"],
  "share:H": ["H"],
  "share:T": ["C", "O"],
  "share:W": ["P", "H"],
};
const SEAT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const MAX_VIEW_BYTES = 16 * 1024;
const ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const TEAM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The reason a view can't be saved, or null. */
export function whyNot(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return "A view is a JSON object.";
  if (typeof v.id !== "string" || !ID.test(v.id))
    return "A view needs an id: lowercase letters, digits and -, up to 48.";
  if (typeof v.title !== "string" || !v.title.trim()) return "A view needs a title.";
  if (v.title.length > 80) return "A view's title is up to 80 characters.";
  if (v.question != null && (typeof v.question !== "string" || v.question.length > 300))
    return "A view's question is up to 300 characters.";
  // Measured as it's written (pretty JSON, in bytes), as Observatory measures the file it reads.
  if (Buffer.byteLength(JSON.stringify(v, null, 2) + "\n") > MAX_VIEW_BYTES)
    return "A view is a small file: keep it under 16 KB.";
  if (v.team != null && (typeof v.team !== "string" || !TEAM.test(v.team)))
    return "A view's team is a team's name on this machine, as rig ps lists it.";
  if (typeof v.window !== "string" || !WINDOWS.includes(v.window))
    return `A view's window is one of: ${WINDOWS.join(", ")}.`;
  if (!Array.isArray(v.series) || v.series.length < 1 || v.series.length > 4)
    return "A view draws one to four lines.";
  for (const s of v.series) {
    if (typeof s?.measure !== "string" || !MEASURES.includes(s.measure))
      return `Observatory can't measure "${s?.measure}". It can draw: ${MEASURES.join(", ")}.`;
    if (s.seat != null && (typeof s.seat !== "string" || !SEAT.test(s.seat)))
      return "A line's agent is named by its id in the team.";
    if (s.seat != null && TEAM_ONLY.has(s.measure))
      return `${s.measure} is counted for the whole team, not one agent.`;
  }
  const shares = v.series.map((s) => s.measure.startsWith("share:"));
  if (shares.some((x) => x !== shares[0]))
    return "One view draws one kind of number: shares or counts, not both.";
  if (v.kind != null && (typeof v.kind !== "string" || !KINDS.includes(v.kind)))
    return `A view draws as one of: ${KINDS.join(", ")}.`;
  if ((v.kind === "bars" || v.kind === "seats") && !shares[0])
    return "Bars stack shares of the agents' spend; counts draw as lines.";
  if (v.kind === "bars" || v.kind === "seats") {
    const seen = new Set();
    for (const s of v.series)
      for (const part of PARTS[s.measure] ?? []) {
        if (seen.has(part))
          return `${s.measure} counts spend another line already counts, so they can't be stacked. Draw them as lines.`;
        seen.add(part);
      }
  }
  if (v.kind === "seats" && v.series.some((s) => s.seat != null))
    return "One bar per agent already shows every agent; name no agent on its lines.";
  if (v.marks != null && (!Array.isArray(v.marks) || v.marks.length > 4))
    return "Marks are a list of up to four.";
  for (const m of v.marks ?? [])
    if (
      !Number.isFinite(Date.parse(String(m?.at ?? ""))) ||
      typeof m?.words !== "string" ||
      !m.words.trim() ||
      m.words.length > 40
    )
      return "A mark needs a time (at) and a few words (up to 40 characters).";
  return null;
}

export function save(v, env = process.env) {
  const dir = path.join(
    env.OPENRIG_HOME || path.join(env.HOME || os.homedir(), ".openrig"),
    "observatory",
    "views",
  );
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${v.id}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + "\n");
  fs.renameSync(tmp, file);
  return file;
}

/** Whether this file is the script node was asked to run. Compared as URLs of the real path: a path through a symlink, or one with a space
 *  (percent-encoded in import.meta.url), is still this script, and a mismatch would otherwise do nothing and say nothing. */
export function isMain(metaUrl, script = process.argv[1]) {
  if (!script) return false;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(script)).href;
  } catch {
    return false;
  }
}

if (isMain(import.meta.url)) {
  let v;
  try {
    const arg = process.argv[2];
    v = JSON.parse(arg === undefined || arg === "-" ? fs.readFileSync(0, "utf8") : arg);
  } catch {
    console.error("Give the view as JSON on stdin (save-view.mjs -), or as one argument.");
    process.exit(2);
  }
  const why = whyNot(v);
  if (why) {
    console.error(why);
    process.exit(1);
  }
  save(v);
  console.log(
    `Saved "${v.title}". Open it with: rig studio drive observatory '{"view":"${v.id}"}'`,
  );
}
