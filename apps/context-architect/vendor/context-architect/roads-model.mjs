// @ts-check
// Context Architect's page, the part with no DOM: the words it says about a road, where a road that doesn't arrive stops, and the
// layouts of the two pictures (the whole map pulled back, and one road stop by stop). Pure, so a test runs it.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.

/** A label as a person reads it: a library entry by its `rig context get` name, a file by its last folder and name. @param {string} l */
export const shortLabel = (l) => {
  const s = String(l ?? "");
  if (s.startsWith("rig context get ")) return s.slice("rig context get ".length);
  return s.split("/").filter(Boolean).slice(-2).join("/");
};

/** The page's words. */
export const ROAD_WORDS = Object.freeze({
  title: "Context Architect",
  ask: "How would it find out",
  askHint: "a piece of knowledge, in a few words",
  ride: "Ride the road",
  tryOne: "Try one:",
  // The verdict, big; then one smaller line.
  knows: "It already knows.",
  reached: (n) => (n === 1 ? "It gets there in one step." : `It gets there in ${n} steps.`),
  longWay: "The sign is broken. The long way works.",
  signBroken: "The sign is broken.",
  none: "I couldn't find a road.",
  shortRoad: "The short road: the sign gives no way in",
  longRoad: "The long way, which works",
  fixShorter: (line) => `With it, the sign at line ${line} leads straight there.`,
  fixElsewhere: (file, line) =>
    `${file}, line ${line}, comes with OpenRig or a skill, not this project, so it's fixed where it comes from.`,
  tryOther: "Try other words, or ask the agent beside this page.",
  fixManaged: (block) =>
    `This line comes from what OpenRig writes into each agent's startup file (${block}), so it has to be fixed there. Every agent given it has the same line.`,
  maybeOneWhy: (where, line) => `${where}, line ${line}, mentions it, but may not be about it.`,
  edit: "Edit",
  maybe: "This may be it.",
  maybeWhy: (where, line) =>
    `${where}, line ${line}, has those words, but not close together. Check whether the line below answers it.`,
  knowsWhy: "The answer is in what this agent reads when it starts, so there's no road to follow.",
  reachedWhy: (where) => `The answer is in ${where}.`,
  longWayWhy: (sign, line, n) =>
    `${sign}, line ${line}, names it but gives no way in. Another road gets there in ${n} steps.`,
  movedWhy: (sign, line, to) => `${sign}, line ${line}, points to a file that moved to ${to}.`,
  signWhy: (sign, line) => `${sign}, line ${line}, names it but gives no way in.`,
  unreachedWhy: (what) => `${what} is written down, but nothing this agent reads leads there.`,
  noneWhy: "Nothing this agent can reach answers that, and no file is about it.",
  from: (where, line) => (line ? `From ${where}, line ${line}` : `From ${where}`),
  start: "where it starts",
  // Where a road stops, beside its big ringed x, and a moved file's old name under its new one.
  stop: "The road stops here",
  itWas: (old) => `it was ${old}`,
  // The map and its lists.
  reach: "Everything this agent can reach",
  reachLine: (c, shown) =>
    `${c.reached.toLocaleString("en")} of ${c.files.toLocaleString("en")} files. ${shown === 1 ? "The main place is shown." : `${shown < 9 ? ["", "", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight"][shown] : shown} of the main places are shown.`}`,
  more: (n) => (n === 1 ? "Show 1 smaller place" : `Show the ${n} smaller places`),
  dark: (n) => `Places no road reaches (${n.toLocaleString("en")})`,
  broken: (n) => `Signs that point nowhere (${n.toLocaleString("en")})`,
  unclear: (n) => `Names it couldn't follow (${n.toLocaleString("en")})`,
  ofReached: (a) => `${a.reached} of ${a.reached + a.dark} reached`,
  why: {
    missing: "names a file that isn't there",
    "not-available": "names a skill this agent can't open",
    "unknown-context": "names a library entry that doesn't exist",
  },
  movedTo: (to) => `moved to ${to}`,
  stopLine: (line) => `line ${line}`,
  // Building a road, and fixing a sign.
  build: "Build this road",
  buildWhere: (file, line) =>
    line ? `A line in ${file}, after line ${line}:` : `A line at the end of ${file}:`,
  buildCheck: "Check it",
  buildGain: (n) =>
    n === 1
      ? "It brings 1 more file onto this agent's map."
      : `It brings ${n} more files onto this agent's map.`,
  buildAdd: "Add this road",
  buildNot: "Not now",
  built: (file, line) => `Added to ${file}, line ${line}.`,
  fix: "Fix this line",
  fixWhere: (file, line) => `${file}, line ${line}, becomes:`,
  fixAdd: "Fix it",
  fixed: (file, line) => `Fixed ${file}, line ${line}.`,
  undo: "Undo",
  undone: "Taken out again.",
  // "Build me the roads": the missing roads, in one list the person reviews and accepts once.
  many: "Build me the roads",
  manyLooking: "Looking for the roads this agent is missing…",
  manyChecking: (n) => (n === 1 ? "Checking 1 road…" : `Checking ${n} roads…`),
  manyTitle: "Proposed roads",
  manyNone: "No missing road worth building: every place worth reaching already has one.",
  // How many roads, with no claim about what they bring: while that's being weighed for the ticked ones, or if it couldn't be.
  manyLineCount: (n) => `${n === 1 ? "1 road" : `${n} roads`}.`,
  manyLine: (n, gained) =>
    `${n === 1 ? "1 road" : `${n} roads`}. Together they bring ${gained === 1 ? "1 more file" : `${gained} more files`} onto this agent's map.`,
  manyBy: {
    app: "Found by Context Architect. Untick any you don't want.",
    agent: "Proposed by the agent beside this app. Untick any you don't want.",
    architect: "Proposed by the architect. Untick any you don't want.",
  },
  manyAt: (file, line) => `${file}, line ${line}`,
  // null is the end; 0 is before the first line (the provider takes both).
  manyEnd: (file, line) =>
    line == null
      ? `${file}, at the end`
      : line === 0
        ? `${file}, at the top`
        : `${file}, after line ${line}`,
  manyBrings: (n) => (n === 1 ? "brings 1 file" : `brings ${n} files`),
  manyFixes: "fixes a sign that points nowhere",
  manyAsk: "tells this agent how to reach the architect",
  manyAdd: (n) => (n === 1 ? "Add 1 road" : `Add ${n} roads`),
  manyAdded: (n, gained) =>
    `Added ${n === 1 ? "1 road" : `${n} roads`}. ${gained === 1 ? "1 more file is" : `${gained} more files are`} on this agent's map.`,
  manyRefused: (file, why) => `${file}: ${why}`,
  // The architect: the app's own agent, which any agent asks where something is, or tells a road looks broken.
  archAbsent:
    "The architect keeps this team's map right. Any agent can ask it where something is, or tell it a road looks broken.",
  archStopped: "The architect is stopped.",
  archStart: "Start the architect",
  archStarting: "The architect is starting…",
  archFailed: (why) => `The architect didn't start: ${why}`,
  archRunning: "The architect is running.",
  archAsk: (seat) => `Any agent can ask it: rig send ${seat} "<your question>".`,
  archNeeds: {
    "sign-in": "It's waiting for a sign-in in its conversation.",
    prompt: "It's waiting at a prompt in its conversation.",
  },
  archLast: (line) => `Last walk: ${line}`,
  archLook: "Look now",
  archAsked: "Asked. Its report shows here when it's done.",
  archAlready: "It's already looking.",
  archList: (n) =>
    n === 1
      ? "The architect proposes 1 road for this agent."
      : `The architect proposes ${n} roads for this agent.`,
  archListFor: (n, who) =>
    `The architect proposes ${n === 1 ? "1 road" : `${n} roads`} for ${who}.`,
  archReview: "Review them",
  archOpen: "Open it",
  archListGone: "That list is done already. The card shows what's left.",
  manyNoneWritten:
    "Nothing was written. Check the roads again to propose them against the files as they are now.",
  archListsUnread: "The architect's lists couldn't be read just now. They're kept as they are.",
  // The agent sent a list while the person reviews one: kept until they close this one.
  manyHeld:
    "The agent beside this app sent another list. It shows here once you add these roads or choose Not now.",
  manyHeldShow: "Show the agent's list",
  manyHeldAgent:
    "The person is reviewing another list of roads. Yours is kept and shows once they add theirs or close it, so there's no need to send it again.",
  manyUndone: "The roads are taken out again.",
  // Some files changed after the roads went in: those roads stay, and the person knows which.
  // Some files couldn't be put back for another reason (one that can't be written): the reasons are listed below it.
  manyUndoneNot: (out, kept) =>
    `${out === 1 ? "1 file is back as it was" : `${out} files are back as they were`}. ${kept === 1 ? "1 file" : `${kept} files`} couldn't be put back, so the roads in ${kept === 1 ? "it" : "them"} stay. Why is below.`,
  manyUndonePart: (out, kept, roads = kept) =>
    `${out === 1 ? "1 file is back as it was" : `${out} files are back as they were`}. ${kept === 1 ? "1 file" : `${kept} files`} changed since, so ${roads === 1 ? "its road stays: take it" : `the roads in ${kept === 1 ? "it" : "them"} stay: take them`} out there by hand.`,
  // Each box's name: where it goes and the line itself, so two roads into one file don't sound alike.
  manyBox: (where, text) => `${where}: ${text}`,
  older:
    "This OpenRig is older than the one Context Architect needs. Update it to 0.8.5 or later to see an agent's roads.",
});

/** A file's place in its folder tree, for comparing two files. @param {string} f */
const parts = (f) => f.split("/").filter(Boolean);

/**
 * Where a road toward a file that no road reaches gets to: the reached file nearest to it in the folder tree (the most folders in
 * common, then the fewest steps). That's the edge of the agent's map, nearest the answer.
 * @param {{file:string, step:number|null}[]} dots @param {string} target
 */
export function nearestReached(dots, target) {
  const t = parts(target);
  let best = null,
    bestShared = -1;
  for (const d of dots) {
    if (d.step === null || d.file === target) continue;
    const p = parts(d.file);
    let shared = 0;
    while (shared < Math.min(p.length, t.length) - 1 && p[shared] === t[shared]) shared++;
    if (shared > bestShared || (shared === bestShared && best && d.step < best.step)) {
      best = d;
      bestShared = shared;
    }
  }
  return best;
}

/** A file's short name: its last folder and name, the way a person scans a list. @param {string} f */
export const shortName = (f) => parts(f).slice(-2).join("/");

/**
 * A moved file's old name, as its sign still writes it: the name alone, or with its folder when only the folder changed (the name alone
 * wouldn't say what moved). "" when the sign wrote nothing. @param {string} written @param {string} now the file as it is now
 */
export const oldName = (written, now) => {
  // The file, not a part of it: "old/checklist.md#steps" was old/checklist.md.
  const w = parts(String(written ?? "").replace(/[#?].*$/, ""));
  const name = w.pop() ?? "";
  return name && name === parts(now).pop() && w.length ? `${w.pop()}/${name}` : name;
};

/** About how wide a label is at the drawing's sizes (route-svg's R: 18 px mono). @param {string} s */
export const labelWidth = (s) => Math.round(String(s).length * 18 * 0.6);

/** Cut a label to so many characters. @param {string} s @param {number} n */
const cut = (s, n) => (s.length > n ? s.slice(0, Math.max(1, n - 1)) + "…" : s);

/**
 * One road as a picture, close up: the stops in a row (alternating a little up and down so neighbours' labels clear), the working part
 * lit, each stop's name under it and its path behind it (a tooltip); when the road doesn't arrive, faint red dots run on to the answer
 * with a red x where it stops. Under 640 px wide (a phone) it runs top to bottom with its labels to the right.
 * @param {{ stops: {file:string, label?:string, title:string|null, via: {line:number, when:string}|null}[], target?: {file:string, label?:string, title:string|null, was?: string} | null }} road
 *   target.was: a moved file's old name, which its sign still writes ("it was messaging.md" under it).
 * @param {{ w?: number, plain?: boolean, walk?: "go" | "still" | null, walkFrom?: string | { file: string, x?: number, y?: number } | null }} [size] plain: the road in ink, not the accent (beside a broken one,
 *   so only the answer is lit); walk: the agent walks the road once (to where it stops, or to the answer), or stands at its end ("still",
 *   for a person who asked for less motion); null: no agent drawn.
 */
export function roadLayout(road, { w = 1280, plain = false, walk = null, walkFrom = null } = {}) {
  const stops = road.stops;
  const n = stops.length + (road.target ? 1 : 0);
  // One stop (it already knows): the dot with its name beside it, nothing to space out.
  const one = n === 1;
  const tall = w < 640 || one;
  const nameOf = (s, i) => (i === 0 ? shortName(s.file) : (s.title ?? shortName(s.file)));
  // Labels sit centred under their dots, so the first and last dots stand in far enough for their labels to fit.
  const roomFor = (g) => Math.max(12, Math.floor((g * 1.6) / (18 * 0.6)));
  const half = (t) =>
    Math.round(Math.min(String(t).length, roomFor((w - 160) / Math.max(1, n - 1))) * 18 * 0.3) + 8;
  const firstName = stops[0] ? nameOf(stops[0], 0) : "";
  const lastName = road.target
    ? (road.target.title ?? shortName(road.target.file))
    : stops.length
      ? nameOf(stops[stops.length - 1], stops.length - 1)
      : "";
  // The name or the line under it, whichever is longer.
  const lastEnd = road.target ?? stops[stops.length - 1];
  // A moved file's line under it is its old name ("it was old/handoff-checklist.md"), so that's the line it needs room for.
  const targetSub = road.target
    ? road.target.was
      ? ROAD_WORDS.itWas(road.target.was)
      : shortLabel(road.target.label ?? road.target.file)
    : "";
  const lastSub = road.target
    ? targetSub
    : lastEnd
      ? shortLabel(lastEnd.label ?? lastEnd.file)
      : "";
  const left = Math.max(40, half(firstName)),
    right = Math.max(40, half(lastName.length >= lastSub.length ? lastName : lastSub));
  const gap = n > 1 ? (w - left - right) / (n - 1) : 0;
  const room = tall ? Math.floor((w - 80) / (18 * 0.6)) : roomFor(gap);
  // Room above the top row for the walking agent (it stands 45 px above its dot), and on a phone a longer last leg to an unreached file,
  // so the ringed stop sits clear of both dots with red dots after it.
  const top = walk && !one ? 8 : 0;
  const stretch = tall && !one && road.target && stops.length ? 48 : 0;
  const at = (i) =>
    tall
      ? { x: 30, y: top + 40 + i * 96 + (i === stops.length ? stretch : 0) }
      : { x: Math.round(left + gap * i), y: top + (n > 2 && i % 2 ? 96 : 44) };
  const side = tall ? /** @type {"right"} */ ("right") : /** @type {"below"} */ ("below");
  const nodes = stops.map((s, i) => ({
    id: `s${i}`,
    kind: /** @type {"piece"} */ ("piece"),
    label: cut(nameOf(s, i), room),
    sub: cut(i === 0 ? ROAD_WORDS.start : shortLabel(s.label ?? s.file), room),
    ...at(i),
    on: i === stops.length - 1 && !road.target,
    labelSide: side,
    why: `${s.label ?? s.file}${s.via ? `\nline ${s.via.line}: ${s.via.when}` : ""}`,
  }));
  const edges = stops.slice(1).map((s, i) => ({
    from: `s${i}`,
    to: `s${i + 1}`,
    state: /** @type {"lit"|"plain"} */ (plain ? "plain" : "lit"),
    why: s.via?.when,
    vertical: tall,
  }));
  if (road.target) {
    const t = at(stops.length);
    const last = nodes[nodes.length - 1];
    nodes.push({
      id: "target",
      kind: "piece",
      label: cut(road.target.title ?? shortName(road.target.file), room),
      sub: cut(targetSub, room),
      ...t,
      on: false,
      labelSide: side,
      why: `${road.target.label ?? road.target.file}\nno road reaches it`,
      bad: true,
    });
    edges.push({
      from: last ? last.id : "target",
      to: "target",
      state: "broken",
      why: "no way in",
      vertical: tall,
      // The road up to the stop is drawn as the road before it is (lit, or ink beside the long way); red dots only after the stop.
      lead: /** @type {"lit"|"plain"} */ (plain ? "plain" : "lit"),
      stopAt: last
        ? {
            x: Math.round((last.x + t.x) / 2),
            y: Math.round((last.y + t.y) / 2),
            label: ROAD_WORDS.stop,
          }
        : undefined,
    });
  }
  const h = top + stretch + (one ? 80 : tall ? 40 + n * 96 : n > 2 ? 170 : 120);
  // Just after a fix the agent waits where the road stopped (half way along the leg from the sign's file) and walks on from there.
  // Where it stopped, when the broken picture said (its x, so it starts exactly there in this picture of the same width).
  const wf = typeof walkFrom === "string" ? { file: walkFrom } : walkFrom;
  const from = wf ? stops.findIndex((s, i) => s.file === wf.file && i < stops.length - 1) : -1;
  const stoodAt =
    wf && Number.isFinite(wf.x) && Number.isFinite(wf.y) ? { walkAt: { x: wf.x, y: wf.y } } : {};
  return {
    w,
    h,
    nodes,
    edges,
    ...(walk && !one ? { walk, ...(from >= 0 ? { walkFrom: `s${from}`, ...stoodAt } : {}) } : {}),
  };
}

/**
 * The whole map pulled back: each area a soft circle sized by how many files it holds, laid out in rows, biggest first; the
 * trailhead's area first. Inside each, its files as dots, reached ones bright.
 * @param {{area:string, reached:number, dark:number}[]} areas @param {{ w?: number, max?: number }} [o]
 */
export function mapLayout(areas, { w = 1280, max = 24 } = {}) {
  const shown = [...areas]
    .sort((a, b) => b.reached - a.reached || b.reached + b.dark - (a.reached + a.dark))
    .slice(0, max);
  const short = (a) => a.area.split("/").slice(-2).join("/");
  const r = (a) => Math.max(30, Math.min(w < 640 ? 90 : 140, Math.sqrt(a.reached + a.dark) * 8));
  const out = [];
  let x = 20,
    y = 20,
    rowH = 0;
  for (const a of shown) {
    const rad = r(a);
    // Each circle's slot is as wide as its title, so neighbours' titles never run into each other.
    const slot = Math.max(rad * 2, labelWidth(short(a)) + 8);
    if (x + slot > w - 20 && x > 20) {
      x = 20;
      y += rowH + 70;
      rowH = 0;
    }
    out.push({ ...a, cx: Math.round(x + slot / 2), cy: Math.round(y + rad), r: Math.round(rad) });
    x += slot + 28;
    rowH = Math.max(rowH, rad * 2);
  }
  return {
    w,
    h: Math.round(y + rowH + 70),
    circles: out,
    more: Math.max(0, areas.length - shown.length),
  };
}

/** What a stop's line says, cut for a label. @param {string} when */
export const lineOf = (when) => (when.length > 140 ? when.slice(0, 139) + "…" : when);

/**
 * The map's main places: the ones its roads reach most first (lead with what it can reach), about eight, the rest folded.
 * @param {{area:string, reached:number, dark:number}[]} areas @param {number} [max] @param {string[] | null} [order]
 */
export function mainPlaces(areas, max = 8, order = null) {
  // A known order (the first read's) keeps every circle where it was, so after a fix the one that lights up is the one noticed.
  const at = (a) => (order ? order.indexOf(a.area) + 1 || order.length + 1 : 0);
  const all = [...areas].sort(
    (a, b) => at(a) - at(b) || b.reached - a.reached || b.reached + b.dark - (a.reached + a.dark),
  );
  return { shown: all.slice(0, max), rest: all.slice(max) };
}

/**
 * A line in pieces, the words that matter marked: [start, end) ranges from the provider.
 * @param {string} text @param {[number, number][]} [marks] @returns {{ text: string, on: boolean }[]}
 */
export function marked(text, marks = []) {
  const out = [];
  let at = 0;
  for (const [a, b] of [...marks].sort((x, y) => x[0] - y[0])) {
    if (a < at || b > text.length || a >= b) continue;
    if (a > at) out.push({ text: text.slice(at, a), on: false });
    out.push({ text: text.slice(a, b), on: true });
    at = b;
  }
  if (at < text.length) out.push({ text: text.slice(at), on: false });
  return out;
}

/**
 * Each place's short name: its last folder and the one above; when two places share that, a folder more, until they differ.
 * @param {string[]} areas @returns {Map<string, string>}
 */
export function placeNames(areas) {
  const out = new Map();
  for (let n = 2; n <= 5; n++) {
    const pending = areas.filter((a) => !out.has(a));
    if (!pending.length) break;
    const name = (a) => parts(a).slice(-n).join("/");
    const count = new Map();
    for (const a of pending) count.set(name(a), (count.get(name(a)) ?? 0) + 1);
    for (const a of pending) if (count.get(name(a)) === 1 || n === 5) out.set(a, name(a));
  }
  return out;
}
