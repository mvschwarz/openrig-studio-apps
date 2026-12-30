// Views made on request, kept where Observatory's agent writes them: <OpenRig home>/observatory/views/<id>.json, outside the app's folder
// (an update replaces that) and outside the Studio's state (read as fixtures). The agent writes a view file (it can't call an app's
// routes); this lists them for the page, and removes one when the person asks. Each file is read as JSON and handed on as written: the
// page checks it against what Observatory can measure (view-model.mjs checkView) and says why when it can't draw one.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

export const VIEW_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const MAX_VIEW_BYTES = 16 * 1024;
const MAX_VIEWS = 200;

/** Where views live: <OpenRig home>/observatory/views. */
export const viewsRoot = (env = process.env) =>
  path.join(
    env.OPENRIG_HOME || path.join(env.HOME || os.homedir(), ".openrig"),
    "observatory",
    "views",
  );

/**
 * The views, newest first: { ok, views: [{ id, savedAt, view }] } with each file's JSON as written, or a file that isn't JSON (or is too
 * big) as { id, savedAt, why }. No folder yet is no views, not a failure.
 */
export async function listViews({ root = viewsRoot() } = {}) {
  let names;
  try {
    names = (await fs.readdir(root)).filter(
      (n) => n.endsWith(".json") && VIEW_ID.test(n.slice(0, -5)),
    );
  } catch (e) {
    if (e?.code === "ENOENT") return { ok: true, views: [] };
    return { ok: false, reason: "unreadable", detail: "the views folder couldn't be read" };
  }
  const read = await Promise.all(
    names.map(async (n) => {
      const file = path.join(root, n),
        id = n.slice(0, -5);
      try {
        const st = await fs.lstat(file);
        if (!st.isFile()) return null;
        const savedAt = st.mtime.toISOString();
        if (st.size > MAX_VIEW_BYTES)
          return { id, savedAt, why: "This view's file is too big to read." };
        try {
          return { id, savedAt, view: JSON.parse(await fs.readFile(file, "utf8")) };
        } catch {
          return { id, savedAt, why: "This view's file isn't readable JSON." };
        }
      } catch {
        return null;
      }
    }),
  );
  const views = read
    .filter(Boolean)
    .sort((a, b) => b.savedAt.localeCompare(a.savedAt))
    .slice(0, MAX_VIEWS);
  return { ok: true, views };
}

/** Remove one view by id, when the person asks: { ok } or { ok: false, why }. Only a plain file in the views folder, by a valid id. */
export async function removeView(id, { root = viewsRoot() } = {}) {
  if (!VIEW_ID.test(String(id ?? "")))
    return { ok: false, reason: "bad-request", detail: "name a view by its id" };
  const file = path.join(root, `${id}.json`);
  try {
    const st = await fs.lstat(file);
    if (!st.isFile()) return { ok: false, reason: "bad-request", detail: "that isn't a view" };
    await fs.unlink(file);
    return { ok: true };
  } catch (e) {
    return e?.code === "ENOENT"
      ? { ok: true }
      : { ok: false, reason: "unreadable", detail: "the view couldn't be removed" };
  }
}
