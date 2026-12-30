import type { RemoteHostReachability } from "../../shared/types.ts";

/** Whether another machine answers, in the words of the page. */
export const REACHABILITY_LABEL: Record<RemoteHostReachability, string> = {
  never_probed: "never probed",
  online: "online",
  ssh_reachable_herdr_unavailable: "SSH ok · herdr unavailable",
  transport_unreachable: "transport unreachable",
  auth_failed: "auth failed",
  host_key_error: "host key error",
  disabled: "disabled",
  removed: "removed",
};
