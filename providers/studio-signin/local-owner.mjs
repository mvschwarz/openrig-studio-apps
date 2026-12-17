// Local admission for Sign-ins. Copyright 2026 OpenRig contributors.
// Licensed under the Apache License, Version 2.0.
import { checked } from "../lib/admit.mjs";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const exactOrigin = (value, local = false) => {
  try {
    const u = new URL(value);
    return (
      u.origin === value &&
      (local
        ? u.protocol === "http:" && LOOPBACK.has(u.hostname)
        : u.protocol === "http:" || u.protocol === "https:")
    );
  } catch {
    return false;
  }
};
const entries = (value) =>
  String(value || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export function localOwner(env = process.env) {
  const flag = env.STUDIO_LOCAL_OWNER;
  if (flag === undefined || flag === "") return false;
  if (flag !== "1") throw Error('STUDIO_LOCAL_OWNER must be "1" or unset.');
  if (entries(env.SIGNIN_ORIGINS).some((o) => !exactOrigin(o, true)))
    throw Error(
      "STUDIO_LOCAL_OWNER=1 needs SIGNIN_ORIGINS to name only exact http loopback origins.",
    );
  return true;
}

// Core supplies only the owner's private Serve origins here. Invalid entries grant nothing.
export function writeOrigins(list, env = process.env) {
  const served = localOwner(env)
    ? entries(env.STUDIO_LOCAL_SERVE_ORIGINS).filter((o) => exactOrigin(o))
    : [];
  return new Set([...entries(list), ...served]);
}

export function ownerGate(env = process.env) {
  if (!localOwner(env)) {
    const gate = async () => ({
      owner: false,
      why: "Sign-in isn't set up on this machine yet (no owner gate configured).",
    });
    gate.kind = "unconfigured (refuses all)";
    return gate;
  }
  const gate = async (req) => {
    // The shared owner check on the real request, so a deployment's replacement check governs writes too (a loopback Host, and a
    // browser write from this Studio's own page, ../lib/owner-check.mjs). Sign-ins then also requires its writes to name one of its
    // exact origins (writeOrigins), and answers a write that isn't JSON with 415.
    const result = await checked(req);
    return result.ok
      ? { owner: true, local: true, localPrimary: true }
      : { owner: false, why: result.why };
  };
  gate.kind = "local owner";
  return gate;
}
