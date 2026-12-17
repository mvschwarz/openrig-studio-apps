# CodeMirror 6.44.3: pinned prebuilt bundle (Writing's editor)

A committed artifact, built once with no build step in this repository. Writing (apps/content) imports it through
vendor/content/mdedit.js. To rebuild, which is only needed for a version bump:

```
npm init -y
npm install @codemirror/view@6.44.3 @codemirror/state@6.7.6 @codemirror/lang-markdown@6.5.3 @codemirror/language@6.13.1 \
  @codemirror/commands@6.11.2 @lezer/highlight@1.2.5 esbuild@0.28.2
cat > entry.js <<'EOF'
export { EditorState, StateField, RangeSetBuilder, EditorSelection } from "@codemirror/state";
export { EditorView, ViewPlugin, Decoration, WidgetType, keymap, drawSelection } from "@codemirror/view";
export { markdown, markdownLanguage } from "@codemirror/lang-markdown";
export { syntaxTree, syntaxHighlighting, HighlightStyle } from "@codemirror/language";
export { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
export { tags } from "@lezer/highlight";
EOF
npx esbuild entry.js --bundle --minify --format=esm --legal-comments=eof --outfile=codemirror.js
```

Built 2026-12-16 with Node 22: codemirror.js sha256 b82ada5463bd48907a38bfeb8b5f1842877c745dc2146d94bbd9bdf2a6d0fed5 (515,379 bytes, an ES
module). Packages bundled, all MIT licensed: @codemirror/autocomplete 6.20.4, commands 6.11.2, lang-css 6.3.1, lang-html 6.4.12,
lang-javascript 6.2.5, lang-markdown 6.5.3, language 6.13.1, lint 6.9.8, state 6.7.6, streamparser 6.0.0, view 6.44.3;
@lezer/common 1.5.7, css 1.3.9, highlight 1.2.5, html 1.3.14, javascript 1.5.8, lr 1.4.14, markdown 1.8.3; crelt 1.0.7, style-mod 4.1.5,
w3c-keyname 2.2.8. LICENSE is CodeMirror's own (MIT). The bundle makes no network requests.
