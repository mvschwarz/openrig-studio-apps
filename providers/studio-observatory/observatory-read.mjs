// What Observatory shows, read from this machine's OpenRig through its own `rig` command: which teams run here, each seat's
// state now, the team's coordination overhead, and what the team finished. Pure shaping lives here so tests can drive it
// with recorded answers; observatory-server.mjs only routes requests to it.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// Every answer says where it came from and when it was read, and anything that couldn't be read comes back as a reason,
// never as an empty list or a zero that looks like an answer.
import { rigJson } from "../lib/local-daemon.mjs";

/** `rig ps --nodes --full` slows to 5 s while a team starts (measured 12-24); the page keeps its last answer meanwhile. */
const SLOW_READ_MS = 15_000;
const OVERHEAD_READ_MS = 35_000;

/** A rig name as OpenRig accepts it, so a request can never put anything else on the `rig` command line. */
export const RIG_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;
export const validIso = (v) =>
  typeof v === "string" && ISO.test(v) && Number.isFinite(Date.parse(v));

const failed = (r) => ({ ok: false, reason: r.reason, detail: r.detail });

/** The teams on this machine, the one Observatory opens first leading: running teams before stopped ones, the most recently
 *  started first, so a team someone just started is the one they see. Core's own kernel team comes after the person's own. */
export async function teams({ run = rigJson } = {}) {
  // Both at once: the full node read (used only for when each team started) takes 2-5 s while a team is starting.
  const [r, nodes] = await Promise.all([
    run(["ps", "--json"], { timeout: SLOW_READ_MS }),
    run(["ps", "--nodes", "-A", "--json", "--full"], { timeout: SLOW_READ_MS }),
  ]);
  if (!r.ok) return failed(r);
  // The start times order the teams and pick the one the page follows: without them the order would be wrong, and the page would
  // jump to another team. A failed node read is a failed read (the page keeps its last good list).
  if (!nodes.ok) return failed(nodes);
  const list = (Array.isArray(r.value) ? r.value : []).filter(
    (x) => x && typeof x === "object" && !x.isArchived && RIG_NAME.test(String(x.name ?? "")),
  );
  const started = new Map();
  if (nodes.ok && Array.isArray(nodes.value))
    for (const n of nodes.value) {
      const at = typeof n?.startupCompletedAt === "string" ? n.startupCompletedAt : null;
      if (at && n.rigName && (!started.has(n.rigName) || at < started.get(n.rigName)))
        started.set(n.rigName, at);
    }
  const out = list.map((x) => ({
    name: String(x.name),
    running: x.status === "running",
    seats: Number(x.nodeCount) || 0,
    startedAt: started.get(String(x.name)) ?? null,
    kernel: x.name === "kernel",
    // The team's own display name: its spec's label, as `rig ps --json` gives it ("Build and check").
    displayName: typeof x.label === "string" && x.label.trim() ? x.label.trim().slice(0, 80) : null,
  }));
  out.sort(
    (a, b) =>
      Number(b.running) - Number(a.running) ||
      Number(a.kernel) - Number(b.kernel) ||
      String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? "")),
  );
  return { ok: true, teams: out, observedAt: new Date().toISOString() };
}

/**
 * A seat's state in the words Studio's Agents pages use, from Core's own arbitrated activity (activityState.display):
 * kind working | prompt | asked | idle | offline | unknown, its dot class, and the time the words are about.
 */
export function seatState(n) {
  const life = n?.lifecycleState;
  if (n?.intentionallyStopped || life === "stopped" || n?.sessionStatus === "exited")
    return { kind: "offline", cls: "offline", at: null };
  // A plain terminal isn't an agent: its activity is a guess from its screen, so an open one reads "Running" (Agents' word for on).
  if (n?.runtime === "terminal") return { kind: "unknown", cls: "unknown", at: null };
  const d = n?.activityState?.display;
  // Core's node read names it lastActivityAt (rig ps --nodes --json --full); lastActivity is kept for an older answer.
  const lastRaw = n?.lastActivityAt ?? n?.lastActivity;
  const last = typeof lastRaw === "string" ? lastRaw : null;
  // Agents (everything.mjs rowOf) words every needs-input seat "Waiting at a prompt", whatever the prompt is (a permission, a
  // model switch, a selection); "Needs you" there means an open question to the person, which this read doesn't see.
  if (d === "needs-input") return { kind: "prompt", cls: "waiting", at: last };
  if (d === "working") return { kind: "working", cls: "working", at: last };
  if (d === "idle") return { kind: "idle", cls: "idle", at: last };
  return { kind: "unknown", cls: "unknown", at: null };
}

/** One team's seats now: who's working, from the same node read Studio's Agents use. */
export async function team(rig, { run = rigJson } = {}) {
  if (!RIG_NAME.test(String(rig ?? "")))
    return { ok: false, reason: "bad-request", detail: "name a team" };
  const r = await run(["ps", "--nodes", "--rig", rig, "--json", "--full"], {
    timeout: SLOW_READ_MS,
  });
  if (!r.ok) return failed(r);
  const nodes = (Array.isArray(r.value) ? r.value : []).filter((n) => n && typeof n === "object");
  const seats = nodes
    .map((n) => {
      const logicalId = String(n.logicalId ?? "");
      return {
        logicalId,
        pod: logicalId.includes(".") ? logicalId.split(".")[0] : null,
        session: typeof n.canonicalSessionName === "string" ? n.canonicalSessionName : null,
        runtime: typeof n.runtime === "string" ? n.runtime : null,
        // The seat's own display name: its spec member's label, as `rig ps --nodes --json --full` gives it ("Builder", "Checker").
        displayName:
          typeof n.label === "string" && n.label.trim() ? n.label.trim().slice(0, 80) : null,
        model: typeof n.modelObservation?.model === "string" ? n.modelObservation.model : null,
        state: seatState(n),
        work: {
          assigned: Number(n.assignedWorkCount) || 0,
          pending: Number(n.pendingWorkCount) || 0,
        },
        startedAt: typeof n.startupCompletedAt === "string" ? n.startupCompletedAt : null,
      };
    })
    .sort((a, b) => a.logicalId.localeCompare(b.logicalId));
  return { ok: true, rig, seats, observedAt: new Date().toISOString() };
}

/** What each seat has in hand now: the newest queue row it has taken and not closed, by its title. */
export async function work(rig, { run = rigJson } = {}) {
  if (!RIG_NAME.test(String(rig ?? "")))
    return { ok: false, reason: "bad-request", detail: "name a team" };
  const LIMIT = 500;
  const r = await run(
    ["queue", "list", "--all-rigs", "--state", "in-progress", "--limit", String(LIMIT), "--json"],
    { timeout: SLOW_READ_MS },
  );
  if (!r.ok) return failed(r);
  const rows = Array.isArray(r.value)
    ? r.value
    : Array.isArray(r.value?.items)
      ? r.value.items
      : [];
  const items = new Map();
  for (const x of [...rows].sort((a, b) =>
    String(b?.tsUpdated ?? "").localeCompare(String(a?.tsUpdated ?? "")),
  )) {
    const seat = String(x?.destinationSession ?? "");
    if (!seat.endsWith(`@${rig}`) || items.has(seat) || typeof x.summary !== "string") continue;
    items.set(seat, { seat, summary: x.summary.slice(0, 200), at: x.claimedAt ?? null });
  }
  // The cap is across every team on this machine, so a busy machine reaches it: a capped read may miss this team's rows.
  return {
    ok: true,
    rig,
    items: [...items.values()],
    capped: rows.length >= LIMIT,
    observedAt: new Date().toISOString(),
  };
}

/** The team's coordination overhead, as Core reads it from its seats' transcripts (counts only). */
export async function overhead(rig, { since, until, buckets } = {}, { run = rigJson } = {}) {
  if (!RIG_NAME.test(String(rig ?? "")))
    return { ok: false, reason: "bad-request", detail: "name a team" };
  const args = ["telemetry", "overhead", "--rig", rig, "--json"];
  if (since !== undefined) {
    if (!validIso(since))
      return { ok: false, reason: "bad-request", detail: "since must be an ISO UTC time" };
    args.push("--since", since);
  }
  if (until !== undefined) {
    if (!validIso(until))
      return { ok: false, reason: "bad-request", detail: "until must be an ISO UTC time" };
    args.push("--until", until);
  }
  if (buckets !== undefined) {
    const b = Number(buckets);
    if (!Number.isInteger(b) || b < 1 || b > 96)
      return { ok: false, reason: "bad-request", detail: "buckets must be 1 to 96" };
    args.push("--buckets", String(b));
  }
  // A first read of a team with long transcripts takes seconds; `rig telemetry overhead` waits up to 30 s for it.
  const r = await run(args, { timeout: OVERHEAD_READ_MS });
  if (!r.ok) {
    // An OpenRig from before this read answers "unknown command": say that plainly rather than as a failure of the team.
    if (r.unknownCommand)
      return {
        ok: false,
        reason: "not-supported",
        detail: "this OpenRig doesn't measure coordination overhead yet; update OpenRig",
      };
    // A first read of a team with a long history outlasts one poll; Core keeps reading, and a later poll answers.
    if (/timed out/.test(r.detail ?? ""))
      return {
        ok: false,
        reason: "reading",
        detail: "Still reading this team's history; the numbers show in a moment",
      };
    // The daemon's own answer (no such team, a bad window, a read it couldn't make) says more than "rig failed".
    if (typeof r.answer?.error === "string")
      return { ok: false, reason: "rig-error", detail: r.answer.error.slice(0, 300) };
    return failed(r);
  }
  if (!r.value || typeof r.value !== "object" || !r.value.team)
    return { ok: false, reason: "rig-error", detail: r.value?.error ?? "no reading" };
  return { ok: true, ...r.value };
}

/** The closes that finish a work item, the same rule as Studio's "Work shipped": a terminal close only. */
export const FINISHED_CLOSES = new Set(["no-follow-on"]);

/**
 * Work handed on (built, then checked, then its findings handed back) finishes on its chain's last row, so it's named by the row
 * it started as: the person's task, not the last step's words. Each row names the one it came from (handedOffFrom), or is the
 * successor its predecessor's handoff names (closureTarget on a handed_off_to close of a done or handed-off row, the same rule the
 * handoff count uses). Followed within the rows given, never past
 * them. Other closes can name a target too (an escalation, a replacement); that row is other work, not this task's next step.
 * Returns origin(row): the row its chain started as (the row itself when it wasn't handed on).
 */
export function originOf(rows) {
  const byId = new Map(rows.filter((x) => x?.qitemId).map((x) => [String(x.qitemId), x]));
  const cameFrom = new Map();
  for (const x of rows)
    if (
      x?.closureReason === "handed_off_to" &&
      (x.state === "done" || x.state === "handed-off") &&
      x.closureTarget &&
      byId.has(String(x.closureTarget))
    )
      cameFrom.set(String(x.closureTarget), x);
  // At most 50 steps back, counted, and never round a loop: odd data (two rows naming each other) ends the walk, never hangs the read.
  return (x) => {
    const seen = new Set([x]);
    let cur = x;
    for (let step = 0; step < 50; step++) {
      const prev = byId.get(String(cur.handedOffFrom ?? "")) ?? cameFrom.get(String(cur.qitemId));
      if (!prev || seen.has(prev)) break;
      seen.add(prev);
      cur = prev;
    }
    return cur;
  };
}

/**
 * What the team finished since it started: queue rows closed done with a terminal close, owned by one of its agent seats, and
 * not raised by OpenRig itself. Handoffs (a close that passes the work on) are steps, counted on their own.
 */
export async function outcomes(rig, { since } = {}, { run = rigJson } = {}) {
  if (!RIG_NAME.test(String(rig ?? "")))
    return { ok: false, reason: "bad-request", detail: "name a team" };
  if (!validIso(since))
    return { ok: false, reason: "bad-request", detail: "since must be an ISO UTC time" };
  const LIMIT = 500;
  // Both at once, with the same room as the other node reads: this node read is the one that timed out while a team started (12-24).
  const [nodes, r] = await Promise.all([
    run(["ps", "--nodes", "--rig", rig, "--json"], { timeout: SLOW_READ_MS }),
    run(
      [
        "queue",
        "list",
        // Without it, a Studio started from an agent's terminal reads only that agent's own rig, and a busy team looks like it finished nothing.
        "--all-rigs",
        "--state",
        // A handoff closes its row in its own state (Core: handed-off, closure handed_off_to), never done: read both.
        "done,handed-off",
        "--updated-since",
        since,
        "--limit",
        String(LIMIT),
        "--json",
      ],
      { timeout: SLOW_READ_MS },
    ),
  ]);
  if (!nodes.ok) return failed(nodes);
  const agents = new Set(
    (Array.isArray(nodes.value) ? nodes.value : [])
      .filter((n) => n && n.runtime !== "terminal" && typeof n.canonicalSessionName === "string")
      .map((n) => n.canonicalSessionName),
  );
  if (!r.ok) return failed(r);
  const rows = Array.isArray(r.value)
    ? r.value
    : Array.isArray(r.value?.items)
      ? r.value.items
      : [];
  const mine = rows.filter(
    (x) => x && agents.has(x.destinationSession) && !/^daemon@/.test(String(x.sourceSession ?? "")),
  );
  const origin = originOf(rows);
  const text = (v) => (typeof v === "string" ? v.slice(0, 200) : "");
  const named = new Set();
  const finished = mine
    .filter((x) => x.state === "done" && FINISHED_CLOSES.has(String(x.closureReason ?? "")))
    .sort((a, b) => String(b.tsUpdated ?? "").localeCompare(String(a.tsUpdated ?? "")))
    .map((x) => ({ x, from: origin(x) }))
    // One line per task: a chain that closed twice is still one piece of work, named at its latest close.
    .filter(({ from }) => !named.has(from) && named.add(from))
    .map(({ x, from }) => ({
      id: String(x.qitemId ?? ""),
      summary: text(x.summary),
      ...(from !== x && text(from.summary) ? { task: text(from.summary) } : {}),
      by: x.destinationSession,
      at: x.tsUpdated ?? null,
    }));
  const handoffs = mine.filter(
    (x) => x.state === "handed-off" || x.closureReason === "handed_off_to",
  ).length;
  return {
    ok: true,
    rig,
    since,
    finished,
    handoffs,
    complete: rows.length < LIMIT,
    observedAt: new Date().toISOString(),
  };
}

/** A row that passes its work on: Core closes a handoff in its own state (handed-off), or names it in the closure. */
const isHandoff = (x) => x.state === "handed-off" || x.closureReason === "handed_off_to";
const isFinished = (x) => x.state === "done" && FINISHED_CLOSES.has(String(x.closureReason ?? ""));
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b),
    m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * The team's work over time, in equal buckets from `since` to `until` (default now): in each, the pieces of work it finished
 * (one per task, as Finished counts them), the handoffs, the median hours from a task's first row to its finish, and how much
 * work was open at the bucket's end. Read from Core's queue rows: their created and updated times and closes. A bucket still
 * filling (it ends after now) says partial, so a chart never draws it as a drop.
 */
export async function history(
  rig,
  { since, until, buckets } = {},
  { run = rigJson, now = Date.now() } = {},
) {
  if (!RIG_NAME.test(String(rig ?? "")))
    return { ok: false, reason: "bad-request", detail: "name a team" };
  if (!validIso(since))
    return { ok: false, reason: "bad-request", detail: "since must be an ISO UTC time" };
  if (until !== undefined && until !== null && !validIso(until))
    return { ok: false, reason: "bad-request", detail: "until must be an ISO UTC time" };
  const n = buckets === undefined || buckets === null ? 24 : Number(buckets);
  if (!Number.isInteger(n) || n < 2 || n > 96)
    return { ok: false, reason: "bad-request", detail: "buckets is a whole number from 2 to 96" };
  const from = Date.parse(since),
    to = until ? Date.parse(until) : now;
  if (!(to > from))
    return { ok: false, reason: "bad-request", detail: "until must be after since" };
  const CLOSED_LIMIT = 1000,
    OPEN_LIMIT = 500;
  const [nodes, closed, open] = await Promise.all([
    run(["ps", "--nodes", "--rig", rig, "--json"], { timeout: SLOW_READ_MS }),
    run(
      [
        "queue",
        "list",
        "--all-rigs",
        "--state",
        // Every closed state, so a canceled or denied row still counts as open until it closed; only done and handed-off
        // rows count as finished or handoffs.
        "done,handed-off,canceled,denied",
        "--updated-since",
        since,
        "--limit",
        String(CLOSED_LIMIT),
        "--json",
      ],
      { timeout: SLOW_READ_MS },
    ),
    run(
      [
        "queue",
        "list",
        "--all-rigs",
        "--state",
        "pending,in-progress,blocked",
        "--limit",
        String(OPEN_LIMIT),
        "--json",
      ],
      { timeout: SLOW_READ_MS },
    ),
  ]);
  if (!nodes.ok) return failed(nodes);
  if (!closed.ok) return failed(closed);
  if (!open.ok) return failed(open);
  const agents = new Set(
    (Array.isArray(nodes.value) ? nodes.value : [])
      .filter((x) => x && x.runtime !== "terminal" && typeof x.canonicalSessionName === "string")
      .map((x) => x.canonicalSessionName),
  );
  const list = (r) =>
    Array.isArray(r.value) ? r.value : Array.isArray(r.value?.items) ? r.value.items : [];
  const closedRows = list(closed),
    openRows = list(open);
  const ours = (x) =>
    x && agents.has(x.destinationSession) && !/^daemon@/.test(String(x.sourceSession ?? ""));
  const at = (v) => Date.parse(v ?? "");
  const origin = originOf([...closedRows, ...openRows]);
  const width = (to - from) / n;
  const out = Array.from({ length: n }, (_, i) => ({
    from: new Date(from + i * width).toISOString(),
    until: new Date(from + (i + 1) * width).toISOString(),
    finished: 0,
    handoffs: 0,
    hours: [],
    open: 0,
    // Still filling: it began before now and ends after it, or it's the last one of a window that runs up to (about) now.
    partial:
      from + i * width < now && (from + (i + 1) * width > now || (i === n - 1 && to >= now - 5 * 60_000)),
    // Not yet: it begins at or after now (a young team's first hour runs ahead of the clock). Nothing is measured there.
    future: from + i * width >= now,
  }));
  const slot = (t) => (t >= from && t < to ? Math.min(n - 1, Math.floor((t - from) / width)) : -1);
  // Finished: one per task, at its latest finish (as the Finished list counts it).
  const seen = new Set();
  const finished = closedRows
    .filter((x) => ours(x) && isFinished(x))
    .sort((a, b) => at(b.tsUpdated) - at(a.tsUpdated));
  for (const x of finished) {
    const first = origin(x);
    if (seen.has(first)) continue;
    seen.add(first);
    const i = slot(at(x.tsUpdated));
    if (i < 0) continue;
    out[i].finished++;
    const took = (at(x.tsUpdated) - at(first.tsCreated)) / 3_600_000;
    if (Number.isFinite(took) && took >= 0) out[i].hours.push(took);
  }
  for (const x of closedRows) {
    if (!ours(x) || !(x.state === "done" || x.state === "handed-off") || !isHandoff(x)) continue;
    const i = slot(at(x.tsUpdated));
    if (i >= 0) out[i].handoffs++;
  }
  // Open at a bucket's end, as each row's creation and its latest close show it: created by then, and not closed by then (a closed
  // row closed after it, or a row still open now). The list holds each row's present state only, so a row that was closed and later
  // reopened reads as open across the time it was closed; the chart says so rather than claiming exact past open work.
  // Each item counts once: one that closed (or reopened) between the two reads can be in both lists, which are read together, so
  // the copy updated last is kept. A row without an id is keyed by when it was made, by whom, for whom and what.
  const keyOf = (x) => (x.qitemId ? `id:${x.qitemId}` : `row:${x.tsCreated}|${x.sourceSession}|${x.destinationSession}|${x.summary ?? ""}`);
  const items = new Map();
  const keep = (x, closed) => {
    const had = items.get(keyOf(x));
    if (!had || at(x.tsUpdated) >= at(had.x.tsUpdated)) items.set(keyOf(x), { x, closed });
  };
  for (const x of openRows.filter(ours)) keep(x, false);
  for (const x of closedRows.filter(ours)) keep(x, true);
  for (const b of out) {
    if (b.future) {
      Object.assign(b, { finished: null, handoffs: null, open: null });
      continue;
    }
    const end = Math.min(Date.parse(b.until), now);
    let open = 0;
    for (const { x, closed } of items.values()) if (at(x.tsCreated) <= end && (!closed || at(x.tsUpdated) > end)) open++;
    b.open = open;
  }
  return {
    ok: true,
    rig,
    since: new Date(from).toISOString(),
    until: new Date(to).toISOString(),
    buckets: out.map(({ hours, ...b }) => ({ ...b, timeToDoneHours: median(hours) })),
    complete: closedRows.length < CLOSED_LIMIT && openRows.length < OPEN_LIMIT,
    observedAt: new Date(now).toISOString(),
  };
}
