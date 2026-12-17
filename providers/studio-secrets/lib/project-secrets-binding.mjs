import { createHash } from "node:crypto";
// Shared with the fixed launcher: six strings, sorted keys, compact UTF-8 JSON. No bootstrap fields belong here.
export const PROJECT_SECRET_FIELDS = [
  "method",
  "project",
  "consumer",
  "reference",
  "custodian",
  "credentialGeneration",
].sort();
export function projectSecretsDigest(binding) {
  const canonical = Object.fromEntries(
    PROJECT_SECRET_FIELDS.map((k) => {
      if (typeof binding?.[k] !== "string")
        throw new Error("Project-secret binding requires six string fields");
      return [k, binding[k]];
    }),
  );
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

// Several references: `references: [{ name, reference }]`, one environment variable
// per op:// reference, so one connection serves a project's several services. The binding's `reference` string is then the canonical list (sorted by
// name, compact JSON, prefixed `refs:`), so the six-field digest above covers every reference and a changed list makes an old observation unverified.
// A single legacy `reference` stays exactly as it was.
// A segment is a 1Password name or ID. A name may contain spaces (1Password's secret-reference syntax: quote the whole reference),
// never at either end and never two in a row; a name with a slash or another special character must use its ID instead. Quotes and
// backslashes are never part of a segment, because the env file `op run` reads is written single-quoted (project-secrets-run.mjs).
const SEGMENT = String.raw`[^/\s'"\\]+(?: [^/\s'"\\]+)*`;
export const OP_REFERENCE = new RegExp(`^op://${SEGMENT}/${SEGMENT}/(?:${SEGMENT}/)?${SEGMENT}$`);
export const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
export const MAX_REFERENCES = 32;
export function referencesOf(s) {
  if (Array.isArray(s?.references)) {
    const list = s.references.map((r) => ({
      name: String(r?.name ?? ""),
      reference: String(r?.reference ?? ""),
    }));
    if (list.length > MAX_REFERENCES) return null; // empty is valid: connected, nothing selected yet
    if (
      list.some(
        (r) =>
          !ENV_NAME.test(r.name) || !OP_REFERENCE.test(r.reference) || r.reference.length > 1024,
      )
    )
      return null;
    if (new Set(list.map((r) => r.name)).size !== list.length) return null;
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }
  return null;
}
// The single legacy reference as a named entry: its `env` when that is a valid name, else PROJECT_SECRET. One rule for the runner and for the
// first named reference added beside it, so adding a reference never drops the one that already runs.
export const LEGACY_NAME = "PROJECT_SECRET";
export function legacyReference(s) {
  if (!s || typeof s.reference !== "string" || !OP_REFERENCE.test(s.reference)) return null;
  return {
    name: typeof s.env === "string" && ENV_NAME.test(s.env) ? s.env : LEGACY_NAME,
    reference: s.reference,
  };
}
export const canonicalReferences = (list) =>
  `refs:${JSON.stringify(list.map((r) => [r.name, r.reference]))}`;
