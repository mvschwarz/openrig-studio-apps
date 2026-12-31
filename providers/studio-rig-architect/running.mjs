// A running team in Rig Architect: drawn as it runs, and changed only by a proposal the person accepts. A proposal is the whole next
// team; Accept turns the difference into Core's own verbs (`rig add` a seat to a pod, `rig expand` a new pod, `rig remove` a seat with
// its open work handed to a teammate), runs them in order, and records the change as a version that Undo reverses the same way.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import fs from "node:fs";
import path from "node:path";

const RUNTIMES = new Set(["claude-code", "codex"]);
export const ID = /^[a-z][a-z0-9-]{0,39}$/;
export const PROPOSAL_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A pod or member id the canvas can carry, from Core's own (which may have other characters). */
export const idOf = (raw, fallback) =>
  ID.test(raw)
    ? raw
    : String(raw ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, "-")
        .replace(/^[^a-z]+/, "") || fallback;
/** The rig as it runs, as one comparable string: its seats' keys, sorted. A proposal keeps the one it was made against, and Accept is
 *  refused when the rig has changed since (a seat added or removed by hand would otherwise be undone by the proposal). */
export const rigKey = (seats) =>
  (seats ?? [])
    .map((s) => keyOf(s?.logicalId))
    .filter(Boolean)
    .sort()
    .join(",");

/** A live seat's canvas key ("<pod>.<member>") from its Core logical id. */
export const keyOf = (logicalId) => {
  const [pod, member] = String(logicalId ?? "").split(".");
  return pod && member ? `${idOf(pod, "pod")}.${idOf(member, "seat")}` : "";
};

/**
 * A running team as the canvas draws it, from its live seats (the reader's team()): its pods, each seat by its member id and its
 * spec's label, what it runs on, and its state now. Drawn as it runs, never started from here. -> { name, pods, edges, running, states }
 * @param {string} rig @param {any[]} seats
 */
export function canvasOfRunning(rig, seats) {
  const pods = new Map(),
    states = {};
  for (const s of Array.isArray(seats) ? seats : []) {
    const key = keyOf(s?.logicalId);
    if (!key) continue;
    const [podId, memberId] = key.split(".");
    if (!pods.has(podId))
      pods.set(podId, { id: podId, label: String(s.logicalId).split(".")[0], members: [] });
    pods.get(podId).members.push({
      id: memberId,
      agent: s.displayName || String(s.logicalId).split(".")[1],
      ...(RUNTIMES.has(s.runtime) ? { runtime: s.runtime } : {}),
    });
    states[key] = s.state?.kind ?? "unknown";
  }
  return { name: rig, pods: [...pods.values()], edges: [], running: true, states };
}

/**
 * A running rig's backups marked on its canvas (a standby step's `backups`, as the provider's backupsOf gives them): each backup's member
 * names the seat it backs up (`backupFor`), a pod of only backups is `standby`, and a backup that isn't running reads `standby`, not
 * `unknown`: the page draws it greyed, "Standing by", until its owner is gone and it's handed the work. An owner the person stopped on
 * purpose with work waiting is marked `stoppedWaiting`: its backup doesn't take that work, and the card says why nothing moves.
 * Pure; returns a new team.
 * @param {any} team canvasOfRunning's team @param {{ backup: string, ownerKey: string }[]} backups
 * @param {any[]} [seats] the live seats (run-signals seatOf), for an owner stopped with work waiting
 */
export function markBackups(team, backups = [], seats = []) {
  const rig = String(team?.name ?? "");
  // Matched by the whole address (<pod>-<member>@<rig>), never by splitting at a dash: a pod id may hold one ("backup-2").
  const of = new Map(
    (Array.isArray(backups) ? backups : [])
      .filter((b) => typeof b?.backup === "string" && typeof b?.ownerKey === "string")
      .map((b) => [b.backup, b.ownerKey]),
  );
  if (!of.size) return team;
  const owners = new Set(of.values());
  const live = new Map(
    (Array.isArray(seats) ? seats : []).map((s) => [String(s?.logicalId ?? ""), s]),
  );
  const states = { ...(team?.states ?? {}) };
  const pods = (team?.pods ?? []).map((p) => {
    const members = (p.members ?? []).map((m) => {
      const key = `${p.id}.${m.id}`;
      const owner = of.get(`${p.id}-${m.id}@${rig}`);
      if (!owner) {
        const s = live.get(key);
        return owners.has(key) && s?.state?.stopped && Number(s?.work?.assigned) > 0
          ? { ...m, stoppedWaiting: true }
          : m;
      }
      if (!states[key] || states[key] === "unknown" || states[key] === "offline")
        states[key] = "standby";
      return { ...m, backupFor: owner };
    });
    return members.length && members.every((m) => m.backupFor)
      ? { ...p, members, standby: true }
      : { ...p, members };
  });
  // The backups' pod beside its owners, after them (Core lists pods in its own order).
  pods.sort((x, y) => Number(!!x.standby) - Number(!!y.standby));
  return { ...team, pods, states };
}

const seatsOf = (team) =>
  (team?.pods ?? []).flatMap((p) =>
    (p?.members ?? []).map((m) => ({ ...m, pod: p.id, key: `${p.id}.${m.id}` })),
  );

/** What a proposal changes against the team now (the same rule as the page's teamDiff): added, removed, moved (same member and agent,
 *  another pod). -> { added: Set, removed: Set, moved: Map<newKey, oldKey> } */
export function diffKeys(now, next) {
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

/**
 * Where a seat's agent comes from, as a member fragment's agent_ref: a copied seat's own ref when it's a path (a team Rig Architect
 * started, or one built from the library); a library agent by its name; or the agent spec Core resolved for it, when Core lists that
 * spec. A `local:` ref is relative to its team's own spec file, which Core doesn't say where it is: null, with why.
 * @param {{ agentRef?: string|null, specName?: string|null }} seat @param {Map<string,string>} agents library agent -> folder
 * @param {Map<string,string>} specs agent spec name -> folder
 */
export function agentRefOf(seat, agents, specs) {
  const ref = String(seat?.agentRef ?? "");
  if (ref.startsWith("path:")) return { ref };
  if (seat?.specName && specs.has(seat.specName))
    return { ref: `path:${specs.get(seat.specName)}` };
  return {
    ref: null,
    why: "its agent is defined beside its rig's own spec, which Rig Architect can't read",
  };
}

/**
 * The steps that take the running team to the proposal's team, in the order they run: seats added (and moves' new places) first, then
 * seats removed, each with its open work handed to a teammate that stays. -> { ok: true, steps } or { ok: false, why }
 * A step: { verb: "add", pod, member: <fragment>, key, session } | { verb: "remove", logicalId, key, session, fallback, restore }
 * | { verb: "expand", pod, keys, sessions } | { verb: "standby", pod, keys, sessions, backups: [{ backup, owner }] }: a new pod of backups
 * (the proposal's pod with `standby: true`, each member naming the seat it backs up, `backupFor`), made without starting them.
 * @param {{ rig: string, rigId: string, now: any, next: any, seats: any[], agents: Map<string,string>, specs: Map<string,string> }} p
 */
export function planSteps({ rig, rigId, now, next, seats, agents, specs }) {
  const live = new Map((seats ?? []).map((s) => [keyOf(s.logicalId), s]));
  if (!seatsOf(next).length)
    return { ok: false, why: "A rig keeps at least one seat: a proposal can't remove them all." };
  const d = diffKeys(now, next);
  const will = new Map(seatsOf(next).map((s) => [s.key, s]));
  // A canvas pod's Core namespace: its seats' own (the canvas may have had to change the id).
  const nsOf = new Map(
    [...live].map(([k, s]) => [k.split(".")[0], String(s.logicalId).split(".")[0]]),
  );
  const steps = [];
  const fragmentFor = (key, m, from) => {
    const pod = key.split(".")[0];
    const like = from ?? (m.copyOf || m.backupFor ? live.get(m.copyOf || m.backupFor) : null);
    let ref = null,
      why = "";
    if (like) ({ ref, why = "" } = agentRefOf(like, agents, specs));
    else if (agents.has(m.agent)) ref = `path:${agents.get(m.agent)}`;
    else why = `${m.agent || m.id} isn't an agent in the library`;
    if (!ref) return { why: `${m.label || m.id} can't be added: ${why}.` };
    // The folder the pod's seats work in (a new pod: the team's first seat's).
    const cwd =
      like?.cwd ??
      [...live].find(([k]) => k.startsWith(`${pod}.`))?.[1]?.cwd ??
      [...live.values()][0]?.cwd ??
      ".";
    return {
      member: {
        id: m.id,
        ...(m.label ? { label: m.label } : {}),
        agent_ref: ref,
        // Its own runtime: the one named, the copied seat's, else the library agent's own default (qa says codex). Never
        // claude-code by default: that starts a Claude seat on this machine's Claude sign-in for an agent that declares another.
        runtime: m.runtime ?? like?.runtime ?? defaultRuntimeOf(ref) ?? "claude-code",
        profile: like?.profile ?? "default",
        // The copied seat's pinned model (on the same runtime): without it a copy of a Haiku seat starts on the runtime's default model.
        ...(like?.modelPin && (m.runtime ?? like.runtime) === like.runtime
          ? { model: like.modelPin }
          : {}),
        cwd,
      },
    };
  };
  for (const key of [...d.added, ...d.moved.keys()]) {
    const m = will.get(key);
    if (!ID.test(m.id) || !ID.test(m.pod))
      return { ok: false, why: `${key} isn't a name Core takes for a seat.` };
    // A backup stays down until its owner is gone, so it goes in a new pod of backups (made without starting), never into a running pod.
    const standby = !!(next.pods ?? []).find((p) => p.id === m.pod)?.standby;
    if (m.backupFor && !live.has(m.backupFor))
      return {
        ok: false,
        why: `${m.label || m.id} backs up ${m.backupFor}, which isn't running in this rig.`,
      };
    // Its owner must stay too: a backup for a seat this same change removes could never take over.
    if (m.backupFor && !will.has(m.backupFor))
      return {
        ok: false,
        why: `${m.label || m.id} backs up ${m.backupFor}, which this change removes, so it could never take over. Keep ${m.backupFor}, or leave the backup out.`,
      };
    if ((m.backupFor && (!standby || nsOf.has(m.pod))) || (standby && !m.backupFor))
      return {
        ok: false,
        why: "A backup goes in a new pod of backups (standby), naming the seat it backs up, so it stays down until its owner is gone.",
      };
    const f = fragmentFor(key, m, d.moved.has(key) ? live.get(d.moved.get(key)) : null);
    if (f.why) return { ok: false, why: f.why };
    steps.push({
      verb: "add",
      pod: nsOf.get(m.pod) ?? m.pod,
      member: f.member,
      key,
      session: `${nsOf.get(m.pod) ?? m.pod}-${m.id}@${rig}`,
      newPod: !nsOf.has(m.pod),
      // Where its work goes if it's undone: a teammate in its pod, else the team's lead.
      undoTo:
        [...live].find(([k]) => k.startsWith(`${m.pod}.`))?.[1]?.session ??
        [...live].find(([k]) => k.endsWith(".lead"))?.[1]?.session ??
        null,
    });
  }
  // Seats for a pod the team doesn't have yet come as one new pod (`rig expand`), not one by one. A pod of backups (`standby`) is made
  // without starting them (`rig import --materialize-only`): each backup stays down until the provider hands it its owner's work.
  const fresh = steps.filter((x) => x.newPod);
  for (const pod of new Set(fresh.map((x) => x.pod))) {
    const its = fresh.filter((x) => x.pod === pod);
    const spec = (next.pods ?? []).find((p) => p.id === pod);
    const label = spec?.label || pod;
    if (spec?.standby) {
      const backups = [];
      for (const x of its) {
        const m = will.get(x.key);
        const owner = live.get(m.backupFor);
        if (!owner)
          return {
            ok: false,
            why: `${m.label || m.id} backs up ${m.backupFor || "no seat"}, which isn't running in this rig.`,
          };
        backups.push({ backup: x.session, owner: owner.session, ownerKey: m.backupFor });
      }
      steps.splice(steps.indexOf(its[0]), its.length, {
        verb: "standby",
        pod: { id: pod, label, members: its.map((x) => ({ ...x.member, cold_start: true })) },
        keys: its.map((x) => x.key),
        sessions: its.map((x) => x.session),
        backups,
        rigId,
      });
      continue;
    }
    steps.splice(steps.indexOf(its[0]), its.length, {
      verb: "expand",
      pod: { id: pod, label, members: its.map((x) => x.member) },
      keys: its.map((x) => x.key),
      sessions: its.map((x) => x.session),
      undoTo: its[0].undoTo,
    });
  }
  const gone = new Set([...d.removed, ...d.moved.values()]);
  // Seats that stay, running ones first: open work goes to a seat that can take it, not to one that has exited.
  const up = (s) => s?.state?.kind !== "offline";
  const stays = [...live]
    .filter(([k]) => !gone.has(k))
    .sort((a, b) => Number(up(b[1])) - Number(up(a[1])));
  for (const key of gone) {
    const s = live.get(key);
    if (!s) return { ok: false, why: `${key} isn't running, so it can't be removed.` };
    const movedTo = [...d.moved].find(([, from]) => from === key)?.[0];
    const pod = key.split(".")[0];
    // Its open work goes to: its new place (a move), else a teammate in its pod, else the team's lead, else any seat that stays.
    // Its new place for a move; else, among seats that stay and are running: a teammate in its pod, the lead, any; only then a seat
    // that isn't running (in that same order).
    const pick = (running) => {
      const ok = stays.filter(([, x]) => !running || up(x));
      return (
        ok.find(([k]) => k.startsWith(`${pod}.`))?.[1]?.session ??
        ok.find(([k]) => k.endsWith(".lead"))?.[1]?.session ??
        ok[0]?.[1]?.session ??
        null
      );
    };
    const fallback = movedTo ? sessionAt(steps, movedTo) : (pick(true) ?? pick(false));
    const { ref } = agentRefOf(s, agents, specs);
    const name = s.displayName ? `${s.displayName} (${key.split(".")[1]})` : key;
    if (!fallback) return { ok: false, why: `${name}'s open work would have nowhere to go.` };
    // Undo puts a removed seat back from what it was: one whose agent can't be found again couldn't come back, so it isn't removed.
    if (!ref)
      return {
        ok: false,
        why: `${name} couldn't be started again afterwards (its agent is defined beside its rig's own spec), so Undo couldn't put it back. Propose without removing it.`,
      };
    steps.push({
      verb: "remove",
      rigId,
      logicalId: s.logicalId,
      key,
      session: s.session,
      fallback,
      // No seat of its pod stays: Undo brings the pod back as a whole (`rig expand`).
      podGone:
        !stays.some(([k]) => k.startsWith(`${pod}.`)) && !seatsOf(next).some((x) => x.pod === pod),
      // Enough to start it again (Undo): its own fragment, when its agent can be found again.
      restore: ref
        ? {
            pod: String(s.logicalId).split(".")[0],
            member: {
              id: String(s.logicalId).split(".")[1],
              ...(s.displayName ? { label: s.displayName } : {}),
              agent_ref: ref,
              runtime: s.runtime ?? "claude-code",
              profile: s.profile ?? "default",
              // Its pinned model, so Undo starts it on the model it ran on.
              ...(s.modelPin ? { model: s.modelPin } : {}),
              cwd: s.cwd ?? ".",
            },
          }
        : null,
    });
  }
  // A pod none of whose seats stays is taken away too (Core keeps an emptied pod, and a pod by that name couldn't be made again).
  for (const pod of new Set(
    steps.filter((x) => x.verb === "remove" && x.podGone).map((x) => x.restore?.pod),
  ))
    if (pod) steps.push({ verb: "shrink", rigId, pod, key: pod });
  return { ok: true, steps };
}

/** The session a planned step gives a seat's key: an added seat's own, or its place in a new pod. */
const sessionAt = (steps, key) => {
  for (const x of steps) {
    if (x.key === key) return x.session;
    const i = x.keys?.indexOf(key) ?? -1;
    if (i > -1) return x.sessions[i];
  }
  return null;
};

/** The steps that put a change back, in reverse: an added seat removed (its work back to where it would have gone), a removed seat
 *  added again from its saved fragment. A removed seat whose agent couldn't be found again can't come back: null, with why. */
export function inverseSteps(steps, { rigId }) {
  const out = [];
  const regrown = new Set();
  for (const s of [...steps].reverse()) {
    if (s.verb === "standby") {
      // Backups taken away: any work one holds goes back to its owner.
      s.pod.members.forEach((m, i) =>
        out.push({
          verb: "remove",
          rigId,
          logicalId: `${s.pod.id}.${m.id}`,
          key: s.keys[i],
          session: s.sessions[i],
          fallback: s.backups?.find((b) => b.backup === s.sessions[i])?.owner ?? null,
          restore: { pod: s.pod.id, member: m },
        }),
      );
      // Then the emptied pod itself, so a backup proposed again can make it again.
      out.push({ verb: "shrink", rigId, pod: s.pod.id, key: s.pod.id });
      continue;
    }
    // A pod taken away comes back from its seats' removes (podGone, below): its shrink has nothing of its own to undo.
    if (s.verb === "shrink") continue;
    if (s.verb === "expand") {
      s.pod.members.forEach((m, i) =>
        out.push({
          verb: "remove",
          rigId,
          logicalId: `${s.pod.id}.${m.id}`,
          key: s.keys[i],
          session: s.sessions[i],
          // A move's new place hands its work back to the old one (started again first); else to where Accept found a teammate.
          fallback:
            steps.find((x) => x.verb === "remove" && x.fallback === s.sessions[i])?.session ??
            s.undoTo ??
            null,
          restore: { pod: s.pod.id, member: m },
        }),
      );
      out.push({ verb: "shrink", rigId, pod: s.pod.id, key: s.pod.id });
      continue;
    }
    if (s.verb === "remove" && s.podGone) {
      const pod = s.restore?.pod;
      if (!s.restore) return { ok: false, why: `${s.key} can't be started again from here.` };
      if (regrown.has(pod)) continue;
      regrown.add(pod);
      const all = steps.filter((x) => x.verb === "remove" && x.podGone && x.restore?.pod === pod);
      if (all.some((x) => !x.restore))
        return { ok: false, why: `${pod} can't be started again from here.` };
      out.push({
        verb: "expand",
        pod: { id: pod, label: pod, members: all.map((x) => x.restore.member) },
        keys: all.map((x) => x.key),
        sessions: all.map((x) => x.session),
      });
      continue;
    }
    if (s.verb === "add")
      out.push({
        verb: "remove",
        rigId,
        logicalId: `${s.pod}.${s.member.id}`,
        key: s.key,
        session: s.session,
        fallback:
          steps.find((x) => x.verb === "remove" && x.fallback === s.session)?.session ??
          s.undoTo ??
          null,
        restore: { pod: s.pod, member: s.member },
      });
    else if (s.verb === "remove") {
      if (!s.restore) return { ok: false, why: `${s.key} can't be started again from here.` };
      out.push({
        verb: "add",
        pod: s.restore.pod,
        member: s.restore.member,
        key: s.key,
        session: s.session,
      });
    }
  }
  return { ok: true, steps: out };
}

/** A step as the `rig` command it runs (a member fragment goes in a file first). */
export function commandOf(step, fragmentFile) {
  if (step.verb === "add") return ["add", step.rigName, step.pod, fragmentFile, "--json"];
  if (step.verb === "expand") return ["expand", step.rigName, fragmentFile, "--json"];
  if (step.verb === "standby")
    return ["import", fragmentFile, "--materialize-only", "--target-rig", step.rigId, "--json"];
  if (step.verb === "shrink") return ["shrink", step.rigId, step.pod, "--json"];
  return [
    "remove",
    step.rigId,
    step.logicalId,
    ...(step.fallback ? ["--fallback", step.fallback] : []),
    "--json",
  ];
}

/**
 * Runs the steps in order with this machine's rig command, stopping at the first that fails. A member fragment is written to
 * `dir/fragments/<key>.json` (Core's `rig add` reads a file). -> { ok, ran: [{ step, ok, why? }] }
 */
export async function applySteps(steps, { rig, run, dir, onStep = () => {} }) {
  const ran = [];
  for (const step of steps) {
    let file = "";
    if (step.verb === "add" || step.verb === "expand" || step.verb === "standby") {
      const name = step.verb === "add" ? step.key : `pod-${step.pod.id}`;
      file = path.join(dir, "fragments", `${name.replace(/[^a-z0-9.-]/g, "-")}.json`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // A pod of backups goes in as a rig spec of that one pod (JSON is YAML), imported into the running rig without starting it.
      const body =
        step.verb === "add"
          ? step.member
          : step.verb === "standby"
            ? { version: "0.2", name: rig, pods: [step.pod] }
            : step.pod;
      fs.writeFileSync(file, JSON.stringify(body, null, 2) + "\n", { mode: 0o600 });
    }
    const r = await run(commandOf({ ...step, rigName: rig }, file), { timeout: 120_000 });
    // Core's rig add and expand exit 1 when the seat was made but its start waits on a person (a sign-in): their answer still says
    // ok, with the new seat in it. The seat is there, so the step ran (and an Undo must remove it).
    // An answer that says it failed (ok: false) failed, whatever the exit said.
    const ok =
      (r.ok && r.value?.ok !== false) ||
      ((step.verb === "add" || step.verb === "expand" || step.verb === "standby") &&
        r.answer?.ok === true) ||
      // A pod already gone is what the shrink was for.
      (step.verb === "shrink" && r.answer?.code === "pod_not_found");
    const why = ok
      ? ""
      : String(
          r.answer?.error ?? r.answer?.message ?? r.value?.error ?? r.detail ?? "it didn't run",
        );
    ran.push({ step, ok, ...(why ? { why } : {}) });
    onStep(ran);
    if (!ok) return { ok: false, ran };
  }
  return { ok: true, ran };
}

// ---- the files: one open proposal per team, and its versions
const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};
const writeJson = (f, v) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, f);
};

/** A library agent's own default runtime, from its agent.yaml `defaults: runtime:` (for a `path:` ref), else null. */
export function defaultRuntimeOf(ref, read = (f) => fs.readFileSync(f, "utf8")) {
  const dir = /^path:(.+)$/.exec(String(ref ?? ""))?.[1];
  if (!dir) return null;
  let text;
  try {
    text = read(path.join(dir, "agent.yaml"));
  } catch {
    return null;
  }
  const r = /^defaults:\s*\n(?:[ \t]+.*\n)*?[ \t]+runtime:\s*["']?([a-z-]+)["']?\s*$/m.exec(
    text,
  )?.[1];
  return RUNTIMES.has(r) ? r : null;
}

/** A team's proposals and versions under `root/<team>/`: proposals/<id>.json, versions/<n>.json. */
export function teamFiles(root, team) {
  const dir = path.join(root, team);
  const pdir = path.join(dir, "proposals"),
    vdir = path.join(dir, "versions");
  const list = (d) => {
    try {
      return fs.readdirSync(d).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
  };
  const proposals = () =>
    list(pdir)
      .map((f) => readJson(path.join(pdir, f)))
      .filter(Boolean)
      .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const versions = () =>
    list(vdir)
      .map((f) => readJson(path.join(vdir, f)))
      .filter(Boolean)
      .sort((a, b) => a.n - b.n);
  return {
    dir,
    open: () => proposals().findLast((p) => p.state === "open") ?? null,
    /** The last few the person said Not now to (why "not now"), newest last, so the architect doesn't propose them again. */
    declined: (n = 5) =>
      proposals()
        .filter((p) => p.state === "declined" && p.why !== "replaced")
        .slice(-n)
        .map(({ id, at, reason, why, team }) => ({ id, at, line: reason?.line ?? "", why, team })),
    get: (id) => (PROPOSAL_ID.test(id) ? readJson(path.join(pdir, `${id}.json`)) : null),
    /** Save a new open proposal; the one open before it is marked declined ("replaced"). */
    propose(p) {
      for (const o of proposals())
        if (o.state === "open" && o.id !== p.id)
          writeJson(path.join(pdir, `${o.id}.json`), { ...o, state: "declined", why: "replaced" });
      writeJson(path.join(pdir, `${p.id}.json`), p);
      return p;
    },
    mark(id, state, extra = {}) {
      const p = this.get(id);
      if (p) writeJson(path.join(pdir, `${id}.json`), { ...p, state, ...extra });
      return p ? { ...p, state, ...extra } : null;
    },
    versions,
    markVersion(n, extra) {
      const f = path.join(vdir, `${n}.json`);
      const v = readJson(f);
      if (v) writeJson(f, { ...v, ...extra });
    },
    record(v) {
      const n = (versions().at(-1)?.n ?? 0) + 1;
      writeJson(path.join(vdir, `${n}.json`), { ...v, n });
      return n;
    },
  };
}
