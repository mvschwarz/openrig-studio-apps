// Copyright 2026 OpenRig contributors. Apache-2.0.
// Writing's content queue, without a page: reading an item folder's STATUS.json, an item's state, its exact revision and the
// calendar. Pure functions (no fetch, no DOM), so the page and the tests share them. Decisions are made in Needs you and recorded
// in STATUS.json by the post's writer; this module only reads them.
//
// An item folder opts in with STATUS.json: { items: [ { id, title, files: [main, self-replies...], media: [...], platform, destination,
// agent, status, include_in_active_queue, proposed_at, scheduled_at, posted_at, permalink, sources, approval, decisions } ], ... }.
// Every field this file doesn't name is kept exactly as it was.

export const STATES = ["draft", "held", "needs_approval", "approved", "rejected"];
export const STATE_WORDS = {
  draft: "Drafting",
  held: "Held",
  needs_approval: "Needs your approval",
  approved: "Approved",
  rejected: "Rejected",
};
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const NAME = /^(?!\.)(?!.*\/\.)(?!.*\.\.)[A-Za-z0-9._/ -]{1,200}$/;
const SEAT = /^[A-Za-z0-9._-]{1,80}@[A-Za-z0-9._-]{1,80}$/;
const PLATFORMS = {
  x: "X",
  twitter: "X",
  github: "GitHub",
  blog: "Blog",
  youtube: "YouTube",
  linkedin: "LinkedIn",
  bluesky: "Bluesky",
  reddit: "Reddit",
  hn: "Hacker News",
  substack: "Substack",
  newsletter: "Newsletter",
};

// STATUS.json's text -> { ok, status, items } | { ok: false, why }. An item that can't be read is listed with its reason, never dropped.
export function parseStatus(text) {
  let status;
  try {
    status = JSON.parse(text);
  } catch {
    return { ok: false, why: "STATUS.json isn't valid JSON" };
  }
  if (
    !status ||
    typeof status !== "object" ||
    Array.isArray(status) ||
    !Array.isArray(status.items)
  )
    return { ok: false, why: "STATUS.json has no items list" };
  const items = status.items.map((it, i) => {
    if (!it || typeof it !== "object" || Array.isArray(it))
      return { index: i, bad: "this entry isn't an item" };
    const id = typeof it.id === "string" && ID.test(it.id) ? it.id : null;
    const files = Array.isArray(it.files) ? it.files : [];
    const media = Array.isArray(it.media) ? it.media : [];
    const bad = !id
      ? "it has no usable id"
      : !files.length
        ? "it names no text files"
        : [...files, ...media].some((f) => typeof f !== "string" || !NAME.test(f))
          ? "a file name isn't one this page can read"
          : null;
    return {
      index: i,
      id,
      raw: it,
      files,
      media,
      bad,
      title:
        typeof it.title === "string" && it.title.trim() ? it.title.trim() : id || `item ${i + 1}`,
      state: STATES.includes(it.status) ? it.status : null,
      rawState: it.status ?? null,
      active: it.include_in_active_queue !== false && it.status !== "rejected",
      agent: typeof it.agent === "string" && SEAT.test(it.agent) ? it.agent : null,
      platform:
        typeof it.platform === "string"
          ? PLATFORMS[it.platform.toLowerCase()] || it.platform
          : null,
      destination: typeof it.destination === "string" ? it.destination : null,
      proposed_at: when(it.proposed_at),
      scheduled_at: when(it.scheduled_at),
      posted_at: when(it.posted_at),
      permalink:
        typeof it.permalink === "string" && /^https:\/\//.test(it.permalink) ? it.permalink : null,
      sources: Array.isArray(it.sources)
        ? it.sources.filter((u) => typeof u === "string" && /^https?:\/\//.test(u))
        : [],
      approval:
        it.approval && typeof it.approval === "object" && typeof it.approval.revision === "string"
          ? it.approval
          : null,
    };
  });
  return { ok: true, status, items };
}
const when = (v) =>
  typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null;

// The exact revision of an item: one line per part, in order, "file" or "media", its path within the item folder and the sha256 of its
// exact bytes; the revision is the sha256 of those lines joined with "\n". Reordering, renaming, editing or swapping any text file or
// media changes it. parts: [{ kind: "file" | "media", path, sha256 }].
export function revisionInput(parts) {
  return parts.map((p) => `${p.kind}\u0000${p.path}\u0000${p.sha256}`).join("\n");
}

// Where an item stands, for the page: the state words, whether its approval still holds (the revision it named is the current one), and
// what it needs.
export function standing(item, currentRevision) {
  if (item.bad) return { label: "Can't be read", why: item.bad, tone: "bad" };
  if (!item.state)
    return {
      label: "Unknown state",
      why: `its status is ${JSON.stringify(item.rawState)}`,
      tone: "bad",
    };
  const approved = item.state === "approved";
  const holds =
    approved &&
    !!item.approval &&
    currentRevision != null &&
    item.approval.revision === currentRevision;
  if (approved && currentRevision == null)
    return {
      label: "Approved",
      why: "whether it changed since couldn't be checked",
      tone: "warn",
      approved: true,
      holds: null,
    };
  if (approved && !holds)
    return {
      label: "Changed since approval",
      why: "approve again: it was edited after it was approved",
      tone: "warn",
      approved: false,
      stale: true,
    };
  return {
    label: STATE_WORDS[item.state],
    tone: approved
      ? "ok"
      : item.state === "needs_approval"
        ? "ask"
        : item.state === "rejected"
          ? "muted"
          : "plain",
    approved,
    holds,
  };
}

// The calendar: active items placed on the day of their scheduled time, else their proposed one (a suggestion, said as such). Items
// with neither are listed apart as unplaced. Rejected and excluded items are never on it. tz is an IANA zone for display.
export function calendar(items, { tz = "UTC" } = {}) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const tf = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" });
  const days = new Map(),
    unplaced = [];
  for (const it of items) {
    if (!it.active || it.bad) continue;
    const at = it.posted_at || it.scheduled_at || it.proposed_at;
    if (!at) {
      unplaced.push(it);
      continue;
    }
    const day = fmt.format(new Date(at));
    const kind = it.posted_at ? "posted" : it.scheduled_at ? "scheduled" : "proposed";
    if (!days.has(day)) days.set(day, []);
    days.get(day).push({ item: it, at, time: tf.format(new Date(at)), kind });
  }
  for (const list of days.values()) list.sort((a, b) => a.at.localeCompare(b.at));
  return {
    days: [...days.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([day, entries]) => ({ day, entries })),
    unplaced,
  };
}

// The posts folder among a Studio's Files folders: the one named in ?root= (by id or name), else the one named drafts. Another
// machine's folders come as { id: "m:<machine>:<name>", name }, so the name is matched too. -> the folder, or null
export function pickRoot(roots, want, fallback = "drafts") {
  if (!Array.isArray(roots)) return null;
  const ok = roots.filter((x) => x && typeof x.id === "string");
  return (
    (want && ok.find((x) => x.id === want || x.name === want)) ||
    (fallback ? ok.find((x) => x.id === fallback || x.name === fallback) : null) ||
    null
  );
}

// The posts folder on this machine, else on another machine this Studio reads (the one named in ?host=, else the first paired machine,
// in the list's order, that shares one). localRoots() answers the bridge's roots ({ roots, writes } or null); machines() the paired
// machines [{ id, name }]; rootsOn(id) that machine's roots ({ roots } or null). Another machine's folder is read only here.
// prefer: { id, name } of the machine that had the folder last time. It's asked first, and the others only when it doesn't have it
// now, so a Studio paired with many machines asks one, not all of them, on every open.
// -> { root, writes, machine?: { id, name } } or null
export async function findPostsFolder({
  want = null,
  fallback = "drafts",
  host = null,
  prefer = null,
  localRoots,
  machines,
  rootsOn,
  max = 12,
}) {
  if (!host) {
    const local = await localRoots();
    const r = pickRoot(local?.roots, want, fallback);
    if (r) return { root: r, writes: local.writes === true };
  }
  // Another machine's folder takes saves when that machine says it does (its root's writes), as this machine's own folders do.
  const at = (m, root) => ({
    root,
    writes: root.writes === true,
    machine: { id: m.id, name: typeof m.name === "string" && m.name ? m.name : m.id },
  });
  // The remembered machine is asked at once, beside the machine list (which can take a second or two): a machine no longer paired
  // answers no folders, and the list decides.
  const pre = !host && prefer?.id ? Promise.resolve(rootsOn(prefer.id)).catch(() => null) : null;
  const listed = host
    ? Promise.resolve([{ id: host, name: host }])
    : Promise.resolve(machines()).then((l) =>
        (l || []).filter((m) => m && typeof m.id === "string").slice(0, max),
      );
  listed.catch(() => {});
  if (pre) {
    const r = pickRoot((await pre)?.roots, want, fallback);
    if (r) return at(prefer, r);
  }
  const list = await listed;
  const rest = pre ? list.filter((m) => m.id !== prefer.id) : list;
  const found = await Promise.all(
    rest.map(async (m) => pickRoot((await rootsOn(m.id))?.roots, want, fallback)),
  );
  const i = found.findIndex(Boolean);
  return i < 0 ? null : at(rest[i], found[i]);
}

// Where the posts' STATUS.json files are: the Files search, when it answered whole; otherwise (it stopped early, as a search held to
// about two seconds does in a large folder on a cold disk, or there's no search here) the folder tree walked too, keeping what either
// found. search() and walk() answer { paths, more } (search may answer null). -> { paths, more }
export async function findStatusFiles(search, walk) {
  const s = search ? await search() : null;
  if (s && !s.more) return s;
  const w = await walk();
  return { paths: [...new Set([...(s?.paths ?? []), ...w.paths])], more: w.more };
}

// Saving a post's edited text files, one by one in order, stopping at the first that isn't saved. Each saved file takes the text and
// change time it was saved with, so the next save starts from it (a file saved before a later one failed is never sent again as if
// unchanged, and never read as someone else's change). edits: { path: text }. write(path, text, mtime) answers { status, mtime?, ... }.
// -> { saved: [path], failed: null | { path, conflict, maybeSaved, why, theirs } }
export async function saveParts(parts, edits, write) {
  const saved = [];
  for (const p of parts) {
    if (p.kind !== "file" || !Object.hasOwn(edits, p.path) || edits[p.path] === p.text) continue;
    const r = await write(p.path, edits[p.path], p.mtime);
    if (r?.status === 200) {
      p.text = edits[p.path];
      p.mtime = Number.isFinite(r.mtime) ? r.mtime : null;
      saved.push(p.path);
      continue;
    }
    const theirs =
      typeof r?.text === "string" ? r.text : typeof r?.content === "string" ? r.content : null;
    // A conflict that carries what's there now, whole, with its change time: the person is shown it, so their next Save is a deliberate
    // save over THAT version (if it changes again meanwhile, the next save conflicts again). Cut-short text isn't taken as seen.
    if (r?.status === 409 && theirs != null && r.truncated !== true && Number.isFinite(r.mtime)) {
      p.text = theirs;
      p.mtime = r.mtime;
    }
    return {
      saved,
      failed: {
        path: p.path,
        conflict: r?.status === 409,
        maybeSaved: r?.code === "maybe_saved",
        why: r?.why || r?.error || `answered ${r?.status ?? "nothing"}`,
        theirs,
      },
    };
  }
  return { saved, failed: null };
}
// What a save did, file by file, in words.
export function saveWords({ saved, failed }) {
  const done = saved.length ? `${saved.join(" and ")} saved. ` : "";
  if (!failed) return saved.length ? "Saved." : "Nothing had changed.";
  if (failed.conflict)
    return `${done}${failed.path} changed while you edited it, so it wasn't saved. Your text is still in the box${failed.theirs != null ? "; what's there now is below" : ""}.`;
  if (failed.maybeSaved)
    return `${done}${failed.path}: ${failed.why} Your text is still in the box.`;
  return `${done}${failed.path} couldn't be saved (${failed.why}). Your text is still in the box.`;
}

// A line diff (longest common subsequence): [{ op: "same" | "add" | "del", text }]. Bounded: past 2000 lines a side, the whole of each.
export function lineDiff(before, after) {
  const a = String(before ?? "").split("\n"),
    b = String(after ?? "").split("\n");
  if (a.length > 2000 || b.length > 2000)
    return [...a.map((text) => ({ op: "del", text })), ...b.map((text) => ({ op: "add", text }))];
  const n = a.length,
    m = b.length,
    L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0,
    j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: "same", text: a[i] });
      i++;
      j++;
    } else if (L[i + 1][j] >= L[i][j + 1]) out.push({ op: "del", text: a[i++] });
    else out.push({ op: "add", text: b[j++] });
  }
  while (i < n) out.push({ op: "del", text: a[i++] });
  while (j < m) out.push({ op: "add", text: b[j++] });
  return out;
}

// A Markdown file saved at the Writing folder's top level (its own README and FORMAT aside) isn't in a kind folder, so it isn't filed. It's
// still listed, plainly marked, so a piece an agent says it saved never hides behind "Nothing yet". Writing moves nothing itself.
export const LOOSE = {
  label: "Not in a kind folder",
  why: "Writing files a piece by its kind's folder (x/, blog/, video/, website/, messages/, replies/ or other/) and the header at its top. To file it, give it the header FORMAT.md in this folder describes and move it into one.",
};
/** The loose pieces' names among a folder's top-level entries. @param {Array<{ name: string, dir?: boolean }> | null} entries */
export const looseNames = (entries) =>
  (entries || [])
    .filter(
      (e) =>
        e &&
        !e.dir &&
        typeof e.name === "string" &&
        !e.name.startsWith(".") &&
        /\.(md|markdown)$/i.test(e.name) &&
        !/^(?:README|FORMAT)\.(?:md|markdown)$/i.test(e.name),
    )
    .map((e) => e.name);

// ---- Media review: a piece's media files as rounds, and times in notes ([m:ss]) -------------------------------------------------
// Makers add every version as new files with an -rN round, never overwriting: some end in it (short-r2.mp4, often with an .srt and a
// cover .png), some carry it before what the file is (clip-r03-review720.mp4, clip-r03-master1080.mp4, clip-r03.en.srt). A piece's media:
// header lists them; Writing groups them into rounds by that number. An image with no round number beside numbered rounds is every
// round's cover; anything else without one is round 1. The highest round is the current one.
// Only the types the Studio's Files bridge serves with their media type (it sends other files as plain bytes, which a browser won't play).
const PLAYS = {
  video: /\.(mp4|webm|mov)$/i,
  audio: /\.(m4a|mp3|wav)$/i,
  image: /\.(png|jpe?g|gif|webp)$/i,
  captions: /\.(srt|vtt)$/i,
};
export const mediaType = (path) =>
  Object.keys(PLAYS).find((t) => PLAYS[t].test(String(path ?? ""))) ?? "file";
/** -> [{ n, files: [{ path, type }], main: path | null, captions: path | null, cover: path | null, photos: [path] }], in round order. The
 *  main file is the round's video (its review copy when it has one, such as -review720), else its audio, else its image; a cover is an
 *  image beside a video or audio. A round of images with no video or audio is an album: photos holds them all, in name order (one image is
 *  an album of one, shown as before). */
export function roundsOf(paths) {
  const by = new Map(),
    shared = [];
  const list = (Array.isArray(paths) ? paths : []).filter((p) => typeof p === "string" && p);
  const numbered = list.some((p) => /-r(\d{1,4})(?=[-.])/.test(p.split("/").pop()));
  for (const path of list) {
    const m = /-r(\d{1,4})(?=[-.])/.exec(path.split("/").pop());
    // An image with no round beside numbered rounds (a shared cover.png) is every round's cover, not a round of its own.
    if (!m && numbered && mediaType(path) === "image") {
      shared.push(path);
      continue;
    }
    const n = m ? Number(m[1]) : 1;
    if (!by.has(n)) by.set(n, []);
    by.get(n).push({ path, type: mediaType(path) });
  }
  return [...by.keys()]
    .sort((a, b) => a - b)
    .map((n) => {
      const files = by.get(n),
        first = (t) => files.find((f) => f.type === t)?.path ?? null;
      const review =
        files.find((f) => f.type === "video" && /review/i.test(f.path.split("/").pop()))?.path ??
        null;
      const main = review ?? first("video") ?? first("audio") ?? first("image");
      const moving = main && mediaType(main) !== "image";
      const photos = moving
        ? []
        : files
            .filter((f) => f.type === "image")
            .map((f) => f.path)
            .sort((x, y) =>
              x.split("/").pop().localeCompare(y.split("/").pop(), undefined, { numeric: true }),
            );
      return {
        n,
        files,
        main: moving ? main : (photos[0] ?? main),
        captions: first("captions"),
        cover: moving ? (first("image") ?? shared[0] ?? null) : null,
        photos,
      };
    });
}
/** Which photo a file is across rounds: its name without the round (kettle-03-r2.png and kettle-03-r1.png are the same photo). */
export const photoKey = (path) =>
  String(path ?? "")
    .split("/")
    .pop()
    .replace(/-r\d{1,4}(?=[-.])/, "")
    .toLowerCase();
/** The same photo in another round's album: by name (photoKey), else at the same place in the album; null when that round has fewer. */
export function samePhoto(round, path, index) {
  const list = round?.photos ?? [];
  return list.find((p) => photoKey(p) === photoKey(path)) ?? list[index] ?? null;
}
/** A note's words with its photo references split out: "[photo 3] crop it" -> [{ photo: 3 }, { text: " crop it" }]. Photos count from 1. */
export function photosIn(note) {
  const out = [],
    re = /\[photo (\d{1,3})\]/g,
    s = String(note ?? "");
  let last = 0,
    m;
  while ((m = re.exec(s))) {
    out.push({ text: s.slice(last, m.index) });
    out.push({ photo: Number(m[1]) });
    last = re.lastIndex;
  }
  out.push({ text: s.slice(last) });
  return out.filter((x) => x.photo != null || x.text);
}
/** Seconds as a time a person reads: 42 -> "0:42", 3725 -> "1:02:05". */
export function mmss(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0)),
    h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60),
    r = s % 60;
  return h
    ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`
    : `${m}:${String(r).padStart(2, "0")}`;
}
/** A note's words with its times split out: "[0:42] cut here, and [1:05]" -> [{ text: "" }, { time: "0:42", at: 42 }, { text: " cut here, and " }, …]. */
export function timesIn(note) {
  const out = [],
    re = /\[(\d{1,2}):([0-5]\d)(?::([0-5]\d))?\]/g,
    s = String(note ?? "");
  let last = 0,
    m;
  while ((m = re.exec(s))) {
    out.push({ text: s.slice(last, m.index) });
    const at =
      m[3] != null
        ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
        : Number(m[1]) * 60 + Number(m[2]);
    out.push({ time: m[0].slice(1, -1), at });
    last = re.lastIndex;
  }
  out.push({ text: s.slice(last) });
  return out.filter((x) => x.time != null || x.text);
}
/** An .srt's text as WebVTT, so a browser's <track> shows it: the header, and commas in the cue times as dots. */
export const vttOf = (srt) =>
  `WEBVTT\n\n${String(srt ?? "")
    .replace(/\r/g, "")
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2")
    .trim()}\n`;
