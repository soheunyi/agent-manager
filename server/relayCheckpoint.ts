import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export function privateJson(file: string | number): unknown {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch { throw new Error("Cannot read private relay JSON."); }
}

export function handoffFields(value: unknown) {
  const fields: Record<string, string> = {};
  const input = value as Record<string, unknown>;
  for (const name of ["task", "done", "next", "findings", "evidence", "decisions", "constraints"]) {
    const text = input?.[name];
    if (text === undefined && !["task", "done", "next"].includes(name)) continue;
    if (typeof text !== "string" || !text.trim()) throw new Error("Expected nonempty handoff field: " + name);
    fields[name] = text;
  }
  return fields;
}

export const checksum = (text: string) => createHash("sha256").update(text).digest("hex");

// Plain, deterministic content binding. Identity still comes from the trusted
// operator channel, the native chat and the enrolled device on the destination.
export function checkpointDigest(raw: unknown) {
  const { base, revision, relayRef, changed, skipped, handoff } = raw as Record<string, unknown>;
  if (typeof base !== "string" || typeof revision !== "string" || typeof relayRef !== "string" ||
      !Array.isArray(changed) || !changed.every(p => typeof p === "string") || !Array.isArray(skipped))
    throw new Error("Incomplete relay snapshot");
  const fields = handoffFields(handoff);
  if (Object.keys(fields).length !== Object.keys(handoff as object).length)
    throw new Error("Unexpected checkpoint fields");
  const omissions = skipped.map(item => {
    if (typeof item?.path !== "string" || typeof item.reason !== "string" || Object.keys(item).length !== 2)
      throw new Error("Invalid skipped file");
    return [item.path, item.reason];
  });
  return checksum(JSON.stringify(["relay-v1", base, revision, relayRef, changed, omissions, fields]));
}

export function verifyCheckpoint(raw: unknown) {
  const { checkpointSha256, handoff } = raw as Record<string, unknown>;
  // Older reports have no digest. Never treat those as acknowledged.
  if (checkpointSha256 === undefined) {
    if (handoff && Object.keys(handoff).some(k => !["task","done","next"].includes(k)))
      throw new Error("Missing checkpoint checksum");
    return;
  }
  if (checkpointSha256 !== checkpointDigest(raw)) throw new Error("Checkpoint checksum mismatch");
  return checkpointSha256;
}
