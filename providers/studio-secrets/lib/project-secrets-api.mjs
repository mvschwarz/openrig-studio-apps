// The write side of project credentials: a pure handler the provider's route (secrets-server.mjs) calls AFTER its own checks: POST only,
// application/json, from this Studio, the request body never logged, the response cache-control no-store.
//   POST /api/hosts/project-secrets/connect     { token, project?, custodian? }       store or replace the service-account token (write-only)
//   POST /api/hosts/project-secrets/disconnect  {}                                    remove the stored token
//   POST /api/hosts/project-secrets/references  { action: "set", name, reference }    add or replace one op:// reference
//                                               { action: "remove", name }            remove one
// Answers { status, body }: 200 with the outcome (never the token), 400 with { why } in plain words, 413 for an oversized body, 404 for another
// path. The status the page then shows comes from the existing GET /api/hosts/project-secrets.
import { connect, disconnect, setReference, removeReference } from "./project-secrets-setup.mjs";

export const WRITE_ROUTES = Object.freeze({
  connect: "/api/hosts/project-secrets/connect",
  disconnect: "/api/hosts/project-secrets/disconnect",
  references: "/api/hosts/project-secrets/references",
});
export const MAX_BODY_BYTES = 8192;

/** @param {{ studioDir: string, path: string, rawBody: string, now?: () => number }} o */
export async function handleProjectSecretsWrite({ studioDir, path, rawBody, now = Date.now }) {
  if (!Object.values(WRITE_ROUTES).includes(path))
    return { status: 404, body: { why: "not found" } };
  if (!studioDir)
    return {
      status: 503,
      body: { why: "this machine's folder isn't configured, so nothing was changed" },
    };
  if (Buffer.byteLength(String(rawBody ?? ""), "utf8") > MAX_BODY_BYTES)
    return { status: 413, body: { why: "that request is too large; nothing was changed" } };
  let b;
  try {
    b = JSON.parse(String(rawBody || "{}"));
  } catch {
    return { status: 400, body: { why: "that request isn't valid; nothing was changed" } };
  }
  if (!b || typeof b !== "object" || Array.isArray(b))
    return { status: 400, body: { why: "that request isn't valid; nothing was changed" } };
  try {
    if (path === WRITE_ROUTES.connect) {
      const r = await connect({
        studioDir,
        token: b.token,
        project: str(b.project),
        custodian: str(b.custodian),
        now,
      });
      return r.done
        ? {
            status: 200,
            body: { done: true, rotated: r.rotated, credentialGeneration: r.credentialGeneration },
          }
        : { status: 400, body: { why: r.why } };
    }
    if (path === WRITE_ROUTES.disconnect) {
      const r = await disconnect({ studioDir, now });
      return { status: 200, body: { done: true, credentialGeneration: r.credentialGeneration } };
    }
    const r =
      b.action === "set"
        ? await setReference({ studioDir, name: b.name, reference: b.reference })
        : b.action === "remove"
          ? await removeReference({ studioDir, name: b.name })
          : { done: false, why: "choose set or remove" };
    return r.done
      ? { status: 200, body: { done: true, count: r.count } }
      : { status: 400, body: { why: r.why } };
  } catch {
    // A file error says nothing about the request's content, and the body is never echoed.
    // A failure part-way may leave part of the change saved, so the answer says to check the status rather than claiming nothing changed.
    return {
      status: 500,
      body: {
        why: "the Studio couldn't save that completely. Check the status here, then try again; tell us if it keeps happening.",
      },
    };
  }
}
const str = (v) =>
  typeof v === "string" && v.length <= 200 && !/[\r\n\0]/.test(v) ? v : undefined;
