// Rig Architect's page, the pure parts: the team as the Agents graph draws it, what changed between two teams in plain words, and
// the drive ops an agent beside the app sends. No DOM here (the page and the tests share it).
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const seatsOf = (team) =>
  (team?.pods ?? []).flatMap((p) =>
    (p.members ?? []).map((m) => ({ ...m, pod: p.id, key: `${p.id}.${m.id}` })),
  );
export const RUNTIME_WORD = Object.freeze({ "claude-code": "Claude Code", codex: "Codex" });
export const STATE_WORD = Object.freeze({
  waiting: "Waiting",
  starting: "Starting",
  ready: "Running",
  attention: "Needs you",
  stopped: "Stopped",
  failed: "Didn't start",
});

/** A running seat's state in Studio's own words for it (the Agents cards'): what canvasOfRunning gives each seat. */
export const RUN_WORD = Object.freeze({
  working: "Working",
  prompt: "Waiting at a prompt",
  asked: "Needs you",
  idle: "Idle",
  // Studio calls a seat that isn't running Stopped.
  offline: "Stopped",
  unknown: "Running",
});
/** A seat's state word, whether the team is starting (STATE_WORD) or running (RUN_WORD). */
export const stateWord = (st) => STATE_WORD[st] ?? RUN_WORD[st] ?? st ?? "";

/** A running team in one line: "4 agents: 2 working, 1 waiting at a prompt, 1 idle". A seat that reports no activity (a plain
 *  terminal, say) is in the total but not named: "1 running" beside "2 working" would read as a different thing. */
export function runLine(team) {
  const seats = seatsOf(team),
    states = team?.states ?? {};
  const n = {};
  for (const s of seats) {
    const st = states[s.key];
    if (RUN_WORD[st]) n[st] = (n[st] ?? 0) + 1;
  }
  const parts = ["working", "asked", "prompt", "idle", "offline"]
    .filter((k) => n[k])
    .map((k) => `${n[k]} ${RUN_WORD[k].toLowerCase()}`);
  const count = `${seats.length} ${seats.length === 1 ? "agent" : "agents"}`;
  return parts.length ? `${count}: ${parts.join(", ")}` : count;
}

/** A proposed change's marks on the canvas, in the words a card shows: an added seat, one that stops, one that moves to another pod. */
export const MARK_WORD = Object.freeze({ add: "Added", gone: "Stops", moved: "Moves here" });

/**
 * What a proposal changes against the team now: seats added, removed, and moved (the same member and agent in another pod). Keys are
 * "<pod>.<member>". -> { added: Set, removed: Set, moved: Map<newKey, oldKey> }
 */
export function teamDiff(now, next) {
  const was = new Map(seatsOf(now).map((s) => [s.key, s])),
    will = new Map(seatsOf(next).map((s) => [s.key, s]));
  const added = [...will.keys()].filter((k) => !was.has(k)),
    removed = [...was.keys()].filter((k) => !will.has(k));
  const moved = new Map(),
    taken = new Set();
  for (const k of added) {
    const s = will.get(k);
    const from = removed.find(
      (r) => !taken.has(r) && was.get(r).id === s.id && was.get(r).agent === s.agent,
    );
    if (from) {
      moved.set(k, from);
      taken.add(from);
    }
  }
  return {
    added: new Set(added.filter((k) => !moved.has(k))),
    removed: new Set(removed.filter((r) => !taken.has(r))),
    moved,
  };
}

/** The proposal's team with the seats it removes kept where they were (in their pod, at their place), so the canvas can strike them
 *  through. A pod the proposal drops entirely comes back after the rest. */
export function withRemoved(now, next, diff = teamDiff(now, next)) {
  const pods = (next?.pods ?? []).map((p) => ({ ...p, members: [...(p.members ?? [])] }));
  for (const p of now?.pods ?? []) {
    (p.members ?? []).forEach((m, i) => {
      if (!diff.removed.has(`${p.id}.${m.id}`)) return;
      let into = pods.find((x) => x.id === p.id);
      if (!into) pods.push((into = { ...p, members: [] }));
      into.members.splice(Math.min(i, into.members.length), 0, m);
    });
  }
  return { ...next, pods };
}

/** The proposal's team with each copied seat ("copyOf": "<pod>.<member>") running on what the seat it copies runs on, unless it says. */
export function withCopies(next, now) {
  const runs = new Map(seatsOf(now).map((s) => [s.key, s.runtime]));
  return {
    ...next,
    pods: (next?.pods ?? []).map((p) => ({
      ...p,
      members: (p.members ?? []).map((m) =>
        m.copyOf && !m.runtime && runs.get(m.copyOf) ? { ...m, runtime: runs.get(m.copyOf) } : m,
      ),
    })),
  };
}

/** A card's mark from a diff: "add", "gone", "moved" or "". */
export const markOf = (key, diff) =>
  !diff
    ? ""
    : diff.removed.has(key)
      ? "gone"
      : diff.moved.has(key)
        ? "moved"
        : diff.added.has(key)
          ? "add"
          : "";

/** The sizes the team is drawn at (canvas px at 100%): cards big enough to say what each agent does. */
export const C = Object.freeze({
  w: 264,
  h: 100,
  gap: 10,
  podPad: 12,
  podHead: 32,
  colGap: 24,
  leadGap: 52,
  edge: 4,
});

/** An agent's name as a person reads it: "independent-reviewer" is "Independent reviewer". */
export const roleName = (agent) =>
  String(agent ?? "")
    .replace(/[-_]+/g, " ")
    .trim()
    .replace(/^pm$/i, "Product manager")
    .replace(/^qa$/i, "QA")
    .replace(/^./, (c) => c.toUpperCase());

/** A seat as a person reads it: its spec's label ("Builder"), else its agent's name, else its id. */
export const seatName = (s) =>
  (typeof s?.label === "string" && s.label.trim()) || roleName(s?.agent) || s?.id || "";
/** A team as a person reads it: its label ("Build and check"), else its name. */
export const teamTitle = (t) => (typeof t?.label === "string" && t.label.trim()) || t?.name || "";
/** Which saved rig a start-again restarts, said beside the canvas's title when they differ: the rig restarts by its stable name, and a
 *  label (the canvas's, which an agent may edit) never stands in for it. "" when the title already is that name. @param {any} t @param {any} start */
export const restartsWhich = (t, start) => {
  const name = typeof start?.name === "string" ? start.name : "";
  return name && teamTitle(t) !== name
    ? ` It restarts ${name}, the rig saved on this machine.`
    : "";
};

/**
 * Where everything goes: the seat called lead on top, each pod a column of cards under it (in the team's own order, so a change
 * never reshuffles the rest), and a line from the lead to each pod. -> { w, h, lead, pods, edges: [{ pod, d }] }
 */
export function teamLayout(team) {
  const seats = seatsOf(team);
  const lead = seats.find((s) => s.id === "lead") ?? null;
  const cols = (team?.pods ?? [])
    .map((p) => ({
      id: p.id,
      label: p.label || p.id,
      seats: seats.filter((s) => s.pod === p.id && s !== lead),
    }))
    .filter((p) => p.seats.length);
  const colW = C.w + 2 * C.podPad;
  const w =
    Math.max(C.w, cols.length * colW + Math.max(0, cols.length - 1) * C.colGap) + 2 * C.edge;
  const top = C.edge + (lead ? C.h + (cols.length ? C.leadGap : 0) : 0);
  const pods = cols.map((p, i) => {
    const x = C.edge + i * (colW + C.colGap);
    return {
      ...p,
      x,
      y: top,
      w: colW,
      h: C.podHead + p.seats.length * (C.h + C.gap) - C.gap + C.podPad,
      nodes: p.seats.map((seat, k) => ({
        seat,
        x: x + C.podPad,
        y: top + C.podHead + k * (C.h + C.gap),
      })),
    };
  });
  const leadNode = lead ? { seat: lead, x: (w - C.w) / 2, y: C.edge } : null;
  const edges = leadNode
    ? pods.map((p) => {
        const mid = C.edge + C.h + C.leadGap / 2;
        return { pod: p.id, d: `M${w / 2} ${C.edge + C.h}V${mid}H${p.x + p.w / 2}V${p.y}` };
      })
    : [];
  const h = Math.max(top, ...pods.map((p) => p.y + p.h)) + C.edge;
  return { w, h, lead: leadNode, pods, edges };
}

/** A card's classes: the page also sets these in place while a team starts, so its colours move instead of jumping. */
export const cardClass = (
  key,
  { lead = false, states = {}, fresh = new Set(), selected = "", diff = null } = {},
) =>
  [
    "gc-node",
    lead && "lead",
    states[key] && `st-${states[key]}`,
    fresh.has(key) && "fresh",
    selected === key && "selected",
    markOf(key, diff) && `ra-${markOf(key, diff)}`,
  ]
    .filter(Boolean)
    .join(" ");

/** The pods with a seat on its way up or running: the line from the lead to each of them is lit. */
export const litPods = (team, states = {}) =>
  new Set(
    seatsOf(team)
      .filter(
        (s) =>
          s.id !== "lead" &&
          ["starting", "ready", "working", "prompt", "asked", "idle", "unknown"].includes(
            states[s.key],
          ),
      )
      .map((s) => s.pod),
  );

/**
 * The canvas's HTML: a card per seat (its role, its id, its one-line job, what it runs on and the public rig it came from), the pods,
 * and the lines from the lead. `states` maps a seat to waiting/starting/ready/failed; `fresh` marks seats the last change added;
 * `selected` is the seat whose details show beside the canvas; `parts` gives the jobs; `room` is the canvas's height, so a small team
 * sits in the middle of it.
 */
export function canvasHtml(
  team,
  { states = {}, fresh = new Set(), selected = "", parts = [], room = 0, diff = null } = {},
) {
  if (!seatsOf(team).length) return "";
  const lay = teamLayout(team);
  const off = Math.max(0, Math.round((room - lay.h) / 2) - 24);
  const lit = litPods(team, states);
  const card = (n, lead = false) => {
    const s = n.seat,
      st = states[s.key],
      mark = markOf(s.key, diff),
      job = parts.find((p) => p.agent === s.agent)?.job ?? "";
    return (
      `<button type="button" class="${esc(cardClass(s.key, { lead, states, fresh, selected, diff }))}" style="left:${n.x}px;top:${n.y + off}px;width:${C.w}px;height:${C.h}px" data-seat="${esc(s.key)}"${mark ? ` data-mark="${mark}"` : ""}>` +
      `<span class="ra-top"><span class="gc-name">${esc(seatName(s))}</span>` +
      `<span class="ra-st" data-st>${esc(mark ? MARK_WORD[mark] : st ? stateWord(st) : "")}</span></span>` +
      `<span class="ra-job">${esc(job)}</span>` +
      `<span class="ra-foot"><span class="ra-id">${esc(s.id)}</span><span class="ra-rt ${s.runtime === "codex" ? "codex" : "claude"}">${esc(RUNTIME_WORD[s.runtime] ?? s.runtime)}</span>` +
      `${s.from ? `<span class="ra-from">from ${esc(s.from)}</span>` : ""}</span></button>`
    );
  };
  return (
    `<div class="gc-content" style="width:${lay.w}px;height:${lay.h + 2 * off}px" data-w="${lay.w}" data-h="${lay.h + 2 * off}">` +
    `<svg class="gc-edges" width="${lay.w}" height="${lay.h + 2 * off}" aria-hidden="true"><g transform="translate(0 ${off})">` +
    lay.edges
      .map(
        (e) =>
          `<path d="${e.d}"></path><path class="lit${lit.has(e.pod) ? " on" : ""}" data-pod="${esc(e.pod)}" pathLength="1" d="${e.d}"></path>`,
      )
      .join("") +
    `</g></svg>` +
    lay.pods
      .map(
        (p) =>
          `<div class="ra-pod" style="left:${p.x}px;top:${p.y + off}px;width:${p.w}px;height:${p.h}px"><span class="gc-pod">${esc(p.label)}</span></div>`,
      )
      .join("") +
    (lay.lead ? card(lay.lead, true) : "") +
    lay.pods.flatMap((p) => p.nodes.map((n) => card(n))).join("") +
    `</div>`
  );
}

/** A team as a small picture (the first screen's cards): the same layout, its cards as blocks, the lead outlined. */
export function miniTeam(team) {
  const lay = teamLayout(team);
  const block = (n, lead) =>
    `<rect class="${lead ? "lead" : ""}" x="${n.x}" y="${n.y}" width="${C.w}" height="${C.h}" rx="14"></rect>` +
    `<rect class="ink" x="${n.x + 20}" y="${n.y + 26}" width="${C.w * 0.5}" height="12" rx="6"></rect>` +
    `<rect class="ink dim" x="${n.x + 20}" y="${n.y + 54}" width="${C.w * 0.72}" height="10" rx="5"></rect>`;
  return (
    `<svg class="mini" viewBox="0 0 ${lay.w} ${lay.h}" aria-hidden="true">` +
    lay.edges.map((e) => `<path d="${e.d}"></path>`).join("") +
    lay.pods
      .map(
        (p) =>
          `<rect class="pod" x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="18"></rect>`,
      )
      .join("") +
    (lay.lead ? block(lay.lead, true) : "") +
    lay.pods.flatMap((p) => p.nodes.map((n) => block(n, false))).join("") +
    `</svg>`
  );
}

/** The public rigs a first team starts from, in the order a person meets them, said for someone who has never run one. A rig the
 *  library doesn't have is left out; the Library lists every rig. */
export const STARTERS = Object.freeze([
  { rig: "starter", title: "Build and check", line: "One agent builds. Another checks the work." },
  {
    rig: "code-review",
    title: "Review code",
    line: "Two agents review the same change separately. The lead weighs what they find.",
  },
  {
    rig: "research",
    title: "Research a question",
    line: "One agent digs for evidence. Another turns it into a summary. A lead runs it.",
  },
  {
    rig: "pm",
    title: "Shape a feature",
    line: "A product manager leads a researcher and a builder, from idea to handoff.",
  },
  {
    rig: "factory",
    title: "Run a product team",
    line: "Lead, product, design, build, QA and two reviewers.",
  },
]);
/** A library rig as a person reads it: its spec's label, else the starter's title, else its name. */
export const rigTitle = (rig) =>
  rig?.team?.label || STARTERS.find((s) => s.rig === rig?.name)?.title || rig?.name || "";
export const starters = (library) =>
  STARTERS.flatMap((s) => {
    const rig = library?.rigs?.find((r) => r.name === s.rig);
    return rig && drawable(rig.team) ? [{ ...s, team: rig.team }] : [];
  });

/** The kernel is the rig every machine already runs for itself (its Advisor and Operator), not a team to start from: the Library
 *  lists it, without "Use this". */
export const KERNEL_WORDS =
  "The kernel runs this machine itself (its Advisor and Operator), so it isn't a rig to start from.";
export const startsFrom = (rigName) => rigName !== "kernel";

/** How many agents, and on what: { count: "4 agents", on: "3 on Claude Code, 1 on Codex" }. */
export function headcount(team) {
  const seats = seatsOf(team),
    codex = seats.filter((s) => s.runtime === "codex").length,
    claude = seats.length - codex;
  const of = [claude && `${claude} on Claude Code`, codex && `${codex} on Codex`].filter(Boolean);
  return {
    count: `${seats.length} ${seats.length === 1 ? "agent" : "agents"}`,
    on: of.join(", "),
  };
}

/** Whose sign-ins a team uses: "Claude", "Codex" or "Claude and Codex". */
export const signIns = (team) => {
  const r = new Set(seatsOf(team).map((s) => (s.runtime === "codex" ? "Codex" : "Claude")));
  return ["Claude", "Codex"].filter((x) => r.has(x)).join(" and ");
};

/** A length of time as a clock: 0:07, 1:32. */
export const clock = (ms) => {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * The team with one seat on the other runtime (the seat panel's "Runs on" choice), and its note ("QA (review) now runs on Claude
 * Code."), so a person with only one sign-in can still start any starter team. -> { team, note } or null when nothing changes.
 */
export function withRuntime(team, key, runtime) {
  if (!RUNTIME_WORD[runtime]) return null;
  const seat = seatsOf(team).find((s) => s.key === key);
  if (!seat || seat.runtime === runtime) return null;
  const pods = team.pods.map((p) =>
    p.id !== seat.pod
      ? p
      : { ...p, members: p.members.map((m) => (m.id === seat.id ? { ...m, runtime } : m)) },
  );
  return {
    team: { ...team, pods },
    note: `${seatName(seat)} (${seat.id}) now runs on ${RUNTIME_WORD[runtime]}.`,
  };
}

/** Studio's app list (/api/studio/apps) has Observatory, not archived: a running team then links to it, where the person watches it work. */
export const watchable = (r) =>
  Array.isArray(r?.apps) && r.apps.some((a) => a?.id === "observatory" && a.archived !== true);

/** What changed from one team to the next, in one line ("Added Independent reviewer (r2). Removed QA (qa)."), or "". */
export function changeNote(prev, next) {
  const before = new Map(seatsOf(prev).map((s) => [s.key, s])),
    after = new Map(seatsOf(next).map((s) => [s.key, s]));
  const say = (s) => `${seatName(s)} (${s.id})`;
  const added = [...after.values()].filter((s) => !before.has(s.key)),
    removed = [...before.values()].filter((s) => !after.has(s.key));
  const changed = [...after.values()].filter(
    (s) =>
      before.has(s.key) &&
      (before.get(s.key).agent !== s.agent || before.get(s.key).runtime !== s.runtime),
  );
  const out = [];
  if (added.length) out.push(`Added ${added.map(say).join(", ")}.`);
  if (removed.length) out.push(`Removed ${removed.map(say).join(", ")}.`);
  if (changed.length) out.push(`Changed ${changed.map(say).join(", ")}.`);
  if (!out.length && prev?.name !== next?.name && next?.name) out.push(`Named it ${next.name}.`);
  return out.join(" ");
}

/**
 * One drive op from the agent beside the app (the SDK's /api/drive; the newest op wins, so each carries the whole team):
 *   { op: "show-team", team, note? }  the team to draw; note is the agent's own line for this change
 *   { op: "use-rig", rig }            a public rig from the library, drawn as the team
 *   { op: "select", seat }            show this seat's details
 *   { op: "check" }                   say what's wrong with the team now
 *   { op: "propose", rig, team, reason: { line, evidence? }, id? }  a change to a running team, drawn as a diff until the person
 *                                     accepts it or says not now (the newest replaces the open one)
 * Starting is never a drive op: only the person's own click starts a team. -> { team?, note?, select?, check?, refused? }
 */
/** A team's design as one comparable string: its pods, their seats (agent and runtime) and its lines, in order. Names, labels,
 *  summaries and "from" notes aren't part of it. Two teams with the same key start the same seats. */
export const designKey = (t) =>
  JSON.stringify({
    pods: (t?.pods ?? []).map((p) => [
      p?.id,
      (p?.members ?? []).map((m) => [m?.id, m?.agent, m?.runtime]),
    ]),
    edges: (Array.isArray(t?.edges) ? t.edges : []).map((e) => [e?.from, e?.to, e?.kind]),
  });

/** Shaped enough to draw: pods as a list, each with its seats as a list (the rules themselves are the provider's check). */
export const drawable = (t) =>
  !!t &&
  typeof t === "object" &&
  Array.isArray(t.pods) &&
  t.pods.every(
    (p) =>
      p &&
      typeof p === "object" &&
      Array.isArray(p.members) &&
      p.members.every((m) => m && typeof m === "object"),
  );

export function applyOp(op, { library = null } = {}) {
  if (!op || typeof op !== "object") return { refused: "Not an op." };
  if (op.op === "show-team")
    return drawable(op.team)
      ? { team: op.team, note: typeof op.note === "string" ? op.note.slice(0, 200) : "" }
      : { refused: "show-team needs a team: pods, each with its members as a list." };
  if (op.op === "use-rig") {
    const rig = library?.rigs?.find((r) => r.name === op.rig);
    if (rig && !startsFrom(rig.name)) return { refused: KERNEL_WORDS };
    return rig
      ? { team: rig.team, note: `Based on ${rigTitle(rig)}.`, quiet: true }
      : { refused: `The library has no rig called ${String(op.rig ?? "")}.` };
  }
  if (op.op === "propose") {
    if (!drawable(op.team))
      return {
        refused: "propose needs the whole next team: pods, each with its members as a list.",
      };
    const line = typeof op.reason?.line === "string" ? op.reason.line.trim() : "";
    if (!line) return { refused: "propose needs one line saying why (reason.line)." };
    if (typeof op.rig !== "string" || !op.rig)
      return { refused: "propose names the running rig it changes (rig)." };
    return {
      propose: {
        rig: op.rig,
        proposal: {
          team: op.team,
          reason: { line: line.slice(0, 300), evidence: op.reason.evidence ?? [] },
          ...(op.id ? { id: String(op.id) } : {}),
        },
      },
    };
  }
  if (op.op === "select") return { select: String(op.seat ?? "") };
  if (op.op === "check") return { check: true };
  if (op.op === "start")
    return {
      refused:
        "Starting a rig is the person's own click, so the app doesn't take start from an agent.",
    };
  return { refused: `Unknown op ${String(op.op ?? "")}.` };
}

/** A time in the viewer's clock, in the product's format: "9:20 AM". */
const clockWords = (d) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
/** A moment relative to today, in the viewer's words: "today at 9:20 AM", "yesterday at …", "tomorrow at …", else "on 3 Jan". */
export function dayWords(iso, now = Date.now()) {
  const t = Date.parse(String(iso ?? ""));
  if (!Number.isFinite(t)) return "";
  const d = new Date(t),
    today = new Date(now);
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(d) - day(today)) / 86_400_000);
  if (diff === 0) return `today at ${clockWords(d)}`;
  if (diff === -1) return `yesterday at ${clockWords(d)}`;
  if (diff === 1) return `tomorrow at ${clockWords(d)}`;
  return `on ${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`;
}
/** When the architect last looked ("today at 9:20 AM"). */
export const lookedWhen = (iso, now = Date.now()) => dayWords(iso, now);

/**
 * The architect's card on the first screen: what it does and how to start it; once it runs, when it last looked and what it found,
 * with Talk to it and Look now. `arch` is GET /api/rig-architect/architect ({state: absent|stopped|running, needs, last}); `starting` while the
 * person's Start is under way; `said` is the last thing a click led to.
 */
/** Its first daily wake: a full day after it started ("Its first look is tomorrow at 9:20 AM"), or said plainly when that's unknown. */
function firstLook(startedAt, now) {
  const t = Date.parse(String(startedAt ?? ""));
  const at = Number.isFinite(t) ? t + 86_400_000 : NaN;
  return Number.isFinite(at) && at > now
    ? `Its first look is ${dayWords(new Date(at).toISOString(), now)}`
    : "Its first look is a day after it started";
}

export function architectCard(arch, { starting = false, said = "", now = Date.now() } = {}) {
  if (!arch?.ok) return "";
  // Its seat's own name, as Agents shows it.
  const head = `<h2>Architect</h2>`;
  const note = said ? `<p class="meta" role="status">${esc(said)}</p>` : "";
  // Starting: this page's own click, or a start already under way (another tab, or before a reload).
  if (starting || arch.state === "starting")
    return `<section class="arch">${head}<p>Starting Architect…</p>${note}</section>`;
  if (arch.state === "running") {
    const last = arch.last;
    const looked = last
      ? `<p>It looked ${esc(lookedWhen(last.at, now))}: ${esc(last.line)}</p>`
      : `<p>It looks at your rigs once a day. ${esc(firstLook(arch.startedAt, now))}; Look now asks it at once.</p>`;
    // As Agents says it: held for this machine's Claude sign-in, or waiting at a prompt in its conversation. It can't look until then.
    const held =
      arch.needs === "sign-in"
        ? `<p role="status">Architect needs this machine's Claude sign-in before it can look. <a href="/accounts" target="_top">Sign in from Sign-ins</a>, then Look now.</p>`
        : arch.needs === "prompt"
          ? `<p role="status">Architect is waiting at a prompt in its conversation. Talk to it to answer, then Look now.</p>`
          : "";
    return (
      `<section class="arch">${head}${held}${looked}` +
      // Its conversation in Agents, which every Studio has.
      `<div class="row"><a class="btn" href="/agents/${encodeURIComponent(arch.seat ?? "")}" target="_top">Talk to it</a><button class="btn" type="button" data-arch="look">Look now</button></div>${note}</section>`
    );
  }
  const what = `<p>Rig Architect's own agent. It looks at your rigs once a day, reads how each one's work moves, and suggests a change only when what happened gives a reason. Nothing changes until you accept it.</p>`;
  const how = `<p class="meta">It runs as its own rig on this machine, with this machine's Claude sign-in.</p>`;
  const go =
    arch.state === "stopped" || arch.failed
      ? `<button class="btn" type="button" data-arch="start">Start it again</button>`
      : `<button class="btn" type="button" data-arch="start">Start it</button>`;
  // Its last start ended without the rig up: why, in OpenRig's words, above Start it again.
  const failed = arch.failed?.why
    ? `<p role="status">Architect didn't start: ${esc(arch.failed.why)}</p>`
    : "";
  return `<section class="arch">${head}${failed}${what}${how}<div class="row">${go}</div>${note}</section>`;
}
