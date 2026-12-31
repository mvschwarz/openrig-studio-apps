// Context Architect's words and shaping, pure so tests can drive them: what an agent was told, by how it reached it, and the team's
// check said in OpenRig's own words. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// The wording follows Core's own "What it was told" tab (packages/studio/web/places/agents/told.mjs TWORDS), so the agent's page and
// this app say the same thing. Nothing here invents a finding or softens one: a gap and its message are OpenRig's, and a count is what
// the check returned.

/** How a piece reached the agent, Core's channels, in Core's order (told.mjs TWORDS.channels). */
export const CHANNELS = Object.freeze([
  ["guidance", "Instructions"],
  ["skills", "Skills"],
  ["resources", "Resources"],
  ["first-input", "First message"],
  ["pulled", "Told to read"],
]);

export const WORDS = Object.freeze({
  lead: "What each agent was told, and where it came from.",
  reading: "Reading your team…",
  noTeams: "There's no team on this machine yet. Start one, and its agents show here.",
  wholeTeam: "Whole team",
  pieces: (n) => `${n} ${n === 1 ? "piece" : "pieces"}`,
  notChecked: "Not checked yet",
  noGaps: "No gaps",
  gaps: (n) => `${n} ${n === 1 ? "gap" : "gaps"}`,
  checkTeam: "Check the team",
  checkAgain: "Check again",
  checking: "Checking…",
  checkWhy: "Finds anything an agent is told to read or use that isn't there.",
  lede: (name) =>
    `What reached ${name} when it started, in that order, and where each piece came from.`,
  readInFull: "Open its page",
  back: "Back to the list",
  lines: (a, b) => (a === b ? `line ${a}` : `lines ${a}–${b}`),
  readByName: "The agent reads this by name, when it needs it; its text isn't shown here.",
  truncated: "Shortened here; the agent gets it whole.",
  // The check's answer in a sentence (told.mjs found / clean, for a team).
  found: (n) =>
    n === 1
      ? "1 thing the team is told leads nowhere"
      : `${n} things the team is told lead nowhere`,
  clean: "Nothing the team is told leads nowhere.",
  allTold: (n) => (n === 2 ? "Both agents are told this." : `All ${n} agents are told this.`),
  someTold: (names) => `Told to ${names.join(", ")}.`,
  fix: "The fix",
  decide: "What to decide",
  seePiece: (n) => `See #${n}`,
  propose: "Put it in Needs you",
  proposing: "Putting it in Needs you…",
  waiting: "Waiting for you in Needs you →",
  waitingFor: (name) => `Waiting for ${name} in Needs you →`,
  fixed: (name, ownFile) =>
    `Fixed just now. ${name} ${ownFile ? "reads it at its next start" : "gets it when its rig is next brought up"}.`,
  whoDecides: "Who decides?",
  noPeople: "There's no one in People yet to decide it. Add yourself in People first.",
  notes: (n) => (n === 1 ? "1 note" : `${n} notes`),
  notesWhy:
    "Notes look wrong from this machine but may be right where they're meant (another machine's path).",
  routing: (passed, n) => `Sample tasks: ${passed} of ${n} reach the right skill.`,
  unreadableAgent: (why) => `Couldn't read what it was told: ${why}.`,
  bounded: (shown, of) => `Showing ${shown} of this team's ${of} agents.`,
  checkFailed: "The check couldn't run just now.",
});

/** When a repair takes effect, by Core's effectAt: the agent's own file at its next start, a block's source at the next rig up
 *  (told.mjs takesEffect). */
export function takesEffect(name, effectAt) {
  return effectAt === "next-start"
    ? `Accepting it changes the file. ${name} reads it for certain at its next start; until then its running session may still have the old line.`
    : `Accepting it changes the file. ${name} keeps what it started with until its rig is brought back up (rig up --existing), which writes the change in; an in-place restart keeps the old text.`;
}

/** An agent's name: its spec label where the team gives one, else its logical id, else its session name. */
export const agentName = (a) => a?.displayName || a?.logicalId || a?.session || "An agent";

/** The pieces by how they reached the agent, in Core's order, each group only where it has something (told.mjs toldGroups). */
export function groupsOf(pieces) {
  const list = Array.isArray(pieces) ? pieces : [];
  return CHANNELS.map(([key, label]) => ({
    key,
    label,
    items: list.filter((p) => p.channel === key),
  })).filter((g) => g.items.length);
}

/** One agent's part of the last check, or null when the team hasn't been checked (never "No gaps" before a check). */
export function seatCheck(check, session) {
  if (!check?.ok) return null;
  return check.seats.find((s) => s.seat?.session === session) ?? null;
}

/** An agent row's status: "Not checked yet", "No gaps" or "N gaps". tone: idle | ok | gap. */
export function statusOf(check, session) {
  const s = seatCheck(check, session);
  if (!s) return { words: WORDS.notChecked, tone: "idle" };
  return s.counts.gaps > 0
    ? { words: WORDS.gaps(s.counts.gaps), tone: "gap" }
    : { words: WORDS.noGaps, tone: "ok" };
}

/**
 * The team's findings, each said once: a finding's id names its agent, but a repair's id is only the file and the line change, so a bad
 * line in a file the whole team reads comes back once per agent with one repair id. Those group into one entry that names who's told
 * it. Without a repair, the same message about the same reference groups the same way. Gaps first (those with a fix first), then notes.
 * -> [{ key, severity, message, decide?, repair?, agents: [{ session, findingId, piece }] }]
 */
export function teamFindings(check) {
  if (!check?.ok) return [];
  const by = new Map();
  for (const s of check.seats)
    for (const f of s.findings) {
      const key = f.repair?.id
        ? `r:${f.repair.id}`
        : `m:${f.severity}:${f.kind}:${f.ref}:${f.message}`;
      const e = by.get(key) ?? {
        key,
        severity: f.severity,
        kind: f.kind,
        message: f.message,
        ...(f.decide ? { decide: f.decide } : {}),
        ...(f.repair ? { repair: f.repair } : {}),
        ...(f.at ? { at: f.at } : {}),
        agents: [],
      };
      e.agents.push({ session: s.seat.session, findingId: f.id, piece: f.piece });
      by.set(key, e);
    }
  const rank = (e) => (e.severity === "gap" ? (e.repair ? 0 : 1) : 2);
  return [...by.values()].sort((a, b) => rank(a) - rank(b));
}

/** Who a grouped finding is told to: "All 3 agents are told this." when it's every agent checked, else their names. */
export function toldTo(entry, check, nameOf) {
  const n = check?.ok ? check.seats.length : 0;
  if (entry.agents.length > 1 && entry.agents.length === n) return WORDS.allTold(n);
  return entry.agents.length > 1 ? WORDS.someTold(entry.agents.map((a) => nameOf(a.session))) : "";
}

/** The check's answer in one sentence: what leads nowhere and how many have a one-line fix, or that nothing does. */
export function checkSentence(check) {
  const entries = teamFindings(check).filter((e) => e.severity === "gap");
  if (!check?.ok) return "";
  if (!entries.length) return WORDS.clean;
  const fixable = entries.filter((e) => e.repair).length;
  return `${WORDS.found(entries.length)}${fixable ? `; ${fixable === 1 ? "1 has a one-line fix" : `${fixable} have a one-line fix`}` : ""}.`;
}

/** The sample tasks' line for one agent, or "" when it has none. */
export function routingLine(seat) {
  const cases = seat?.routing?.cases ?? [];
  return cases.length ? WORDS.routing(cases.filter((c) => c.pass).length, cases.length) : "";
}

/** A one-line fix as the line now and the line after, without the patch's own header (told.mjs diffLines). */
export const diffLines = (diff) =>
  String(diff ?? "")
    .trimEnd()
    .split("\n")
    .filter((l) => l && !/^(--- |\+\+\+ |@@ )/.test(l));

/** The gaps marked on one agent's pieces: piece order -> the finding entries about it (from the one check answer). */
export function marksFor(check, session) {
  const out = new Map();
  for (const e of teamFindings(check)) {
    if (e.severity !== "gap") continue;
    for (const a of e.agents)
      if (a.session === session && Number.isInteger(a.piece?.order))
        out.set(a.piece.order, [...(out.get(a.piece.order) ?? []), e]);
  }
  return out;
}

/** Which line of a piece's text a finding sits on (0-based), when the finding names the piece's own file and a line inside it. */
export function lineInPiece(piece, at) {
  if (!piece?.lines || !at || at.file !== piece.file || !Number.isInteger(at.line)) return -1;
  const i = at.line - piece.lines.start;
  return i >= 0 && at.line <= piece.lines.end ? i : -1;
}

/** Where a piece sits: its file's last two parts and its lines ("bakery/CLAUDE.md, lines 1–40"). */
export function pieceWhere(p) {
  if (!p?.file) return "";
  const name = String(p.file).split("/").filter(Boolean).slice(-2).join("/");
  return p.lines ? `${name}, ${WORDS.lines(p.lines.start, p.lines.end)}` : name;
}

/** A failed read, said once: the provider's own reason when it gives one in words. */
export function unreadableWords(r) {
  if (!r) return "";
  if (r.reason === "older-core" || r.reason === "no-rig-cli" || r.reason === "bad-request")
    return r.detail ?? "";
  return r.said ? `${r.detail}: ${r.said}` : (r.detail ?? "it couldn't be read");
}

/** Who a repair waits for: the person picked in People when the Studio names one and they're in OpenRig's people, else the only
 *  person, else nobody yet (the page asks). -> { pick: id | null, choose: boolean } */
export function whoDecides(people, pick = null) {
  const list = Array.isArray(people) ? people : [];
  if (pick && list.some((p) => p.id === pick)) return { pick, choose: list.length > 1 };
  if (list.length === 1) return { pick: list[0].id, choose: false };
  return { pick: null, choose: list.length > 1 };
}

/** The agents in the list's order: the team's lead first (a seat whose logical id's member is "lead"), then as the team lists them. */
export function leadFirst(agents) {
  const list = Array.isArray(agents) ? [...agents] : [];
  const isLead = (a) => /(^|\.)lead$/.test(String(a?.logicalId ?? ""));
  return [...list.filter(isLead), ...list.filter((a) => !isLead(a))];
}

/** The agent's own page in the Studio, on its "What it was told" tab (Core's route /agents/<address>?tab=told). */
export const toldHref = (session) => `/agents/${encodeURIComponent(session)}?tab=told`;
