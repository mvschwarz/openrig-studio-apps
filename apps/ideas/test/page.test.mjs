// Exercise the page's actual event sequence with controlled network and speech results.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import os from "node:os";
import path from "node:path";
import { createStore } from "../../../providers/studio-ideas/ideas.mjs";
import * as view from "../vendor/ideas/view.mjs";

function page(options = {}) {
  let focus = null,
    focusFailure = "";
  const elements = new Map(),
    listeners = {},
    calls = [],
    timers = new Map();
  let n = 0;
  const element = (id) => {
    if (!elements.has(id))
      elements.set(id, {
        hidden: false,
        value: "",
        innerHTML: "",
        textContent: "",
        clientWidth: 1000,
        classList: { toggle() {}, add() {}, remove() {} },
        setAttribute() {},
        focus() {},
        querySelector() {
          return null;
        },
        addEventListener(type, fn) {
          this[type] = fn;
        },
      });
    return elements.get(id);
  };
  const board = {
    ok: true,
    changed: true,
    marker: "r0",
    ideas: [],
    groups: [],
    connections: [],
    views: ["board"],
  };
  let boardWait = null,
    rejectDrive = false;
  let readFails = false,
    postFails = false,
    drive = null,
    waiting = [],
    posts = 0;
  class Speech {
    start() {}
    stop() {}
    abort() {}
  }
  const context = vm.createContext({
    ...view,
    console,
    URLSearchParams,
    Date,
    CSS: { escape: (s) => s },
    document: {
      getElementById: element,
      querySelector() {
        return null;
      },
      addEventListener(type, fn) {
        listeners[type] = fn;
      },
    },
    location: { origin: "http://localhost" },
    navigator: { language: "en-US" },
    ...(options.storage ? { localStorage: options.storage } : {}),
    window: { SpeechRecognition: Speech, parent: { postMessage() {} } },
    setTimeout(fn) {
      timers.set(++n, fn);
      return n;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    fetch: async (url, init) => {
      calls.push({ url, init });
      let body;
      if (url.startsWith("/api/ideas/board")) {
        if (boardWait) await boardWait;
        body = readFails
          ? { ok: false, error: "temporarily unreadable" }
          : options.store
            ? { ok: true, changed: true, ...options.store.board() }
            : structuredClone(board);
      } else if (url.startsWith("/api/ideas/talk") && !init?.method)
        body = { ok: true, waiting: structuredClone(waiting) };
      else if (url === "/api/ideas/talk") {
        const text = JSON.parse(init.body).text;
        waiting.push({ id: "talk-a", text, waiting: true });
        body = { ok: true, talk: waiting.at(-1) };
      } else if (url === "/api/ideas/change") {
        posts++;
        const input = JSON.parse(init.body);
        body = options.store
          ? await options.store.change(input.ops, "agent", input.note, input.drive)
          : rejectDrive
            ? { ok: false, rejected: true, drive: input.drive, error: "Unknown op" }
            : postFails
              ? { ok: false, error: "write unavailable" }
              : { ok: true, drive: input.drive, marker: "r1" };
        if (!options.store && rejectDrive) {
          board.driveRejections = [{ drive: input.drive, error: "Unknown op" }];
          board.marker = "r-rejected";
        }
        if (!options.store && !postFails && !rejectDrive) {
          board.marker = "r1";
          board.driveApplied = input.drive;
        }
      } else if (url.startsWith("/api/drive"))
        body = drive
          ? { ok: true, changed: true, marker: `boot.${drive.gen ?? 7}`, op: { gen: 7, ...drive } }
          : { ok: true, changed: false };
      else if (url === "/api/focus") {
        if (focusFailure === "transport") throw new Error("focus lost");
        body = { ok: focusFailure !== "http" };
        if (body.ok) focus = JSON.parse(init.body);
      } else body = { ok: true };
      return {
        ok: body.ok,
        status:
          body.status ?? (body.ok ? 200 : rejectDrive && url === "/api/ideas/change" ? 400 : 503),
        json: async () => body,
      };
    },
  });
  const html = fs.readFileSync(new URL("../app/ideas.html", import.meta.url), "utf8");
  const script = html
    .match(/<script type="module">([\s\S]*?)<\/script>/)[1]
    .replace(/^import .+;$/m, "")
    .replace(/draw\(\);\s*\/\/ The board first[\s\S]*$/, "");
  vm.runInContext(
    `${script}\n globalThis.app = {state, load, pollOnce, openSay, stopListening, closeSay, typed, sendTalk, get rec(){return rec;}};`,
    context,
  );
  return {
    app: context.app,
    get focus() {
      return focus;
    },
    set focus(v) {
      focus = v;
    },
    set focusFailure(v) {
      focusFailure = v;
    },
    element,
    listeners,
    calls,
    board,
    timers,
    set boardWait(v) {
      boardWait = v;
    },
    set rejectDrive(v) {
      rejectDrive = v;
    },
    set readFails(v) {
      readFails = v;
    },
    set postFails(v) {
      postFails = v;
    },
    set drive(v) {
      drive = v;
    },
    get posts() {
      return posts;
    },
    get waiting() {
      return waiting;
    },
    set waiting(v) {
      waiting = v;
    },
  };
}

test("a retained drive survives the first failed board read and lands once reading recovers", async () => {
  const p = page();
  p.drive = { op: "change", ops: [{ op: "suggest", text: "Swap seeds" }] };
  p.readFails = true;
  await p.app.load();
  await p.app.pollOnce();
  assert.equal(p.posts, 0);
  p.readFails = false;
  await p.app.load();
  await p.app.pollOnce();
  await p.app.pollOnce();
  assert.equal(p.posts, 1);
  assert.ok(p.calls.some((c) => c.url.includes("applied=7")));
});

test("a failed drive stays pending and visible across an unrelated person write, then retries", async () => {
  const p = page();
  p.drive = { op: "change", ops: [{ op: "suggest", text: "Swap seeds" }] };
  await p.app.load();
  p.postFails = true;
  await p.app.pollOnce();
  p.board.marker = "r-person";
  await p.app.load();
  await p.app.pollOnce();
  assert.equal(p.posts, 2, "the retained change is retried without a new delivery");
  assert.match(p.element("notice").textContent, /write unavailable/);
  assert.ok(!p.calls.some((c) => c.url.includes("applied=7")));
  p.postFails = false;
  await p.app.pollOnce();
  await p.app.pollOnce();
  assert.equal(p.posts, 3);
  assert.ok(p.calls.some((c) => c.url.includes("applied=7")));
});

test("supported speech errors preserve words and always offer typing", async () => {
  for (const error of ["audio-capture", "network", "no-speech", "not-allowed", "aborted"]) {
    const p = page();
    await p.app.load();
    p.app.openSay();
    const speech = p.app.rec;
    speech.onresult({
      resultIndex: 0,
      results: [Object.assign([{ transcript: "A lending shelf" }], { isFinal: true })],
    });
    speech.onerror({ error });
    assert.equal(p.element("say").hidden, false);
    assert.match(p.element("said").value, /A lending shelf/);
    assert.match(p.element("sayhint").textContent, /typ/i);
  }
});

test("typing can be chosen even when speech is supported, and unexpected speech end keeps the words", async () => {
  const p = page();
  await p.app.load();
  p.element("type").click();
  assert.equal(p.element("say").hidden, false);
  p.app.closeSay();
  p.app.openSay();
  const speech = p.app.rec;
  speech.onresult({
    results: [Object.assign([{ transcript: "Seed catalogues" }], { isFinal: true })],
  });
  await speech.onend();
  assert.equal(p.element("said").value, "Seed catalogues");
  assert.equal(p.element("say").hidden, false);
});

test("speech longer than one capture is preserved for editing rather than losing its tail", async () => {
  const p = page();
  await p.app.load();
  p.app.openSay();
  const words = "a".repeat(20001);
  p.app.rec.onresult({ results: [Object.assign([{ transcript: words }], { isFinal: true })] });
  assert.equal(p.element("said").value, words);
  assert.equal(p.waiting.length, 0);
  assert.match(p.element("sayhint").textContent, /shorter/);
});

test("stopping speech waits for the final result rather than posting an earlier snapshot", async () => {
  const p = page();
  await p.app.load();
  p.app.openSay();
  const speech = p.app.rec;
  const stopping = p.app.stopListening();
  assert.equal(p.waiting.length, 0);
  speech.onresult({
    resultIndex: 0,
    results: [Object.assign([{ transcript: "A lending shelf for seeds" }], { isFinal: true })],
  });
  await speech.onend();
  await stopping;
  assert.equal(p.waiting.length, 1);
  assert.equal(p.waiting[0].text, "A lending shelf for seeds");
});

test("saved input stays visible without an agent and is restored from the pending read", async () => {
  const p = page();
  await p.app.load();
  await p.app.sendTalk("A lending shelf for seeds");
  p.app.closeSay();
  assert.match(p.element("pending").innerHTML, /A lending shelf for seeds/);
  assert.match(p.element("pending").innerHTML, /waiting/i);
  const reloaded = page();
  reloaded.waiting = p.waiting;
  await reloaded.app.load();
  assert.match(reloaded.element("pending").innerHTML, /A lending shelf for seeds/);
});

test("Type focuses the edited draft without restoring stale speech", async () => {
  const p = page();
  await p.app.load();
  p.app.openSay();
  p.app.rec.onresult({
    results: [Object.assign([{ transcript: "Plant herbs" }], { isFinal: true })],
  });
  p.app.rec.onerror({ error: "network" });
  p.element("said").value = "Plant herbs by the kitchen";
  p.element("type").click();
  assert.equal(p.element("said").value, "Plant herbs by the kitchen");
});

test("a successful save's delayed refresh cannot close a newly edited capture", async () => {
  const p = page();
  await p.app.load();
  p.element("type").click();
  p.element("said").value = "First thought";
  let release;
  p.boardWait = new Promise((r) => {
    release = r;
  });
  const saving = p.element("say").submit({ preventDefault() {} });
  for (let i = 0; i < 12; i++) await Promise.resolve();
  if (p.element("type").disabled) {
    assert.equal(
      p.element("said").disabled,
      true,
      "editing stays unavailable until this submission closes",
    );
    release();
    await saving;
  } else {
    p.element("type").click();
    p.element("said").value = "A newer thought";
    release();
    await saving;
    assert.equal(p.element("say").hidden, false);
    assert.equal(p.app.state.talking, true);
    assert.equal(p.element("said").value, "A newer thought");
  }
});

test("a confirmed whole-batch rejection is reconciled so a corrected delivery can follow", async () => {
  const p = page();
  await p.app.load();
  p.drive = { op: "change", ops: [{ op: "unknown" }] };
  p.rejectDrive = true;
  await p.app.pollOnce();
  await p.app.pollOnce();
  assert.equal(p.posts, 1, "a definitive rejection is not retried forever");
  assert.match(p.element("notice").textContent, /needs correction/i);
  const focus = p.calls.filter((c) => c.url === "/api/focus").at(-1);
  assert.deepEqual(JSON.parse(focus.init.body).view.delivery, {
    marker: "boot.7",
    status: "rejected",
    error: "Unknown op",
  });
  p.rejectDrive = false;
  p.drive = { op: "change", gen: 8, ops: [{ op: "suggest", text: "A corrected suggestion" }] };
  await p.app.pollOnce();
  await p.app.pollOnce();
  assert.equal(p.posts, 2);
  assert.equal(p.app.state.driveWhy, "");
  assert.ok(p.calls.some((c) => c.url.includes("applied=8")));
});

for (const failure of ["transport", "http"])
  test(`a rejection stays readable when focus ${failure} fails and another app replaces focus`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ideas-rejection-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = createStore({ root }),
      p = page({ store });
    await p.app.load();
    p.focusFailure = failure;
    p.drive = { op: "change", ops: [{ op: "unknown" }] };
    await p.app.pollOnce();
    const rejection = store.board().driveRejections?.find((r) => r.drive === "boot.7");
    assert.equal(
      rejection?.drive,
      "boot.7",
      "the agent can read durable rejection evidence without a successful focus write",
    );
    p.focusFailure = "";
    p.focus = { surface: "content", view: { mode: "writing" } };
    const reopened = createStore({ root });
    assert.equal(reopened.board().driveRejections[0].drive, "boot.7");
    p.drive = {
      op: "change",
      gen: 8,
      ops: [{ op: "add-idea", id: "herbs", title: "Plant herbs" }],
    };
    await p.app.pollOnce();
    await p.app.pollOnce();
    assert.equal(store.board().ideas[0].id, "herbs");
    assert.equal(store.board().driveReceipts.at(-1).drive, "boot.8");
  });

test("a rejected delivery waits until its persisted evidence can be read", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ideas-rejection-read-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createStore({ root }),
    p = page({ store });
  await p.app.load();
  p.readFails = true;
  p.drive = { op: "change", ops: [{ op: "unknown" }] };
  await p.app.pollOnce();
  assert.equal(store.board().driveRejections[0].drive, "boot.7");
  assert.ok(!p.calls.some((c) => c.url.includes("applied=7")));
  p.readFails = false;
  await p.app.pollOnce();
  await p.app.pollOnce();
  assert.ok(p.calls.some((c) => c.url.includes("applied=7")));
  assert.equal(store.board().driveRejections.length, 1);
});

test("an older card shows its day while today's card keeps the date quiet", async () => {
  const p = page(),
    now = new Date();
  p.board.ideas = [
    { id: "old", title: "A seed library", saidAt: `${now.getFullYear() - 1}-03-11`, state: "kept" },
    { id: "today", title: "Saturday opening", saidAt: now.toISOString(), state: "kept" },
  ];
  await p.app.load();
  const markup = p.element("board").innerHTML;
  const old = markup.match(/<article[^>]*data-idea="old"[^]*?<\/article>/)?.[0];
  const today = markup.match(/<article[^>]*data-idea="today"[^]*?<\/article>/)?.[0];
  assert.ok(old);
  assert.ok(today);
  assert.match(old, /class="ib-card-when"[^>]*>11 Mar/);
  assert.doesNotMatch(today, /class="ib-card-when"/);
  assert.match(today, /class="ib-sr"[^>]*>Today,/);
});

test("a blocked or missing microphone is said as that, with the Type box open, never silence", async () => {
  for (const error of ["not-allowed", "service-not-allowed", "audio-capture"]) {
    const p = page();
    await p.app.load();
    p.app.openSay();
    p.app.rec.onerror({ error });
    assert.equal(p.element("say").hidden, false, `${error}: the Type box is open`);
    assert.match(
      p.element("sayhint").textContent,
      /microphone/i,
      `${error}: it says the microphone`,
    );
  }
});

test("Talk that hears nothing at all (no audio starts) says so after a few seconds and offers typing", async () => {
  const p = page();
  await p.app.load();
  p.app.openSay();
  assert.equal(p.element("listen").hidden, false, "listening");
  // The browser never starts its audio: the page's own wait runs out.
  for (const fn of [...p.timers.values()]) fn();
  assert.equal(p.element("say").hidden, false, "the Type box is open");
  assert.match(p.element("sayhint").textContent, /microphone|hear/i);
  // Audio that started is never cut short by that wait.
  const q = page();
  await q.app.load();
  q.app.openSay();
  q.app.rec.onaudiostart?.();
  for (const fn of [...q.timers.values()]) fn();
  assert.equal(q.element("listen").hidden, false, "still listening once audio started");
});

test("typed words not yet added come back after a reload, and go once added or cancelled", async () => {
  const kept = new Map(),
    storage = {
      getItem: (k) => kept.get(k) ?? null,
      setItem: (k, v) => kept.set(k, String(v)),
      removeItem: (k) => kept.delete(k),
    };
  const p = page({ storage });
  await p.app.load();
  p.element("type").click();
  p.element("said").value = "A lending shelf by the door";
  p.element("said").input?.({});
  const q = page({ storage });
  await q.app.load();
  await new Promise((r) => setImmediate(r));
  assert.equal(q.element("say").hidden, false, "the Type box is open again");
  assert.equal(
    q.element("said").value,
    "A lending shelf by the door",
    "with the words typed before the reload",
  );
  q.app.closeSay();
  const r = page({ storage });
  await r.app.load();
  await new Promise((res) => setImmediate(res));
  assert.equal(r.element("said").value, "", "cancelled: nothing comes back");
});
