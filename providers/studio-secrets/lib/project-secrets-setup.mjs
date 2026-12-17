// Connect, rotate, disconnect and edit references for the workspace's project credentials. Pure file operations on this workspace's Studio folder, used by
// `openrig-credentials connect|disconnect|references` (in your own shell) and by a page later:
// - the 1Password service-account token goes to <studio>/.secrets/1password-service-account, 0600, in a 0700 folder; nothing here ever returns it;
// - every connect, rotate or disconnect sets a new, unique credentialGeneration, so an earlier observation can't speak for the new state;
// - references are nonsecret op:// pointers in studio.json's projectSecrets, one environment variable each; other config is kept exactly,
//   including settings another writer saves at the same moment (see change() below).
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { TOKEN_FILE } from "./project-secrets.mjs";
import { configHelper } from "./project-secrets-config.mjs";
import {
  referencesOf,
  legacyReference,
  ENV_NAME,
  OP_REFERENCE,
  MAX_REFERENCES,
} from "./project-secrets-binding.mjs";

// A 1Password service-account token is a long `ops_` string. Checked for shape only (never logged); 1Password decides validity at use.
export const TOKEN_SHAPE = /^ops_[A-Za-z0-9._\-+/=]{20,4096}$/;

// Every write goes through ./project-secrets-config.mjs under the Studio's settings lock (the SDK's own protocol: re-read under the
// lock, one field changed, unique temp file, atomic replace). It changes projectSecrets only if it still equals what this call read
// (else it answers conflict and the call reads and decides again), so a slower save can't restore an older generation or drop another
// writer's setting.
export { configHelper };
const readSecrets = async (file) => {
  const c = JSON.parse(await readFile(file, "utf8"));
  return c && typeof c === "object" && !Array.isArray(c) ? (c.projectSecrets ?? null) : null;
};
// decide(prior) -> { next, result, token?, removeToken? } to write, or { result } to answer without writing. Retried on conflict, deciding anew.
async function change(studioDir, decide) {
  const file = path.join(studioDir, "studio.json"),
    tokenFile = path.join(studioDir, TOKEN_FILE);
  for (let i = 0; i < 8; i++) {
    const prior = await readSecrets(file);
    const d = decide(prior);
    if (!("next" in d)) return d.result;
    const r = await configHelper({
      file,
      expected: prior,
      projectSecrets: d.next,
      tokenFile,
      ...(d.token !== undefined ? { token: d.token } : {}),
      removeToken: !!d.removeToken,
    });
    if (r.changed) return d.result;
    if (r.busy)
      return {
        done: false,
        why: "the Studio's settings are busy; nothing was changed. Try again in a moment.",
      };
    if (!r.conflict) throw Error("the settings could not be saved");
  }
  return {
    done: false,
    why: "the Studio's settings kept changing; nothing was changed. Try again.",
  };
}
// Unique per change: a clock alone repeats within a millisecond, and a repeated generation would let an older success count again.
// The named list as it runs today: the configured list, or the single legacy reference as its first entry (its fields stay, for an older reader).
const currentList = (ps) =>
  Array.isArray(ps.references)
    ? ps.references.filter(Boolean)
    : [legacyReference(ps)].filter(Boolean);
const nextGeneration = (now) =>
  `g-${new Date(now).toISOString().replace(/[-:.]/g, "").replace("T", "t").replace("Z", "z")}-${randomBytes(6).toString("hex")}`;

/** Store a service-account token (connect, or rotate when one is already stored) and bump the generation. Never returns the token.
 * @param {{ studioDir: string, token: string, project?: string, consumer?: string, custodian?: string, now?: () => number }} o */
export async function connect({ studioDir, token, project, consumer, custodian, now = Date.now }) {
  const t = String(token ?? "").trim();
  if (!TOKEN_SHAPE.test(t))
    return {
      done: false,
      why: "That isn't a whole 1Password service-account token. Paste all of it: it starts with ops_ and is longer than that. Nothing was stored.",
    }; // a pasted token that does start with ops_ but is cut short gets words that fit it too
  return change(studioDir, (cur) => {
    const prior = cur && typeof cur === "object" && !Array.isArray(cur) ? cur : {};
    const ps = {
      ...prior,
      method: "1password-service-account",
      project: project || prior.project || "project",
      consumer: consumer || prior.consumer || "agents",
      custodian: custodian ?? prior.custodian ?? "",
      credentialGeneration: nextGeneration(now()),
    };
    if (!ps.references && !ps.reference) ps.references = [];
    return {
      next: ps,
      token: t,
      result: {
        done: true,
        rotated: typeof prior.credentialGeneration === "string",
        credentialGeneration: ps.credentialGeneration,
      },
    };
  });
}

/** Remove the stored token and bump the generation; references stay so a reconnect can reuse them. Revoking the service account in 1Password is
 * your own step, and it is what stops access everywhere it was used. */
export async function disconnect({ studioDir, now = Date.now }) {
  return change(studioDir, (cur) => {
    if (!cur || typeof cur !== "object" || Array.isArray(cur))
      return { next: cur, removeToken: true, result: { done: true, credentialGeneration: null } };
    const credentialGeneration = nextGeneration(now());
    return {
      next: { ...cur, credentialGeneration },
      removeToken: true,
      result: { done: true, credentialGeneration },
    };
  });
}

/** Set (add or replace by name) or remove one reference. Only op:// pointers; never a value. */
export async function setReference({ studioDir, name, reference }) {
  if (!ENV_NAME.test(String(name ?? "")))
    return {
      done: false,
      why: "the name must be an environment variable name, such as STRIPE_SECRET_KEY",
    };
  if (!OP_REFERENCE.test(String(reference ?? "")))
    return {
      done: false,
      why:
        "the reference must look like op://Vault/Item/field (or op://Vault/Item/section/field). Names may contain " +
        "spaces; for a name with a slash, a quote or another special character, use its ID from 1Password instead",
    };
  return change(studioDir, (ps) => {
    if (!ps || typeof ps !== "object" || Array.isArray(ps))
      return { result: { done: false, why: "connect a 1Password service account first" } };
    const list = currentList(ps).filter((r) => r.name !== name);
    if (list.length >= MAX_REFERENCES)
      return {
        result: {
          done: false,
          why:
            `at most ${MAX_REFERENCES} references. Only secrets need one (plain settings stay in the app's own ` +
            `environment), and every run reads each reference from 1Password, which counts against the service account's hourly limit (an ID costs ` +
            `fewer requests than a name)`,
        },
      };
    const next = { ...ps, references: [...list, { name, reference }] };
    if (!referencesOf(next))
      return {
        result: { done: false, why: "the references list would be malformed; nothing changed" },
      };
    return { next, result: { done: true, count: next.references.length } };
  });
}
export async function removeReference({ studioDir, name }) {
  return change(studioDir, (ps) => {
    const all = ps && typeof ps === "object" ? currentList(ps) : [];
    if (!all.length) return { result: { done: false, why: "no references are configured" } };
    const list = all.filter((r) => r.name !== name);
    if (list.length === all.length)
      return { result: { done: false, why: `${name} isn't configured` } };
    return { next: { ...ps, references: list }, result: { done: true, count: list.length } };
  });
}
