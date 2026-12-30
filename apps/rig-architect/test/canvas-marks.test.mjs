// Marks a person pinned to Rig Architect's cards follow them: the canvas says once when its view has settled, and the page asks its
// Studio to measure the marks again (annotation-refresh). At a narrow canvas the change note keeps a readable width above the zoom bar.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installCanvas } from "../vendor/rig-architect/graph-canvas.js";

const html = readFileSync(new URL("../app/rig-architect.html", import.meta.url), "utf8");

function fakeCanvas() {
  const listeners = {};
  const stage = { style: {} };
  const content = { dataset: { w: "800", h: "400" } };
  const root = {
    querySelector: (sel) => (sel === ".gc-stage" ? stage : sel === ".gc-content" ? content : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 432, height: 600 }),
    addEventListener: (t, f) => {
      (listeners[t] ??= []).push(f);
    },
    removeEventListener: () => {},
    classList: { add() {}, remove() {} },
  };
  const fire = (t, e) => {
    for (const f of listeners[t] ?? []) f(e);
  };
  return { root, stage, fire };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("the canvas tells onView once when its view settles, after a fit, a zoom or a run of moves", async () => {
  const { root, fire } = fakeCanvas();
  let views = 0;
  const undo = installCanvas(root, { onView: () => views++ });
  await wait(200);
  assert.equal(views, 1, "the first fit");
  for (let i = 0; i < 5; i++) fire("keydown", { key: "+", preventDefault() {} });
  await wait(50);
  assert.equal(views, 1, "not yet: still moving");
  await wait(200);
  assert.equal(views, 2, "one call for the run of zooms");
  fire("keydown", { key: "0", preventDefault() {} });
  undo();
  await wait(200);
  assert.equal(views, 2, "an undone canvas says nothing more");
});

test("without onView the canvas works as before", async () => {
  const { root, stage } = fakeCanvas();
  const undo = installCanvas(root);
  assert.match(stage.style.transform, /translate\(.+\) scale\(.+\)/);
  undo();
});

test("the page asks its Studio to measure marks again once the diagram has moved, and after a redraw's cards have moved", () => {
  const nudge = html.match(/function nudgeMarks\(ms = 0\) \{[^]*?\n\}/)?.[0] ?? "";
  assert.match(
    nudge,
    /window\.parent\.postMessage\(\{ t: "annotation-refresh" \}, location\.origin\)/,
    "the app contract's message, same origin only",
  );
  assert.match(
    nudge,
    /nudgeDue = Math\.max\(Date\.now\(\) \+ ms, nudgeDue\);/,
    "a quick nudge never cuts short a longer wait",
  );
  assert.match(
    html,
    /installCanvas\(\$\("canvas"\), \{ onView: \(\) => nudgeMarks\(\) \}\);\n\s+nudgeMarks\(800\);/,
  );
});

test("at a narrow canvas the change note keeps the canvas's width and sits above the zoom bar", () => {
  assert.match(html, /\.gc-canvas \{ container-type:inline-size; \}/);
  assert.match(
    html,
    /@container \(max-width: 760px\) \{ \.said \{ max-width:calc\(100% - 40px\); bottom:64px; \} \}/,
  );
});

test("Open this rig in Agents opens Agents on that rig, not every agent", () => {
  const opens = [
    ...html.matchAll(/href="([^"]*)" target="_top">Open (?:this|your) rig in Agents</g),
  ].map((m) => m[1]);
  assert.equal(opens.length, 2, "the running rig's panel and a finished start's");
  for (const href of opens) assert.equal(href, "${esc(rigAgentsHref(t.name))}");
  assert.match(
    html,
    /const rigAgentsHref = \(name\) => `\/agents\?in=\$\{encodeURIComponent\(`rig:here\|\$\{name\}`\)\}`;/,
  );
});
