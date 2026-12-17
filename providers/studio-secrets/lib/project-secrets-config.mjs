// Change only one studio.json field (projectSecrets, with the token file beside it, or the Set up checklist's setup), under the
// Studio's settings lock (./settings-lock.mjs, the Studio SDK's own protocol). Every other setting, and every other byte of the file,
// stays exactly as another writer saved it: only the field's own text is replaced, added or removed.
// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
//
// Request: { file: <studio.json>, expected: <projectSecrets as read before, or null>, projectSecrets: <new value, or null to remove
// it>, token?: <string>, tokenFile?: <path, with token or removeToken>, removeToken?: <bool> }. If projectSecrets no longer equals
// expected once the lock is held, nothing is written and the answer is { conflict: true }, so the caller reads and decides again
// instead of restoring an older state. The generation is written first and the token second, inside the same lock hold: a run's
// snapshot sees both old or both new, and if the token step fails the workspace shows unverified rather than an old success.
//
// { field: "setup", file, expected, value } changes the Set up checklist's choices the same way. Only FIELDS can be written, and a
// token can only ever go with projectSecrets.
//
// { op: "snapshot", file, tokenFile } reads studio.json and the token together under the same lock, for a run. tokenState is ok,
// missing or unsafe (a token file anyone but its owner could read). The token is returned to the caller in memory only.
//
// Answers: { changed: true } | { conflict: true } | { busy: true } | { snapshot: true, ... } | { error: <kind> }, never a token in an
// error, never a thrown value.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { withSettingsLock } from "./settings-lock.mjs";

const FIELDS = ["projectSecrets", "setup"];
const UTF8 = new TextDecoder("utf-8", { fatal: true });

// The top-level members of a JSON object's text that has already passed JSON.parse: each key with its [keyStart, valueEnd) span.
function members(source) {
  let at = source.indexOf("{") + 1;
  const ws = () => {
    while (/\s/.test(source[at] ?? "")) at++;
  };
  const stringEnd = (start) => {
    let end = start + 1;
    while (source[end] !== '"') end += source[end] === "\\" ? 2 : 1;
    return end + 1;
  };
  const valueEnd = (start) => {
    if (source[start] === '"') return stringEnd(start);
    let end = start,
      depth = 0;
    while (end < source.length) {
      const ch = source[end];
      if (depth === 0 && /[\s,}]/.test(ch)) break;
      if (ch === '"') {
        end = stringEnd(end);
        continue;
      }
      if (ch === "{" || ch === "[") depth++;
      if (ch === "}" || ch === "]") depth--;
      end++;
      if (depth === 0 && (ch === "}" || ch === "]")) break;
    }
    return end;
  };
  const out = [];
  const open = at;
  ws();
  while (source[at] !== "}") {
    const keyStart = at,
      keyEnd = stringEnd(at),
      key = JSON.parse(source.slice(at, keyEnd));
    at = keyEnd;
    ws();
    at++; // the colon
    ws();
    const end = valueEnd(at);
    out.push({ key, keyStart, valueStart: at, valueEnd: end });
    at = end;
    ws();
    if (source[at] === ",") {
      at++;
      ws();
    }
  }
  return { list: out, open, close: at };
}

const encode = (value) => JSON.stringify(value, null, 2).replace(/\n/g, "\n  ");

/** The text with one top-level field set to value, or removed (value null), every other byte unchanged. */
export function setField(source, name, value) {
  if (value === null || value === undefined) {
    // Remove every occurrence (JSON.parse reads the last, so all of them must go), one at a time, reading the spans afresh after each
    // cut: a cut moves every later member's offsets.
    let s = source;
    for (;;) {
      const { list } = members(s);
      const i = list.findLastIndex((m) => m.key === name);
      if (i < 0) return s;
      const [a, b] =
        i < list.length - 1
          ? [list[i].keyStart, list[i + 1].keyStart]
          : i > 0
            ? [list[i - 1].valueEnd, list[i].valueEnd]
            : [list[i].keyStart, list[i].valueEnd];
      s = s.slice(0, a) + s.slice(b);
    }
  }
  const { list, open, close } = members(source);
  const last = list.findLast((m) => m.key === name);
  if (last) return source.slice(0, last.valueStart) + encode(value) + source.slice(last.valueEnd);
  const member = `${JSON.stringify(name)}: ${encode(value)}`;
  return list.length
    ? source.slice(0, list.at(-1).valueEnd) + ",\n  " + member + source.slice(list.at(-1).valueEnd)
    : source.slice(0, open) + "\n  " + member + "\n" + source.slice(close);
}

function fsyncDir(dir) {
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// A unique temporary file beside the target, written and synced; the caller renames it into place.
function temporary(target, text, mode) {
  const tmp = path.join(path.dirname(target), `.project-secrets-${randomUUID()}`);
  const fd = fs.openSync(tmp, "wx", mode);
  try {
    fs.writeFileSync(fd, text);
    fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  return tmp;
}

function snapshot(req) {
  const config = fs.readFileSync(req.file, "utf8");
  let st;
  try {
    st = fs.statSync(req.tokenFile);
  } catch (e) {
    if (e.code === "ENOENT") return { snapshot: true, config, tokenState: "missing" };
    throw e;
  }
  if (!st.isFile() || st.mode & 0o077) return { snapshot: true, config, tokenState: "unsafe" };
  const token = fs.readFileSync(req.tokenFile, "utf8").trim();
  return {
    snapshot: true,
    config,
    tokenState: token ? "ok" : "missing",
    ...(token ? { token } : {}),
  };
}

async function change(req, { beforeTokenReplace } = {}) {
  const file = req.file;
  const before = fs.readFileSync(file);
  const source = UTF8.decode(before); // a byte that isn't UTF-8 refuses, rather than being rewritten
  const data = JSON.parse(source);
  if (!data || typeof data !== "object" || Array.isArray(data))
    return { error: "studio.json is not an object" };
  const field = req.field ?? "projectSecrets";
  if (!FIELDS.includes(field)) return { error: "field" };
  if (field !== "projectSecrets" && (req.token != null || req.removeToken))
    return { error: "token" };
  const value = field === "projectSecrets" ? req.projectSecrets : req.value;
  if (!isDeepStrictEqual(data[field] ?? null, req.expected ?? null)) return { conflict: true };
  // The new text must read back as exactly the old settings with only this field changed; anything else is refused, unwritten.
  const next = setField(source, field, value ?? null);
  const want = { ...data };
  if (value == null) delete want[field];
  else want[field] = value;
  let back;
  try {
    back = JSON.parse(next);
  } catch {
    back = undefined;
  }
  if (!isDeepStrictEqual(back, want)) return { error: "verify" };
  const tmp = temporary(file, next, fs.statSync(file).mode & 0o777);
  try {
    if (!fs.readFileSync(file).equals(before)) return { conflict: true };
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  fsyncDir(path.dirname(file));
  if (req.token != null) {
    const folder = path.dirname(req.tokenFile);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.chmodSync(folder, 0o700);
    const t = temporary(req.tokenFile, req.token + "\n", 0o600);
    try {
      if (beforeTokenReplace) await beforeTokenReplace();
      fs.renameSync(t, req.tokenFile);
    } finally {
      fs.rmSync(t, { force: true });
    }
    fsyncDir(folder);
  } else if (req.removeToken) {
    fs.rmSync(req.tokenFile, { force: true });
  }
  return { changed: true };
}

/** One settings operation under the Studio's settings lock. options.beforeTokenReplace is a test seam: awaited just before the new
 * token replaces the old one, with the new generation already published and the lock still held. */
export async function configHelper(request, options = {}) {
  try {
    return await withSettingsLock(request.file, () =>
      request.op === "snapshot" ? snapshot(request) : change(request, options),
    );
  } catch (e) {
    return { error: e?.code || e?.name || "Error" }; // the failing step's kind, never a value
  }
}
