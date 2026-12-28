// Rig Architect's team model, and the pure steps between it and OpenRig: the parts it is built from, the rig spec it becomes, and
// what each seat's state reads as while it starts. No I/O here; rig-architect-server.mjs does the calls.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// A team is what the canvas draws and what the agent beside the app changes:
//   { name, label?, summary, pods: [{ id, label, members: [{ id, label?, agent, runtime, from }] }], edges: [{ from, to, kind }] }
// A team's label and a seat's label are the names a person reads ("Build and check", "Builder"); name and ids stay the addresses.
// Every member is one of the library's public agent specs (agent: its name), started with a runtime (claude-code or codex). `from`
// is the public rig the seat was taken from, shown on the canvas. It becomes a RigSpec 0.2 file (the format of Core's own library)
// whose agent_ref is the spec's absolute folder ("path:"), so the file starts from wherever it is saved.

export const RUNTIMES = Object.freeze(["claude-code", "codex"]);
/** The kinds of line OpenRig's rig spec takes (its public rigs use can_observe): any other is refused when the team starts. */
export const EDGE_KINDS = Object.freeze([
  "delegates_to",
  "spawned_by",
  "can_observe",
  "collaborates_with",
  "escalates_to",
]);
export const LIMITS = Object.freeze({
  pods: 8,
  membersPerPod: 8,
  seats: 16,
  edges: 40,
  summary: 300,
  label: 60,
});
export const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const ID = /^[a-z][a-z0-9-]{0,23}$/;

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

/** What's wrong with a team, as one-line reasons a page or an agent can act on ([] when it can be started). */
export function teamProblems(team, agents) {
  const out = [];
  if (!team || typeof team !== "object") return ["There is no team yet."];
  if (!NAME.test(String(team.name ?? "")))
    out.push(
      "The team's name must be lowercase letters, digits and dashes, starting with a letter (40 at most).",
    );
  if (
    team.summary != null &&
    (typeof team.summary !== "string" || team.summary.length > LIMITS.summary)
  )
    out.push(`The summary must be text of ${LIMITS.summary} characters at most.`);
  if (team.label != null && (typeof team.label !== "string" || team.label.length > LIMITS.label))
    out.push(`The team's label must be text of ${LIMITS.label} characters at most.`);
  const pods = Array.isArray(team.pods) ? team.pods : [];
  if (!pods.length) out.push("The team has no pods.");
  if (pods.length > LIMITS.pods) out.push(`A team has at most ${LIMITS.pods} pods.`);
  const seats = new Set();
  const podIds = new Set();
  for (const p of pods) {
    if (!ID.test(String(p?.id ?? ""))) {
      out.push(
        `A pod's id must be lowercase letters, digits and dashes (got "${String(p?.id ?? "")}").`,
      );
      continue;
    }
    if (podIds.has(p.id)) out.push(`Two pods are called "${p.id}".`);
    if (p.label != null && (typeof p.label !== "string" || p.label.length > LIMITS.label))
      out.push(`The pod "${p.id}"'s label must be text of ${LIMITS.label} characters at most.`);
    podIds.add(p.id);
    const members = Array.isArray(p.members) ? p.members : [];
    if (!members.length) out.push(`The pod "${p.id}" has no seats.`);
    if (members.length > LIMITS.membersPerPod)
      out.push(`The pod "${p.id}" has more than ${LIMITS.membersPerPod} seats.`);
    for (const m of members) {
      if (!ID.test(String(m?.id ?? ""))) {
        out.push(
          `A seat's id in "${p.id}" must be lowercase letters, digits and dashes (got "${String(m?.id ?? "")}").`,
        );
        continue;
      }
      const key = `${p.id}.${m.id}`;
      if (seats.has(key)) out.push(`Two seats are called "${key}".`);
      seats.add(key);
      if (m.label != null && (typeof m.label !== "string" || m.label.length > LIMITS.label))
        out.push(`"${key}"'s label must be text of ${LIMITS.label} characters at most.`);
      if (!agents.has(m.agent))
        out.push(`"${key}" names an agent the library doesn't have ("${String(m.agent ?? "")}").`);
      if (!RUNTIMES.includes(m.runtime))
        out.push(`"${key}" runs on ${RUNTIMES.join(" or ")} (got "${String(m.runtime ?? "")}").`);
    }
  }
  if (seats.size > LIMITS.seats) out.push(`A team has at most ${LIMITS.seats} seats.`);
  if (team.edges != null && !Array.isArray(team.edges))
    out.push("The team's lines between seats (edges) must be a list.");
  const edges = Array.isArray(team.edges) ? team.edges : [];
  if (edges.length > LIMITS.edges)
    out.push(`A team has at most ${LIMITS.edges} lines between seats.`);
  for (const e of edges) {
    if (!seats.has(e?.from) || !seats.has(e?.to))
      out.push(
        `A line joins a seat that isn't in the team (${String(e?.from)} → ${String(e?.to)}).`,
      );
    else if (e.from === e.to) out.push(`A line joins ${e.from} to itself.`);
    if (!EDGE_KINDS.includes(e?.kind))
      out.push(
        `A line's kind is one of ${EDGE_KINDS.join(", ")} (got "${String(e?.kind ?? "")}").`,
      );
  }
  return out;
}

/** JSON is valid YAML: every value is written as a JSON string, so nothing a person typed can change the file's shape. */
const q = (s) => JSON.stringify(String(s));

/** The RigSpec 0.2 text for a team. `agents` maps an agent's name to its spec folder (absolute); `cwd` is the folder every seat works
 *  in (the spec's own folder when none is given). Call teamProblems first.
 *  `rigLabel`: this Core takes a rig spec's top-level label (its library reports one), so the team's label is written too. */
export function teamToSpec(team, agents, cwd = ".", { rigLabel = false } = {}) {
  const lines = ['version: "0.2"', `name: ${q(team.name)}`];
  // The team's own label only where Core takes one: an older Core refuses a top-level label ("unknown key label"). Every Core
  // takes a seat's label.
  if (rigLabel && team.label) lines.push(`label: ${q(team.label)}`);
  if (team.summary) lines.push(`summary: ${q(team.summary)}`);
  lines.push("pods:");
  for (const p of team.pods) {
    lines.push(`  - id: ${q(p.id)}`, `    label: ${q(p.label || p.id)}`, "    members:");
    for (const m of p.members) {
      lines.push(
        `      - id: ${q(m.id)}`,
        ...(m.label ? [`        label: ${q(m.label)}`] : []),
        `        agent_ref: ${q(`path:${agents.get(m.agent)}`)}`,
        `        runtime: ${q(m.runtime)}`,
        '        profile: "default"',
        `        cwd: ${q(cwd)}`,
      );
    }
  }
  const edges = team.edges ?? [];
  lines.push(edges.length ? "edges:" : "edges: []");
  for (const e of edges)
    lines.push(`  - from: ${q(e.from)}`, `    to: ${q(e.to)}`, `    kind: ${q(e.kind)}`);
  return lines.join("\n") + "\n";
}

/** One line from a spec's summary: its first sentence, without the "Name agent —" lead some specs start with. */
export const oneLine = (s) => {
  const t = String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
  const first = (t.match(/^.*?[.!?](?=\s|$)/) ?? [t])[0];
  return first
    .replace(/^[^—–-]{1,40}\s[—–-]\s/, "")
    .replace(/^./, (c) => c.toUpperCase())
    .slice(0, 160);
};

/** An agent spec's folder from its file path. */
export const specDir = (file) => String(file ?? "").replace(/\/agent\.ya?ml$/, "");
/** A rig member's agent folder: its agent_ref resolved the way Core resolves it (local: against the rig file's folder; path: as is). */
export function memberDir(agentRef, rigFile) {
  const ref = String(agentRef ?? "");
  if (ref.startsWith("path:")) return ref.slice(5).replace(/\/+$/, "");
  if (!ref.startsWith("local:") || !String(rigFile ?? "").startsWith("/")) return "";
  const parts = String(rigFile).split("/").slice(0, -1);
  for (const seg of ref.slice(6).split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

/**
 * The parts: each public agent spec, with its one-line job, its folder (for agent_ref) and the public rigs that use it, from
 * `rig specs ls --kind agent --json` and each rig's `rig specs preview --json` (with `file`, its resolved path). "shared" is a
 * resource pack, not an agent.
 */
export function partsFrom(agentRows, rigPreviews) {
  const usedIn = new Map();
  for (const rig of rigPreviews) {
    for (const pod of rig.pods ?? []) {
      for (const m of pod.members ?? []) {
        const dir = memberDir(m.agentRef, rig.file);
        if (!dir) continue;
        const list = usedIn.get(dir) ?? [];
        list.push({ rig: rig.name, seat: `${pod.id}.${m.id}`, runtime: m.runtime });
        usedIn.set(dir, list);
      }
    }
  }
  return agentRows
    .filter(
      (a) =>
        a?.name &&
        a.name !== "shared" &&
        typeof a.resolvedSourcePath === "string" &&
        a.resolvedSourcePath.startsWith("/"),
    )
    .map((a) => {
      const dir = specDir(a.resolvedSourcePath);
      return { agent: a.name, job: oneLine(a.summary), dir, usedIn: usedIn.get(dir) ?? [] };
    })
    .sort((x, y) => y.usedIn.length - x.usedIn.length || x.agent.localeCompare(y.agent));
}

/** A public rig as a team the canvas can draw: each member names its library agent (found by folder through `parts`). */
/** A label cut to LIMITS.label UTF-16 units at a character boundary, so an emoji is never split into a lone surrogate. */
const cutLabel = (s) => {
  let out = "";
  for (const ch of s) {
    if (out.length + ch.length > LIMITS.label) break;
    out += ch;
  }
  return out;
};

export function rigAsTeam(rig, parts) {
  const byDir = new Map(parts.map((p) => [p.dir, p.agent]));
  return {
    name:
      String(rig.name ?? "team")
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, "-")
        .replace(/^[^a-z]+/, "")
        .slice(0, 40) || "team",
    ...(typeof rig.label === "string" && rig.label.trim()
      ? { label: cutLabel(rig.label.trim()) }
      : {}),
    summary: oneLine(rig.summary),
    pods: (rig.pods ?? []).map((p) => ({
      id: p.id,
      label: p.label || p.id,
      members: (p.members ?? []).map((m) => ({
        id: m.id,
        ...(typeof m.label === "string" && m.label.trim()
          ? { label: cutLabel(m.label.trim()) }
          : {}),
        agent: byDir.get(memberDir(m.agentRef, rig.file)) ?? "",
        runtime: m.runtime,
        // Shown on the card ("from Build and check"): the rig's own label when its spec has one.
        from: (typeof rig.label === "string" && rig.label.trim()) || rig.name,
      })),
    })),
    edges: (rig.edges ?? []).map((e) => ({ from: e.from, to: e.to, kind: e.kind })),
  };
}

/**
 * Where one seat is while its team starts, from `rig ps --nodes --rig <name> --json`'s row (sessionStatus, startupStatus):
 *   waiting  not launched yet (no row, or nothing running)
 *   starting its session runs and its startup isn't done
 *   ready    its startup finished
 *   failed   its startup failed, or the session ended
 */
export function seatState(row) {
  if (!row) return "waiting";
  const start = String(row.startupStatus ?? "").toLowerCase(),
    session = String(row.sessionStatus ?? "").toLowerCase();
  if (start === "failed" || ["exited", "failed", "dead"].includes(session)) return "failed";
  // Up, but waiting on the person (a provider sign-in, say): OpenRig marks it, even on a seat whose startup finished, and the
  // Studio's Agents says the same. Why: seatWhy.
  if (start === "attention_required" || row.needsAttention === true) return "attention";
  if (start === "ready") return "ready";
  if (session === "running" || start === "pending" || start === "starting") return "starting";
  return "waiting";
}

/** Why a seat needs the person, as one plain sentence. A provider sign-in, however OpenRig words it (a startup prompt, a resumed
 *  conversation's login refusal, or only the reason code agentActivity.reason), is named for the seat's runtime. Otherwise OpenRig's
 *  own first sentence, without its lead-in ("Startup requires attention:") or what follows a ";" (its recovery steps and commands
 *  for a terminal the person isn't in). Empty when there's nothing to say. */
export function seatWhy(row, runtime) {
  const e = typeof row?.latestError === "string" ? row.latestError : "";
  const signIn = `It isn't signed in to ${runtime === "codex" ? "Codex" : "Claude"} on this machine.`;
  if (
    /not logged in|logs? ?in|sign(ed|s)? ?in|credentials/i.test(e) ||
    row?.agentActivity?.reason === "provider_auth_error"
  )
    return signIn;
  // Core's readiness words ("Readiness timeout after 30s — harness did not become interactive…") mean the agent stopped at a question
  // in its terminal (such as Claude Code asking about a project's MCP server): said as that, with where to answer it.
  if (/readiness timeout|did not become interactive|not yet the active pane/i.test(e))
    return "It's stopped at a question in its terminal: open it in Agents to answer it.";
  const said = e
    .split(";")[0]
    .replace(/^(Startup|Harness launch) requires attention:\s*/, "")
    .trim();
  const first = said.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? said;
  return first.slice(0, 200);
}
