// Herdr's page, the pure parts: which rigs to offer, where each pane goes in Core's plan, what to call each agent, why a pane can't
// take typing, the address (#rig=…&seat=…) and the drive ops an agent beside the app sends. No DOM here (the page and the tests share it).
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.

export const W = Object.freeze({
  title: "Herdr",
  pickRig: "Pick a rig to see its agents' terminals.",
  noRigs:
    "No rig is running on this machine yet. Start one from Agents or Rig Architect, and its agents' terminals show here.",
  rigQuiet: (rig) =>
    `None of ${rig}'s agents is running right now, so there's no terminal to show. Start them from Agents.`,
  loading: "Reading this rig's terminals…",
  unread: "Core's layout for this rig couldn't be read just now.",
  again: "Try again",
  noTerminals: "This Studio shows agents' terminals only on the machine that runs them.",
  noLive: (name) =>
    `This Studio doesn't show ${name}'s terminal live here. Open its page to read what it's doing.`,
  notRunning: (name) =>
    `${name} isn't running, so there's no terminal to show. It shows here once it starts again.`,
  watch: "Watch",
  type: "Type",
  open: "Open its page",
  page: (n, of) => `Page ${n} of ${of}`,
  absent: (names) =>
    `Not shown: ${names}. ${names.includes(",") ? "They have" : "It has"} no live terminal right now.`,
  remote: "On another machine: open its page to watch it.",
  blank: "",
  connecting: "Connecting…",
  down: (name) => `${name}'s terminal closed.`,
  never: (name) => `${name}'s terminal didn't open.`,
  reconnect: "Reconnect",
  watching: (name) => `You're watching ${name}. Choose Type to type into it.`,
  quit: (name) =>
    `${name} stopped, so typing stopped. Its terminal shows here again once it starts.`,
  plain: (name) =>
    `${name} is a plain terminal, not an agent, so this Studio doesn't open it here.`,
  // Why a pane can't take typing, said where Type would be.
  typeOff: {
    gone: (name) => `${name} is at its shell, so this Studio doesn't type into it.`,
    unknown: (name) =>
      `This Studio can't tell yet whether ${name} is at its shell, so it doesn't type into it.`,
    readOnly: (name) => `${name}'s terminal is view-only here.`,
    off: () => "This Studio watches agents' terminals; it doesn't type into them.",
  },
  team: "Open Herdr",
  teamLine: "Your agents' terminals in Herdr, on this machine.",
  nothing: "This Studio doesn't offer agents' terminals yet.",
});

/** What to do with a pane now that the Studio's agent list was read again: "quit" when it was typing and its agent no longer runs (back to
 *  Watch, saying why), "restart" when it has no live terminal and its agent runs again (draw it again, so it reconnects), else "". */
export function paneNext({ typing = false, live = false, running = false } = {}) {
  if (typing && !running) return "quit";
  if (!live && running) return "restart";
  return "";
}

/** The rigs this machine runs, as Herdr names its workspaces (by rig name), each with how many agents and how many are running. */
export function rigsOf(agents) {
  const by = new Map();
  for (const a of Array.isArray(agents) ? agents : []) {
    if (!a || typeof a.rig !== "string" || !a.rig || a.about?.thisMachine === false) continue;
    const r = by.get(a.rig) ?? { rig: a.rig, agents: 0, running: 0 };
    r.agents++;
    if (a.state === "running") r.running++;
    by.set(a.rig, r);
  }
  return [...by.values()].sort((x, y) => x.rig.localeCompare(y.rig));
}

/** Where each leaf of one page's split tree goes, as fractions of the page: [{ x, y, w, h, node }], in reading order. */
export function rectsOf(root, box = { x: 0, y: 0, w: 1, h: 1 }, depth = 0) {
  if (!root || typeof root !== "object" || depth > 40) return [];
  if (root.type !== "split") return [{ ...box, node: root }];
  const r = Number.isFinite(root.ratio) && root.ratio > 0 && root.ratio < 1 ? root.ratio : 0.5;
  const [a, b] =
    root.direction === "right"
      ? [
          { ...box, w: box.w * r },
          { ...box, x: box.x + box.w * r, w: box.w * (1 - r) },
        ]
      : [
          { ...box, h: box.h * r },
          { ...box, y: box.y + box.h * r, h: box.h * (1 - r) },
        ];
  return [...rectsOf(root.first, a, depth + 1), ...rectsOf(root.second, b, depth + 1)];
}

/** One page's panes (no blanks), in reading order: the phone shows one at a time from this list. */
export const panesOf = (page) =>
  rectsOf(page?.root)
    .map((r) => r.node)
    .filter((n) => n?.type === "pane" && n.seat);

/** An agent as Studio names it (the roster's name), else the seat's own name before the @. */
export function nameOf(seat, agents) {
  const a = (Array.isArray(agents) ? agents : []).find((x) => x?.id === seat);
  return a?.name || String(seat ?? "").split("@")[0] || String(seat ?? "");
}

/** The page holding a seat (0 when it isn't in the plan). */
export const pageOf = (layout, seat) =>
  Math.max(
    0,
    (layout?.pages ?? []).findIndex((p) => panesOf(p).some((n) => n.seat === seat)),
  );

/** Why this pane can't take typing, or "" when it can. `info` is the Studio's /terminal answer; `pane` is the plan's leaf. */
export function typeWhy(info, pane, name) {
  if (pane?.readOnly) return W.typeOff.readOnly(name);
  if (info?.typing === "gone") return W.typeOff.gone(name);
  if (info?.typing === "unknown") return W.typeOff.unknown(name);
  if (info?.type !== true) return W.typeOff.off();
  return "";
}

/** The address: #rig=<name>&seat=<seat>&page=<n>, read leniently (a missing part is ""; a missing or odd page is null, so it's told
 *  apart from page 1). */
export function routeOf(hash) {
  const q = new URLSearchParams(String(hash ?? "").replace(/^#/, ""));
  const page = Number(q.get("page"));
  return {
    rig: q.get("rig") ?? "",
    seat: q.get("seat") ?? "",
    page: q.has("page") && Number.isInteger(page) && page > 0 ? page - 1 : null,
  };
}

/** What an address change asks of the page shown at `at` ({ rig, seat, page }): another rig or seat -> { rig, seat, page } (an explicit
 *  seat decides its own page, so its page is null); the same rig with only a page -> { page }; else null. */
export function hashMove(route, at) {
  if (!route?.rig) return null;
  if (route.rig !== at.rig || (route.seat && route.seat !== at.seat))
    return { rig: route.rig, seat: route.seat, page: route.seat ? null : route.page };
  if (!route.seat && route.page !== null && route.page !== at.page) return { page: route.page };
  return null;
}
export const hashOf = ({ rig = "", seat = "", page = 0 } = {}) =>
  "#" +
  new URLSearchParams({
    ...(rig ? { rig } : {}),
    ...(seat ? { seat } : {}),
    ...(page ? { page: String(page + 1) } : {}),
  }).toString();

/** Which of the plan's seats changed between two reads: the panes to rebuild (others keep their live terminal). */
export function changedSeats(before, after) {
  const seats = (l) => new Set((l?.pages ?? []).flatMap(panesOf).map((n) => n.seat));
  const a = seats(before),
    b = seats(after);
  return { added: [...b].filter((s) => !a.has(s)), removed: [...a].filter((s) => !b.has(s)) };
}

/**
 * The drive ops an agent beside the app sends (the Studio's drive channel, surface "herdr"). Showing and focusing only: an agent never
 * types into another agent's terminal through this app.
 *   { op: "show-rig", rig }        that rig's terminals
 *   { op: "focus", seat }          that agent's pane, large (its rig and page first)
 *   { op: "watch", seat }          back to watching it
 * -> { rig?, seat?, focus?, refused? }
 */
export function applyOp(op, { rigs = [], agents = [] } = {}) {
  if (!op || typeof op !== "object") return { refused: "Not an op." };
  const known = (r) => rigs.some((x) => x.rig === r);
  // A seat is one of this machine's agents on that rig (the Studio's list), never just a name whose rig exists.
  const here = (seat, rig) =>
    (Array.isArray(agents) ? agents : []).some(
      (a) => a?.id === seat && a.rig === rig && a.about?.thisMachine !== false,
    );
  if (op.op === "show-rig")
    return known(op.rig)
      ? { rig: op.rig }
      : { refused: `No rig called ${String(op.rig ?? "")} runs on this machine.` };
  if (op.op === "focus" || op.op === "watch") {
    const seat = String(op.seat ?? ""),
      rig = seat.split("@")[1] ?? "";
    if (!seat || !known(rig) || !here(seat, rig))
      return { refused: `No agent called ${seat} runs on this machine.` };
    return { rig, seat, focus: op.op === "focus" };
  }
  if (op.op === "type") return { refused: "Only the person types into an agent's terminal here." };
  return { refused: `Unknown op ${String(op.op ?? "")}.` };
}
