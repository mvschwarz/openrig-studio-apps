// Writing's editor (apps/content/vendor/content/mdedit.js): Markdown that reads as the page. Which marks hide, where, and that the text
// itself is never changed by how it looks.
import test from "node:test";
import assert from "node:assert/strict";
import { decorationsFor } from "../apps/content/vendor/content/mdedit.js";
import {
  EditorState,
  markdown,
  markdownLanguage,
} from "../apps/content/vendor/codemirror-6.44.3/codemirror.js";

const stateOf = (doc) =>
  EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] });
/** What shows: the text with every hidden range taken out, and the line classes. */
function shown(doc, active = new Set()) {
  const state = stateOf(doc),
    set = decorationsFor(state, { active }),
    hidden = [],
    lines = [];
  set.between(0, doc.length, (from, to, d) => {
    if (d.spec.class && from === to) lines.push([state.doc.lineAt(from).number, d.spec.class]);
    else if (!d.spec.class) hidden.push([from, to]);
  });
  let out = "",
    at = 0;
  for (const [f, t] of hidden.sort((a, b) => a[0] - b[0])) {
    out += doc.slice(at, f);
    at = t;
  }
  out += doc.slice(at);
  return { text: out, lines };
}

test("a heading reads as a heading: its # marks and the space after them hide, and its line takes the heading's size", () => {
  const s = shown("### 1 · Cold open\nPicture: the slide.");
  assert.equal(s.text, "1 · Cold open\nPicture: the slide.");
  assert.deepEqual(s.lines, [[1, "wr-h3"]]);
});

test("bold, italic, code and a link read as themselves; on the line being written every mark shows", () => {
  const doc = "**Picture:** the _1 : 100_ slide, `rig up`, see [the site](https://example.test/a).";
  assert.equal(shown(doc).text, "Picture: the 1 : 100 slide, rig up, see the site.");
  assert.equal(
    shown(doc, new Set([1])).text,
    doc,
    "the line you're on shows exactly what's in the file",
  );
});

test("words in brackets with no address are an editor's note, not a link: shown as typed", () => {
  assert.equal(
    shown("### Cold open [new, with your words]").text,
    "Cold open [new, with your words]",
  );
});

test("code blocks keep their backticks; a quote and a list keep their marks", () => {
  const doc = "```\nrig up\n```\n> a quote\n- one\n- two";
  assert.equal(shown(doc).text, doc);
});
