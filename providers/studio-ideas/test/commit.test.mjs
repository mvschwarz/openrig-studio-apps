// Saving cards, finishing input and acknowledging a delivered change share the board's commit.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStore, createServer } from "../ideas.mjs";

function fresh(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ideas-commit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, store: createStore({ root }) };
}

test("talk stays pending when a later operation refuses the batch", async (t) => {
  const { store } = fresh(t);
  const talk = (await store.talk("A lending shelf for gardening books", "person")).talk;
  const before = store.board().marker;
  const result = await store.change(
    [
      { op: "add-idea", id: "idea-shelf", title: "A lending shelf" },
      { op: "done-talk", talk: talk.id, ideas: ["idea-shelf"] },
      { op: "move", id: "idea-shelf", group: "missing" },
    ],
    "agent",
  );
  assert.equal(result.ok, false);
  assert.equal(store.board().marker, before);
  assert.equal(store.board().ideas.length, 0);
  assert.deepEqual(
    store.waiting().map((s) => s.id),
    [talk.id],
  );
});

test("talk stays pending when the board rename fails, and completes with the retried cards", async (t) => {
  const { root, store } = fresh(t);
  const talk = (await store.talk("Swap garden tools on Sunday", "person")).talk;
  const session = fs.readFileSync(path.join(root, "sessions", `${talk.id}.json`), "utf8");
  const ops = [
    { op: "add-idea", id: "idea-tools", title: "Swap garden tools" },
    { op: "done-talk", talk: talk.id, ideas: ["idea-tools"] },
  ];
  const rename = fs.renameSync;
  const failure = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === store.file) throw new Error("disk unavailable");
    return rename(from, to);
  });
  await assert.rejects(store.change(ops, "agent"), /disk unavailable/);
  failure.mock.restore();
  assert.equal(store.waiting().length, 1);
  assert.equal(store.board().ideas.length, 0);
  assert.equal(fs.readFileSync(path.join(root, "sessions", `${talk.id}.json`), "utf8"), session);
  assert.equal((await store.change(ops, "agent")).ok, true);
  assert.equal(store.waiting().length, 0);
  assert.equal(store.board().ideas[0].id, "idea-tools");
});

test("two pages delivering one change commit one suggestion, even after a person acts", async (t) => {
  const { store } = fresh(t);
  const ops = [{ op: "suggest", text: "Ask the library about a seed swap" }];
  const results = await Promise.all([
    store.change(ops, "agent", "one suggestion", "boot.1"),
    store.change(ops, "agent", "one suggestion", "boot.1"),
  ]);
  assert.ok(results.every((r) => r.ok));
  assert.equal(store.board().suggestions.length, 1);
  assert.equal(store.board().marker, "r1");
  const id = store.board().suggestions[0].id;
  await store.change([{ op: "done-suggestion", id, state: "dismissed" }], "person");
  await store.change([{ op: "show-view", view: "map" }], "agent", "map", "boot.2");
  const marker = store.board().marker;
  const retry = await store.change(ops, "agent", "one suggestion", "boot.1");
  assert.equal(retry.ok, true);
  assert.equal(retry.drive, "boot.1");
  assert.equal(store.board().marker, marker);
  assert.equal(store.board().suggestions.length, 1);
  assert.equal(store.board().suggestions[0].state, "dismissed");
});

test("pending reads preserve good input and report an unreadable neighbour, then recover", async (t) => {
  const { root, store } = fresh(t);
  const talk = (await store.talk("A garden notebook", "person")).talk;
  const file = path.join(root, "sessions", "talk-deadbeef.json");
  fs.writeFileSync(file, "{");
  const server = createServer({ store });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const get = () => fetch(`http://127.0.0.1:${server.address().port}/api/ideas/talk`);
  const res = await get();
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.deepEqual(
    body.waiting.map((s) => s.id),
    [talk.id],
  );
  assert.match(body.error, /couldn't be read/);
  fs.writeFileSync(
    file,
    JSON.stringify({ ...talk, id: "talk-deadbeef", text: "A second notebook" }),
  );
  const recovered = await (await get()).json();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.waiting.length, 2);
});

test("an unreadable sessions directory reports failure rather than empty work", async (t) => {
  const { root, store } = fresh(t);
  await store.talk("A new seed tray", "person");
  const readdir = fs.readdirSync;
  const failure = t.mock.method(fs, "readdirSync", (file, ...args) => {
    if (file === path.join(root, "sessions"))
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    return readdir(file, ...args);
  });
  assert.throws(() => store.waiting(), /couldn't be read/);
  failure.mock.restore();
  assert.equal(store.waiting().length, 1);
});

test("oversized talk is refused intact, never silently shortened", async (t) => {
  const { store } = fresh(t);
  const result = await store.talk("a".repeat(20001), "person");
  assert.equal(result.ok, false);
  assert.equal(result.status, 413);
  assert.equal(store.waiting().length, 0);
});

test("validation rejects an entire marked batch explicitly, and a corrected delivery can commit", async (t) => {
  const { store } = fresh(t);
  const result = await store.change(
    [{ op: "add-idea", id: "herbs", title: "Plant herbs" }, { op: "unknown" }],
    "agent",
    "",
    "boot.7",
  );
  assert.equal(result.status, 400);
  assert.equal(result.rejected, true);
  assert.equal(result.drive, "boot.7");
  assert.equal(store.board().ideas.length, 0);
  assert.equal((store.board().driveReceipts ?? []).length, 0);
  assert.equal(
    (
      await store.change(
        [{ op: "add-idea", id: "herbs", title: "Plant herbs" }],
        "agent",
        "",
        "boot.8",
      )
    ).ok,
    true,
  );
  assert.equal(store.board().ideas.length, 1);
});

test("the page receives a rejection tied to its delivery before sending a correction", async (t) => {
  const { store } = fresh(t),
    server = createServer({ store });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const send = (ops, drive) =>
    fetch(`http://127.0.0.1:${server.address().port}/api/ideas/change`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-openrig-studio-page": "1" },
      body: JSON.stringify({ ops, drive, as: "agent" }),
    });
  const rejected = await send([{ op: "unknown" }], "boot.7");
  assert.equal(rejected.status, 400);
  const body = await rejected.json();
  assert.equal(body.rejected, true);
  assert.equal(body.drive, "boot.7");
  const evidence = await (
    await fetch(`http://127.0.0.1:${server.address().port}/api/ideas/board`)
  ).json();
  assert.equal(evidence.driveRejections?.[0]?.drive, "boot.7");
  const corrected = await send([{ op: "add-idea", id: "herbs", title: "Plant herbs" }], "boot.8");
  assert.equal(corrected.status, 200);
  assert.equal((await corrected.json()).drive, "boot.8");
});

test("rejection evidence commits without any earlier ops and is idempotent across retries", async (t) => {
  const { root, store } = fresh(t);
  const ops = [{ op: "add-idea", id: "herbs", title: "Plant herbs" }, { op: "unknown" }];
  await store.change(ops, "agent", "", "boot.7");
  const before = store.board();
  assert.equal(before.ideas.length, 0);
  assert.equal(before.driveRejections?.[0]?.drive, "boot.7");
  await store.change(ops, "agent", "", "boot.7");
  assert.equal(store.board().marker, before.marker);
  assert.equal(createStore({ root }).board().driveRejections.length, 1);
});

test("a rejection whose evidence cannot commit stays an uncertain outcome", async (t) => {
  const { store } = fresh(t),
    rename = fs.renameSync;
  const failure = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === store.file) throw new Error("disk unavailable");
    return rename(from, to);
  });
  await assert.rejects(
    store.change([{ op: "unknown" }], "agent", "", "boot.7"),
    /disk unavailable/,
  );
  failure.mock.restore();
  assert.equal((store.board().driveRejections ?? []).length, 0);
});
