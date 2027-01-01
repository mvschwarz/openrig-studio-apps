// Observatory's host dimension: the reads carry `--host` for a registered host and none at all for this machine, the host list
// is sanitized, an exit-zero error envelope is a failure (never an empty answer), and remote overhead is said to be
// unavailable rather than answered with this machine's number. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  teams,
  team,
  work,
  overhead,
  outcomes,
  history,
  talkNow,
  hosts,
  HOST_ID,
  LOCAL_HOST,
} from "../providers/lib/run-signals.mjs";
import {
  unreadable,
  hostLeadPrefix,
  noTeamsWords,
  hostOptionWords,
  seatOverheadWords,
  CROSS_HOST_OVERHEAD,
} from "../apps/observatory/vendor/observatory/model.mjs";
import { unreadableWords } from "../apps/observatory/vendor/observatory/time-model.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SINCE = "2026-12-24T12:00:00.000Z";

// ---------------------------------------------------------------- a recorded OpenRig, local and remote

const node = (rig, logicalId, extra = {}) => ({
  rigName: rig,
  logicalId,
  canonicalSessionName: `${logicalId.replace(".", "-")}@${rig}`,
  runtime: "claude-code",
  lifecycleState: "running",
  sessionStatus: "running",
  ...extra,
});
const PS = [{ name: "cafe", status: "running", nodeCount: 2, label: "Cafe" }];
const NODES = [node("cafe", "orch.lead"), node("cafe", "dev.impl")];
const ROWS = [
  {
    qitemId: "q1",
    state: "done",
    closureReason: "no-follow-on",
    summary: "Menu page",
    sourceSession: "orch-lead@cafe",
    destinationSession: "dev-impl@cafe",
    tsUpdated: SINCE,
    tsCreated: SINCE,
  },
];
// The same team name on the remote host, with different seats and finished work: an answer for one host must never be served
// to the other, so the tests can see a mix.
const PS_WORKSTATION = [
  { name: "cafe", status: "running", nodeCount: 4, label: "Cafe" },
  { name: "diner", status: "running", nodeCount: 2 },
];
const NODES_WORKSTATION = [
  node("cafe", "orch.lead"),
  node("cafe", "dev.impl"),
  node("cafe", "dev.test"),
  node("cafe", "dev.docs"),
];
const ROWS_WORKSTATION = [
  {
    qitemId: "w1",
    state: "done",
    closureReason: "no-follow-on",
    summary: "Espresso machine",
    sourceSession: "orch-lead@cafe",
    destinationSession: "dev-impl@cafe",
    tsUpdated: SINCE,
    tsCreated: SINCE,
  },
  {
    qitemId: "w2",
    state: "handed-off",
    closureReason: "handed_off_to",
    summary: "Grinder",
    sourceSession: "orch-lead@cafe",
    destinationSession: "dev-test@cafe",
    tsUpdated: SINCE,
    tsCreated: SINCE,
  },
];
const OVERHEAD = {
  rig: { name: "cafe" },
  window: { since: SINCE, until: null },
  team: { tally: { calls: 20 }, shares: { total: 100, overhead: 0.7 } },
  seats: [],
  series: [],
};
const HOSTLIST = [
  {
    id: "workstation",
    transport: "http",
    status: "reachable",
    url: "https://workstation.example:47990",
    bearer_file: "/home/nobody/.openrig/bearer",
    notes: "the big one",
    selected: true,
    hostId: "hw-1",
    learnedHostId: "hw-1b",
    idChanged: false,
  },
  { id: "laptop", transport: "ssh", status: "unknown", url: "ssh://laptop.example" },
];

/** A stand-in that answers by the command, differently per host, and records what was asked. */
function recorded() {
  const asked = [];
  const run = async (args) => {
    asked.push(args);
    const key = args.slice(0, 2).join(" ");
    const host = args.includes("--host") ? args[args.indexOf("--host") + 1] : LOCAL_HOST;
    if (key === "host list") return { ok: true, value: HOSTLIST };
    if (host === LOCAL_HOST) {
      if (key === "ps --json") return { ok: true, value: PS };
      if (key === "ps --nodes") return { ok: true, value: NODES };
      if (key === "queue list") return { ok: true, value: ROWS };
      if (key === "telemetry overhead") return { ok: true, value: OVERHEAD };
    }
    if (host === "workstation") {
      if (key === "ps --json") return { ok: true, value: PS_WORKSTATION };
      if (key === "ps --nodes") return { ok: true, value: NODES_WORKSTATION };
      if (key === "queue list") return { ok: true, value: ROWS_WORKSTATION };
    }
    // An unknown host id: the CLI exits 0 and prints an error object (both command forms), so a read must refuse it itself.
    if (key === "ps --json" || key === "ps --nodes")
      return {
        ok: true,
        value: { ok: false, failedStep: "unknown-host", error: `unknown host id '${host}'` },
      };
    if (key === "queue list")
      return {
        ok: true,
        value: { error: "unknown_host", message: `--host ${host}: no such host` },
      };
    return { ok: false, reason: "rig-error", detail: `unexpected ${key}` };
  };
  return { run, asked };
}

// ---------------------------------------------------------------- the host flag on every read

test("a remote host is passed to every sub-read of a read; this machine's argv stays exactly as it was", async () => {
  const { run, asked } = recorded();
  await teams({ host: "workstation", run });
  assert.deepEqual(asked, [
    ["ps", "--json", "--host", "workstation"],
    ["ps", "--nodes", "-A", "--json", "--full", "--host", "workstation"],
  ]);
  asked.length = 0;
  await team("cafe", { host: "workstation", run });
  assert.deepEqual(asked, [
    ["ps", "--nodes", "--rig", "cafe", "--json", "--full", "--host", "workstation"],
  ]);
  asked.length = 0;
  await work("cafe", { host: "workstation", run });
  assert.deepEqual(asked, [
    [
      "queue",
      "list",
      "--all-rigs",
      "--state",
      "in-progress",
      "--limit",
      "500",
      "--json",
      "--host",
      "workstation",
    ],
  ]);
  asked.length = 0;
  await outcomes("cafe", { since: SINCE }, { host: "workstation", run });
  assert.deepEqual(asked, [
    ["ps", "--nodes", "--rig", "cafe", "--json", "--host", "workstation"],
    [
      "queue",
      "list",
      "--all-rigs",
      "--state",
      "done,handed-off",
      "--updated-since",
      SINCE,
      "--limit",
      "500",
      "--json",
      "--host",
      "workstation",
    ],
  ]);
  asked.length = 0;
  await history("cafe", { since: SINCE, buckets: 3 }, { host: "workstation", run });
  assert.deepEqual(asked, [
    ["ps", "--nodes", "--rig", "cafe", "--json", "--host", "workstation"],
    [
      "queue",
      "list",
      "--all-rigs",
      "--state",
      "done,handed-off,canceled,denied",
      "--updated-since",
      SINCE,
      "--limit",
      "1000",
      "--json",
      "--host",
      "workstation",
    ],
    [
      "queue",
      "list",
      "--all-rigs",
      "--state",
      "pending,in-progress,blocked",
      "--limit",
      "500",
      "--json",
      "--host",
      "workstation",
    ],
  ]);
  asked.length = 0;
  await talkNow({ host: "workstation", run, now: () => Date.parse("2026-12-24T12:10:00.000Z") });
  assert.deepEqual(asked, [
    [
      "queue",
      "list",
      "--all-rigs",
      "--state",
      "pending,in-progress,blocked",
      "--updated-since",
      "2026-12-24T11:55:00.000Z",
      "--limit",
      "500",
      "--json",
      "--host",
      "workstation",
    ],
  ]);
});

test("an absent host and host=local read this machine with the same argv; a valid unknown id goes to the CLI", async () => {
  const { run, asked } = recorded();
  await teams({ run });
  await teams({ host: "local", run });
  const local = asked.filter((a) => a[0] === "ps");
  assert.equal(local.length, 4);
  assert.deepEqual(local[0], local[2]);
  assert.deepEqual(local[1], local[3]);
  assert.ok(local.every((a) => !a.includes("--host")));
  asked.length = 0;
  // Not rejected here: whether a syntactically valid id is registered is the CLI's answer to give.
  await teams({ host: "ghost", run });
  assert.deepEqual(asked, [
    ["ps", "--json", "--host", "ghost"],
    ["ps", "--nodes", "-A", "--json", "--full", "--host", "ghost"],
  ]);
});

test("a host that isn't a host id is refused before the rig command line", async () => {
  const { run, asked } = recorded();
  for (const bad of ["", "-x", "a b", "a;rm", "x".repeat(70), 42, {}]) {
    const r = await teams({ host: bad, run });
    assert.deepEqual(
      r,
      { ok: false, reason: "bad-request", detail: "host must be a host id" },
      String(bad),
    );
    for (const read of [
      team("cafe", { host: bad, run }),
      work("cafe", { host: bad, run }),
      overhead("cafe", {}, { host: bad, run }),
      outcomes("cafe", { since: SINCE }, { host: bad, run }),
      history("cafe", { since: SINCE }, { host: bad, run }),
      talkNow({ host: bad, run }),
    ]) {
      const answer = await read;
      assert.equal(answer.reason, "bad-request", String(bad));
    }
  }
  assert.equal(asked.length, 0, "no refused request reached the rig command");
  assert.equal(HOST_ID.test("work-station_2.example"), true);
  assert.equal(HOST_ID.test("-lead"), false);
  assert.equal(LOCAL_HOST, "local");
});

test("an exit-zero error envelope is a failure with the CLI's words, never an empty answer", async () => {
  const { run } = recorded();
  const t = await teams({ host: "laptop", run });
  assert.equal(t.ok, false);
  assert.equal(t.reason, "rig-error");
  assert.match(t.detail, /unknown host id 'laptop'/);
  const s = await team("cafe", { host: "laptop", run });
  assert.match(s.detail, /unknown host id 'laptop'/);
  const w = await work("cafe", { host: "laptop", run });
  assert.equal(w.ok, false);
  assert.match(w.detail, /no such host/);
  // The node sub-read answers first on this fake, so its envelope is the one these two reads report.
  const o = await outcomes("cafe", { since: SINCE }, { host: "laptop", run });
  assert.match(o.detail, /unknown host id 'laptop'/);
  const h = await history("cafe", { since: SINCE }, { host: "laptop", run });
  assert.match(h.detail, /unknown host id 'laptop'/);
  const talk = await talkNow({ host: "laptop", run });
  assert.match(talk.detail, /no such host/);
});

test("any shape that isn't the rows a read expects is a reason, not an empty list", async () => {
  const gone = { ok: true, value: { everything: "but the rows" } };
  assert.equal((await teams({ run: async () => gone })).ok, false);
  assert.equal((await team("cafe", { run: async () => gone })).ok, false);
  assert.equal((await work("cafe", { run: async () => gone })).ok, false);
  assert.equal(
    (await work("cafe", { run: async () => ({ ok: true, value: { items: "three" } }) })).ok,
    false,
  );
  assert.equal((await talkNow({ run: async () => gone })).ok, false);
  // The local reads keep accepting both queue-list shapes.
  assert.equal(
    (await work("cafe", { run: async () => ({ ok: true, value: { items: ROWS } }) })).ok,
    true,
  );
  assert.equal((await work("cafe", { run: async () => ({ ok: true, value: ROWS }) })).ok, true);
});

test("the host list: this machine first, sanitized rows, an empty registry is true, failures are reasons", async () => {
  const { run, asked } = recorded();
  const r = await hosts({ run });
  assert.deepEqual(asked, [["host", "list", "--json"]]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.hosts, [
    { id: "local", kind: "local", transport: "local", status: "local" },
    { id: "workstation", kind: "remote", transport: "http", status: "reachable" },
    { id: "laptop", kind: "remote", transport: "ssh", status: "unknown" },
  ]);
  for (const h of r.hosts) {
    const s = JSON.stringify(h);
    for (const secret of [
      "url",
      "bearer",
      "notes",
      "selected",
      "hostId",
      "learnedHostId",
      "idChanged",
    ])
      assert.ok(!s.includes(secret), `${secret} must not reach the page`);
  }
  const none = await hosts({ run: async () => ({ ok: true, value: [] }) });
  assert.deepEqual(none.hosts, [
    { id: "local", kind: "local", transport: "local", status: "local" },
  ]);
  const failed = await hosts({
    run: async () => ({ ok: false, reason: "rig-error", detail: "down" }),
  });
  assert.deepEqual(failed, { ok: false, reason: "rig-error", detail: "down" });
  const old = await hosts({
    run: async () => ({
      ok: false,
      reason: "rig-error",
      detail: "rig host failed with an unknown error",
      unknownCommand: true,
    }),
  });
  assert.equal(old.reason, "not-supported");
  const junk = await hosts({ run: async () => ({ ok: true, value: { surprise: true } }) });
  assert.equal(junk.reason, "rig-error");
  const noId = await hosts({ run: async () => ({ ok: true, value: [{ transport: "http" }] }) });
  assert.equal(noId.reason, "rig-error");
  const reserved = await hosts({
    run: async () => ({ ok: true, value: [{ id: "local", transport: "http" }] }),
  });
  assert.equal(reserved.reason, "rig-error");
});

test("remote overhead refuses itself before the rig call; local overhead's argv and answer are unchanged", async () => {
  const { run, asked } = recorded();
  const remote = await overhead("cafe", { since: SINCE, buckets: 4 }, { host: "workstation", run });
  assert.deepEqual(remote, {
    ok: false,
    reason: "cross-host-unavailable",
    detail:
      "coordination overhead isn't measurable on another host yet: rig telemetry overhead has no --host option",
  });
  assert.equal(asked.length, 0, "a remote overhead read never reaches the command line");
  const bad = await overhead("cafe", { buckets: 0 }, { host: "workstation", run });
  assert.equal(bad.reason, "bad-request");
  asked.length = 0;
  const local = await overhead("cafe", { buckets: 3 }, { run });
  assert.deepEqual(asked, [["telemetry", "overhead", "--rig", "cafe", "--json", "--buckets", "3"]]);
  assert.equal(local.ok, true);
  assert.equal(local.team.shares.overhead, 0.7);
  // And a remote read of the host list answers, so the picker works while overhead can't follow.
  const list = await hosts({ run });
  assert.equal(list.ok, true);
});

// ---------------------------------------------------------------- the provider over HTTP, with a stand-in rig on PATH

const freePort = () =>
  new Promise((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });

test("the provider scopes reads per host over HTTP, keeps hosts sanitized, and never mixes host caches", async (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "obs-hosts-rig-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const answers = {
    hostList: HOSTLIST,
    ps: PS,
    nodes: NODES,
    psWs: PS_WORKSTATION,
    nodesWs: NODES_WORKSTATION,
    queue: ROWS,
    queueWs: ROWS_WORKSTATION,
    overhead: OVERHEAD,
  };
  fs.writeFileSync(path.join(bin, "answers.json"), JSON.stringify(answers));
  fs.writeFileSync(
    path.join(bin, "rig"),
    `#!${process.execPath}\n` +
      `const a=require(${JSON.stringify(path.join(bin, "answers.json"))});const v=process.argv.slice(2);` +
      `const say=(x)=>process.stdout.write(JSON.stringify(x));` +
      `const i=v.indexOf("--host");const h=i>-1?v[i+1]:"local";` +
      `if(v[0]==="host"&&v[1]==="list")return say(a.hostList);` +
      `if(v[0]==="telemetry")return say(a.overhead);` +
      `if(h==="ghost")return say({ok:false,failedStep:"unknown-host",error:"unknown host id 'ghost'"});` +
      `if(h==="laptop")return say({error:"unknown_host",message:"--host laptop: no such host"});` +
      `if(v[0]==="ps")return say(h==="workstation"?(v.includes("--nodes")?a.nodesWs:a.psWs):(v.includes("--nodes")?a.nodes:a.ps));` +
      `if(v[0]==="queue")return say(h==="workstation"?a.queueWs:a.queue);` +
      `say(null);`,
    { mode: 0o755 },
  );
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [
      path.join(ROOT, "providers/studio-observatory/observatory-server.mjs"),
      "--port",
      String(port),
    ],
    {
      stdio: "ignore",
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        OPENRIG_HOME: bin,
      },
    },
  );
  t.after(() => child.kill());
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`${base}/api/observatory/hosts`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  // The host list: sanitized, no-store, GET only.
  const hr = await fetch(`${base}/api/observatory/hosts`);
  assert.equal(hr.status, 200);
  assert.equal(hr.headers.get("cache-control"), "no-store");
  const hostAnswer = await hr.json();
  assert.deepEqual(
    hostAnswer.hosts.map((h) => [h.id, h.kind, h.status]),
    [
      ["local", "local", "local"],
      ["workstation", "remote", "reachable"],
      ["laptop", "remote", "unknown"],
    ],
  );
  assert.equal(JSON.stringify(hostAnswer).includes("bearer_file"), false);
  assert.equal(
    JSON.stringify(hostAnswer).includes("example"),
    false,
    "no registry URL reaches the page",
  );
  assert.equal((await fetch(`${base}/api/observatory/hosts`, { method: "POST" })).status, 405);

  // Local and remote answers in quick succession, within the share window: each host keeps its own.
  const localTeams = await (await fetch(`${base}/api/observatory/teams`)).json();
  const wsTeams = await (await fetch(`${base}/api/observatory/teams?host=workstation`)).json();
  assert.deepEqual(
    localTeams.teams.map((x) => x.name),
    ["cafe"],
  );
  assert.deepEqual(
    wsTeams.teams.map((x) => x.name),
    ["cafe", "diner"],
  );
  const localSeats = (await (await fetch(`${base}/api/observatory/team?rig=cafe`)).json()).seats
    .length;
  const wsSeats = (
    await (await fetch(`${base}/api/observatory/team?host=workstation&rig=cafe`)).json()
  ).seats.length;
  assert.equal(localSeats, 2);
  assert.equal(wsSeats, 4);
  // The same team name again inside the share window: still this machine's seats, never the host's cached answer.
  assert.equal(
    (await (await fetch(`${base}/api/observatory/team?rig=cafe`)).json()).seats.length,
    2,
  );
  const localDone = (
    await (await fetch(`${base}/api/observatory/outcomes?rig=cafe&since=${SINCE}`)).json()
  ).finished.length;
  const wsDone = (
    await (
      await fetch(`${base}/api/observatory/outcomes?host=workstation&rig=cafe&since=${SINCE}`)
    ).json()
  ).finished.length;
  assert.equal(localDone, 1);
  assert.equal(wsDone, 1, "workstation's second row is a handoff, not a finished piece");
  assert.equal(
    (await (await fetch(`${base}/api/observatory/work?host=workstation&rig=cafe`)).json()).capped,
    false,
  );

  // A refused host id is a 400; an unknown-but-valid one is the CLI's error envelope as a 502 reason.
  assert.equal((await fetch(`${base}/api/observatory/teams?host=a%3Brm`)).status, 400);
  assert.equal((await fetch(`${base}/api/observatory/teams?host=`)).status, 400);
  const ghost = await fetch(`${base}/api/observatory/teams?host=ghost`);
  assert.equal(ghost.status, 502);
  assert.match((await ghost.json()).detail, /unknown host id 'ghost'/);

  // Remote overhead says what it can't do, with 501, and never poisons this machine's overhead cache.
  const wsOverhead = await fetch(`${base}/api/observatory/overhead?host=workstation&rig=cafe`);
  assert.equal(wsOverhead.status, 501);
  const wsOverheadBody = await wsOverhead.json();
  assert.equal(wsOverheadBody.reason, "cross-host-unavailable");
  const localOverhead = await (
    await fetch(`${base}/api/observatory/overhead?rig=cafe&buckets=3`)
  ).json();
  assert.equal(localOverhead.ok, true);
  assert.equal(localOverhead.team.shares.overhead, 0.7);
  // Local behavior is untouched: the hostless routes answer as before.
  assert.equal((await fetch(`${base}/api/observatory/team?rig=a%3Brm`)).status, 400);
  assert.equal((await fetch(`${base}/api/observatory/nope`)).status, 404);
  assert.equal((await fetch(`${base}/api/observatory/teams`, { method: "POST" })).status, 405);
});

// ---------------------------------------------------------------- the words the page shows

test("the cross-host sentences: precise about what can't be measured, naming the host where one is picked", () => {
  const oh = { ok: false, reason: "cross-host-unavailable", detail: "…" };
  const words = unreadable(oh, "coordination overhead");
  assert.match(words, /isn't measurable on another host yet/);
  assert.ok(!words.includes("Update OpenRig"), "the local update advice names a different problem");
  assert.equal(
    unreadable({ ok: false, reason: "rig-error", detail: "timed out" }, "your team", "workstation"),
    "Your team on workstation couldn't be read just now (timed out).",
  );
  assert.equal(
    unreadable({ ok: false, reason: "rig-error", detail: "timed out" }, "your team"),
    "Your team couldn't be read just now (timed out).",
  );
  assert.equal(hostLeadPrefix("local"), "");
  assert.equal(hostLeadPrefix("workstation"), "On workstation: ");
  assert.equal(
    noTeamsWords("workstation"),
    "No team is running on workstation yet. Start one there, and it shows up here.",
  );
  assert.equal(
    noTeamsWords("local"),
    "No team is running on this machine yet. Start one, and it shows up here.",
  );
  assert.equal(hostOptionWords({ id: "local", kind: "local" }), "This machine");
  assert.equal(
    hostOptionWords({ id: "workstation", kind: "remote", status: "reachable" }),
    "workstation (reachable)",
  );
  assert.equal(hostOptionWords({ id: "laptop", kind: "remote", status: null }), "laptop");
  assert.deepEqual(seatOverheadWords(undefined, "local"), { value: "", note: "Not read yet" });
  assert.deepEqual(seatOverheadWords(undefined, "workstation"), {
    value: "",
    note: CROSS_HOST_OVERHEAD,
  });
  assert.equal(
    unreadableWords(oh, "where the effort went"),
    "Where the effort went isn't measurable on another host yet.",
  );
});

// ---------------------------------------------------------------- the page's own wiring, as far as source can say it

test("every host-scoped read guards the host and the showing before it stores; in-flight keys carry the host", () => {
  const page = fs.readFileSync(
    path.join(ROOT, "apps/observatory/vendor/observatory/observatory.mjs"),
    "utf8",
  );
  const body = (name) => {
    const i = page.indexOf(`async function ${name}()`);
    assert.ok(i >= 0, name);
    return page.slice(i, page.indexOf("\n}\n", i));
  };
  for (const name of ["readTeam", "readWork", "readOverhead", "readOutcomes", "readTeams"]) {
    const b = body(name);
    assert.match(b, /host = st\.host/, `${name} notes which host asked`);
    assert.match(b, /st\.host !== host/, `${name} checks the host before it stores`);
  }
  assert.match(
    page,
    /const inFlightKey = \(k\) => \(k === "hosts" \? k : `\$\{st\.host\}:\$\{k\}`\)/,
  );
  assert.match(page, /readSky\(st\.host\)/, "the sky reads the picked host");
  // The drive op moves the page to a host from the list, and the focus says where the page is.
  assert.match(page, /open\.host !== undefined/);
  assert.match(page, /no host "\$\{open\.host\}" here/);
  assert.match(page, /\{ kind: "host", id: st\.host \}/);
  assert.match(page, /host: st\.host,\n    team: st\.rig/);
  assert.match(page, /state: \(\) => \(\{\n    host: st\.host,/);
  // The scope note and the picker exist on the page.
  const html = fs.readFileSync(path.join(ROOT, "apps/observatory/app/observatory.html"), "utf8");
  assert.match(html, /<select id="host" aria-label="Host">/);
  assert.match(html, /id="scope-note"/);
});
