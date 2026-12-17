// Project-secret references live in the existing Studio config. The fixed launcher owns observations, not this reader.
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  projectSecretsDigest,
  referencesOf,
  canonicalReferences,
} from "./project-secrets-binding.mjs";
// Where the connected 1Password service-account token is kept (project-secrets-setup.mjs writes it 0600). The reader only checks it EXISTS;
// it never opens it, so no route can return it.
export const TOKEN_FILE = path.join(".secrets", "1password-service-account");
export const ROUTE = "/api/hosts/project-secrets";
export const MAX_AGE_MS = 5 * 60 * 1000;
const text = (v, max = 200) =>
  typeof v === "string" && v.length <= max && !/[\r\n\0]/.test(v) ? v : "";
const identity = ["method", "project", "consumer", "reference", "credentialGeneration"];
const resolutions = new Set(["resolved", "refused", "unreachable", "unsupported"]);
const uses = new Set(["succeeded", "failed", "not-run"]);
export function createProjectSecrets({ studioDir = "", now = Date.now } = {}) {
  async function read() {
    if (!studioDir) return { state: "unknown" };
    let config;
    try {
      config = JSON.parse(await readFile(path.join(studioDir, "studio.json"), "utf8"));
    } catch {
      return { state: "unknown" };
    }
    const s = config?.projectSecrets;
    if (s === undefined || s === null) return { state: "unconfigured" };
    if (!s || typeof s !== "object" || Array.isArray(s)) return { state: "unknown" };
    if (s.method !== "1password-service-account") return { state: "unsupported" };
    // Several named references (one environment variable each) or the single legacy reference; anything else is unknown, never guessed.
    const list = s.references !== undefined ? referencesOf(s) : null;
    if (s.references !== undefined && !list) return { state: "unknown" };
    const reference = list ? canonicalReferences(list) : text(s.reference, 1024);
    if (
      (!list && !/^op:\/\/[^/]+\/[^/]+\/(?:[^/]+\/)?[^/]+$/.test(reference)) ||
      !text(s.project) ||
      !text(s.consumer) ||
      !text(s.credentialGeneration) ||
      typeof s.custodian !== "string" ||
      text(s.custodian) !== s.custodian
    )
      return { state: "unknown" };
    // Only these nonsecret metadata fields leave the provider. Never echo config extras, launcher output or error text.
    const out = {
      state: "unverified",
      method: s.method,
      project: text(s.project),
      consumer: text(s.consumer),
      reference,
      custodian: text(s.custodian),
      credentialGeneration: text(s.credentialGeneration),
    };
    out.configDigest = projectSecretsDigest(out);
    if (list) out.references = list.map((r) => ({ name: r.name, reference: r.reference }));
    // Whether a service-account token is stored on this workspace: existence only.
    out.connected = await stat(path.join(studioDir, TOKEN_FILE)).then(
      (st) => st.isFile(),
      () => false,
    );
    let observation;
    try {
      observation = JSON.parse(
        await readFile(path.join(studioDir, ".runtime", "project-secrets.json"), "utf8"),
      );
    } catch (e) {
      return e?.code === "ENOENT" ? out : { ...out, state: "unknown" };
    }
    if (
      !observation ||
      identity.some((k) => observation[k] !== out[k]) ||
      observation.configDigest !== out.configDigest
    )
      return out;
    const at = Date.parse(observation.observedAt),
      age = now() - at;
    if (
      typeof observation.observedAt !== "string" ||
      !Number.isFinite(at) ||
      age < 0 ||
      !resolutions.has(observation.resolution) ||
      !uses.has(observation.use)
    )
      return { ...out, state: "unknown" };
    const result = {
      ...out,
      observedAt: new Date(at).toISOString(),
      resolution: observation.resolution,
      use: observation.use,
    };
    if (age > MAX_AGE_MS) return { ...result, state: "stale" };
    const state =
      observation.resolution === "resolved"
        ? { succeeded: "used", failed: "use_failed", "not-run": "resolved" }[observation.use]
        : observation.resolution;
    return { ...result, state };
  }
  return { read };
}
