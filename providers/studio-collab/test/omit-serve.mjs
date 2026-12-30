// Core's omit for record reads, as Core serves it, for the tests: each whole line of an omitted type becomes a marker that names its
// length. The cut first segment of a read that doesn't start at the record's start, and an unterminated last line, are served as they are.
export function omitServe(buf, fromStart, types) {
  const out = [];
  let at = 0;
  if (!fromStart) {
    const nl = buf.indexOf(10);
    if (nl < 0) return buf.toString("utf8");
    out.push(buf.subarray(0, nl + 1));
    at = nl + 1;
  }
  for (let nl = buf.indexOf(10, at); nl >= 0; at = nl + 1, nl = buf.indexOf(10, at)) {
    const l = buf.subarray(at, nl);
    let t;
    try {
      t = JSON.parse(l.toString("utf8")).type;
    } catch {}
    const m = types.has(t)
      ? Buffer.from(JSON.stringify({ type: "openrig.omitted", omittedType: t, bytes: l.length }))
      : null;
    out.push(m && m.length < l.length ? m : l, Buffer.from("\n"));
  }
  out.push(buf.subarray(at));
  return Buffer.concat(out).toString("utf8");
}
