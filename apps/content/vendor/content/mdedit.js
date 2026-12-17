// Copyright 2026 OpenRig contributors. Apache-2.0.
// Writing's editor: Markdown that reads like the finished page while you write it. Headings are large, bold is bold, links read as links,
// and the marks that make them (#, **, _, `, [](...)) fade out of the way except on the line you're working on. The text is the file:
// nothing is converted on save, so a save changes only what was typed and a version shows only that. CodeMirror (vendored, MIT) does the
// editing; this module only decides how it looks.
import {
  EditorState,
  EditorView,
  ViewPlugin,
  Decoration,
  keymap,
  drawSelection,
  markdown,
  markdownLanguage,
  syntaxTree,
  syntaxHighlighting,
  HighlightStyle,
  defaultKeymap,
  history,
  historyKeymap,
  tags,
} from "../codemirror-6.44.3/codemirror.js?v=b82ada5463bd48907a38bfeb8b5f1842877c745dc2146d94bbd9bdf2a6d0fed5";

// The marks hidden on a line you aren't working on, and when (inline code's backticks only, a link's URL only inside a link).
const HIDE = new Set(["HeaderMark", "EmphasisMark", "LinkMark", "StrikethroughMark"]);
// A link is one with an address; [words in brackets] alone (an editor's note) stay as typed, brackets and all, in plain text.
const hasUrl = (link) => !!link?.getChild("URL");
const hides = (node) =>
  (HIDE.has(node.name) && !(node.name === "LinkMark" && !hasUrl(node.node.parent))) ||
  (node.name === "CodeMark" && node.node.parent?.name === "InlineCode") ||
  (node.name === "URL" && node.node.parent?.name === "Link");

/** Which lines are being worked on: those a selection touches, while the editor has focus. */
function activeLines(view) {
  const lines = new Set();
  if (!view.hasFocus) return lines;
  for (const r of view.state.selection.ranges) {
    for (
      let n = view.state.doc.lineAt(r.from).number, end = view.state.doc.lineAt(r.to).number;
      n <= end;
      n++
    )
      lines.add(n);
  }
  return lines;
}

/** The decorations that make the Markdown read as the page: a class per heading line, and the hidden marks. Exported for the tests. */
export function decorationsFor(
  state,
  { from = 0, to = state.doc.length, active = new Set() } = {},
) {
  const out = [],
    doc = state.doc;
  syntaxTree(state).iterate({
    from,
    to,
    enter: (node) => {
      const m = /^ATXHeading([1-6])$/.exec(node.name);
      if (m) out.push(Decoration.line({ class: `wr-h${m[1]}` }).range(doc.lineAt(node.from).from));
      if (node.name === "Link" && !hasUrl(node.node) && node.to > node.from)
        out.push(Decoration.mark({ class: "wr-plain" }).range(node.from, node.to));
      if (node.name === "Blockquote")
        for (let n = doc.lineAt(node.from).number; n <= doc.lineAt(node.to).number; n++)
          out.push(Decoration.line({ class: "wr-quote" }).range(doc.line(n).from));
      if (!hides(node) || node.to <= node.from) return;
      const line = doc.lineAt(node.from);
      if (active.has(line.number)) return;
      // A heading's # marks take the space after them with them, so the heading starts where its words do.
      const end =
        node.name === "HeaderMark" && doc.sliceString(node.to, node.to + 1) === " "
          ? node.to + 1
          : node.to;
      out.push(Decoration.replace({}).range(node.from, end));
    },
  });
  return Decoration.set(out, true);
}

const livePreview = ViewPlugin.fromClass(
  class {
    constructor(view) {
      this.decorations = this.build(view);
    }
    update(u) {
      if (u.docChanged || u.selectionSet || u.viewportChanged || u.focusChanged)
        this.decorations = this.build(u.view);
    }
    build(view) {
      return decorationsFor(view.state, {
        from: view.viewport.from,
        to: view.viewport.to,
        active: activeLines(view),
      });
    }
  },
  { decorations: (p) => p.decorations },
);

const look = HighlightStyle.define([
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.link, color: "var(--c-link, #7aa7ff)", textDecoration: "underline" },
  { tag: tags.url, color: "var(--c-muted)" },
  { tag: tags.monospace, fontFamily: "var(--c-mono)", fontSize: "0.9em" },
  { tag: [tags.processingInstruction, tags.contentSeparator], color: "var(--c-muted)" },
  { tag: tags.quote, color: "var(--c-muted)" },
]);

const theme = EditorView.theme({
  "&": {
    font: "15px/1.6 var(--c-sans)",
    color: "var(--c-text)",
    background: "var(--c-panel)",
    border: "1px solid var(--c-line)",
    borderRadius: "6px",
  },
  "&.cm-focused": { outline: "2px solid var(--c-warn)", outlineOffset: "-1px" },
  ".cm-scroller": { fontFamily: "var(--c-sans, system-ui, sans-serif)", lineHeight: "1.6" },
  ".cm-content": { padding: "10px 12px", caretColor: "var(--c-text)", fontFamily: "inherit" },
  ".cm-line": { padding: "0" },
  ".cm-cursor": { borderLeftColor: "var(--c-text)" },
  ".wr-h1": { fontSize: "1.6em", fontWeight: "700", lineHeight: "1.3", paddingTop: "0.4em" },
  ".wr-h2": { fontSize: "1.35em", fontWeight: "700", lineHeight: "1.3", paddingTop: "0.35em" },
  ".wr-h3": { fontSize: "1.2em", fontWeight: "700", lineHeight: "1.35", paddingTop: "0.3em" },
  ".wr-h4, .wr-h5, .wr-h6": { fontWeight: "700" },
  ".wr-plain, .wr-plain *": { color: "inherit !important", textDecoration: "none !important" },
  ".wr-quote": {
    borderLeft: "3px solid var(--c-line)",
    paddingLeft: "10px",
    color: "var(--c-muted)",
  },
});

/**
 * An editor in `parent` holding `text`. onChange(text) on every edit; readOnly shows it the same way without editing.
 * -> { value, set(text), focus(), destroy(), view }
 */
export function createEditor(parent, text, { onChange = null, readOnly = false, label = "" } = {}) {
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: String(text ?? ""),
      extensions: [
        history(),
        drawSelection(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        markdown({ base: markdownLanguage }),
        syntaxHighlighting(look),
        livePreview,
        theme,
        EditorView.lineWrapping,
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
        EditorView.contentAttributes.of(label ? { "aria-label": label } : {}),
        EditorView.updateListener.of((u) => {
          if (u.docChanged && onChange) onChange(u.state.doc.toString());
        }),
      ],
    }),
  });
  return {
    view,
    get value() {
      return view.state.doc.toString();
    },
    set(t) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: String(t ?? "") } });
    },
    focus() {
      view.focus();
    },
    destroy() {
      view.destroy();
    },
  };
}
