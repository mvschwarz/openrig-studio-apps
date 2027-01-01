// Exercise the actual Contacts page through controlled reads, clipboard results and person actions.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import * as view from "../vendor/contacts/view.mjs";

function page(options = {}) {
  const elements = new Map(),
    listeners = {},
    calls = [],
    timers = [],
    selected = [];
  let rejectDrive = false;
  let now = Date.UTC(2026, 11, 31),
    readFails = false,
    postFails = false,
    unchanged = false,
    clipboard = false,
    drive = null;
  const list = { ok: true, marker: "r0", people: [], suggestion: null };
  const element = (id) => {
    if (!elements.has(id)) {
      let contents = "";
      elements.set(id, {
        value: "",
        hidden: false,
        disabled: false,
        writes: 0,
        textContent: "",
        className: "",
        classList: { toggle() {} },
        setAttribute() {},
        focus() {},
        append() {},
        reset() {},
        get innerHTML() {
          return contents;
        },
        set innerHTML(v) {
          contents = v;
          this.writes++;
        },
        addEventListener(k, fn) {
          this[k] = fn;
        },
      });
    }
    return elements.get(id);
  };
  const context = vm.createContext({
    ...view,
    console,
    URLSearchParams,
    CSS: { escape: (s) => s },
    Date: class extends Date {
      static now() {
        return now;
      }
    },
    document: {
      hidden: false,
      getElementById: element,
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      createElement() {
        // A fresh node each time, with the children it's given (a string or a node), so a test can read what was selected.
        const kids = [];
        return {
          className: "",
          textContent: "",
          kids,
          append(...x) {
            kids.push(...x);
          },
        };
      },
      createRange() {
        return {
          selectNodeContents(node) {
            selected.push(node);
          },
        };
      },
      addEventListener(k, fn) {
        listeners[k] = fn;
      },
    },
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    window: { parent: { postMessage() {} } },
    location: { origin: "http://localhost" },
    ...(options.storage ? { localStorage: options.storage } : {}),
    navigator: {
      clipboard: {
        async writeText() {
          if (!clipboard) throw new Error("clipboard blocked");
        },
      },
    },
    setTimeout(fn) {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout() {},
    fetch: async (url, init) => {
      calls.push({ url, init });
      let body;
      if (url.startsWith("/api/contacts/list"))
        body = readFails
          ? { ok: false, error: "not readable" }
          : unchanged
            ? { ok: true, marker: list.marker, changed: false }
            : structuredClone(list);
      else if (url === "/api/contacts/change") {
        const input = JSON.parse(init.body);
        body = rejectDrive
          ? { ok: false, rejected: true, drive: input.drive, error: "Unknown op" }
          : postFails
            ? { ok: false, error: "write unavailable" }
            : {
                ok: true,
                done: [{ id: "maya" }],
                marker: "r1",
                ...(input.drive ? { drive: input.drive } : {}),
              };
        if (rejectDrive) {
          list.driveRejections = [{ drive: input.drive, error: "Unknown op" }];
          list.marker = "r-rejected";
        }
        if (!postFails && !rejectDrive) {
          list.marker = "r1";
          if (input.drive) list.driveApplied = input.drive;
          for (const op of input.ops) {
            if (op.op === "add-person")
              list.people.push({ id: "maya", name: op.name, who: op.who, notes: [], talks: [] });
            if (op.op === "answer-suggestion") list.suggestion = null;
          }
        }
      } else if (url.startsWith("/api/drive"))
        body = drive
          ? { ok: true, changed: true, marker: `boot.${drive.gen ?? 7}`, op: { gen: 7, ...drive } }
          : { ok: true, changed: false };
      else body = { ok: true };
      return {
        ok: body.ok,
        status: body.ok ? 200 : rejectDrive && url === "/api/contacts/change" ? 400 : 503,
        json: async () => body,
      };
    },
  });
  const html = fs.readFileSync(new URL("../app/contacts.html", import.meta.url), "utf8");
  const script = html
    .match(/<script type="module">([\s\S]*?)<\/script>/)[1]
    .replace(/^import .+;$/m, "")
    .replace(/draw\(\);\s*watch\(\).then\(poll\);/, "");
  vm.runInContext(`${script}\nglobalThis.app = {state, load, pollOnce, draw};`, context);
  return {
    app: context.app,
    element,
    list,
    calls,
    listeners,
    timers,
    set rejectDrive(v) {
      rejectDrive = v;
    },
    set now(v) {
      now = v;
    },
    set readFails(v) {
      readFails = v;
    },
    set postFails(v) {
      postFails = v;
    },
    set unchanged(v) {
      unchanged = v;
    },
    set clipboard(v) {
      clipboard = v;
    },
    set drive(v) {
      drive = v;
    },
    selected,
    get posts() {
      return calls.filter((c) => c.url === "/api/contacts/change");
    },
    click(data) {
      return listeners.click({ target: { closest: () => ({ dataset: data }) } });
    },
  };
}

test("a retained change waits for the first readable list and retries across unrelated writes", async () => {
  const p = page();
  p.drive = { op: "change", ops: [{ op: "remember", id: "maya", text: "Send the photos" }] };
  p.readFails = true;
  await p.app.load();
  await p.app.pollOnce();
  assert.equal(p.posts.length, 0);
  p.readFails = false;
  await p.app.load();
  p.postFails = true;
  await p.app.pollOnce();
  p.list.marker = "r-person";
  await p.app.load();
  await p.app.pollOnce();
  assert.equal(p.posts.length, 2);
  assert.match(p.element("notice").textContent, /write unavailable/);
  assert.ok(!p.calls.some((c) => c.url.includes("applied=7")));
  p.postFails = false;
  await p.app.pollOnce();
  await p.app.pollOnce();
  assert.equal(p.posts.length, 3);
  assert.ok(p.calls.some((c) => c.url.includes("applied=7")));
});

test("a blocked clipboard leaves the draft open and never records copied, including after a refresh", async () => {
  const p = page();
  p.list.people = [{ id: "maya", name: "Maya", notes: [], talks: [] }];
  p.list.suggestion = {
    id: "sug-one",
    person: "maya",
    ask: "Call?",
    draft: "Free for a catch-up?",
  };
  await p.app.load();
  await p.click({ copy: "sug-one" });
  assert.equal(p.posts.length, 0);
  assert.ok(p.list.suggestion);
  assert.match(p.element("sug").innerHTML, /Free for a catch-up/);
  p.timers.forEach((fn) => fn());
  await p.app.load();
  assert.ok(p.list.suggestion);
  p.clipboard = true;
  await p.click({ copy: "sug-one" });
  assert.equal(JSON.parse(p.posts[0].init.body).ops[0].outcome, "copied");
});

test("quiet status advances with time on an unchanged marker without redrawing every poll", async () => {
  const p = page();
  p.list.people = [
    {
      id: "maya",
      name: "Maya",
      cadenceDays: 28,
      lastTalked: new Date(Date.UTC(2026, 11, 3)).toISOString(),
      notes: [],
      talks: [],
    },
  ];
  await p.app.load();
  assert.doesNotMatch(p.element("list").innerHTML, /ct-name">Maya/);
  p.unchanged = true;
  const writes = p.element("list").writes;
  await p.app.load();
  assert.equal(p.element("list").writes, writes);
  p.now = Date.UTC(2027, 0, 1);
  await p.listeners.visibilitychange();
  assert.match(p.element("list").innerHTML, /ct-name">Maya/);
  assert.equal(p.element("list").writes, writes + 1);
});

test("a person can add a contact and record a conversation or fact without an agent; failed saves keep the words", async () => {
  const p = page();
  await p.app.load();
  assert.equal(typeof p.element("add-person").submit, "function");
  p.element("person-name").value = "Maya";
  p.element("person-who").value = "Neighbour";
  await p.element("add-person").submit({ preventDefault() {} });
  assert.equal(JSON.parse(p.posts[0].init.body).ops[0].op, "add-person");
  assert.equal(p.app.state.selected, "maya");
  assert.equal(p.element("person-actions").hidden, false);
  p.element("record-kind").value = "talked";
  p.element("record-text").value = "Walked by the river";
  await p.element("record").submit({ preventDefault() {} });
  assert.equal(JSON.parse(p.posts.at(-1).init.body).ops[0].op, "talked");
  p.element("record-kind").value = "remember";
  p.element("record-text").value = "Bring the garden plan";
  p.postFails = true;
  await p.element("record").submit({ preventDefault() {} });
  assert.equal(p.element("record-text").value, "Bring the garden plan");
});

test("a confirmed rejection is visible by its marker and permits a corrected delivery", async () => {
  const p = page();
  await p.app.load();
  p.rejectDrive = true;
  p.drive = { op: "change", ops: [{ op: "unknown" }] };
  await p.app.pollOnce();
  await p.app.pollOnce();
  assert.equal(p.posts.length, 1);
  assert.match(p.element("notice").textContent, /needs correction/);
  const focus = JSON.parse(p.calls.filter((c) => c.url === "/api/focus").at(-1).init.body);
  assert.equal(focus.view.delivery.marker, "boot.7");
  assert.equal(focus.view.delivery.status, "rejected");
  p.rejectDrive = false;
  p.drive = { op: "change", gen: 8, ops: [{ op: "remember", id: "maya", text: "Send a plan" }] };
  await p.app.pollOnce();
  await p.app.pollOnce();
  assert.equal(p.posts.length, 2);
  assert.equal(p.app.state.driveWhy, "");
});

test("unsaved words stay with their person while another row is picked", async () => {
  const p = page();
  p.list.people = [
    { id: "maya", name: "Maya" },
    { id: "noor", name: "Noor" },
  ];
  await p.app.load();
  await p.click({ person: "maya" });
  p.element("record-text").value = "Bring the garden plan";
  await p.click({ person: "noor" });
  assert.equal(p.element("record-text").value, "");
  p.element("record-text").value = "Ask about the exhibition";
  await p.click({ person: "maya" });
  assert.equal(p.element("record-text").value, "Bring the garden plan");
});

test("a conversation summary over its bound is kept for editing rather than truncated", async () => {
  const p = page();
  p.list.people = [{ id: "maya", name: "Maya" }];
  await p.app.load();
  await p.click({ person: "maya" });
  p.element("record-kind").value = "talked";
  p.element("record-text").value = "x".repeat(401);
  await p.element("record").submit({ preventDefault() {} });
  assert.equal(p.posts.length, 0);
  assert.equal(p.element("record-text").value.length, 401);
  assert.match(p.element("notice").textContent, /400/);
});

test("a blocked clipboard selects only the draft's words, never the quote marks around them", async () => {
  const p = page();
  p.list.people = [{ id: "maya", name: "Maya", notes: [], talks: [] }];
  p.list.suggestion = {
    id: "sug-one",
    person: "maya",
    ask: "Call?",
    draft: "Free for a catch-up?",
  };
  await p.app.load();
  await p.click({ copy: "sug-one" });
  const node = p.selected.at(-1);
  assert.ok(node, "the words are selected");
  assert.equal(node.textContent, "Free for a catch-up?", "exactly the draft, without “ ”");
});

test("a person with nothing noted says so once: 'Nothing noted yet.' under the name, and no time beside the bar", async () => {
  const p = page();
  p.list.people = [{ id: "rosa", name: "Rosa Lind", notes: [], talks: [] }];
  await p.app.load();
  await p.click({ view: "all" }); // a new person is in Everyone (nobody's going quiet yet)
  const h = p.element("list").innerHTML;
  assert.match(h, /Nothing noted yet\./);
  assert.doesNotMatch(h, /Not noted yet/);
  assert.doesNotMatch(h, /<span class="ct-since">/, "no empty time beside the bar");
});

test("a half-typed note comes back after a reload, with its person picked", async () => {
  const kept = new Map(),
    storage = {
      getItem: (k) => kept.get(k) ?? null,
      setItem: (k, v) => kept.set(k, String(v)),
      removeItem: (k) => kept.delete(k),
    };
  const p = page({ storage });
  p.list.people = [{ id: "maya", name: "Maya" }];
  await p.app.load();
  await p.click({ person: "maya" });
  p.element("record-text").value = "Bring the garden plan";
  p.element("record-text").input?.({});
  const q = page({ storage });
  q.list.people = [{ id: "maya", name: "Maya" }];
  await q.app.load();
  assert.equal(q.app.state.selected, "maya", "its person is picked again");
  assert.equal(
    q.element("record-text").value,
    "Bring the garden plan",
    "with the words typed before the reload",
  );
});
