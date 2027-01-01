// Observatory's words and numbers: pure functions from the provider's answers to what the page says. No DOM here, so the
// tests can check every sentence the page can show. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.

/** The four classes a model call is counted in, in the order the page draws them (production first, overhead last). */
export const CLASSES = Object.freeze([
  {
    key: "P",
    name: "Production",
    plain: "Doing the work",
    says: "changing files, building, testing, committing, delegating work",
  },
  {
    key: "H",
    name: "With a person",
    plain: "Talking with a person",
    says: "talking with a person, with no other action",
  },
  {
    key: "O",
    name: "Orientation",
    plain: "Reading in",
    says: "re-reading who it is and what it knows, restoring after a restart",
  },
  {
    key: "C",
    name: "Coordination",
    plain: "Coordinating",
    says: "messages, the queue, reading other agents' state, replying to them",
  },
]);

/** A read this young moves a lot: below this many model calls the page says so beside the number. */
export const YOUNG_CALLS = 100;

/** What a seat's overhead cell says while another host is picked: the reading can't follow the team there yet (no `--host` for
 *  `rig telemetry overhead`), and "Not read yet" would read as a stalled poll for something that will never come. */
export const CROSS_HOST_OVERHEAD = "Not measurable on another host yet";

/** The scope said before the team's sentence when another host is picked. Local says nothing, so the local page reads exactly
 *  as it did. */
export const hostLeadPrefix = (host) => (host && host !== "local" ? `On ${host}: ` : "");

/** The sentence for a view with no teams: local says "this machine" as before; a remote host names itself. */
export const noTeamsWords = (host) =>
  host && host !== "local"
    ? `No team is running on ${host} yet. Start one there, and it shows up here.`
    : "No team is running on this machine yet. Start one, and it shows up here.";

/** A host option's words: the local entry reads "This machine"; a remote one is its id with the registry's probe in words
 *  ("workstation (reachable)"), the probe being a hint the read itself proves or refuses. */
export function hostOptionWords(h) {
  if (!h || h.kind !== "remote") return "This machine";
  const status = typeof h.status === "string" && h.status ? ` (${h.status})` : "";
  return `${h.id}${status}`;
}

export const pct = (x) => (Number.isFinite(x) ? `${Math.round(x * 100)}%` : "");

const ago = (iso, now) => {
  const t = Date.parse(iso ?? "");
  if (!Number.isFinite(t)) return "";
  const m = Math.max(0, Math.round((now - t) / 60000));
  return m < 1
    ? "now"
    : m < 60
      ? `${m} min`
      : m < 1440
        ? `${Math.round(m / 60)} h`
        : `${Math.round(m / 1440)} d`;
};
/** A clock time as Studio's Agents pages write it: "1:05 PM". */
export const clock = (iso) => {
  const d = new Date(iso ?? "");
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
};
const dayMonth = (d) => `${d.getDate()} ${d.toLocaleDateString("en-GB", { month: "short" })}`;
/** Agents' idle words (Studio's locations.mjs idleWords), except "Idle" in the first minute: "Idle for 3 min" within the hour, "Idle since 1:05 PM" later that day,
 *  "Idle since 23 Dec" before it. */
export function idleWords(iso, now = Date.now()) {
  const d = new Date(iso ?? "");
  if (Number.isNaN(d.getTime())) return "Idle";
  const mins = Math.floor((now - d.getTime()) / 60_000);
  // In its first minute just "Idle": a team started seconds ago shouldn't read "Idle for 1 min" on every agent.
  if (mins >= 0 && mins < 1) return "Idle";
  if (mins >= 1 && mins < 60) return `Idle for ${mins} min`;
  if (d.toDateString() === new Date(now).toDateString()) return `Idle since ${clock(iso)}`;
  return `Idle since ${dayMonth(d)}`;
}

/** A seat's state in the words Studio's Agents pages use: "Working · 2 min", "Waiting at a prompt · 1 min", "Needs you",
 *  "Idle for 3 min" / "Idle since 1:05 PM", "Offline", "Running" (on, with no activity reported). */
export function stateWords(state, now = Date.now()) {
  const at = (w) => {
    const a = ago(state?.at, now);
    return a ? `${w} · ${a}` : w;
  };
  switch (state?.kind) {
    case "working":
      return at("Working");
    case "prompt":
      return at("Waiting at a prompt");
    case "asked":
      return at("Needs you");
    case "idle":
      return idleWords(state.at, now);
    case "offline":
      return "Offline";
    default:
      return "Running";
  }
}

/** "2 of 3 working" for the team's line, counting only agent seats (a plain terminal isn't an agent). */
export function workingLine(seats) {
  const agents = (seats ?? []).filter((s) => s.runtime !== "terminal");
  const n = agents.filter((s) => s.state?.kind === "working").length;
  const waiting = agents.filter(
    (s) => s.state?.kind === "prompt" || s.state?.kind === "asked",
  ).length;
  return {
    working: n,
    of: agents.length,
    waiting,
    words: agents.length
      ? `${n} of ${agents.length} working${waiting ? `, ${waiting} waiting at a prompt` : ""}`
      : "No agents in this team",
    // The tile's second line adds what the number doesn't say: who's waiting, or that nobody is working.
    note: !agents.length
      ? "No agents in this team"
      : waiting
        ? `${waiting} waiting at a prompt`
        : n
          ? ""
          : "Nobody is working right now",
  };
}

/** "Both agents" for two, "All 3 agents" for more. */
const everyone = (n) => (n === 2 ? "Both agents" : `All ${n} agents`);

/**
 * The page's first line, the team in a sentence or two: who's working, who's waiting on the person, what's finished. A team that is up
 * with nothing to do says so (idle: true), so the page can offer the one next step.
 */
export function leadLine(team, outcomes, work, hadWork = false) {
  // Until the seats, the work and what finished have each answered once, the page is still reading: never a passing "Nobody is working
  // right now." for a moment before the real line.
  if (!team || !work || !outcomes) return { words: "Reading your team…", idle: false };
  if (!team.ok) return { words: "", idle: false };
  const w = workingLine(team.seats);
  if (!w.of) return { words: "There are no agents in this team.", idle: false };
  const done = outcomes?.ok ? outcomes.finished.length : null;
  const off = team.seats.filter((s) => s.runtime !== "terminal" && s.state?.kind === "offline");
  if (off.length === w.of) return { words: "This team is stopped.", idle: false };
  const out = [];
  if (w.working)
    out.push(
      w.working === w.of
        ? w.of === 1
          ? "The agent is working."
          : `${everyone(w.of)} are working.`
        : `${w.working} of ${w.of} agents ${w.working === 1 ? "is" : "are"} working.`,
    );
  if (w.waiting)
    out.push(`${w.waiting} ${w.waiting === 1 ? "agent is" : "agents are"} waiting at a prompt.`);
  // Work handed to an agent and not taken up yet is something to do, even with nobody working.
  const queued = team.seats.filter(
    (s) => s.runtime !== "terminal" && ((s.work?.pending || 0) > 0 || (s.work?.assigned || 0) > 0),
  ).length;
  if (queued && !w.working)
    out.push(`${queued} ${queued === 1 ? "agent has" : "agents have"} work waiting.`);
  // "Nothing to do" only when every read answered in full: an unread or capped queue isn't an empty one. And never for a team that has
  // had work (hadWork: the page saw some, taken or waiting) or has moved work between agents: the finished read comes slower than the seats
  // and the work, so a team that has just finished can show idle seats and an empty queue for a few seconds before its finished work arrives.
  const idle =
    !w.working &&
    !w.waiting &&
    !queued &&
    done === 0 &&
    !(outcomes?.handoffs > 0) &&
    !hadWork &&
    outcomes?.complete !== false &&
    !!work?.ok &&
    !work.capped &&
    !work.items.length;
  if (idle)
    return {
      words: `${w.of === 1 ? "The agent is" : `${everyone(w.of)} are`} up, with nothing to do yet.`,
      idle,
    };
  if (!out.length) out.push("Nobody is working right now.");
  if (done) out.push(`${done} piece${done === 1 ? "" : "s"} of work finished.`);
  return { words: out.join(" "), idle: false };
}

/**
 * Whether the work read changed what an agent has in hand since the last one: a row taken up, handed on or closed. The page then reads
 * what finished at once, rather than at its slower schedule, so the first line never says "nothing to do" over work that just finished.
 */
export function workMoved(before, after) {
  if (!before?.ok || !after?.ok) return false;
  const key = (x) => `${x.seat}\u0000${x.summary}\u0000${x.at ?? ""}`;
  const a = new Set(before.items.map(key)),
    b = new Set(after.items.map(key));
  return a.size !== b.size || [...a].some((k) => !b.has(k));
}

/** How long the Observatory provider shares one read's answer (observatory-server.mjs once(): a pending read, or a settled one for 2 s). */
export const OUTCOMES_SHARE_MS = 2000;
/**
 * After the work read moved at movedAt: whether the finished read that just landed (sent at startedAt) can predate the move, so the page
 * must read what finished once more. The provider shares a read's answer for shareMs, and an outcomes read already out when the work moved
 * answers from before it. Returns null when that read was sent far enough after the move (or nothing moved), else how long to wait until a read
 * is sure to be fresh. ok false: that read failed, so again after a share window, once per move (tries: the retries already spent).
 */
export function outcomesAgainIn(
  movedAt,
  startedAt,
  now,
  shareMs = OUTCOMES_SHARE_MS,
  ok = true,
  tries = 0,
) {
  if (!movedAt) return null;
  // A read that failed answered nothing: the page tries once more after a share window, once per move. A second failure returns null with
  // nothing armed; the page keeps the move, and the next scheduled read that answers clears it (never a run of retries, a hidden tab's too).
  if (!ok) return tries > 0 ? null : shareMs + 100;
  if (startedAt >= movedAt + shareMs) return null;
  return Math.max(0, movedAt + shareMs + 100 - now);
}

/**
 * The move's clock, kept or restarted when a finished read lands: a read that began before the move answers from before it, and the
 * provider shares that answer for OUTCOMES_SHARE_MS from when it settles (now), so a follow-up must wait from here, not from the move.
 */
export const moveClock = (movedAt, startedAt, now) =>
  movedAt && startedAt < movedAt ? now : movedAt;

/** Whether a finished read shows that work has happened: a handoff between agents, or something finished. Latched by the page for the
 *  showing, so an older answer that lands later (an empty one) never offers the first task again. */
export const sawWork = (o) =>
  !!o?.ok && ((Number(o.handoffs) || 0) > 0 || (o.finished?.length ?? 0) > 0);

/** Where the overhead percentage would be before the team has finished something, and why a team worked only through its terminals
 *  never shows one (the gate reads finished work from the queue). */
export const OVERHEAD_WAITS = "Overhead shows once the team finishes work from its queue.";
export const TERMINAL_WORK =
  "Work you give an agent by typing into its terminal doesn't count as finished here, so for a team worked only that way the page shows the split, not the overhead line. The table below still shows each share.";

/** Whether these reads show the team with work: an agent has some in hand (the work read), or waiting for it (a seat's pending or assigned). */
export function hasWork(team, work) {
  if (work?.ok && work.items.length) return true;
  return (
    !!team?.ok &&
    team.seats.some(
      (s) =>
        s.runtime !== "terminal" && ((s.work?.pending || 0) > 0 || (s.work?.assigned || 0) > 0),
    )
  );
}

/**
 * One name for each thing, everywhere: the team's and each seat's own display name (its spec's label)
 * when Core passes one; for the kernel, whose spec has none, its names here; otherwise the team's name and the seat's member name (with
 * its pod beside it). Addresses and ids keep their own spelling.
 */
export const KERNEL_NAMES = Object.freeze({
  team: "Advisor and Operator",
  seats: Object.freeze({
    "advisor.lead": "Advisor",
    "operator.agent": "Operator",
    "queue.worker": "Queue worker",
    "operator.human": "You, at the terminal",
  }),
});
export const teamName = (t) =>
  t?.displayName || (t?.kernel ? KERNEL_NAMES.team : String(t?.name ?? ""));
/** Returns { name, pod }: pod is "" when the name stands alone. */
export function seatName(seat, { kernel = false } = {}) {
  if (seat?.displayName) return { name: seat.displayName, pod: "" };
  const id = String(seat?.logicalId ?? "");
  if (kernel && KERNEL_NAMES.seats[id]) return { name: KERNEL_NAMES.seats[id], pod: "" };
  const [pod, ...rest] = id.split(".");
  return rest.length ? { name: rest.join("."), pod } : { name: pod, pod: "" };
}

/** The team as a person reads it: its lead first, then each pod's agents, and plain terminals last. */
export function inOrder(seats) {
  const rank = (s) =>
    s.runtime === "terminal" ? 2 : String(s.logicalId).endsWith(".lead") ? 0 : 1;
  return [...(seats ?? [])].sort(
    (a, b) => rank(a) - rank(b) || String(a.logicalId).localeCompare(String(b.logicalId)),
  );
}

/** What a seat has in hand: the title of the newest work it has taken and not closed, or "". */
export const doing = (seat, work) =>
  (work?.ok && work.items.find((x) => x.seat === seat?.session)?.summary) || "";

/** "Up for 4 min": how long since the team started. */
export function upFor(startedAt, now = Date.now()) {
  const a = ago(startedAt, now);
  return a ? (a === "now" ? "Just started" : `Up for ${a}`) : "";
}

const UNMEASURED = Object.freeze({
  runtime_not_measured: "Not measured: a terminal, not an agent",
  no_transcript_recorded: "Not measured yet: no transcript saved for it",
  transcript_unreadable: "Not measured: its transcript couldn't be read",
});

/** What a seat's overhead cell says: its share, or why there is none (never 0% for "no reading"). On another host the whole
 *  overhead read is unavailable (no `--host` for it yet), so every cell says that rather than "Not read yet". */
export function seatOverheadWords(s, host) {
  const cross = host !== undefined && host !== null && host !== "local";
  if (!s) return { value: "", note: cross ? CROSS_HOST_OVERHEAD : "Not read yet" };
  if (s.status === "measured" && s.shares) {
    const calls = callsOf(s.tally);
    // A share read from some of the seat's transcripts says so: the missing ones aren't in it.
    const missing = Number(s.transcripts?.unreadable) || 0;
    return {
      value: pct(s.shares.overhead),
      note: `${calls} call${calls === 1 ? "" : "s"}${s.rough ? " · rough (Codex)" : ""}${
        missing ? ` · ${missing} transcript${missing === 1 ? "" : "s"} couldn't be read` : ""
      }`,
    };
  }
  if (s.status === "no_calls") return { value: "", note: "No model calls in this window" };
  return { value: "", note: UNMEASURED[s.reason] ?? "Not measured" };
}

export const callsOf = (tally) =>
  tally ? Object.values(tally.calls ?? {}).reduce((a, b) => a + (Number(b) || 0), 0) : 0;

/** The team's headline, with the young-reading caution and what it's out of. Null shares: not measurable yet, said in words. */
export function teamHeadline(reading) {
  const t = reading?.team;
  if (!t?.shares) {
    return {
      value: null,
      words: "Not measurable yet",
      note: "No model calls read in this window yet. It fills in as the team works.",
    };
  }
  const calls = callsOf(t.tally);
  const young = calls < YOUNG_CALLS;
  return {
    value: pct(t.shares.overhead),
    words: "of the team's model spend went on coordinating and reading in, not the work itself",
    split: CLASSES.map((c) => ({ ...c, share: t.shares[c.key] })),
    note: `${calls} model call${calls === 1 ? "" : "s"} from ${t.seatsMeasured} agent${t.seatsMeasured === 1 ? "" : "s"}${t.seatsRough ? `, ${t.seatsRough} on Codex (rough)` : ""}.${
      young
        ? " Early reading: a new team reads in and splits up the job before it builds, so this usually starts high and moves a lot at first."
        : ""
    }`,
    young,
  };
}

/** The strip for each seat: one column per bucket, its height the bucket's cost relative to the busiest bucket of any seat, split
 *  by class in the page's order. Empty buckets stay empty (no call then), never a zero-height bar that reads as data. */
export function strips(reading) {
  const seats = reading?.seats ?? [];
  let max = 0;
  for (const s of seats)
    for (const b of s.series ?? []) max = Math.max(max, b.cost.P + b.cost.C + b.cost.O + b.cost.H);
  const series = reading?.series ?? [];
  return new Map(
    seats.map((s) => [
      s.logicalId,
      s.series
        ? s.series.map((b, i) => {
            const total = b.cost.P + b.cost.C + b.cost.O + b.cost.H;
            return {
              from: series[i]?.from ?? null,
              until: series[i]?.until ?? null,
              calls: b.calls,
              height: max > 0 ? total / max : 0,
              parts:
                total > 0
                  ? CLASSES.map((c) => ({ key: c.key, share: b.cost[c.key] / total })).filter(
                      (p) => p.share > 0,
                    )
                  : [],
            };
          })
        : null,
    ]),
  );
}

/** One bucket's hover line: "12:04–12:06 · 7 calls · coordination 62%". */
export function bucketWords(b) {
  if (!b) return "";
  const span = `${clock(b.from)}–${clock(b.until)}`;
  if (!b.calls) return `${span} · no model calls`;
  const top = [...b.parts].sort((x, y) => y.share - x.share)[0];
  const name = CLASSES.find((c) => c.key === top?.key)?.plain.toLowerCase() ?? "";
  return `${span} · ${b.calls} call${b.calls === 1 ? "" : "s"} · mostly ${name} (${pct(top?.share)})`;
}

/** The outcomes line: what finished, and handoffs as steps, never as outcomes. */
export function outcomesLine(o) {
  if (!o) return "Reading what the team finished…";
  if (!o.ok && o.reason === "no-start")
    return "Waiting to learn when this team started; what it finished shows from then.";
  if (!o.ok) return `What the team finished couldn't be read: ${o.detail ?? o.reason}.`;
  const n = o.finished.length;
  const head = n
    ? `${n} piece${n === 1 ? "" : "s"} of work finished`
    : "Nothing finished on the queue yet";
  const steps = o.handoffs
    ? `, ${o.handoffs} handoff${o.handoffs === 1 ? "" : "s"} between agents along the way`
    : "";
  return `${head}${steps}.${o.complete ? "" : " Showing the most recent; there are more."}`;
}

/**
 * Where keyboard focus is, as a key that survives a redraw: an element's own id, else inside a seat's row a strip bucket by its
 * index (data-i) or a control by its own name (data-focus). Anything else has no key, and focus isn't moved back (never by position).
 */
export function focusKey({ id, i, focus, seat } = {}) {
  if (id) return { id };
  if (!seat) return null;
  if (i !== undefined && /^\d{1,3}$/.test(String(i))) return { seat, i: Number(i) };
  if (focus && /^[a-z-]{1,24}$/.test(focus)) return { seat, focus };
  return null;
}
/** The element a focus key names: an id, or a selector inside the seat's row. */
export function focusTarget(key) {
  if (key.id) return { id: key.id };
  return {
    row: key.seat,
    within: key.i !== undefined ? `[data-i="${key.i}"]` : `[data-focus="${key.focus}"]`,
  };
}

/** Why a source is missing, as one plain sentence for the page. On another host the sentence names it; the cross-host overhead
 *  gap has its own precise words, since "update OpenRig" would be advice for a different problem. */
export function unreadable(answer, what, host) {
  if (!answer) return `Reading ${what}…`;
  if (answer.ok) return "";
  if (answer.reason === "cross-host-unavailable")
    return "Coordination overhead isn't measurable on another host yet: OpenRig's `rig telemetry overhead` has no --host option.";
  if (answer.reason === "no-rig-cli")
    return `OpenRig's rig command isn't available to this Studio, so ${what} can't be read.`;
  if (answer.reason === "reading")
    return "Still reading this team's history; the numbers show in a moment.";
  if (answer.reason === "not-supported")
    return `This OpenRig doesn't measure ${what} yet. Update OpenRig to see it.`;
  const where = host && host !== "local" ? ` on ${host}` : "";
  return `${what[0].toUpperCase()}${what.slice(1)}${where} couldn't be read just now${answer.detail ? ` (${answer.detail})` : ""}.`;
}
