// Observatory's agent skill: the shape Core reads (a folder named as the skill, SKILL.md with name and description, everything inside),
// and its save script agrees with what the page can draw, so a view the skill saves is one Observatory draws. Invented views.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MEASURES as PAGE_MEASURES,
  VIEW_WINDOWS,
  VIEW_KINDS,
  checkView,
} from "../vendor/charts/view-model.mjs";
import {
  MEASURES,
  WINDOWS,
  KINDS,
  whyNot,
  save,
} from "../apps/observatory/skills/answering-in-observatory/scripts/save-view.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP = path.join(ROOT, "apps/observatory");

test("the skill is where app.json says, named as its folder, with a 'Use when' description, and needs nothing outside its folder", () => {
  const app = JSON.parse(fs.readFileSync(path.join(APP, "app.json"), "utf8"));
  assert.deepEqual(app.skills, ["skills/answering-in-observatory"]);
  const md = fs.readFileSync(path.join(APP, app.skills[0], "SKILL.md"), "utf8");
  const front = md.match(/^---\n([\s\S]*?)\n---\n/)[1];
  assert.match(front, /^name: answering-in-observatory$/m);
  assert.match(front, /^description: Use when /m);
  for (const ref of md.match(/`(?:references|scripts)\/[^`]+`/g)) {
    assert.ok(
      fs.existsSync(path.join(APP, app.skills[0], ref.slice(1, -1))),
      `${ref} is inside the skill`,
    );
  }
  assert.doesNotMatch(md, /\.\.\/|vendor\//, "no path out of its own folder");
});

test("the skill's measures and spans are the page's, and a view it saves is one the page draws", () => {
  assert.deepEqual(MEASURES, Object.keys(PAGE_MEASURES));
  assert.deepEqual(WINDOWS, Object.keys(VIEW_WINDOWS));
  assert.deepEqual(KINDS, Object.keys(VIEW_KINDS));
  const ref = fs.readFileSync(
    path.join(APP, "skills/answering-in-observatory/references/measures.md"),
    "utf8",
  );
  for (const m of MEASURES) assert.match(ref, new RegExp("`" + m + "`"), `${m} is explained`);
  const v = {
    id: "talk-week",
    title: "Work against talk, this week",
    window: "week",
    series: [{ measure: "share:P" }, { measure: "share:C" }],
  };
  assert.equal(whyNot(v), null);
  assert.equal(checkView(v).ok, true);
  for (const bad of [
    { ...v, id: "Talk" },
    { ...v, window: "year" },
    { ...v, series: [{ measure: "mood" }] },
    { ...v, series: [{ measure: "share:C" }, { measure: "calls" }] },
    { ...v, series: [{ measure: "finished", seat: "a" }] },
  ])
    assert.ok(whyNot(bad), JSON.stringify(bad));
});

test("saving writes the view where the provider lists views, whole", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "obs-skill-"));
  try {
    const file = save(
      { id: "calls-day", title: "Calls today", window: "day", series: [{ measure: "calls" }] },
      { OPENRIG_HOME: home },
    );
    assert.equal(file, path.join(home, "observatory", "views", "calls-day.json"));
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).title, "Calls today");
    assert.deepEqual(
      fs.readdirSync(path.dirname(file)),
      ["calls-day.json"],
      "no temporary file left",
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a remembered preference: a short note per person, what-<name>-likes.md, a line for each thing they said, read back", async () => {
  const { whyNotPref, savePref, readPrefs, prefsFile, personSlug } =
    await import("../apps/observatory/skills/answering-in-observatory/scripts/save-pref.mjs");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "obs-pref-"));
  try {
    const env = { OPENRIG_HOME: home };
    assert.equal(
      prefsFile("Sam Rivera", env),
      path.join(home, "observatory", "what-sam-rivera-likes.md"),
    );
    assert.match(personSlug("../.."), /^someone-[0-9a-f]{8}$/, "never a path out of the folder");
    assert.equal(personSlug("Sam Lee"), "sam-lee", "a plain name reads as itself");
    assert.match(
      personSlug("sam-lee"),
      /^sam-lee-[0-9a-f]{8}$/,
      "a name that only folds to the same letters gets its own",
    );
    assert.notEqual(
      personSlug("\u0418\u0432\u0430\u043d"),
      personSlug("\u5f20\u4f1f"),
      "two names with no plain letters never share a note",
    );
    assert.deepEqual(readPrefs("Sam Rivera", env), []);
    for (const bad of ["", "  ", "two\nlines", "x".repeat(301), 7])
      assert.ok(whyNotPref(bad), JSON.stringify(bad));
    assert.equal(whyNotPref("One line for keeping up with each other, no bars."), null);
    savePref("Sam Rivera", "One line for keeping up with each other, no bars.", env);
    savePref("Sam Rivera", "Weeks, not days.", env);
    savePref("Sam Rivera", "One line for keeping up with each other, no bars.", env);
    assert.deepEqual(
      readPrefs("Sam Rivera", env),
      ["Weeks, not days.", "One line for keeping up with each other, no bars."],
      "the same line kept once, latest last",
    );
    const text = fs.readFileSync(prefsFile("Sam Rivera", env), "utf8");
    assert.match(text, /^# What Sam Rivera likes\n\n- Weeks, not days\.\n- One line/);
    assert.deepEqual(
      fs.readdirSync(path.join(home, "observatory")),
      ["what-sam-rivera-likes.md"],
      "no temporary file left",
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// Run through a path with a symlink in it, or a space, a script must still run: a mismatch would do nothing and say nothing (exit 0).
test("save-view and save-pref run from any path to them: through a symlink, or one with a space", async () => {
  const { execFileSync } = await import("node:child_process");
  const SCRIPTS = path.join(APP, "skills/answering-in-observatory/scripts");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "obs-main-"));
  try {
    const spaced = path.join(tmp, "a folder");
    fs.mkdirSync(spaced);
    for (const f of ["save-view.mjs", "save-pref.mjs"])
      fs.copyFileSync(path.join(SCRIPTS, f), path.join(spaced, f));
    fs.symlinkSync(SCRIPTS, path.join(tmp, "link"));
    const home = path.join(tmp, "home");
    const view = JSON.stringify({
      id: "via-path",
      title: "Talking",
      window: "day",
      series: [{ measure: "share:T" }],
    });
    for (const dir of [spaced, path.join(tmp, "link")]) {
      const out = execFileSync("node", [path.join(dir, "save-view.mjs"), view], {
        env: { ...process.env, OPENRIG_HOME: home },
        encoding: "utf8",
      });
      assert.match(out, /^Saved "Talking"/, dir);
      assert.ok(fs.existsSync(path.join(home, "observatory/views/via-path.json")));
      fs.rmSync(path.join(home, "observatory"), { recursive: true });
      const kept = execFileSync(
        "node",
        [path.join(dir, "save-pref.mjs"), "--person", "Sam", "One line, no bars."],
        {
          env: { ...process.env, OPENRIG_HOME: home },
          encoding: "utf8",
        },
      );
      assert.match(kept, /^Kept in what-sam-likes\.md\./, dir);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a view's team, when it names one, is a team's name", () => {
  const base = { id: "t", title: "T", window: "day", series: [{ measure: "share:T" }] };
  assert.equal(whyNot({ ...base, team: "website" }), null);
  assert.match(whyNot({ ...base, team: "../x" }), /team's name/);
});
