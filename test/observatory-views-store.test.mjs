// Views kept where Observatory's agent writes them (<OpenRig home>/observatory/views/<id>.json): listed newest first, a broken file said
// in words, only a plain file by a valid id removed. Invented views in a temporary home.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { viewsRoot, listViews, removeView } from "../providers/studio-observatory/views-store.mjs";

test("views live under the OpenRig home, never the app's folder", () => {
  assert.equal(viewsRoot({ OPENRIG_HOME: "/h/or" }), path.join("/h/or", "observatory", "views"));
  assert.equal(viewsRoot({ HOME: "/h" }), path.join("/h", ".openrig", "observatory", "views"));
});

test("listed newest first; no folder is no views; a broken file is said; a removal takes only a plain file by a valid id", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "obs-views-"));
  const root = path.join(home, "views");
  try {
    assert.deepEqual(await listViews({ root }), { ok: true, views: [] });
    await fs.mkdir(root);
    await fs.writeFile(
      path.join(root, "talk-week.json"),
      JSON.stringify({ title: "Talk, this week" }),
    );
    await fs.utimes(
      path.join(root, "talk-week.json"),
      new Date("2026-11-02T10:00:00Z"),
      new Date("2026-11-02T10:00:00Z"),
    );
    await fs.writeFile(path.join(root, "calls-day.json"), JSON.stringify({ title: "Calls today" }));
    await fs.writeFile(path.join(root, "broken.json"), "{not json");
    await fs.utimes(
      path.join(root, "broken.json"),
      new Date("2026-11-01T10:00:00Z"),
      new Date("2026-11-01T10:00:00Z"),
    );
    await fs.writeFile(path.join(root, "Bad Name.json"), "{}");
    await fs.symlink("/etc/hostname", path.join(root, "linked.json")).catch(() => {});
    const l = await listViews({ root });
    assert.deepEqual(
      l.views.map((v) => v.id),
      ["calls-day", "talk-week", "broken"],
    );
    assert.equal(l.views[1].view.title, "Talk, this week");
    assert.equal(l.views[2].why, "This view's file isn't readable JSON.");
    assert.equal((await removeView("../x", { root })).reason, "bad-request");
    assert.equal(
      (await removeView("linked", { root })).ok,
      false,
      "a link is never followed or removed",
    );
    assert.deepEqual(await removeView("talk-week", { root }), { ok: true });
    assert.deepEqual(await removeView("talk-week", { root }), { ok: true }, "already gone is fine");
    assert.deepEqual(
      (await listViews({ root })).views.map((v) => v.id),
      ["calls-day", "broken"],
    );
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
