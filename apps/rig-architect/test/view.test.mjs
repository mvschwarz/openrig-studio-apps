// Rig Architect's page, the pure parts: the canvas's HTML (the lead, the pods, each seat's start state), the one-line change notes,
// and the drive ops (starting is never one). Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import {
  canvasHtml,
  changeNote,
  applyOp,
  teamLayout,
  designKey,
} from "../vendor/rig-architect/view.js";

const team = () => ({
  name: "pr-review-notes",
  summary: "Reviews pull requests.",
  pods: [
    {
      id: "orch",
      label: "Lead",
      members: [{ id: "lead", agent: "orchestrator", runtime: "claude-code" }],
    },
    {
      id: "review",
      label: "Review",
      members: [
        { id: "r1", agent: "independent-reviewer", runtime: "codex", from: "code-review" },
        { id: "notes", agent: "synthesizer", runtime: "claude-code" },
      ],
    },
  ],
  edges: [],
});

test("the canvas: the seat called lead on top with its tag, one node per seat, pods by their labels, and the names escaped", () => {
  const t = team();
  t.pods[1].label = "<b>Review</b>";
  const h = canvasHtml(t);
  assert.equal((h.match(/data-seat=/g) ?? []).length, 3);
  assert.match(h, /data-seat="orch\.lead"[^>]*>.*?<span class="gc-leadtag">Lead<\/span>/);
  assert.ok(h.includes("&lt;b&gt;Review&lt;/b&gt;") && !h.includes("<b>Review</b>"));
  assert.ok(h.includes(">Codex<"), "a seat names its runtime");
  const lay = teamLayout(t);
  assert.ok(lay.regions[0].rigs[0].lead, "laid out with a lead");
  assert.equal(
    lay.regions[0].rigs[0].pods.length,
    1,
    "the lead's own pod has no other seats, so one column",
  );
});

test("while a team starts, each seat shows its state; a fresh seat and the selected one are marked; no team says what to do", () => {
  const h = canvasHtml(team(), {
    states: { "orch.lead": "ready", "review.r1": "starting", "review.notes": "failed" },
    fresh: new Set(["review.notes"]),
    selected: "review.r1",
  });
  assert.match(h, /class="gc-node lead st-ready"/);
  assert.match(h, /class="gc-node st-starting selected"/);
  assert.match(h, /class="gc-node st-failed fresh"/);
  assert.ok(
    h.includes(">Running<") && h.includes(">Starting<") && h.includes(">Didn&#39;t start<"),
  );
  assert.match(canvasHtml(null), /No team yet\. Pick a public rig in the Library/);
});

test("changeNote: added, removed and changed seats in one line; nothing when nothing changed", () => {
  const a = team(),
    b = team();
  b.pods[1].members.push({ id: "r2", agent: "independent-reviewer", runtime: "claude-code" });
  b.pods[1].members = b.pods[1].members.filter((m) => m.id !== "notes");
  b.pods[1].members[0].runtime = "claude-code";
  assert.equal(
    changeNote(a, b),
    "Added review.r2 (independent-reviewer). Removed review.notes. Changed review.r1.",
  );
  assert.equal(changeNote(a, team()), "");
  assert.equal(
    changeNote(null, a),
    "Added orch.lead (orchestrator), review.r1 (independent-reviewer), review.notes (synthesizer).",
  );
});

test("drive ops: show-team, use-rig, select and check; start is refused, so only the person's click starts a team", () => {
  assert.deepEqual(applyOp({ op: "show-team", team: team(), note: "Added notes." }), {
    team: team(),
    note: "Added notes.",
  });
  assert.ok(applyOp({ op: "show-team" }).refused);
  assert.ok(
    applyOp({ op: "show-team", team: { name: "x", pods: [{ id: "a" }] } }).refused,
    "a pod without its members list",
  );
  const library = { rigs: [{ name: "code-review", team: team() }] };
  assert.equal(
    applyOp({ op: "use-rig", rig: "code-review" }, { library }).note,
    "Started from the code-review rig.",
  );
  assert.match(applyOp({ op: "use-rig", rig: "nope" }, { library }).refused, /no rig called nope/);
  assert.deepEqual(applyOp({ op: "select", seat: "review.r1" }), { select: "review.r1" });
  assert.deepEqual(applyOp({ op: "check" }), { check: true });
  assert.match(applyOp({ op: "start" }).refused, /person's own click/);
  assert.match(applyOp({ op: "dance" }).refused, /Unknown op dance/);
});

test("designKey: the same seats and lines are the same design; a seat added or a runtime changed isn't", () => {
  const a = team(),
    b = team();
  b.name = "other-name";
  b.summary = "Other words.";
  b.pods[0].label = "Boss";
  assert.equal(designKey(a), designKey(b));
  b.pods[1].members[0].runtime = "claude-code";
  assert.notEqual(designKey(a), designKey(b));
});
