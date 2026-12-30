#!/usr/bin/env node
// Remember how a person likes their charts, in their own words: one short note per person beside the views,
// <OpenRig home>/observatory/what-<person>-likes.md, a line for each thing they've said ("One line for keeping up with each other, no
// bars."). The agent reads it before making the next chart, for any team, and follows it. Plain Markdown, so the person can read it
// and change it too.
//   node save-pref.mjs --person Sam "One line for keeping up with each other, no bars."
//   node save-pref.mjs --show [--person Sam]
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MAX_LINE = 300;
const MAX_LINES = 50;

const dirOf = (env) =>
  path.join(env.OPENRIG_HOME || path.join(env.HOME || os.homedir(), ".openrig"), "observatory");
/** The person's name as a file name: lowercase letters, digits and -, "someone" when nothing is left. */
/** The person's name as a file name. A name of plain letters, digits and spaces reads as itself ("Sam Lee": sam-lee); any other gets a
 *  short hash of the exact name too, so two people whose names fold to the same letters (or to none) never share a note. */
export const personSlug = (name) => {
  const exact = String(name ?? "").trim();
  const plain = exact.toLowerCase().replace(/\s+/g, " ");
  const base = plain
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  if (base && /^[a-z0-9 ]+$/.test(plain)) return base;
  // The same name typed another way ("O'Brien", "o'brien"; a composed or decomposed letter) is the same person.
  return `${base || "someone"}-${createHash("sha256").update(exact.normalize("NFC").toLowerCase()).digest("hex").slice(0, 8)}`;
};
export const prefsFile = (person, env = process.env) =>
  path.join(dirOf(env), `what-${personSlug(person)}-likes.md`);

/** The reason a note can't be kept, or null: one line of plain words. */
export function whyNotPref(line) {
  if (typeof line !== "string" || !line.trim()) return "Say what they like, in a short line.";
  if (/[\r\n]/.test(line)) return "One line at a time.";
  if (line.length > MAX_LINE) return `Keep it under ${MAX_LINE} characters.`;
  return null;
}

/** What's kept for a person: each line they've said, oldest first ([] when nothing is). */
export function readPrefs(person, env = process.env) {
  try {
    return fs
      .readFileSync(prefsFile(person, env), "utf8")
      .split("\n")
      .filter((l) => l.startsWith("- "))
      .map((l) => l.slice(2));
  } catch {
    return [];
  }
}

/** Keep a line for a person, written whole so a read never sees half a file. The same line again isn't kept twice; the oldest go past
 *  a limit. */
export function savePref(person, line, env = process.env) {
  const file = prefsFile(person, env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [...readPrefs(person, env).filter((l) => l !== line.trim()), line.trim()].slice(
    -MAX_LINES,
  );
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(
    tmp,
    `# What ${String(person ?? "they").trim() || "they"} likes\n\n${lines.map((l) => `- ${l}`).join("\n")}\n`,
  );
  fs.renameSync(tmp, file);
  return file;
}

/** Whether this file is the script node was asked to run (compared as real-path URLs: a symlink or a space in the path still is). */
export function isMain(metaUrl, script = process.argv[1]) {
  if (!script) return false;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(script)).href;
  } catch {
    return false;
  }
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--person");
  const person = at > -1 ? args[at + 1] : undefined;
  if (args.includes("--show")) {
    const dir = dirOf(process.env);
    const files = person
      ? [prefsFile(person)]
      : fs.existsSync(dir)
        ? fs
            .readdirSync(dir)
            .filter((f) => /^what-.+-likes\.md$/.test(f))
            .map((f) => path.join(dir, f))
        : [];
    const shown = files
      .filter((f) => fs.existsSync(f))
      .map((f) => fs.readFileSync(f, "utf8").trim());
    console.log(shown.length ? shown.join("\n\n") : "Nothing kept yet.");
    process.exit(0);
  }
  if (!person) {
    console.error(
      'Name the person: --person "<name>", then their words (or "-" and the words on stdin).',
    );
    process.exit(2);
  }
  // The person's words on stdin when none are given here (save-pref.mjs --person "<name>" - <<'LINE'), so they need no quoting. Read
  // only when something is piped in: at a terminal with nothing given, say how instead of waiting.
  const given = args.filter((_, i) => i !== at && i !== at + 1);
  let line = given.join(" ");
  if (given.length === 0 || (given.length === 1 && given[0] === "-")) {
    if (process.stdin.isTTY) {
      console.error('Give their words after the name, or pipe them in after "-".');
      process.exit(2);
    }
    try {
      line = fs.readFileSync(0, "utf8");
    } catch {
      console.error("Their words couldn't be read from stdin.");
      process.exit(2);
    }
  }
  line = line.trim();
  const why = whyNotPref(line);
  if (why) {
    console.error(why);
    process.exit(1);
  }
  console.log(
    `Kept in ${path.basename(savePref(person, line))}. Every new chart follows it until they say otherwise.`,
  );
}
