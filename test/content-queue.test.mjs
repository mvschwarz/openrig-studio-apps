// Writing's content queue (apps/content/vendor/content/content.js): STATUS.json items, their state, the exact revision an approval
// names, and the calendar. The first case is a held post and a rejected one sharing a folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as C from "../apps/content/vendor/content/content.js";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const STATUS = {
  source_task: "invented-source",
  items: [
    {
      id: "review",
      files: ["01-review.txt", "01-review-self-reply.txt"],
      status: "held",
      approved: false,
      scheduled_at: null,
      destination: "personal X",
      include_in_active_queue: true,
      proposed_at: "2026-12-16T17:00:00Z",
      agent: "lead@growth-invented",
      extra: { keep: 1 },
    },
    {
      id: "story",
      files: ["02-story.txt"],
      status: "rejected",
      approved: false,
      scheduled_at: null,
      include_in_active_queue: false,
    },
  ],
  posting_authorized: false,
};
const revisionOf = (texts, media = []) =>
  sha(
    C.revisionInput([
      ...texts.map(([path, t]) => ({ kind: "file", path, sha256: sha(t) })),
      ...media.map(([path, b]) => ({ kind: "media", path, sha256: sha(b) })),
    ]),
  );

test("a held post shows held, never approved or scheduled; a rejected one in the same folder stays off the calendar and the active queue", () => {
  const p = C.parseStatus(JSON.stringify(STATUS));
  assert.equal(p.ok, true);
  const [review, story] = p.items;
  assert.deepEqual(
    [review.state, review.active, review.scheduled_at, review.proposed_at],
    ["held", true, null, "2026-12-16T17:00:00.000Z"],
  );
  assert.deepEqual(C.standing(review, "r1"), {
    label: "Held",
    tone: "plain",
    approved: false,
    holds: false,
  });
  assert.deepEqual([story.state, story.active], ["rejected", false]);
  const cal = C.calendar(p.items, { tz: "UTC" });
  assert.deepEqual(
    cal.days.map((d) => [d.day, d.entries.map((e) => [e.item.id, e.kind, e.time])]),
    [["2026-12-16", [["review", "proposed", "5:00 PM"]]]],
  );
  assert.deepEqual(cal.unplaced, []);
});

test("the exact revision covers the ordered text files and media bytes: any edit, reorder or media swap changes it", () => {
  const base = revisionOf(
    [
      ["01-review.txt", "main"],
      ["01-review-self-reply.txt", "reply"],
    ],
    [["shot.png", "PNG1"]],
  );
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(
    revisionOf(
      [
        ["01-review.txt", "main"],
        ["01-review-self-reply.txt", "reply"],
      ],
      [["shot.png", "PNG1"]],
    ),
    base,
    "stable",
  );
  for (const [why, r] of [
    [
      "main edited",
      revisionOf(
        [
          ["01-review.txt", "main!"],
          ["01-review-self-reply.txt", "reply"],
        ],
        [["shot.png", "PNG1"]],
      ),
    ],
    [
      "self-reply edited",
      revisionOf(
        [
          ["01-review.txt", "main"],
          ["01-review-self-reply.txt", "reply "],
        ],
        [["shot.png", "PNG1"]],
      ),
    ],
    [
      "reordered",
      revisionOf(
        [
          ["01-review-self-reply.txt", "reply"],
          ["01-review.txt", "main"],
        ],
        [["shot.png", "PNG1"]],
      ),
    ],
    [
      "media swapped",
      revisionOf(
        [
          ["01-review.txt", "main"],
          ["01-review-self-reply.txt", "reply"],
        ],
        [["shot.png", "PNG2"]],
      ),
    ],
    [
      "media renamed",
      revisionOf(
        [
          ["01-review.txt", "main"],
          ["01-review-self-reply.txt", "reply"],
        ],
        [["shot2.png", "PNG1"]],
      ),
    ],
  ])
    assert.notEqual(r, base, why);
});

test("unreadable items are listed with why, never dropped; unknown states say so", () => {
  const p = C.parseStatus(
    JSON.stringify({
      items: [
        { id: "a" },
        { files: ["x.txt"] },
        { id: "b", files: ["../escape.txt"] },
        { id: "c", files: ["c.txt"], status: "maybe" },
        7,
      ],
    }),
  );
  assert.deepEqual(
    p.items.map((i) => i.bad),
    [
      "it names no text files",
      "it has no usable id",
      "a file name isn't one this page can read",
      null,
      "this entry isn't an item",
    ],
  );
  assert.equal(C.standing(p.items[3], "r").label, "Unknown state");
  assert.deepEqual(C.parseStatus("{").ok, false);
  assert.deepEqual(C.parseStatus("{}").why, "STATUS.json has no items list");
});

test("line diff: kept, added and removed lines, in order", () => {
  assert.deepEqual(C.lineDiff("a\nb\nc", "a\nB\nc\nd"), [
    { op: "same", text: "a" },
    { op: "del", text: "b" },
    { op: "add", text: "B" },
    { op: "same", text: "c" },
    { op: "add", text: "d" },
  ]);
});

test("an approval recorded for the exact version holds; a later edit reads 'changed since approval'; unknown bytes say so", () => {
  const rev = revisionOf([
    ["01-review.txt", "main"],
    ["01-review-self-reply.txt", "reply"],
  ]);
  const status = {
    items: [
      {
        ...STATUS.items[0],
        status: "approved",
        approved: true,
        approval: { revision: rev, decision_id: "d1", snapshot: { files: [], media: [] } },
      },
    ],
  };
  const it = C.parseStatus(JSON.stringify(status)).items[0];
  assert.deepEqual(C.standing(it, rev), {
    label: "Approved",
    tone: "ok",
    approved: true,
    holds: true,
  });
  assert.equal(
    C.standing(
      it,
      revisionOf([
        ["01-review.txt", "main, edited"],
        ["01-review-self-reply.txt", "reply"],
      ]),
    ).label,
    "Changed since approval",
  );
  assert.equal(C.standing(it, null).holds, null);
  const noApproval = C.parseStatus(
    JSON.stringify({ items: [{ ...STATUS.items[0], status: "approved" }] }),
  ).items[0];
  assert.equal(
    C.standing(noApproval, rev).label,
    "Changed since approval",
    "an approved status with no recorded version never reads as holding",
  );
});

test("a post and its self-reply save file by file: a file saved before the next one conflicts keeps its new text and change time, and the words say which saved", async () => {
  const parts = [
    { kind: "file", path: "post.md", text: "old post", mtime: 1 },
    { kind: "file", path: "reply.md", text: "old reply", mtime: 2 },
    { kind: "media", path: "a.png" },
  ];
  const sent = [];
  const write = async (path, text, mtime) => {
    sent.push([path, text, mtime]);
    return path === "post.md"
      ? { status: 200, mtime: 11 }
      : { status: 409, why: "It changed", text: "their reply" };
  };
  const out = await C.saveParts(parts, { "post.md": "new post", "reply.md": "new reply" }, write);
  assert.deepEqual(out.saved, ["post.md"]);
  assert.deepEqual(
    [out.failed.path, out.failed.conflict, out.failed.theirs],
    ["reply.md", true, "their reply"],
  );
  assert.deepEqual(
    [parts[0].text, parts[0].mtime],
    ["new post", 11],
    "the saved file starts the next save from what was saved",
  );
  assert.deepEqual(
    [parts[1].text, parts[1].mtime],
    ["old reply", 2],
    "the conflicting file is unchanged",
  );
  assert.equal(
    C.saveWords(out),
    "post.md saved. reply.md changed while you edited it, so it wasn't saved. Your text is still in the box; what's there now is below.",
  );
  // The next Save sends only the reply again, with its own change time; the post isn't resent as if it were unsaved.
  sent.length = 0;
  await C.saveParts(parts, { "post.md": "new post", "reply.md": "new reply" }, write);
  assert.deepEqual(sent, [["reply.md", "new reply", 2]]);
});

test("save words: all saved, nothing changed, may have been saved, and any other failure, each naming what happened", async () => {
  const parts = () => [
    { kind: "file", path: "post.md", text: "a", mtime: 1 },
    { kind: "file", path: "reply.md", text: "b", mtime: 2 },
  ];
  assert.equal(
    C.saveWords(
      await C.saveParts(parts(), { "post.md": "a2", "reply.md": "b2" }, async () => ({
        status: 200,
        mtime: 5,
      })),
    ),
    "Saved.",
  );
  assert.equal(
    C.saveWords(
      await C.saveParts(parts(), { "post.md": "a", "reply.md": "b" }, async () =>
        assert.fail("nothing to send"),
      ),
    ),
    "Nothing had changed.",
  );
  const maybe = await C.saveParts(parts(), { "post.md": "a2" }, async () => ({
    status: 503,
    code: "maybe_saved",
    why: "It may have been saved. Open the file again to check before saving again.",
  }));
  assert.equal(
    C.saveWords(maybe),
    "post.md: It may have been saved. Open the file again to check before saving again. Your text is still in the box.",
  );
  const p = parts();
  const other = await C.saveParts(p, { "reply.md": "b2" }, async () => ({
    status: 500,
    why: "It couldn't be saved on this machine. Nothing was changed.",
  }));
  assert.equal(
    C.saveWords(other),
    "reply.md couldn't be saved (It couldn't be saved on this machine. Nothing was changed.). Your text is still in the box.",
  );
  const noTime = parts();
  await C.saveParts(noTime, { "post.md": "a2" }, async () => ({ status: 200 }));
  assert.equal(
    noTime[0].mtime,
    null,
    "a save that didn't say its change time isn't sent again with the old one",
  );
});

test("after a conflict, the next Save is a deliberate save over what was shown: it sends the conflict's change time and saves; cut-short text isn't taken as seen", async () => {
  const parts = [{ kind: "file", path: "reply.md", text: "old reply", mtime: 2 }];
  let disk = { text: "their reply", mtime: 7 };
  const write = async (path, text, mtime) =>
    mtime === disk.mtime
      ? ((disk = { text, mtime: 9 }), { status: 200, mtime: 9 })
      : { status: 409, why: "It changed", text: disk.text, mtime: disk.mtime };
  const first = await C.saveParts(parts, { "reply.md": "my reply" }, write);
  assert.equal(first.failed?.conflict, true);
  assert.deepEqual(
    [parts[0].text, parts[0].mtime],
    ["their reply", 7],
    "what was shown is now the base",
  );
  const second = await C.saveParts(parts, { "reply.md": "my reply, settled" }, write);
  assert.deepEqual([second.saved, second.failed], [["reply.md"], null], "the second Save saves");
  assert.equal(disk.text, "my reply, settled");
  const cut = [{ kind: "file", path: "reply.md", text: "old", mtime: 2 }];
  await C.saveParts(cut, { "reply.md": "mine" }, async () => ({
    status: 409,
    text: "partial",
    truncated: true,
    mtime: 7,
  }));
  assert.deepEqual(
    [cut[0].text, cut[0].mtime],
    ["old", 2],
    "a cut-short version isn't a base to save over",
  );
});

test("finding the posts: a whole search is used as is; a search that stopped early (even with nothing) also walks the tree and keeps what either found", async () => {
  let walked = 0;
  const walk = async () => {
    walked++;
    return { paths: ["x/plan/STATUS.json", "x/other/STATUS.json"], more: false };
  };
  assert.deepEqual(
    await C.findStatusFiles(async () => ({ paths: ["x/plan/STATUS.json"], more: false }), walk),
    { paths: ["x/plan/STATUS.json"], more: false },
  );
  assert.equal(walked, 0, "a whole search isn't followed by a walk");
  assert.deepEqual(
    await C.findStatusFiles(async () => ({ paths: [], more: true }), walk),
    { paths: ["x/plan/STATUS.json", "x/other/STATUS.json"], more: false },
    "an early stop with nothing found: the walk finds them",
  );
  assert.deepEqual(
    (await C.findStatusFiles(async () => ({ paths: ["deep/a/b/c/STATUS.json"], more: true }), walk))
      .paths,
    ["deep/a/b/c/STATUS.json", "x/plan/STATUS.json", "x/other/STATUS.json"],
    "both kept, once each",
  );
  assert.deepEqual(
    await C.findStatusFiles(
      async () => null,
      async () => ({ paths: ["a/STATUS.json"], more: true }),
    ),
    { paths: ["a/STATUS.json"], more: true },
    "no search: the walk, and its own partial word",
  );
  assert.deepEqual(await C.findStatusFiles(null, async () => ({ paths: [], more: false })), {
    paths: [],
    more: false,
  });
});

test("the posts folder: this machine's drafts first; else ?host='s; else the first paired machine sharing one, read only and named", async () => {
  assert.deepEqual(
    C.pickRoot(
      [
        { id: "work", name: "work" },
        { id: "drafts", name: "drafts" },
      ],
      null,
    ),
    { id: "drafts", name: "drafts" },
  );
  assert.deepEqual(
    C.pickRoot([{ id: "m:home-mac:drafts", name: "drafts" }], null),
    { id: "m:home-mac:drafts", name: "drafts" },
    "another machine's folder, by name",
  );
  assert.deepEqual(
    C.pickRoot(
      [
        { id: "posts", name: "posts" },
        { id: "drafts", name: "drafts" },
      ],
      "posts",
    ),
    { id: "posts", name: "posts" },
    "?root= wins",
  );
  assert.equal(C.pickRoot([{ id: "work", name: "work" }], null), null);
  assert.equal(C.pickRoot(undefined, null), null);
  assert.equal(
    C.pickRoot([{ id: "drafts", name: "drafts" }], "writing", null),
    null,
    "no fallback: the writing folder or nothing",
  );
  assert.deepEqual(C.pickRoot([{ id: "m:home:writing", name: "writing" }], "writing", null), {
    id: "m:home:writing",
    name: "writing",
  });
  const asked = [];
  const rootsOn = async (id) => {
    asked.push(id);
    return (
      {
        "home-mac": { roots: [{ id: "m:home-mac:drafts", name: "drafts" }] },
        other: { roots: [{ id: "m:other:work", name: "work" }] },
      }[id] ?? null
    );
  };
  const machines = async () => [
    { id: "other", name: "Laptop" },
    { id: "home-mac", name: "Home Mac" },
    { id: "gone", name: "Gone" },
  ];
  const here = await C.findPostsFolder({
    localRoots: async () => ({ roots: [{ id: "drafts", name: "drafts" }], writes: true }),
    machines,
    rootsOn,
  });
  assert.deepEqual(
    here,
    { root: { id: "drafts", name: "drafts" }, writes: true },
    "this machine's own: editable where the bridge saves",
  );
  assert.deepEqual(asked, [], "no paired machine asked when this one has it");
  const there = await C.findPostsFolder({ localRoots: async () => null, machines, rootsOn });
  assert.deepEqual(
    there,
    {
      root: { id: "m:home-mac:drafts", name: "drafts" },
      writes: false,
      machine: { id: "home-mac", name: "Home Mac" },
    },
    "the first paired machine sharing one; read only",
  );
  const named = await C.findPostsFolder({
    host: "home-mac",
    localRoots: async () => assert.fail("?host= skips this machine"),
    machines: async () => assert.fail("?host= names it"),
    rootsOn,
  });
  assert.deepEqual(named.machine, { id: "home-mac", name: "home-mac" });
  // A paired machine whose folder takes saves (its Core carries them): editable from here too, never read only by where it lives.
  const saves = await C.findPostsFolder({
    host: "home-mac",
    want: "writing",
    fallback: null,
    localRoots: async () => null,
    machines,
    rootsOn: async () => ({
      roots: [{ id: "m:home-mac:writing", name: "writing", writes: true, versioned: true }],
    }),
  });
  assert.equal(saves.writes, true);
  assert.equal(
    await C.findPostsFolder({
      localRoots: async () => ({ roots: [] }),
      machines: async () => [],
      rootsOn,
    }),
    null,
  );
  assert.equal(
    await C.findPostsFolder({
      localRoots: async () => null,
      machines: async () => undefined,
      rootsOn,
    }),
    null,
    "no machine list: nothing found, never a throw",
  );
});
