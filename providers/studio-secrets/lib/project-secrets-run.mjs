// The fixed launcher the project-secrets contract names (the provider's README.md):
// run ONE official CLI with the workspace's 1Password references resolved by the
// vendor's own `op run`, then record what happened in `.runtime/project-secrets.json`. It is not a secret store or a launcher engine:
// - the service-account token is read from <studio>/.secrets/1password-service-account (0600) and placed ONLY in the op child's environment;
// - the references go to op as an env-file of op:// lines (no values), written 0600 in a private temp folder and removed afterwards;
// - a no-op probe first asks op to resolve them, so a refusal or an unreachable 1Password is told apart from the command's own failure;
// - the observation carries the identity fields, the binding digest, the time and two outcomes; never a value, an op message or the command output.
// op masks resolved values in the child's output by default; that is op's behaviour, kept, not a promise this module makes. Credentials necessarily
// reach the process that runs with them.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rename, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import { randomBytes } from "node:crypto";
import path from "node:path";
import {
  projectSecretsDigest,
  referencesOf,
  canonicalReferences,
  legacyReference,
} from "./project-secrets-binding.mjs";
import { TOKEN_FILE } from "./project-secrets.mjs";
import { configHelper } from "./project-secrets-setup.mjs";

export const OBSERVATION_FILE = path.join(".runtime", "project-secrets.json");
const UNREACHABLE =
  /network|dial tcp|timed? ?out|timeout|connection (?:refused|reset)|no such host|could not resolve|temporary failure|ENOTFOUND|ECONNREFUSED|EAI_AGAIN/i;

// The configured binding and its references, or a reason it can't run. Same rules as the reader.
// configText: studio.json as read in a locked snapshot (see runWithSecrets); without it, the file is read now.
export async function loadBinding(studioDir, { only = null, configText = null } = {}) {
  let config;
  try {
    config = JSON.parse(
      configText ?? (await readFile(path.join(studioDir, "studio.json"), "utf8")),
    );
  } catch {
    return { error: "studio.json is unreadable" };
  }
  const s = config?.projectSecrets;
  if (!s || typeof s !== "object" || Array.isArray(s))
    return { error: "no project credentials are configured" };
  if (s.method !== "1password-service-account")
    return { error: "unsupported credential method", unsupported: true };
  const str = (v) => typeof v === "string" && v && v.length <= 200 && !/[\r\n\0]/.test(v);
  if (
    !str(s.project) ||
    !str(s.consumer) ||
    !str(s.credentialGeneration) ||
    typeof s.custodian !== "string"
  )
    return { error: "the project credential configuration is incomplete" };
  let list = s.references !== undefined ? referencesOf(s) : null;
  if (s.references !== undefined && !list) return { error: "a configured reference is malformed" };
  if (!list) {
    const legacy = legacyReference(s);
    if (!legacy) return { error: "a configured reference is malformed" };
    list = [legacy];
  }
  const binding = {
    method: s.method,
    project: s.project,
    consumer: s.consumer,
    reference: s.references !== undefined ? canonicalReferences(list) : s.reference,
    custodian: s.custodian,
    credentialGeneration: s.credentialGeneration,
  };
  let use = list;
  if (only && only.length) {
    const want = new Set(only);
    use = list.filter((r) => want.has(r.name));
    const missing = only.filter((n) => !list.some((r) => r.name === n));
    if (missing.length) return { error: `not configured: ${missing.join(", ")}` };
  }
  return { binding, configDigest: projectSecretsDigest(binding), references: use };
}

// The binding and the token read TOGETHER, under the workspace settings lock the writer holds while it changes both (project-secrets-config.mjs
// snapshot). A rotation publishes the new generation and then the new token inside one lock hold, so a run sees both old or both new and its
// observation names the generation of the token it actually used. A token file anyone but its owner could read is refused.
async function snapshot(studioDir) {
  const r = await configHelper({
    op: "snapshot",
    file: path.join(studioDir, "studio.json"),
    tokenFile: path.join(studioDir, TOKEN_FILE),
  });
  if (r.busy)
    return { error: "the workspace settings are busy; nothing ran. Try again in a moment." };
  if (!r.snapshot) return { error: "studio.json is unreadable" };
  return {
    configText: r.config,
    token: r.tokenState === "ok" ? r.token : null,
    unsafe: r.tokenState === "unsafe",
    missing: r.tokenState === "missing",
  };
}

const exitOf = (child) =>
  new Promise((resolve) => {
    child.on("error", () => resolve({ code: 127, spawnError: true }));
    child.on("close", (code, signal) => resolve({ code: code ?? 128, signal }));
  });

async function writeObservation(studioDir, obs) {
  await mkdir(path.join(studioDir, ".runtime"), { recursive: true });
  // A unique temporary name: two runs in one process must not share (and lose) one temporary file.
  const file = path.join(studioDir, OBSERVATION_FILE),
    tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify(obs)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

/** Run argv with the configured references resolved. Returns { exit, resolution, use } and never throws for an op or command failure.
 * recordUse: false keeps the command's own success or failure out of the workspace's credential observation (a check whose command can
 * fail for reasons that aren't the keys, such as a repository it can't reach, records only whether 1Password resolved the references).
 * record: false leaves the workspace-wide credential observation untouched (a subset check cannot speak for all the keys).
 * onStderr / onStdout are optional in-memory consumers when the caller selects piped stderr/stdout; command text is never added to the result/observation.
 * @param {{ studioDir: string, argv: string[], only?: string[] | null, opBin?: string, env?: NodeJS.ProcessEnv, now?: () => number, stdio?: any, probe?: string[], recordUse?: boolean, record?: boolean, onStderr?: (data: Buffer) => void, onStdout?: (data: Buffer) => void }} o */
export async function runWithSecrets({
  studioDir,
  argv,
  only = null,
  opBin = "op",
  env = process.env,
  now = Date.now,
  stdio = "inherit",
  probe = [process.execPath, "-e", ""],
  recordUse = true,
  record: shouldRecord = true,
  onStderr = null,
  onStdout = null,
}) {
  if (!Array.isArray(argv) || !argv.length)
    return { exit: 2, error: "nothing to run: give the command after --" };
  const snap = await snapshot(studioDir);
  if (snap.error) return { exit: 2, error: snap.error };
  const b = await loadBinding(studioDir, { only, configText: snap.configText });
  if (b.error) return { exit: 2, error: b.error };
  if (!b.references.length)
    return {
      exit: 2,
      error:
        "no references are selected yet: add one with openrig-credentials references set NAME op://…",
    };
  const record = async (resolution, use) => {
    if (!shouldRecord) return;
    const { binding } = b;
    await writeObservation(studioDir, {
      method: binding.method,
      project: binding.project,
      consumer: binding.consumer,
      reference: binding.reference,
      credentialGeneration: binding.credentialGeneration,
      configDigest: b.configDigest,
      observedAt: new Date(now()).toISOString(),
      resolution,
      use,
    });
  };
  const t = snap;
  if (t.unsafe) {
    await record("refused", "not-run");
    return {
      exit: 2,
      resolution: "refused",
      use: "not-run",
      error: "the stored token file must be readable by its owner only (0600)",
    };
  }
  if (t.missing) {
    await record("refused", "not-run");
    return {
      exit: 2,
      resolution: "refused",
      use: "not-run",
      error: "no 1Password service account is connected to this machine",
    };
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "openrig-credentials-"));
  try {
    const envFile = path.join(dir, "references.env");
    // Single-quoted: op run --env-file strips the quotes, keeps a name's spaces, and expands or comments nothing inside them (1Password's
    // environment file syntax). OP_REFERENCE admits no quote or backslash, so the value can't end the quoting early.
    await writeFile(
      envFile,
      b.references.map((r) => `${r.name}='${r.reference}'`).join("\n") + "\n",
      { mode: 0o600 },
    );
    // Only op's child gets the token; an inherited token from elsewhere never stands in for this workspace's.
    const childEnv = { ...env, OP_SERVICE_ACCOUNT_TOKEN: t.token };
    // 1) Resolve only: a no-op child, its stderr kept in memory just long enough to classify, never written anywhere.
    const p = spawn(opBin, ["run", "--env-file", envFile, "--", ...probe], {
      env: childEnv,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let err = "";
    p.stderr.on("data", (d) => {
      if (err.length < 4096) err += d;
    });
    const pr = await exitOf(p);
    if (pr.spawnError) {
      await record("unsupported", "not-run");
      return {
        exit: 127,
        resolution: "unsupported",
        use: "not-run",
        error: "the 1Password CLI (op) is not installed for this machine",
      };
    }
    if (pr.code !== 0) {
      const resolution = UNREACHABLE.test(err) ? "unreachable" : "refused";
      err = "";
      await record(resolution, "not-run");
      return {
        exit: pr.code || 1,
        resolution,
        use: "not-run",
        error:
          resolution === "unreachable"
            ? "1Password could not be reached; nothing ran"
            : "1Password refused these references for this service account; nothing ran",
      };
    }
    // 2) The real command, through op run, output straight to the caller (op masks the resolved values in it).
    const c = spawn(opBin, ["run", "--env-file", envFile, "--", ...argv], { env: childEnv, stdio });
    if (typeof onStderr === "function" && c.stderr) c.stderr.on("data", onStderr);
    if (typeof onStdout === "function" && c.stdout) c.stdout.on("data", onStdout);
    const cr = await exitOf(c);
    const use = cr.code === 0 ? "succeeded" : "failed";
    await record("resolved", recordUse ? use : "not-run");
    return { exit: cr.code, resolution: "resolved", use };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
