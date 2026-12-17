# Project secrets (1Password)

Project credentials let a workspace's agents run official service tools (Stripe, GitHub, Vercel and the like) with credentials from your own
1Password, without anyone pasting a value into chat, code, a queue record or this page's status.

## Setup, use, rotate, disconnect

1. **Connect.** You create a 1Password service account in your own 1Password, give it read access to the vault(s) you choose, and enter its
   token once in the Studio's connections (a write-only field) or with `openrig-credentials connect` (token on stdin, never an argument).
   The token travels once, to that workspace only, and is kept at `<studio>/.secrets/1password-service-account` (0600, in a 0700 folder), outside
   `studio.json`, `project/` and every status read. Nothing returns it. Each connect or replacement bumps `credentialGeneration`.
2. **Select credentials.** Each credential is a name the tool expects plus a 1Password secret reference: `references: [{ "name": "STRIPE_SECRET_KEY",
   "reference": "op://Vault/Item/field" }]` (the Studio's connections, or `openrig-credentials references set NAME op://…`). References are pointers, never values.
   A name in a reference may contain spaces (`op://Team Vault/Stripe Live/credential`). A name with a slash, a quote or another special
   character needs its ID from 1Password instead. IDs also cost fewer 1Password requests per run. A workspace keeps at most 32 references, and only
   secrets need one; every run reads each of them against the service account's hourly limit.
3. **Use.** Agents run `openrig-credentials run [--only NAME,…] -- <official CLI …>`. It resolves the references with the official `op run --env-file`,
   gives the token to that child only, and records the observation below. op masks resolved values in the command's output by default. Credentials
   necessarily reach the process that runs with them; nothing here makes them invisible to code running with that authority.
4. **Rotate, disconnect, revoke.** A new token replaces the stored one (new generation, earlier checks no longer count). Disconnect removes the stored
   token (new generation). Revoking the service account in 1Password is what ends its access everywhere; already-running children keep the values they got.

Every write changes only `projectSecrets` (and the token file), through `providers/studio-secrets/lib/project-secrets-config.mjs`. It uses the
Studio SDK's own settings protocol (`lib/settings-lock.mjs`): the `studio.json.lock.d` lock, a re-read under the lock, only that field's text changed,
a unique temporary file and an atomic replace. A save whose earlier read is no longer current is decided again, so it can't restore an older
generation or drop a setting another writer just saved. Each connect, rotate or disconnect gets a unique generation, even at the same clock
instant. Nothing here needs Python.
5. **Recover.** Status says what to do: not connected (connect), refused (grant the vault or item to the service account in 1Password, or replace a
   revoked token), unreachable (retry; 1Password or the network was unavailable), unsupported (the 1Password CLI, `op`, isn't installed on this
   computer: install it), stale (Refresh status).

Writes: `POST /api/hosts/project-secrets/{connect,disconnect,references}` (`providers/studio-secrets/lib/project-secrets-api.mjs`), for anyone signed in, JSON, same
origin, no-store; the body is never logged or echoed. Model subscription sign-in and assistant connectors (ChatGPT, Claude) are separate.

## Configuration

The single legacy form still reads exactly as before. Example references below are invented:

```json
{
  "method": "1password-service-account",
  "project": "garden-test",
  "consumer": "garden-test",
  "reference": "op://test-vault/test-item/field",
  "custodian": "Test administrator",
  "credentialGeneration": "test-generation-1"
}
```

The resolver is the official `op run`. `providers/studio-secrets/lib/project-secrets-run.mjs` (the launcher, behind `bin/openrig-credentials.mjs`)
invokes it; the status provider (secrets-server.mjs) never does, never receives the token and never infers access from an installed binary.

The launcher atomically replaces `.runtime/project-secrets.json` under the same Studio directory on every attempt. It includes `method`, `project`, `consumer`, `reference`, `credentialGeneration`, `configDigest`, `observedAt` (ISO UTC), `resolution` (`resolved`, `refused`, `unreachable`, `unsupported`) and `use` (`succeeded`, `failed`, `not-run`). No values, raw command output or vendor errors belong in it. The launcher owns cleanup and replacement; observations are not another secret registry.

`projectSecretsDigest` in `providers/studio-secrets/lib/project-secrets-binding.mjs` hashes the six configuration strings above: sorted keys, compact UTF-8 JSON, SHA-256. Use the same helper in the producer. A reference, generation or digest mismatch makes the previous observation unverified. Revoke/replacement must update the generation and replace the prior observation, rather than leave an old success attributed to the new credential.

The Studio reads `/api/hosts/project-secrets`. They distinguish configured-but-unverified, resolved, consumer success/failure, refusal, unreachable, unsupported, unknown and stale. More than five minutes means the *last check* is stale; it is not token expiry. No past observation proves access is still available. A missing observation is unverified; an unreadable observation is unknown. The page refreshes while visible and offers Refresh status.

Actual consumer proof must separately establish the intended operation, ungranted refusal, revoke/replacement/reconnect, and retained work. Revoke affects future resolution, not already-fetched child values or a downstream issuer's validity. UI or fixture success alone does not establish that integration.
