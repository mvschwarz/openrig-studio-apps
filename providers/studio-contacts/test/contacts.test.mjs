// Contacts' provider: the list's ops (a person, when you talked, what to remember), the agent's one suggestion a day at most and the
// person's answer to it, index.md beside the list, one writer at once, and the routes with the marker.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createStore,
  createServer,
  contactsRoot,
  indexOf,
  SUGGEST_EVERY_MS,
} from "../contacts.mjs";

const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), "contacts-test-"));
let clock = Date.UTC(2026, 11, 31, 9, 0);
const store = (root = fresh()) => createStore({ root, now: () => clock });

test("the list lives in ~/.openrig/contacts (or OPENRIG_HOME's) and starts empty", () => {
  assert.equal(contactsRoot({ HOME: "/home/p" }), "/home/p/.openrig/contacts");
  assert.equal(contactsRoot({ HOME: "/home/p", OPENRIG_HOME: "/srv/or" }), "/srv/or/contacts");
  const l = store().list();
  assert.deepEqual([l.people, l.suggestion, l.marker], [[], null, "r0"]);
});

test("a person: added, updated, talked to (lastTalked only moves forward), remembered and forgotten; a bad op changes nothing", async () => {
  const root = fresh(),
    s = store(root);
  const r = await s.change(
    [
      {
        op: "add-person",
        id: "june",
        name: "June  Okafor",
        who: "Runs the pottery studio",
        cadenceDays: 21,
        lastTalked: "2026-12-17T10:00:00Z",
      },
    ],
    "agent",
  );
  assert.equal(r.ok, true);
  await s.change(
    [
      {
        op: "talked",
        id: "june",
        at: "2026-12-29T18:00:00Z",
        how: "text",
        said: "Asked about the show",
      },
      { op: "talked", id: "june", at: "2026-12-01T10:00:00Z" },
    ],
    "person",
  );
  const n = (
    await s.change(
      [{ op: "remember", id: "june", text: "Her show opens on Saturday.", on: "2027-01-02" }],
      "agent",
    )
  ).done[0].id;
  let p = s.list().people[0];
  assert.equal(p.name, "June Okafor");
  assert.equal(p.lastTalked, "2026-12-29T18:00:00.000Z", "an older talk never moves it back");
  assert.equal(p.talks.length, 2);
  assert.equal(p.notes[0].on, "2027-01-02T00:00:00.000Z");
  await s.change(
    [
      { op: "update-person", id: "june", who: "", cadenceDays: 0 },
      { op: "forget", id: "june", note: n },
    ],
    "person",
  );
  p = s.list().people[0];
  assert.equal(p.who, undefined);
  assert.equal(p.cadenceDays, undefined);
  assert.equal(p.notes.length, 0);
  const before = s.list().marker;
  const bad = await s.change(
    [
      { op: "add-person", name: "Tom Alder" },
      { op: "talked", id: "nobody" },
    ],
    "agent",
  );
  assert.equal(bad.ok, false);
  assert.match(bad.error, /^Op 2 \(talked\): no such person/);
  assert.equal(s.list().people.length, 1, "all or none");
  assert.equal(s.list().marker, before);
  assert.match(
    fs.readFileSync(path.join(root, "index.md"), "utf8"),
    /^- june · June Okafor · last talked 2026-12-29$/m,
  );
});

test("the suggestion: the agent's only, at most one a day, a requested reword for the same suggestion allowed; copied, reworded or dismissed", async () => {
  const s = store();
  await s.change(
    [
      { op: "add-person", id: "june", name: "June Okafor" },
      { op: "add-person", id: "tom", name: "Tom Alder" },
    ],
    "agent",
  );
  const say = {
    op: "suggest",
    person: "june",
    ask: "Text her today?",
    draft: "Is Saturday still on? I'd love to come see it.",
    why: "Her show opens Saturday.",
  };
  assert.match((await s.change([say], "person")).error, /suggestions are the agent's/);
  const first = await s.change([say], "agent");
  assert.equal(first.ok, true);
  assert.equal(s.list().suggestion.draft, "Is Saturday still on? I'd love to come see it.");
  clock += 60_000;
  assert.match(
    (await s.change([{ ...say, person: "tom" }], "agent")).error,
    /one suggestion a day at most/,
  );
  const sid = s.list().suggestion.id;
  await s.change([{ op: "answer-suggestion", id: sid, outcome: "reworded" }], "person");
  assert.equal(s.list().suggestion.reword, true);
  assert.equal(
    (
      await s.change(
        [{ ...say, draft: "Still on for Saturday? I'll be there.", rewordOf: sid }],
        "agent",
      )
    ).ok,
    true,
    "a redo for the same person",
  );
  const again = s.list().suggestion;
  await s.change([{ op: "answer-suggestion", id: again.id, outcome: "copied" }], "person");
  assert.equal(s.list().suggestion, null);
  assert.equal(s.list().answered.at(-1).outcome, "copied");
  clock += SUGGEST_EVERY_MS;
  assert.equal(
    (await s.change([{ ...say, person: "tom", ask: "Ask Tom how the job's going?" }], "agent")).ok,
    true,
    "a day later, the next one",
  );
});

test("one writer: the page and the agent at once, neither change lost", async () => {
  const s = store();
  await s.change([{ op: "add-person", id: "sam", name: "Sam Reyes" }], "agent");
  await Promise.all([
    s.change([{ op: "remember", id: "sam", text: "A" }], "agent"),
    s.change([{ op: "remember", id: "sam", text: "B" }], "person"),
  ]);
  assert.deepEqual(
    s
      .list()
      .people[0].notes.map((n) => n.text)
      .sort(),
    ["A", "B"],
  );
  assert.equal(s.list().marker, "r3");
});

test("index.md: one line a person", () => {
  assert.equal(
    indexOf({ people: [] }).trim(),
    "# Contacts, one line each (written by the list; don't edit)",
  );
  assert.match(
    indexOf({
      people: [{ id: "p", name: "Lena Brandt", who: "Your first client", cadenceDays: 30 }],
    }),
    /^- p · Lena Brandt · Your first client · last talked never noted · every 30 days$/m,
  );
});

test("routes: the marker (changed: false when nothing moved), who wrote (the page names an Origin; as: agent from the page), JSON only, unknown paths", async () => {
  const root = fresh();
  const server = createServer({ store: store(root) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, headers = {}) =>
    fetch(`${base}/api/contacts/change`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  try {
    const first = await (await fetch(`${base}/api/contacts/list`)).json();
    assert.equal(first.changed, true);
    const same = await (await fetch(`${base}/api/contacts/list?since=${first.marker}`)).json();
    assert.deepEqual(same, { ok: true, changed: false, marker: first.marker });
    assert.equal(
      (
        await post(
          { ops: [{ op: "add-person", id: "june", name: "June Okafor" }] },
          { origin: base },
        )
      ).status,
      200,
    );
    const say = {
      op: "suggest",
      person: "june",
      ask: "Text her today?",
      draft: "Is Saturday still on?",
    };
    const fromPage = await post({ ops: [say] }, { origin: base });
    assert.equal(fromPage.status, 400, "the page's own suggestion is refused");
    const carried = await post({ ops: [say], as: "agent", drive: "d1" }, { origin: base });
    assert.equal(carried.status, 200, "the agent's, carried by the page");
    const l = await (await fetch(`${base}/api/contacts/list`)).json();
    assert.equal(l.people[0].by, "person");
    assert.equal(l.driveApplied, "d1");
    const notJson = await fetch(`${base}/api/contacts/change`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    assert.equal(notJson.status, 400);
    assert.equal((await fetch(`${base}/api/contacts/nope`)).status, 405);
    assert.equal((await fetch(`${base}/elsewhere`)).status, 404);
  } finally {
    server.close();
  }
});

test("rewording requires and consumes the person's request for that exact suggestion", async (t) => {
  const root = fresh();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const s = store(root),
    suggestion = {
      op: "suggest",
      person: "maya",
      ask: "Call today?",
      draft: "Would you like a catch-up?",
    };
  await s.change([{ op: "add-person", id: "maya", name: "Maya" }], "person");
  assert.equal((await s.change([suggestion], "agent")).ok, true);
  const original = s.list().suggestion.id;
  assert.equal((await s.change([{ ...suggestion, again: true }], "agent")).ok, false);
  assert.equal((await s.change([{ ...suggestion, rewordOf: original }], "agent")).ok, false);
  await s.change([{ op: "answer-suggestion", id: original, outcome: "reworded" }], "person");
  assert.equal(
    (await s.change([{ ...suggestion, rewordOf: original, draft: "Free for a call?" }], "agent"))
      .ok,
    true,
  );
  const replacement = s.list().suggestion;
  assert.notEqual(replacement.id, original);
  assert.equal(
    (await s.change([{ ...suggestion, rewordOf: original, draft: "A late answer" }], "agent")).ok,
    false,
  );
  assert.equal(s.list().suggestion.draft, "Free for a call?");
  assert.equal((await s.change([{ ...suggestion, again: true }], "agent")).ok, false);
});

test("a repeated delivery does not duplicate remembered words or conversations after a person changes the list", async (t) => {
  const root = fresh();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const s = store(root);
  await s.change([{ op: "add-person", id: "maya", name: "Maya" }], "person");
  const ops = [
    { op: "remember", id: "maya", text: "Send the garden plan" },
    { op: "talked", id: "maya", said: "Walked by the river" },
  ];
  await Promise.all([s.change(ops, "agent", "", "boot.1"), s.change(ops, "agent", "", "boot.1")]);
  await s.change([{ op: "remember", id: "maya", text: "The latest person note" }], "person");
  await s.change([{ op: "remember", id: "maya", text: "A later delivery" }], "agent", "", "boot.2");
  const before = s.list().marker;
  const repeat = await s.change(ops, "agent", "", "boot.1");
  assert.equal(repeat.already, true);
  assert.equal(repeat.drive, "boot.1");
  assert.equal(s.list().marker, before);
  assert.equal(s.list().people[0].talks.length, 1);
  assert.equal(s.list().people[0].notes.length, 3);
});

test("new notes never silently discard an old unresolved fact", async (t) => {
  const root = fresh();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const s = store(root);
  await s.change([{ op: "add-person", id: "maya", name: "Maya" }], "person");
  await s.change(
    Array.from({ length: 120 }, (_, i) => ({ op: "remember", id: "maya", text: `Fact ${i}` })),
    "person",
  );
  assert.equal(s.list().people[0].notes.length, 120);
  assert.equal(s.list().people[0].notes[0].text, "Fact 0");
});

test("HTTP validation identifies a whole rejected delivery and a correction can follow", async (t) => {
  const root = fresh();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const s = store(root),
    server = createServer({ store: s });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const send = (ops, drive) =>
    fetch(`http://127.0.0.1:${server.address().port}/api/contacts/change`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-openrig-studio-page": "1" },
      body: JSON.stringify({ ops, drive, as: "agent" }),
    });
  const rejected = await send(
    [{ op: "add-person", id: "maya", name: "Maya" }, { op: "unknown" }],
    "boot.7",
  );
  assert.equal(rejected.status, 400);
  const body = await rejected.json();
  assert.equal(body.rejected, true);
  assert.equal(body.drive, "boot.7");
  const evidence = await (
    await fetch(`http://127.0.0.1:${server.address().port}/api/contacts/list`)
  ).json();
  assert.equal(evidence.driveRejections?.[0]?.drive, "boot.7");
  assert.equal(s.list().people.length, 0);
  const corrected = await send([{ op: "add-person", id: "maya", name: "Maya" }], "boot.8");
  assert.equal(corrected.status, 200);
  assert.equal((await corrected.json()).drive, "boot.8");
});

test("notes.md, the keeper's file, is kept private like the list: 0600, even after the keeper writes it with a looser mode", async () => {
  const root = fresh(),
    s = store(root);
  await s.change([{ op: "add-person", name: "Tom Alder" }], "person");
  const notes = path.join(root, "notes.md");
  assert.equal(fs.statSync(notes).mode & 0o777, 0o600, "made private with the list's first write");
  fs.rmSync(notes);
  fs.writeFileSync(notes, "Leave Tom be until spring.\n", { mode: 0o644 });
  await s.change([{ op: "add-person", name: "June Park" }], "person");
  assert.equal(
    fs.statSync(notes).mode & 0o777,
    0o600,
    "a keeper's looser file is made private again",
  );
  assert.equal(
    fs.readFileSync(notes, "utf8"),
    "Leave Tom be until spring.\n",
    "its words are never touched",
  );
});

// The one a day is Contacts bringing a suggestion by itself; a reword is the person asking for one, so it never uses up the day.
test("a reword of an old suggestion, done today, doesn't use up today's one suggestion", async () => {
  const s = store();
  await s.change(
    [
      { op: "add-person", id: "june", name: "June Okafor" },
      { op: "add-person", id: "tom", name: "Tom Alder" },
    ],
    "agent",
  );
  const say = {
    op: "suggest",
    person: "june",
    ask: "Text her?",
    draft: "Still on for the show?",
    why: "Her show opens soon.",
  };
  await s.change([say], "agent");
  const before = s.list().lastSuggestedAt;
  clock += 20 * SUGGEST_EVERY_MS; // weeks later, the old suggestion still open
  const sid = s.list().suggestion.id;
  await s.change([{ op: "answer-suggestion", id: sid, outcome: "reworded" }], "person");
  assert.equal(
    (await s.change([{ ...say, draft: "Is the show still on?", rewordOf: sid }], "agent")).ok,
    true,
    "the reword lands",
  );
  assert.equal(s.list().lastSuggestedAt, before, "and doesn't count as today's suggestion");
  const again = s.list().suggestion;
  await s.change([{ op: "answer-suggestion", id: again.id, outcome: "dismissed" }], "person");
  assert.equal(
    (
      await s.change(
        [{ ...say, person: "tom", ask: "Call Tom?", draft: "Free for a walk?" }],
        "agent",
      )
    ).ok,
    true,
    "today's one suggestion is still Contacts' to bring",
  );
});
