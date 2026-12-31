import type { DatabaseSync } from "node:sqlite";
import type { SourceHealth } from "../shared/types.ts";

export type HerdrPresence = "connected" | "unused" | "disconnected";

export interface HerdrPresenceInput {
  herdrOk: boolean;
  errorCode?: string | null;
  errorMessage?: string | null;
  workersConfigured: boolean;
  herdrSeenLive: boolean;
  hasActiveHerdrState: boolean;
}

function isMissingSocket(code?: string | null, message?: string | null): boolean {
  if (code) return code === "ENOENT";
  return typeof message === "string" && /\bENOENT\b/.test(message);
}

/**
 * Separates an absent optional Herdr runtime ("unused") from a real outage ("disconnected").
 * Fails closed to "disconnected" whenever workers are configured, Herdr was seen live in this
 * process, active Herdr/worker rows exist in the registry, or the failure is not a missing socket.
 */
export function classifyHerdrPresence(input: HerdrPresenceInput): HerdrPresence {
  if (input.herdrOk) return "connected";
  if (
    input.workersConfigured ||
    input.herdrSeenLive ||
    input.hasActiveHerdrState ||
    !isMissingSocket(input.errorCode, input.errorMessage)
  ) {
    return "disconnected";
  }
  return "unused";
}

/** Read-only check for live Herdr agents or open dispatched workers recorded in the local registry. */
export function hasActiveHerdrRegistryState(db: DatabaseSync): boolean {
  const liveAgent = db.prepare("SELECT 1 FROM agents WHERE source='herdr' AND ended_at IS NULL LIMIT 1").get();
  if (liveAgent) return true;
  const openWorker = db.prepare("SELECT 1 FROM dispatch_workers WHERE closed_at IS NULL LIMIT 1").get();
  return Boolean(openWorker);
}

/** Omits Herdr from snapshot health only when it is cleanly unused; preserves outages verbatim. */
export function applyHerdrHealth(health: SourceHealth[], presence: HerdrPresence): SourceHealth[] {
  if (presence !== "unused") return health;
  return health.filter((h) => h.source !== "herdr");
}
