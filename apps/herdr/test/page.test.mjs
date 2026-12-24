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

test("an address change applies its page: another rig opens on it, a page-only change opens it, and a named seat still decides its page", () => {
  const follow = html.match(/const followHash = \(\) => \{[^]*?\n\};/)?.[0] ?? "";
  assert.match(follow, /const m = hashMove\(wanted\(\), state\); if \(!m\) return;/);
  assert.match(follow, /if \(m\.rig\) \{ showRig\(m\.rig, \{ seat: m\.seat, page: m\.page \}\); return; \}/);
  assert.match(follow, /state\.seat = ""; state\.page = state\.layout \? Math\.min\(m\.page, Math\.max\(0, state\.layout\.pages\.length - 1\)\) : m\.page;/);
  const show = html.match(/async function showRig\([^]*?\n\}/)[0];
  assert.match(show, /\{ seat = "", focus = false, page = null \} = \{\}/);
  assert.match(show, /await loadLayout\(\{ page \}\);/, "showRig passes the page on; loadLayout lets a shown seat decide");
});

test("choosing another pane on a phone's strip lets go of the enlarged one, so the chosen pane is shown and can take typing", () => {
  const strip = html.match(/\$\("strip"\)\.addEventListener\("click", [^\n]*/)[0];
  assert.match(strip, /state\.seat = b\.dataset\.show; if \(state\.focus !== state\.seat\) state\.focus = ""; draw\(\);/);
});
