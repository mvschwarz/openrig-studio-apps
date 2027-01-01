// A team's run signals, read from this machine's OpenRig through its own `rig` command, shared by the apps that watch or learn from how
// a team runs (Observatory; Rig Architect). Which teams run here or on a registered host, each seat's state now, the team's
// coordination overhead, and what the team finished.
// Pure shaping lives here so tests can drive it with recorded answers; each app's provider only routes requests to it.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// Every answer says where it came from and when it was read, and anything that couldn't be read comes back as a reason,
// never as an empty list or a zero that looks like an answer.
import { rigJson } from "./local-daemon.mjs";

/** `rig ps --nodes --full` slows to 5 s while a team starts (measured 12-24); the page keeps its last answer meanwhile. */
const SLOW_READ_MS = 15_000;
const OVERHEAD_READ_MS = 35_000;

/** A rig name as OpenRig accepts it, so a request can never put anything else on the `rig` command line. */
export const RIG_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;
export const validIso = (v) =>
  typeof v === "string" && ISO.test(v) && Number.isFinite(Date.parse(v));

/** A host id as OpenRig's host registry accepts it, bounded like a rig name, so a request can never put anything else on the
 *  `rig` command line either. `local` is this machine: the registry can't register it, so it stays a safe alias here. */
export const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const LOCAL_HOST = "local";

/** The request's `host` as the scope a read runs in: null is this machine (an absent host and `local` are one read, so their
 *  answers can be shared), a valid id is a registered host. Anything else is refused before the command line. */
function hostScope(host) {
  if (host === undefined || host === null || host === LOCAL_HOST) return { ok: true, host: null };
  if (typeof host !== "string" || !HOST_ID.test(host))
    return { ok: false, reason: "bad-request", detail: "host must be a host id" };
  return { ok: true, host };
}

/** The flag that sends a read to a registered host, on every sub-read of that read: one sub-read without it would mix this
 *  machine's nodes with the host's queue rows. Local reads get no flag, so their command lines stay exactly as they were. */
const withHost = (host, args) => (host ? [...args, "--host", host] : args);

const failed = (r) => ({ ok: false, reason: r.reason, detail: r.detail });

/** An exit-zero run can still answer an error object instead of a list (an unknown `--host` does, for `rig ps` and
 *  `rig queue list` alike): an observatory read says so as a reason, and never reads the error as an empty answer.
 *  `rig ps` answers an array; `rig queue list` answers an array or its `{ items }` shape. */
const answerRows = (r, what, { items = false } = {}) => {
  if (!r.ok) return { ok: false, reason: r.reason, detail: r.detail };
  const v = r.value;
  const rows = Array.isArray(v)
    ? v
    : items && v && typeof v === "object" && Array.isArray(v.items)
      ? v.items
      : null;
  if (rows) return { ok: true, rows };
  const said =
    v && typeof v === "object"
      ? (typeof v.message === "string" && v.message) || (typeof v.error === "string" && v.error)
      : null;
  return {
    ok: false,
    reason: "rig-error",
    detail: String(
      said ?? `rig ${what} answered something other than ${items ? "rows" : "a list"}`,
    ).slice(0, 300),
  };
};
const listAnswer = (r, what) => answerRows(r, what);
const itemsAnswer = (r, what) => answerRows(r, what, { items: true });

/** The teams on a host, the one Observatory opens first leading: running teams before stopped ones, the most recently
 *  started first, so a team someone just started is the one they see. Core's own kernel team comes after the person's own. */
export async function teams({ host, run = rigJson } = {}) {
  const scope = hostScope(host);
  if (!scope.ok) return scope;
  // Both at once: the full node read (used only for when each team started) takes 2-5 s while a team is starting.
  const [r, nodes] = await Promise.all([
    run(withHost(scope.host, ["ps", "--json"]), { timeout: SLOW_READ_MS }),
    // Every team's nodes: on a large machine this read takes tens of seconds, so it gets the long read's time.
    run(withHost(scope.host, ["ps", "--nodes", "-A", "--json", "--full"]), {
      timeout: OVERHEAD_READ_MS,
    }),
  ]);
  if (!r.ok) return failed(r);
  // The start times order the teams and pick the one the page follows: without them the order would be wrong, and the page would
  // jump to another team. A failed node read is a failed read (the page keeps its last good list).
  if (!nodes.ok) return failed(nodes);
  const ps = listAnswer(r, "ps");
  if (!ps.ok) return { ok: false, reason: ps.reason, detail: ps.detail };
  const nodeRows = listAnswer(nodes, "ps --nodes");
  if (!nodeRows.ok) return { ok: false, reason: nodeRows.reason, detail: nodeRows.detail };
  const list = ps.rows.filter(
    (x) => x && typeof x === "object" && !x.isArchived && RIG_NAME.test(String(x.name ?? "")),
  );
  const started = new Map(),
    members = new Map();
  for (const n of nodeRows.rows) {
    if (!n || typeof n !== "object") continue;
    const at = typeof n.startupCompletedAt === "string" ? n.startupCompletedAt : null;
    if (at && n.rigName && (!started.has(n.rigName) || at < started.get(n.rigName)))
      started.set(n.rigName, at);
    // Each team's seats, from the same read: a page that lists the teams can draw each one without reading it again.
    if (typeof n.rigName === "string") {
      if (!members.has(n.rigName)) members.set(n.rigName, []);
      members.get(n.rigName).push(seatOf(n));
    }
  }
  const out = list.map((x) => ({
    name: String(x.name),
    // Some of its seats up ("partial": 28 of 36, say) is a team running too; runningSeats says how many.
    running: x.status === "running" || x.status === "partial",
    runningSeats: Number(x.runningCount) || 0,
    seats: Number(x.nodeCount) || 0,
    startedAt: started.get(String(x.name)) ?? null,
    kernel: x.name === "kernel",
    // The team's own display name: its spec's label, as `rig ps --json` gives it ("Build and check").
    displayName: typeof x.label === "string" && x.label.trim() ? x.label.trim().slice(0, 80) : null,
    members: (members.get(String(x.name)) ?? []).sort((a, b) =>
      a.logicalId.localeCompare(b.logicalId),
    ),
  }));
  out.sort(
    (a, b) =>
      Number(b.running) - Number(a.running) ||
      Number(a.kernel) - Number(b.kernel) ||
      String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? "")),
  );
  return { ok: true, teams: out, observedAt: new Date().toISOString() };
}

/** Core's own words for a sign-in, per runtime (Studio's CORE_SIGNIN in studio/server/places/machines.mjs). A copy, because an app
 *  can't import Studio's server code; the day Core marks a startup sign-in hold with a field of its own, as it already marks a
 *  provider's sign-in error (needsAttention with provider_auth_error), this reads that field instead and the copy goes. */
const CORE_SIGNIN = {
  codex: /Codex needs you to sign in|must sign in again/i,
  "claude-code": /cannot continue until the user logs in/i,
};

/**
 * A seat's state in the words Studio's Agents pages use, from Core's own arbitrated activity (activityState.display):
 * kind working | prompt | asked | idle | offline | unknown, its dot class, and the time the words are about.
 */
export function seatState(n) {
  const life = n?.lifecycleState;
  // Its session gone (exited or failed, or detached: Core no longer finds its terminal) is Offline, as Agents counts it: Studio reads a
  // seat's state as Core's sessionStatus with "failed" folded into "exited" (places/machines.mjs nodeState), and Agents' offline set is
  // exited, stopped and detached.
  if (
    n?.intentionallyStopped ||
    life === "stopped" ||
    ["exited", "failed", "detached"].includes(n?.sessionStatus)
  )
    // Stopped on purpose (the person or OpenRig stopped it) is said apart from a seat that went away (exited, failed, detached):
    // an app may treat a seat someone chose to stop differently.
    return {
      kind: "offline",
      cls: "offline",
      at: null,
      ...(n?.intentionallyStopped || life === "stopped" ? { stopped: true } : {}),
    };
  // A plain terminal isn't an agent: its activity is a guess from its screen, so an open one reads "Running" (Agents' word for on).
  if (n?.runtime === "terminal") return { kind: "unknown", cls: "unknown", at: null };
  const d = n?.activityState?.display;
  // A seat Core's startup says is held and never finished starting (startupStatus attention_required with no startupCompletedAt,
  // Studio's own sign-in rule), or one stopped by its provider's sign-in error, is waiting on a person at its prompt, whatever the
  // screen read says. Core can leave attention_required on a seat that later finished starting: that one reads by its activity.
  const held =
    (n?.startupStatus === "attention_required" && !n?.startupCompletedAt) ||
    (n?.needsAttention === true && n?.agentActivity?.reason === "provider_auth_error");
  // Core's node read names it lastActivityAt (rig ps --nodes --json --full); lastActivity is kept for an older answer.
  const lastRaw = n?.lastActivityAt ?? n?.lastActivity;
  const last = typeof lastRaw === "string" ? lastRaw : null;
  // Agents (everything.mjs rowOf) words every needs-input seat "Waiting at a prompt", whatever the prompt is (a permission, a
  // model switch, a selection); "Needs you" there means an open question to the person, which this read doesn't see.
  // A seat held for a sign-in in Core's own evidence is marked signIn, so an app speaking for one agent says what Agents says ("Needs a
  // sign-in"). Studio's rule (studio/server/places/machines.mjs startupOf): the provider's sign-in error, or a startup hold whose reason
  // is Core's own words for a sign-in. Any other hold (a resumed conversation, a trust prompt) is only "Waiting at a prompt" there.
  const signIn =
    (n?.needsAttention === true && n?.agentActivity?.reason === "provider_auth_error") ||
    (n?.startupStatus === "attention_required" &&
      !!CORE_SIGNIN[n?.runtime]?.test(String(n?.latestError ?? "")));
  if (held && signIn) return { kind: "prompt", cls: "waiting", at: last, signIn: true };
  if (held) return { kind: "prompt", cls: "waiting", at: last };
  if (d === "needs-input") return { kind: "prompt", cls: "waiting", at: last };
  if (d === "working") return { kind: "working", cls: "working", at: last };
  if (d === "idle") return { kind: "idle", cls: "idle", at: last };
  return { kind: "unknown", cls: "unknown", at: null };
}

/** A seat from Core's node read (`rig ps --nodes --json --full`), as team() and teams() both give it. */
export function seatOf(n) {
  const logicalId = String(n?.logicalId ?? "");
  return {
    logicalId,
    pod: logicalId.includes(".") ? logicalId.split(".")[0] : null,
    session: typeof n.canonicalSessionName === "string" ? n.canonicalSessionName : null,
    runtime: typeof n.runtime === "string" ? n.runtime : null,
    // The seat's own display name: its spec member's label, as `rig ps --nodes --json --full` gives it ("Builder", "Checker").
    displayName: typeof n.label === "string" && n.label.trim() ? n.label.trim().slice(0, 80) : null,
    model: typeof n.modelObservation?.model === "string" ? n.modelObservation.model : null,
    // The model its spec pins (Core's configured `model`), not the one last seen: what a copy of the seat must start with.
    modelPin: typeof n.model === "string" && n.model.trim() ? n.model.trim() : null,
    state: seatState(n),
    // Core's own word for its terminal session (running, exited, detached …): whether the seat is up, apart from what it's doing.
    sessionStatus: typeof n.sessionStatus === "string" ? n.sessionStatus : null,
    work: {
      assigned: Number(n.assignedWorkCount) || 0,
      pending: Number(n.pendingWorkCount) || 0,
    },
    startedAt: typeof n.startupCompletedAt === "string" ? n.startupCompletedAt : null,
    // What it takes to start the same seat again (a copy of it, or itself after a removal): its team's id, agent, folder and profile.
    rigId: typeof n.rigId === "string" ? n.rigId : null,
    agentRef: typeof n.agentRef === "string" ? n.agentRef : null,
    specName: typeof n.resolvedSpecName === "string" ? n.resolvedSpecName : null,
    cwd: typeof n.cwd === "string" ? n.cwd : null,
    profile: typeof n.profile === "string" ? n.profile : null,
  };
}

/** One team's seats now, on a host: who's working, from the same node read Studio's Agents use. */
export async function team(rig, { host, run = rigJson } = {}) {
  if (!RIG_NAME.test(String(rig ?? "")))
    return { ok: false, reason: "bad-request", detail: "name a team" };
  const scope = hostScope(host);
  if (!scope.ok) return scope;
  const r = await run(withHost(scope.host, ["ps", "--nodes", "--rig", rig, "--json", "--full"]), {
    timeout: SLOW_READ_MS,
  });
  if (!r.ok) return failed(r);
  const nodes = listAnswer(r, "ps --nodes");
  if (!nodes.ok) return { ok: false, reason: nodes.reason, detail: nodes.detail };
  const seats = nodes.rows
    .filter((n) => n && typeof n === "object")
    .map(seatOf)
    .sort((a, b) => a.logicalId.localeCompare(b.logicalId));
  return { ok: true, rig, seats, observedAt: new Date().toISOString() };
}

/** What each seat has in hand now, on a host: the newest queue row it has taken and not closed, by its title. */
export async function work(rig, { host, run = rigJson } = {}) {
  if (!RIG_NAME.test(String(rig ?? "")))
    return { ok: false, reason: "bad-request", detail: "name a team" };
  const scope = hostScope(host);
  if (!scope.ok) return scope;
  const LIMIT = 500;
  const r = await run(
    withHost(scope.host, [
      "queue",
      "list",
      "--all-rigs",
      "--state",
      "in-progress",
      "--limit",
      String(LIMIT),
      "--json",
    ]),
    { timeout: SLOW_READ_MS },
  );
  if (!r.ok) return failed(r);
  const rows = itemsAnswer(r, "queue list");
  if (!rows.ok) return { ok: false, reason: rows.reason, detail: rows.detail };
  const items = new Map();
  for (const x of [...rows.rows].sort((a, b) =>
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
    capped: rows.rows.length >= LIMIT,
    observedAt: new Date().toISOString(),
  };
}

/** The team's coordination overhead, as Core reads it from its seats' transcripts (counts only). A registered host's overhead
 *  can't be read yet: the CLI measures from the transcripts on this machine and `rig telemetry overhead` has no --host, so the
 *  read says so rather than answering this machine's number for another host's team. */
export async function overhead(rig, { since, until, buckets } = {}, { host, run = rigJson } = {}) {
  if (!RIG_NAME.test(String(rig ?? "")))
    return { ok: false, reason: "bad-request", detail: "name a team" };
  const scope = hostScope(host);
  if (!scope.ok) return scope;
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
  // Refused after the inputs are checked (bad inputs stay bad-request), before the rig call: a remote reading is a capability
  // this OpenRig doesn't have, never a zero and never this machine's number.
  if (scope.host)
    return {
      ok: false,
      reason: "cross-host-unavailable",
      detail:
        "coordination overhead isn't measurable on another host yet: rig telemetry overhead has no --host option",
    };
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
export async function outcomes(rig, { since } = {}, { host, run = rigJson } = {}) {
  if (!RIG_NAME.test(String(rig ?? "")))
    return { ok: false, reason: "bad-request", detail: "name a team" };
  const scope = hostScope(host);
  if (!scope.ok) return scope;
  if (!validIso(since))
    return { ok: false, reason: "bad-request", detail: "since must be an ISO UTC time" };
  const LIMIT = 500;
  // Both at once, with the same room as the other node reads: this node read is the one that timed out while a team started (12-24).
  const [nodes, r] = await Promise.all([
    run(withHost(scope.host, ["ps", "--nodes", "--rig", rig, "--json"]), { timeout: SLOW_READ_MS }),
    run(
      withHost(scope.host, [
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
      ]),
      { timeout: SLOW_READ_MS },
    ),
  ]);
  if (!nodes.ok) return failed(nodes);
  const nodeRows = listAnswer(nodes, "ps --nodes");
  if (!nodeRows.ok) return { ok: false, reason: nodeRows.reason, detail: nodeRows.detail };
  const agents = new Set(
    nodeRows.rows
      .filter((n) => n && n.runtime !== "terminal" && typeof n.canonicalSessionName === "string")
      .map((n) => n.canonicalSessionName),
  );
  if (!r.ok) return failed(r);
  const rows = itemsAnswer(r, "queue list");
  if (!rows.ok) return { ok: false, reason: rows.reason, detail: rows.detail };
  const queueRows = rows.rows;
  const mine = queueRows.filter(
    (x) => x && agents.has(x.destinationSession) && !/^daemon@/.test(String(x.sourceSession ?? "")),
  );
  const origin = originOf(queueRows);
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
    complete: queueRows.length < LIMIT,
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
  { host, run = rigJson, now = Date.now() } = {},
) {
  if (!RIG_NAME.test(String(rig ?? "")))
    return { ok: false, reason: "bad-request", detail: "name a team" };
  const scope = hostScope(host);
  if (!scope.ok) return scope;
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
    run(withHost(scope.host, ["ps", "--nodes", "--rig", rig, "--json"]), { timeout: SLOW_READ_MS }),
    run(
      withHost(scope.host, [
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
      ]),
      { timeout: SLOW_READ_MS },
    ),
    run(
      withHost(scope.host, [
        "queue",
        "list",
        "--all-rigs",
        "--state",
        "pending,in-progress,blocked",
        "--limit",
        String(OPEN_LIMIT),
        "--json",
      ]),
      { timeout: SLOW_READ_MS },
    ),
  ]);
  if (!nodes.ok) return failed(nodes);
  if (!closed.ok) return failed(closed);
  if (!open.ok) return failed(open);
  const nodeRows = listAnswer(nodes, "ps --nodes");
  if (!nodeRows.ok) return { ok: false, reason: nodeRows.reason, detail: nodeRows.detail };
  const agents = new Set(
    nodeRows.rows
      .filter((x) => x && x.runtime !== "terminal" && typeof x.canonicalSessionName === "string")
      .map((x) => x.canonicalSessionName),
  );
  const closedRows = itemsAnswer(closed, "queue list");
  if (!closedRows.ok) return { ok: false, reason: closedRows.reason, detail: closedRows.detail };
  const openRows = itemsAnswer(open, "queue list");
  if (!openRows.ok) return { ok: false, reason: openRows.reason, detail: openRows.detail };
  const closedList = closedRows.rows,
    openList = openRows.rows;
  const ours = (x) =>
    x && agents.has(x.destinationSession) && !/^daemon@/.test(String(x.sourceSession ?? ""));
  const at = (v) => Date.parse(v ?? "");
  const origin = originOf([...closedList, ...openList]);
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
      from + i * width < now &&
      (from + (i + 1) * width > now || (i === n - 1 && to >= now - 5 * 60_000)),
    // Not yet: it begins at or after now (a young team's first hour runs ahead of the clock). Nothing is measured there.
    future: from + i * width >= now,
  }));
  const slot = (t) => (t >= from && t < to ? Math.min(n - 1, Math.floor((t - from) / width)) : -1);
  // Finished: one per task, at its latest finish (as the Finished list counts it).
  const seen = new Set();
  const finished = closedList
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
  for (const x of closedList) {
    if (!ours(x) || !(x.state === "done" || x.state === "handed-off") || !isHandoff(x)) continue;
    const i = slot(at(x.tsUpdated));
    if (i >= 0) out[i].handoffs++;
  }
  // Open at a bucket's end, as each row's creation and its latest close show it: created by then, and not closed by then (a closed
  // row closed after it, or a row still open now). The list holds each row's present state only, so a row that was closed and later
  // reopened reads as open across the time it was closed; the chart says so rather than claiming exact past open work.
  // Each item counts once: one that closed (or reopened) between the two reads can be in both lists, which are read together, so
  // the copy updated last is kept. A row without an id is keyed by when it was made, by whom, for whom and what.
  const keyOf = (x) =>
    x.qitemId
      ? `id:${x.qitemId}`
      : `row:${x.tsCreated}|${x.sourceSession}|${x.destinationSession}|${x.summary ?? ""}`;
  const items = new Map();
  const keep = (x, closed) => {
    const had = items.get(keyOf(x));
    if (!had || at(x.tsUpdated) >= at(had.x.tsUpdated)) items.set(keyOf(x), { x, closed });
  };
  for (const x of openList.filter(ours)) keep(x, false);
  for (const x of closedList.filter(ours)) keep(x, true);
  for (const b of out) {
    if (b.future) {
      Object.assign(b, { finished: null, handoffs: null, open: null });
      continue;
    }
    const end = Math.min(Date.parse(b.until), now);
    let open = 0;
    for (const { x, closed } of items.values())
      if (at(x.tsCreated) <= end && (!closed || at(x.tsUpdated) > end)) open++;
    b.open = open;
  }
  return {
    ok: true,
    rig,
    since: new Date(from).toISOString(),
    until: new Date(to).toISOString(),
    buckets: out.map(({ hours, ...b }) => ({ ...b, timeToDoneHours: median(hours) })),
    complete: closedList.length < CLOSED_LIMIT && openList.length < OPEN_LIMIT,
    observedAt: new Date(now).toISOString(),
  };
}

// ---- the queue's own records, per seat and for the team (Rig Architect's architect reads them to learn how a team really runs) ----
const WINDOW_STATES = "pending,in-progress,blocked,done,handed-off";
const OPEN_STATES = "pending,in-progress,blocked";
const OPEN = new Set(OPEN_STATES.split(","));
/** Rows read per seat (and per person), each read on its own, so the cap scales with the team and never with the machine. A busy
 *  seat can have thousands of rows a week, about 1.3 KB each; 4,000 stays well inside rigJson's 8 MB answer. */
export const SEAT_LIMIT = 4000;
/** Reads at once: a big team's seats are read a few at a time, not all together. */
const READS_AT_ONCE = 4;
const EVIDENCE = 5;
/** The few longest of a measure, as { qitemId, ms }, longest first: what a reason can point at. */
const longest = (xs) =>
  xs
    .filter((x) => x.ms > 0)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, EVIDENCE);
const sum = (xs) => xs.reduce((n, x) => n + x.ms, 0);
const at = (v) => {
  const t = Date.parse(String(v ?? ""));
  return Number.isFinite(t) ? t : null;
};
const measure = (xs) => ({ count: xs.length, totalMs: sum(xs), longest: longest(xs) });
const rowsOf = (v) => (Array.isArray(v) ? v : Array.isArray(v?.items) ? v.items : []);

/**
 * Who asks whom: each directed pair of seats with the rows that went from one to the other (source to destination), from Core's queue
 * rows (pure). A row counts once, at its time (`by`: when it was made, tsCreated, or when it last changed, tsUpdated) inside
 * [since, until) and, with `states`, only in one of them. A seat never pairs with itself, and OpenRig's own roster notice is never a pair.
 * Most rows first. -> [{ from, to, count, rows: [qitemId, … up to 20], at: the latest row's time (ISO) }].
 * The one pair reader for every app: an undirected view is the two directions merged; "who has open work with whom now" is a short
 * window over open states by tsUpdated.
 * @param {any[]} rows @param {{ since?: number, until?: number, states?: string[] | null, by?: "tsCreated" | "tsUpdated" }} [o] times in ms
 */
export function shapePairs(
  rows,
  { since = -Infinity, until = Infinity, states = null, by = "tsCreated" } = {},
) {
  const field = by === "tsUpdated" ? "tsUpdated" : "tsCreated";
  const want = Array.isArray(states) && states.length ? new Set(states) : null;
  const pairs = new Map(),
    seen = new Set();
  for (const r of Array.isArray(rows) ? rows : []) {
    const from = r?.sourceSession,
      to = r?.destinationSession,
      made = at(r?.[field]);
    if (typeof from !== "string" || typeof to !== "string" || !from || !to || from === to) continue;
    if (isOpenRigNotice(r)) continue;
    if (typeof r?.qitemId !== "string" || seen.has(r.qitemId)) continue;
    if (made === null || made < since || made >= until || (want && !want.has(r.state))) continue;
    seen.add(r.qitemId);
    const key = `${from}\n${to}`;
    if (!pairs.has(key)) pairs.set(key, { from, to, count: 0, rows: [], last: -Infinity });
    const p = pairs.get(key);
    p.count++;
    if (p.rows.length < 20) p.rows.push(r.qitemId);
    p.last = Math.max(p.last, made);
  }
  return [...pairs.values()]
    .sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
    .map(({ last, ...p }) => ({ ...p, at: new Date(last).toISOString() }));
}

/**
 * OpenRig's own information-only notice (Core's isRosterReadyNotice: its sender and its notice id), "Team seats and edges recorded":
 * information, never an obligation, so no reader counts it as work, a wait or a pair.
 */
export const isOpenRigNotice = (r) =>
  r?.sourceSession === "daemon@kernel" &&
  /^qitem-roster-ready-[a-f0-9]{20}$/.test(String(r?.qitemId ?? ""));

/**
 * How many days a window of queue signals really covers: from the later of the window's start and the team's first sign of life (the
 * earliest seat start or row it made or holds), to now; at least one day. A team younger than the window asked for would otherwise have
 * its totals spread over days it didn't exist, and read lower than it ran. Pure.
 * @param {{ sinceMs: number, now: number, starts?: (string | null)[], rows?: any[] }} o
 */
export function coveredDays({ sinceMs, now, starts = [], rows = [] }) {
  const times = [
    ...starts.map((s) => Date.parse(String(s ?? ""))),
    ...rows.map((r) => Date.parse(String(r?.tsCreated ?? ""))),
  ].filter(Number.isFinite);
  // A reduction, not Math.min(...times): a big team's rows can be more than a call takes as arguments.
  const first = times.length ? times.reduce((m, t) => (t < m ? t : m), Infinity) : sinceMs;
  const from = Math.max(sinceMs, first);
  return Math.max(1, Math.round(((now - from) / 86_400_000) * 100) / 100);
}

/** A seat's queue address as Core writes it: its canonical session name, or `<pod>-<member>@<rig>` from its member id. */
export const seatAddress = (rig, s) =>
  typeof s?.session === "string" && s.session
    ? s.session
    : `${String(s?.logicalId ?? "").replaceAll(".", "-")}@${rig}`;

/**
 * A team's queue signals over a window, shaped from Core's queue rows (pure: tests drive it with recorded rows). Only what the rows
 * themselves say, each measure with the requests it came from:
 * - per seat: waiting (work addressed to it, from created, or the window's start if later, until claimed, or until now while
 *   unclaimed), blocked (open and blocked now, since it was last changed, by what it waits on, and how many on a teammate), held
 *   (claimed until done or handed on);
 * - for the team: handoff latency (a request handed on, from its creation until the next seat claimed it), open depth now, and what
 *   waits on a person.
 * Open and blocked are "now" measures, so they come from the open rows however long ago they last changed; the rest from the window.
 * What waits on a person is open work this team sent to a registered person, or blocked on one, matched exactly by address; with no
 * reading of who the people are it's null (not measured), never 0.
 * Idle share isn't here: the rows don't say when a seat sat idle (Observatory's seat states do).
 * @param {{ seats?: string[], windowed?: any[], open?: any[], people?: string[] | null, toPeople?: any[] }} read
 * @param {string} rig @param {number} now ms @param {number} [since] ms, the window's start
 */
export function shapeQueueSignals(
  { seats: seatList = [], windowed = [], open = [], people = null, toPeople = [] },
  rig,
  now,
  since = -Infinity,
) {
  // OpenRig's own notices aren't work: Core leaves them out of a seat's open obligations, so a notice nobody needs to close isn't a
  // wait (it would grow every seat's waiting by a day a day, for as long as the rig runs).
  windowed = Array.isArray(windowed) ? windowed.filter((r) => !isOpenRigNotice(r)) : windowed;
  open = Array.isArray(open) ? open.filter((r) => !isOpenRigNotice(r)) : open;
  const team = new Set(seatList);
  const mine = (s) => typeof s === "string" && (team.has(s) || s.endsWith(`@${rig}`));
  const seats = new Map();
  const seat = (s) => {
    if (!seats.has(s))
      seats.set(s, {
        seat: s,
        waiting: [],
        blocked: [],
        blockedInWindow: 0,
        held: [],
        open: 0,
        onTeam: 0,
      });
    return seats.get(s);
  };
  for (const s of seatList) seat(s);
  const handoffs = [];
  const waited = new Set();
  const wait = (s, r) => {
    const created = at(r.tsCreated),
      claimed = at(r.claimedAt);
    const until = claimed ?? (r.state === "pending" ? now : null);
    // Claimed before the window began: it didn't wait in this window.
    if (created === null || until === null || until <= since || waited.has(r.qitemId)) return;
    waited.add(r.qitemId);
    s.waiting.push({ qitemId: r.qitemId, ms: until - Math.max(created, since) });
  };
  for (const r of Array.isArray(windowed) ? windowed : []) {
    const dest = r?.destinationSession;
    if (!mine(dest) || typeof r?.qitemId !== "string") continue;
    const s = seat(dest),
      created = at(r.tsCreated),
      claimed = at(r.claimedAt),
      updated = at(r.tsUpdated);
    wait(s, r);
    const until = claimed ?? (r.state === "pending" ? now : null);
    // The same window rule: a handoff claimed before the window began isn't this window's.
    if (r.handedOffFrom && created !== null && until !== null && until > since)
      handoffs.push({ qitemId: r.qitemId, ms: until - created, from: String(r.handedOffFrom) });
    if (claimed !== null && (r.state === "done" || r.state === "handed-off") && updated !== null)
      s.held.push({ qitemId: r.qitemId, ms: updated - claimed });
  }
  const person = new Set(Array.isArray(people) ? people : []);
  const onPerson = new Map();
  // Who a row is addressed to, for a row blocked on another live row (Core's usual form: blockedOn is that row's id): blocked on a
  // teammate's row is blocked on that teammate; on a row a person holds, it waits on that person.
  const ownerOf = new Map();
  for (const r of [
    ...(Array.isArray(windowed) ? windowed : []),
    ...(Array.isArray(open) ? open : []),
    ...(Array.isArray(toPeople) ? toPeople : []),
  ])
    if (typeof r?.qitemId === "string" && typeof r?.destinationSession === "string")
      ownerOf.set(r.qitemId, r.destinationSession);
  // This team's open asks to a person (they're the waits on a person themselves).
  const askIds = new Set(
    (Array.isArray(toPeople) ? toPeople : [])
      .filter(
        (r) => person.has(r?.destinationSession) && mine(r?.sourceSession) && OPEN.has(r?.state),
      )
      .map((r) => r.qitemId),
  );
  let depth = 0;
  for (const r of Array.isArray(open) ? open : []) {
    const dest = r?.destinationSession;
    if (!mine(dest) || typeof r?.qitemId !== "string" || !OPEN.has(r.state)) continue;
    const s = seat(dest),
      updated = at(r.tsUpdated);
    s.open++;
    depth++;
    // Still waiting now, however long ago it last changed: counted from the window's start.
    if (r.state === "pending") wait(s, r);
    if (r.state === "blocked" && updated !== null) {
      const on = String(r.blockedOn ?? "");
      s.blocked.push({ qitemId: r.qitemId, ms: now - updated, on });
      // The raw age above stays as it was; this is only the part inside this window, so two windows compare fairly.
      s.blockedInWindow += now - Math.max(updated, since);
      const who = team.has(on) || person.has(on) ? on : (ownerOf.get(on) ?? "");
      // Blocked on this team's own ask to a person: that ask is counted (below) as the wait on the person, so this row isn't counted again.
      const onOwnAsk = on !== who && askIds.has(on);
      // Waiting on a teammate, never on itself (a row blocked on its own seat, or on another row addressed to it).
      if (team.has(who) && who !== dest) s.onTeam++;
      if (person.has(who) && !onOwnAsk)
        onPerson.set(r.qitemId, { qitemId: r.qitemId, ms: now - updated, on: who });
    }
  }
  for (const r of Array.isArray(toPeople) ? toPeople : []) {
    const created = at(r?.tsCreated);
    if (!person.has(r?.destinationSession) || !mine(r?.sourceSession) || !OPEN.has(r?.state))
      continue;
    if (typeof r.qitemId === "string" && created !== null && !onPerson.has(r.qitemId))
      onPerson.set(r.qitemId, { qitemId: r.qitemId, ms: now - created, on: r.destinationSession });
  }
  return {
    seats: [...seats.values()]
      .map((s) => ({
        seat: s.seat,
        open: s.open,
        waiting: measure(s.waiting),
        held: measure(s.held),
        blocked: {
          ...measure(s.blocked),
          inWindowMs: s.blockedInWindow,
          on: [...new Set(s.blocked.map((b) => b.on).filter(Boolean))],
          onTeam: s.onTeam,
        },
      }))
      .sort((a, b) => b.waiting.totalMs - a.waiting.totalMs || a.seat.localeCompare(b.seat)),
    team: {
      open: depth,
      waitingOnPerson: people === null ? null : measure([...onPerson.values()]),
      handoffs: measure(handoffs),
      // Who asks whom inside the team in the window: pairs of the team's own seats (source to destination).
      pairs: shapePairs(Array.isArray(windowed) ? windowed : [], { since, until: now }).filter(
        (x) => mine(x.from) && mine(x.to),
      ),
    },
  };
}

/** Run `fns` a few at a time, keeping their order. */
async function fewAtATime(fns, n = READS_AT_ONCE) {
  const out = new Array(fns.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, fns.length) }, async () => {
      while (next < fns.length) {
        const i = next++;
        out[i] = await fns[i]();
      }
    }),
  );
  return out;
}

/**
 * The team's queue signals over the last `days` (1 to 30), read with this machine's own `rig` command, one seat at a time
 * (`--destination`), so a busy machine never cuts a team's numbers short: each seat says whether its own read was capped.
 * For each seat, the window's rows (waiting, held, handoffs) and its open rows however old (open depth, blocked). Who the people
 * are comes from the human registry (`rig gateway human list`), and each person's open rows are read the same way; if the registry
 * can't be read, what waits on a person is null with its reason.
 */
export async function queueSignals(
  rig,
  { days = 7 } = {},
  { run = rigJson, now = () => Date.now() } = {},
) {
  if (!RIG_NAME.test(String(rig ?? "")))
    return { ok: false, reason: "bad-request", detail: "name a team" };
  const d = Number(days);
  if (!Number.isInteger(d) || d < 1 || d > 30)
    return { ok: false, reason: "bad-request", detail: "days is 1 to 30" };
  const t = now(),
    sinceMs = t - d * 86_400_000,
    since = new Date(sinceMs).toISOString();
  const roster = await team(rig, { run });
  if (!roster.ok) return roster;
  const seats = roster.seats.map((s) => seatAddress(rig, s));
  // --all-rigs: a Studio started from one agent's terminal still reads this team's rows.
  // Each read is tried twice: on a busy machine a read can occasionally fail once, and a single failure would leave the whole team
  // unread.
  const list =
    (dest, states, extra = []) =>
    async () => {
      const args = [
        "queue",
        "list",
        "--all-rigs",
        "--destination",
        dest,
        "--state",
        states,
        ...extra,
        "--limit",
        String(SEAT_LIMIT),
        "--json",
      ];
      const first = await run(args, { timeout: SLOW_READ_MS });
      return first.ok || first.reason === "no-rig-cli"
        ? first
        : run(args, { timeout: SLOW_READ_MS });
    };
  const reads = await fewAtATime(
    seats.flatMap((s) => [
      list(s, WINDOW_STATES, ["--updated-since", since]),
      list(s, OPEN_STATES),
    ]),
  );
  const bad = reads.find((r) => !r.ok);
  if (bad) return failed(bad);
  const windowed = [],
    open = [],
    capped = new Map();
  seats.forEach((s, i) => {
    const w = rowsOf(reads[2 * i].value),
      o = rowsOf(reads[2 * i + 1].value);
    windowed.push(...w);
    open.push(...o);
    capped.set(s, w.length >= SEAT_LIMIT || o.length >= SEAT_LIMIT);
  });
  // Who the people are: Core routes a row to a person by this registry, so an exact address match is what "waits on a person" means.
  const reg = await run(["gateway", "human", "list", "--json"], { timeout: SLOW_READ_MS });
  const people =
    reg.ok && Array.isArray(reg.value?.humans)
      ? reg.value.humans.map((x) => x?.address).filter((a) => typeof a === "string" && a)
      : null;
  let toPeople = [],
    peopleCapped = false,
    peopleReason = people === null ? (reg.reason ?? "unreadable") : null;
  if (people?.length) {
    const pr = await fewAtATime(people.map((p) => list(p, OPEN_STATES)));
    const prBad = pr.find((r) => !r.ok);
    if (prBad) peopleReason = prBad.reason ?? "unreadable";
    else {
      toPeople = pr.flatMap((r) => rowsOf(r.value));
      peopleCapped = pr.some((r) => rowsOf(r.value).length >= SEAT_LIMIT);
    }
  }
  const shaped = shapeQueueSignals(
    { seats, windowed, open, people: peopleReason ? null : (people ?? []), toPeople },
    rig,
    t,
    sinceMs,
  );
  // The days these rows really cover (a team younger than the window covers fewer): what a per-day number divides by.
  const covered = coveredDays({
    sinceMs,
    now: t,
    starts: roster.seats.map((s) => s.startedAt),
    rows: [...windowed, ...open].filter((r) => !isOpenRigNotice(r)),
  });
  return {
    ok: true,
    rig,
    days: d,
    coveredDays: covered,
    since,
    seats: shaped.seats.map((s) => ({ ...s, capped: capped.get(s.seat) ?? false })),
    team: {
      ...shaped.team,
      ...(peopleReason ? { waitingOnPersonReason: peopleReason } : {}),
    },
    capped: [...capped.values()].some(Boolean) || peopleCapped,
    observedAt: new Date(t).toISOString(),
  };
}

// ---- who is talking to whom now (Observatory's live view draws a line between two agents while work passes between them) ----
/** Rows read for the live lines: the open work changed in the last few minutes, across every team. */
const TALK_LIMIT = 500;
export const TALK_WINDOW_MS = 15 * 60_000;

/**
 * The pairs of agents with open work between them that changed in the last TALK_WINDOW_MS, from Core's queue rows (pure): each pair once,
 * with how many rows and when it last moved. A row an agent sent itself isn't a conversation and draws no line.
 * @param {any[]} rows `rig queue list --json` rows @param {number} now ms
 */
export function shapeTalk(rows, now) {
  // The one pair reader (shapePairs) by when each row last changed, open rows only; each pair once, whichever way the work went.
  const pairs = new Map();
  for (const p of shapePairs(rows, {
    since: now - TALK_WINDOW_MS,
    states: [...OPEN],
    by: "tsUpdated",
  })) {
    const [a, b] = p.from < p.to ? [p.from, p.to] : [p.to, p.from];
    const key = `${a}\n${b}`;
    const q = pairs.get(key) ?? { a, b, rows: 0, at: 0 };
    q.rows += p.count;
    q.at = Math.max(q.at, Date.parse(p.at));
    pairs.set(key, q);
  }
  return [...pairs.values()]
    .sort((p, q) => q.at - p.at)
    .map((p) => ({ ...p, at: new Date(p.at).toISOString() }));
}

/** Who is talking to whom now, across every team on a host, read with its own `rig queue list`. */
export async function talkNow({ host, run = rigJson, now = () => Date.now() } = {}) {
  const scope = hostScope(host);
  if (!scope.ok) return scope;
  const t = now();
  const r = await run(
    withHost(scope.host, [
      "queue",
      "list",
      "--all-rigs",
      "--state",
      OPEN_STATES,
      "--updated-since",
      new Date(t - TALK_WINDOW_MS).toISOString(),
      "--limit",
      String(TALK_LIMIT),
      "--json",
    ]),
    { timeout: SLOW_READ_MS },
  );
  if (!r.ok) return failed(r);
  const rows = itemsAnswer(r, "queue list");
  if (!rows.ok) return { ok: false, reason: rows.reason, detail: rows.detail };
  return {
    ok: true,
    pairs: shapeTalk(rows.rows, t),
    capped: rows.rows.length >= TALK_LIMIT,
    observedAt: new Date(t).toISOString(),
  };
}

/** The registered hosts, for Observatory's picker: this machine first, then each registry row as the picker may show it. Only
 *  the display fields go out: a row's URL, credential pointers, registry identity details and notes stay on this machine. An
 *  empty registry (`[]`, no hosts registered) is the true answer, not a failure. */
export async function hosts({ run = rigJson } = {}) {
  // The CLI probes every registered host in parallel (about a second each), so it gets the slow read's room.
  const r = await run(["host", "list", "--json"], { timeout: SLOW_READ_MS });
  if (!r.ok) {
    // An OpenRig from before host registries: said plainly, so the page can keep this machine and name what an update adds.
    if (r.unknownCommand)
      return {
        ok: false,
        reason: "not-supported",
        detail: "this OpenRig has no host list command; update OpenRig to read other hosts",
      };
    return failed(r);
  }
  if (!Array.isArray(r.value))
    return {
      ok: false,
      reason: "rig-error",
      detail: "rig host list answered something other than a list",
    };
  const word = (v) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 24) : null);
  const remotes = [];
  for (const row of r.value) {
    if (!row || typeof row !== "object" || typeof row.id !== "string" || !HOST_ID.test(row.id))
      return {
        ok: false,
        reason: "rig-error",
        detail: "rig host list answered a row without a usable host id",
      };
    // The registry can't hold the reserved local id; one that does is an answer this read won't hand to a page.
    if (row.id === LOCAL_HOST)
      return {
        ok: false,
        reason: "rig-error",
        detail: "rig host list answered with the reserved local host id",
      };
    remotes.push({
      id: row.id,
      kind: "remote",
      transport: word(row.transport),
      status: word(row.status),
    });
  }
  return {
    ok: true,
    hosts: [{ id: LOCAL_HOST, kind: "local", transport: "local", status: "local" }, ...remotes],
    observedAt: new Date().toISOString(),
  };
}
