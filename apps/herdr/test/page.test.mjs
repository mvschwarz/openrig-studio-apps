// The Herdr page's own rules, read from its source: a seat in the link decides the page it opens on, a layout answer for a rig
// that's no longer selected is dropped, and an enlarged pane that isn't on the page being drawn is let go.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../app/herdr.html", import.meta.url), "utf8");
const loadLayout = html.match(/async function loadLayout\(\{ page \} = \{\}\) \{[^]*?\n\}/)[0];

test("a seat named in the link decides the page; a page-only link still opens its page", () => {
  assert.match(
    loadLayout,
    /const seatShown = !!state\.seat && r\.body\.pages\.some\(\(pg\) => panesOf\(pg\)\.some\(\(x\) => x\.seat === state\.seat\)\);/,
  );
  assert.match(loadLayout, /seatShown \? pageOf\(r\.body, state\.seat\) : page \?\? state\.page/);
});

test("a layout answer for a rig that's no longer selected, or from an older request, is dropped before it's drawn", () => {
  assert.match(loadLayout, /const rig = state\.rig, gen = \+\+layoutGen;/);
  assert.match(loadLayout, /if \(rig !== state\.rig \|\| gen !== layoutGen\) return;/);
  assert.ok(
    loadLayout.indexOf("gen !== layoutGen") < loadLayout.indexOf("state.layout = r.body"),
    "checked before anything is kept",
  );
});

test("an enlarged pane whose seat isn't on the page being drawn is let go", () => {
  const draw = html.match(/function draw\(\) \{[^]*?\n\}/)[0];
  assert.match(
    draw,
    /if \(state\.focus && !panes\.some\(\(x\) => x\.node\.seat === state\.focus\)\) state\.focus = "";/,
  );
});
