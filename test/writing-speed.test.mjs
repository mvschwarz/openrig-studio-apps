// Writing opens fast on a Studio paired with many machines (say 12 machines, the writing on one): the machine that had the writing
// last time is asked first, and each question (this Studio's folders, the paired machines, one machine's folders) is asked once per load
// for both folders, not twice for every machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as C from "../apps/content/vendor/content/content.js";

const html = fs.readFileSync(new URL("../apps/content/app/content.html", import.meta.url), "utf8");
const between = (from, to) => {
  const a = html.indexOf(from),
    b = html.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `page contains ${from}`);
  return html.slice(a, b);
};

test("findPostsFolder asks the remembered machine first and the others only when it doesn't have the folder now", async () => {
  const asked = [];
  const has = {
    "home-mac": [{ id: "m:home-mac:writing", name: "writing" }],
    laptop: [{ id: "m:laptop:writing", name: "writing" }],
  };
  const rootsOn = async (id) => {
    asked.push(id);
    return { roots: has[id] ?? [] };
  };
  const machines = async () =>
    ["a", "b", "laptop", "home-mac", "c"].map((id) => ({ id, name: id }));
  const base = {
    want: "writing",
    fallback: null,
    localRoots: async () => ({ roots: [] }),
    machines,
    rootsOn,
  };
  const hit = await C.findPostsFolder({ ...base, prefer: { id: "home-mac", name: "Home Mac" } });
  assert.deepEqual(
    hit.machine,
    { id: "home-mac", name: "Home Mac" },
    "named as remembered, without waiting for the machine list",
  );
  assert.deepEqual(asked, ["home-mac"], "one machine asked, not all five");
  asked.length = 0;
  // The remembered machine no longer has it: the others are asked (it isn't asked twice), the first in list order with one wins.
  const moved = await C.findPostsFolder({ ...base, prefer: { id: "a", name: "a" } });
  assert.equal(moved.machine.id, "laptop");
  assert.deepEqual(asked.sort(), ["a", "b", "c", "laptop", "home-mac"].sort());
  assert.equal(asked.filter((x) => x === "a").length, 1);
  asked.length = 0;
  // A remembered machine that isn't paired any more answers no folders, and the list decides; nothing remembered: as before.
  assert.equal(
    (await C.findPostsFolder({ ...base, prefer: { id: "gone", name: "gone" } })).machine.id,
    "laptop",
  );
  assert.equal((await C.findPostsFolder({ ...base })).machine.id, "laptop");
  // ?host= still names the machine outright.
  assert.equal(
    (
      await C.findPostsFolder({
        ...base,
        host: "home-mac",
        prefer: { id: "laptop", name: "laptop" },
      })
    ).machine.id,
    "home-mac",
  );
});

test("the remembered machine is asked at once, beside a slow machine list; a hit doesn't wait for the list", async () => {
  let listAsked = false,
    release;
  const slowList = new Promise((ok) => {
    release = ok;
  });
  const r = await C.findPostsFolder({
    want: "writing",
    fallback: null,
    prefer: { id: "home-mac", name: "home-mac" },
    localRoots: async () => ({ roots: [] }),
    machines: () => {
      listAsked = true;
      return slowList;
    },
    rootsOn: async (id) => ({
      roots: id === "home-mac" ? [{ id: "m:home-mac:writing", name: "writing" }] : [],
    }),
  });
  assert.equal(r.machine.id, "home-mac", "answered while the machine list is still out");
  assert.equal(
    listAsked,
    true,
    "the list is still asked (it decides when the remembered machine doesn't have it)",
  );
  release([]);
});

// The shipped openSource and its probes, with a fake Studio that counts what it's asked.
function page({ remembered = null } = {}) {
  const calls = [],
    store = new Map(
      remembered
        ? ["writing", "drafts"].map((f) => [
            `writing.machine.${f}`,
            JSON.stringify({ id: remembered, name: remembered }),
          ])
        : [],
    );
  const machinesList = ["host-1", "host-2", "home-mac", "host-3"].map((id) => ({ id, name: id }));
  const api = async (u) => {
    calls.push(u);
    if (u === "/api/studio/files/roots") return { status: 200, roots: [] };
    if (u === "/api/places/machines/") return { status: 200, machines: machinesList };
    const host = /roots\?host=([^&]+)/.exec(u)?.[1];
    if (host)
      return {
        status: 200,
        roots:
          host === "home-mac"
            ? [
                { id: "m:home-mac:writing", name: "writing" },
                { id: "m:home-mac:drafts", name: "drafts" },
              ]
            : [],
      };
    return { status: 404 };
  };
  const block = between(
    "// Both folders (the pieces and the earlier posts) are found at once",
    "// Every STATUS.json in the posts folder",
  );
  const make = new Function(
    "C",
    "api",
    "folderRead",
    "localStorage",
    "location",
    "join",
    `${block}; return { openSource, fresh: () => { probes = new Map(); } };`,
  );
  const localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
  };
  const p = make(
    C,
    api,
    async () => ({ status: 200 }),
    localStorage,
    { search: "" },
    (a, b) => (a ? `${a}/${b}` : b),
  );
  return { ...p, calls, store };
}

test("both folders are found from one ask per question: this Studio's folders once, the machine list once, each machine once", async () => {
  const p = page();
  const [drafts, writing] = await Promise.all([
    p.openSource(null, "drafts", true),
    p.openSource("writing", null),
  ]);
  assert.equal(drafts.machine, "home-mac");
  assert.equal(writing.machine, "home-mac");
  const count = (u) => p.calls.filter((c) => c === u).length;
  assert.equal(count("/api/studio/files/roots"), 1);
  assert.equal(count("/api/places/machines/"), 1);
  for (const m of ["host-1", "host-2", "home-mac", "host-3"])
    assert.equal(
      count(`/api/studio/files/roots?host=${m}`),
      1,
      `${m} asked once, not once per folder`,
    );
  assert.deepEqual(
    JSON.parse(p.store.get("writing.machine.writing")),
    { id: "home-mac", name: "home-mac" },
    "this browser remembers where the writing was",
  );
  assert.deepEqual(
    JSON.parse(p.store.get("writing.machine.drafts")),
    { id: "home-mac", name: "home-mac" },
    "and, under its own key, where the earlier posts were",
  );
});

test("with the machine remembered, the next open asks it alone", async () => {
  const p = page({ remembered: "home-mac" });
  await Promise.all([p.openSource(null, "drafts", true), p.openSource("writing", null)]);
  const hosts = p.calls.filter((c) => c.includes("roots?host="));
  assert.deepEqual(
    hosts,
    ["/api/studio/files/roots?host=home-mac"],
    "one machine asked, once, for both folders",
  );
});

test("a new load asks afresh (a folder added since is found), and load starts each whole read at full speed", async () => {
  const p = page({ remembered: "home-mac" });
  await p.openSource("writing", null);
  p.fresh();
  await p.openSource("writing", null);
  assert.equal(p.calls.filter((c) => c === "/api/studio/files/roots?host=home-mac").length, 2);
  const load = html.match(
    /async function load\(\{ listOnly = false, only = null \} = \{\}\) \{[^]*?\n\}/,
  )[0];
  assert.match(load, /probes = new Map\(\); readsAtOnce = READS_AT_ONCE;/);
  assert.match(
    load,
    /openSource\(params\.get\("root"\), "drafts", true\)/,
    "the earlier posts' reads go after the pieces'",
  );
});
