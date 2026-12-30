import type { ProviderUsage } from "../../shared/types.ts";

/** How much a provider has left, as a color level. */
export function headroomClass(u: ProviderUsage): string {
  if (u.authError) return "auth";
  if (u.stale || u.headroom === null) return "unknown";
  if (u.headroom > 30) return "ok";
  if (u.headroom >= 10) return "warn";
  return "low";
}
