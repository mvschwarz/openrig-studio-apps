// Who a provider answers: this machine's own Studio, reached on loopback.
// Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
//
// A provider listens on 127.0.0.1 behind the Studio's one origin, and the Studio only proxies to it. Two more rules keep a page
// on some other site from using it through the person's browser:
//
// - The request's Host is a loopback name (127.0.0.1, localhost or [::1], any port). A web page that points its own domain at
//   127.0.0.1 (DNS rebinding) sends its own name as the Host, so it is refused here.
// - A write that comes from a browser (it names an Origin) is from this Studio's own page: the origin the Host names, or one the
//   Studio passes its providers (studioOrigins below). The Studio's page has its own port in front of the apps runtime, so a write
//   it forwards names the page's origin with the runtime's Host. A sandboxed page (Origin "null"), such as a file Files serves raw,
//   is refused. A browser POST must also be JSON, which a page elsewhere can't
//   send without a preflight. A write that names no Origin is a script or an agent on this machine, not a browser page.
//
// A Studio reached from another machine (behind the SDK's server hooks) has a different owner, and needs its own version of this
// module: these rules refuse every request whose Host isn't loopback. A deployment replaces this file with one that exports the
// same two functions: ownerCheck(req), answering { ok: true } or { ok: false, why } at once or as a promise (a check that asks a
// sign-in service is async), and refuse(res, why), which writes the refusal. Providers never call ownerCheck directly: they go
// through admit.mjs, which waits for it and refuses unless it said yes.

export const NOT_HERE = "This request didn't come from this machine's Studio.";
export const JSON_ONLY = "Send this as JSON (content-type: application/json).";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const hostOf = (req) => {
  const host = req?.headers?.host;
  if (typeof host !== "string" || !host || host.length > 300) return null;
  try {
    return new URL(`http://${host}`);
  } catch {
    return null;
  }
};

/** The request names a loopback Host. No Host, or one that doesn't parse, is not loopback. */
export function loopbackHost(req) {
  const u = hostOf(req);
  return !!u && LOOPBACK.has(u.hostname);
}

const entries = (v) =>
  String(v || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
const exactOrigin = (v, loopbackOnly) => {
  try {
    const u = new URL(v);
    if (u.origin !== v) return false;
    return loopbackOnly
      ? u.protocol === "http:" && LOOPBACK.has(u.hostname)
      : u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
};

/**
 * The Studio's own page origins, as the Studio passes them to its providers: SIGNIN_ORIGINS (exact http loopback origins of the
 * page) and, for a Studio on its owner's own computer (STUDIO_LOCAL_OWNER=1), STUDIO_LOCAL_SERVE_ORIGINS (the owner's private
 * tailnet names for it). An entry that isn't exactly an origin grants nothing.
 */
export function studioOrigins(env = process.env) {
  const out = new Set(entries(env.SIGNIN_ORIGINS).filter((o) => exactOrigin(o, true)));
  if (env.STUDIO_LOCAL_OWNER === "1")
    for (const o of entries(env.STUDIO_LOCAL_SERVE_ORIGINS)) if (exactOrigin(o, false)) out.add(o);
  return out;
}

/** No Origin (not a browser page), the origin the Host names, or one of the Studio's own page origins. */
export function sameOrigin(req, env = process.env) {
  const origin = req?.headers?.origin;
  if (origin === undefined) return true;
  const u = hostOf(req);
  return (!!u && origin === u.origin) || studioOrigins(env).has(origin);
}

const isJson = (req) => /^application\/json\b/i.test(req?.headers?.["content-type"] || "");

/**
 * { ok: true } when this machine's Studio may make this request, else { ok: false, why }.
 * A write is any method but GET and HEAD.
 */
export function ownerCheck(req) {
  if (!loopbackHost(req)) return { ok: false, why: NOT_HERE };
  const write = req.method !== "GET" && req.method !== "HEAD";
  if (!write || req.headers.origin === undefined) return { ok: true };
  if (!sameOrigin(req)) return { ok: false, why: NOT_HERE };
  if (req.method === "POST" && !isJson(req)) return { ok: false, why: JSON_ONLY };
  return { ok: true };
}

/** The refusal every provider sends: 403, plain words, never the data. */
export function refuse(res, why) {
  res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ ok: false, error: why }));
}
