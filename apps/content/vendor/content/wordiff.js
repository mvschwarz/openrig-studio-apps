// Copyright 2026 OpenRig contributors. Apache-2.0.
// What changed between two versions of a text, as a person reads it: paragraphs first, then words inside each changed paragraph (Myers,
// O((N+M)D)). Whitespace runs are tokens, so the text reassembles exactly: eq+del is always the old text and eq+ins the new. A paragraph
// that is mostly rewritten is shown whole, old then new, because a word-by-word interleave of a rewrite is unreadable. Inside a
// paragraph a short unchanged fragment between two edits is absorbed into the edit, so it reads "old phrase → new phrase". Long unchanged
// runs fold to their edges. Pure functions (text in, ops out), shared by the page and the tests.

const tokens = (s) => String(s ?? "").match(/\s+|[^\s]+/g) || [];
const wordCount = (s) => (String(s ?? "").match(/[^\s]+/g) || []).length;

function backtrack(trace, a, b, off, dEnd) {
  const ops = [];
  let x = a.length,
    y = b.length;
  for (let d = dEnd; d > 0; d--) {
    const v = trace[d],
      k = x - y;
    const prevK = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? k + 1 : k - 1;
    const px = v[off + prevK],
      py = px - prevK;
    while (x > px && y > py) (ops.push(["eq", a[--x]]), y--);
    if (x === px) ops.push(["ins", b[--y]]);
    else ops.push(["del", a[--x]]);
  }
  while (x > 0 && y > 0) (ops.push(["eq", a[--x]]), y--);
  return ops.reverse();
}
// The trace keeps a copy of v (2(n+m)+3 Int32) per step, so the steps allowed are bounded by its memory (about 32 MB), not only by a
// count: past that the answer is the whole text out and in, which is what a rewrite that large is shown as anyway.
const TRACE_INTS = 8_000_000;
export const stepsFor = (n) => Math.max(1, Math.min(4000, Math.floor(TRACE_INTS / (2 * n + 3))));
let peak = 0;
/** The largest trace (bytes) any diff has kept so far in this page: a check on the bound above. */
export const tracePeakBytes = () => peak;
function myers(a, b, maxD) {
  const n = a.length,
    m = b.length,
    max = n + m,
    off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  const limit = Math.min(max, maxD, stepsFor(max));
  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice());
    peak = Math.max(peak, trace.length * v.byteLength);
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])
          ? v[off + k + 1]
          : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) return backtrack(trace, a, b, off, d);
    }
  }
  return null;
}
const paras = (s) =>
  String(s ?? "")
    .split(/(\n\n+)/)
    .filter((x) => x !== "");
function words(before, after) {
  const a = tokens(before),
    b = tokens(after);
  return (
    (a.length + b.length < 60000 && myers(a, b, 4000)) || [
      ["del", before],
      ["ins", after],
    ]
  );
}
function absorb(ops) {
  const out = [];
  for (let i = 0; i < ops.length; i++) {
    const [t, s] = ops[i];
    const short = t === "eq" && i > 0 && i < ops.length - 1 && s.length <= 12 && wordCount(s) <= 2;
    if (short) {
      out.push(["del", s], ["ins", s]);
      continue;
    }
    out.push([t, s]);
  }
  return out;
}
// Merge runs, then emit each change cluster as all its deletions followed by all its insertions.
function regroup(ops) {
  const out = [];
  let del = "",
    ins = "";
  const flush = () => {
    if (del) out.push(["del", del]);
    if (ins) out.push(["ins", ins]);
    del = ins = "";
  };
  for (const [t, s] of ops) {
    if (t === "del") del += s;
    else if (t === "ins") ins += s;
    else {
      flush();
      const last = out.at(-1);
      if (last && last[0] === "eq") last[1] += s;
      else out.push(["eq", s]);
    }
  }
  flush();
  return out;
}

/** What changed from before to after: [["eq"|"del"|"ins", text], ...]; eq+del is exactly before, eq+ins exactly after. */
export function wordDiff(before, after) {
  const b = String(before ?? ""),
    a = String(after ?? "");
  const top = regroup(
    myers(paras(b), paras(a), 4000) || [
      ["del", b],
      ["ins", a],
    ],
  );
  const out = [];
  for (let i = 0; i < top.length; i++) {
    const [t, s] = top[i],
      next = top[i + 1];
    if (t === "del" && next && next[0] === "ins") {
      const w = regroup(absorb(regroup(words(s, next[1]))));
      const changed = w.filter(([k]) => k !== "eq").reduce((n, [, x]) => n + x.length, 0);
      if (changed > (1.2 * (s.length + next[1].length)) / 2) out.push(["del", s], ["ins", next[1]]);
      else out.push(...w);
      i++;
    } else out.push([t, s]);
  }
  return regroup(out);
}

/** Did anything change? */
export const changed = (ops) => ops.some(([t]) => t !== "eq");

/**
 * The ops to show: long unchanged runs (over `over` words) fold to their edges (40 words each side; none before the first change or after
 * the last), as { fold: <hidden words> } between them. full keeps every word. -> [["eq"|"del"|"ins", text] | ["fold", n]]
 */
export function folded(ops, { full = false, over = 60, edge = 40 } = {}) {
  if (full) return ops;
  const out = [];
  ops.forEach(([t, s], i) => {
    if (t !== "eq" || wordCount(s) <= over) {
      out.push([t, s]);
      return;
    }
    const tk = tokens(s),
      headN = i === 0 ? 0 : edge,
      tailN = i === ops.length - 1 ? 0 : edge;
    // edge counts tokens, words and spaces alike, as the original did
    const head = tk.slice(0, headN).join(""),
      tail = tk.slice(tk.length - tailN).join("");
    if (head) out.push(["eq", head]);
    out.push(["fold", wordCount(s) - wordCount(head) - wordCount(tail)]);
    if (tail) out.push(["eq", tail]);
  });
  return out;
}
