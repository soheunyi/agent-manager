// Read-only M4a remote herdr host inventory & reachability types and pure helpers.
// Remote entries are keyed by (machineId, hostLocalId) and kept strictly outside local
// registry reconciliation, dispatch, resume, board, usage, and auto-revive paths.

import type { AgentStatus } from "./types.ts";

/** Saved SSH machine profile returned by `herdr machine list --json`. */
export interface SavedHerdrMachine {
  id: string;
  label: string;
  target: string;
  session: string;
  enabled: boolean;
  selected?: boolean;
}

/** Explicit user-configured workstream association and host-key verification settings for one saved machine. */
export interface RemoteHostAssociation {
  /** Saved herdr machine profile ID (stable across renames). */
  machineId: string;
  /** Optional human-readable label hint for the config file. */
  labelHint?: string;
  /** Explicit Agent Manager workstream UUIDs associated with this remote host. */
  workstreamIds: string[];
  /** Optional pinned SSH host-key fingerprint (for example "SHA256:..."). */
  expectedHostKeyFingerprint?: string | null;
  /** Optional explicit known_hosts file path used for strict host-key verification. */
  knownHostsFile?: string | null;
  /** Opt-out switch to pause monitoring for this machine while keeping its config. Defaults to true. */
  monitor?: boolean;
}

/** Bounded scheduler tuning for asynchronous remote probes. */
export interface RemoteProbeTuning {
  intervalMs: number;
  timeoutMs: number;
  maxConcurrency: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
  jitterRatio: number;
  staleAfterMs: number;
}

/** User configuration loaded from `~/.config/agent-manager/remote-hosts.json` (or `AM_REMOTE_HOSTS_CONFIG`). */
export interface RemoteHostsConfig {
  /**
   * Single operating hub designation. When set and different from this instance's observer ID,
   * this server stays in passive standby and does not run remote probes.
   */
  designatedHubId: string | null;
  /** Explicit per-machine workstream associations and host-key verification rules. */
  hosts: RemoteHostAssociation[];
  /**
   * Whether enabled saved herdr machines without an explicit `hosts` entry are also monitored
   * (with empty workstreamIds). Defaults to false when unconfigured.
   */
  monitorUnassociatedSavedMachines: boolean;
  /** Bounded probe scheduler parameters. */
  polling: RemoteProbeTuning;
}

/**
 * Honest host reachability states.
 * Deliberately omits `down_confirmed`: SSH timeouts or herdr unavailability never prove shutdown
 * without an authoritative out-of-band power/management signal.
 */
export const REMOTE_REACHABILITY_STATES = [
  "never_probed",
  "online",
  "ssh_reachable_herdr_unavailable",
  "transport_unreachable",
  "auth_failed",
  "host_key_error",
  "disabled",
  "removed",
] as const;

export type RemoteHostReachability = (typeof REMOTE_REACHABILITY_STATES)[number];

/** Distinguishes hosts never probed or never reached from hosts that were previously online. */
export type RemoteHostHistoryState = "never_probed" | "never_online" | "previously_online" | "online";

export type RemoteFailureCategory =
  | "timeout"
  | "transport_unreachable"
  | "auth_required"
  | "host_key_changed"
  | "host_key_unverified"
  | "ssh_reachable_herdr_unavailable"
  | "herdr_incompatible"
  | "partial_enumeration"
  | "parse_error"
  | "invalid_target"
  | "probe_error";

export type RemoteCheckType =
  | "none"
  | "host_key_verify"
  | "herdr_machine_status"
  | "herdr_agent_list"
  | "ssh_host_key_and_herdr_agent_list";

export type RemoteHostKeyStatus = "unverified" | "verified" | "changed" | "mismatch" | "unknown";

export type RemoteMachineLifecycleState = "active" | "disabled" | "removed";

export type RemoteHubRole = "active" | "standby" | "unconfigured";

export interface RemoteHubStatus {
  /** Identity of the Agent Manager instance observing remote hosts (hostname or AM_HUB_ID). */
  observer: string;
  /** Designated operating hub ID from config, or null when unrestricted to the local hub. */
  designatedHubId: string | null;
  role: RemoteHubRole;
  note: string | null;
}

/** Composite identity key for a remote agent observation. */
export interface RemoteAgentKey {
  machineId: string;
  hostLocalId: string;
}

const REMOTE_ID_PREFIX = "remote:";

/**
 * Builds a collision-free, bijective host-qualified ID from `(machineId, hostLocalId)`.
 * Percent-encoding guarantees colons inside `pane_id` (such as `w1:p1`) never collide.
 */
export function formatRemoteQualifiedId(machineId: string, hostLocalId: string): string {
  return `${REMOTE_ID_PREFIX}${encodeURIComponent(machineId)}:${encodeURIComponent(hostLocalId)}`;
}

/** Parses a host-qualified ID created by `formatRemoteQualifiedId`, or returns null if invalid. */
export function parseRemoteQualifiedId(qualifiedId: string): RemoteAgentKey | null {
  if (!qualifiedId.startsWith(REMOTE_ID_PREFIX)) return null;
  const rest = qualifiedId.slice(REMOTE_ID_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep === rest.length - 1 || rest.indexOf(":", sep + 1) !== -1) return null;
  try {
    const machineId = decodeURIComponent(rest.slice(0, sep));
    const hostLocalId = decodeURIComponent(rest.slice(sep + 1));
    if (!machineId || !hostLocalId) return null;
    return { machineId, hostLocalId };
  } catch {
    return null;
  }
}

export function isRemoteQualifiedId(id: string): boolean {
  return parseRemoteQualifiedId(id) !== null;
}

/** Read-only observation of one agent on a remote herdr host. */
export interface RemoteAgentView {
  /** Host-qualified composite ID (`remote:<encoded machineId>:<encoded hostLocalId>`). */
  qualifiedId: string;
  /** Stable saved herdr machine ID. */
  machineId: string;
  /** Host-local identifier scoped to that remote herdr server (the remote `pane_id`). */
  hostLocalId: string;
  /** Current human label of the remote machine (updated on rename without changing keys). */
  machineLabel: string;
  /** Explicit user-configured workstream IDs associated with this remote host. */
  workstreamIds: string[];
  /** Remote herdr pane ID (for display only; never used in local herdr calls). */
  paneId: string;
  workspaceId: string;
  tabId: string;
  terminalId: string | null;
  kind: string;
  title: string;
  status: AgentStatus;
  cwd: string | null;
  focused: boolean;
  agentSession: string | null;
  firstSeenAt: number;
  lastSeenAt: number;
  /** True when retained from an older complete enumeration after a failed/partial/timed-out probe or age threshold. */
  stale: boolean;
  /** Age in ms since the complete enumeration that produced this row. */
  inventoryAge: number;
  /** Marker reinforcing that M4a remote inventory rows are strictly read-only. */
  readOnly: true;
}

/** Read-only reachability, lifecycle, and health summary for one remote herdr machine. */
export interface RemoteHostView {
  machineId: string;
  label: string;
  previousLabel: string | null;
  renamedAt: number | null;
  target: string;
  session: string;
  enabled: boolean;
  lifecycleState: RemoteMachineLifecycleState;
  removedAt: number | null;
  /** Explicit user-configured workstream IDs associated with this host. */
  workstreamIds: string[];
  /** Observer hub ID that produced this reachability reading. */
  observer: string;
  /** Last probe check type executed against this host. */
  checkType: RemoteCheckType;
  /** Honest reachability status (never `down_confirmed`). */
  reachability: RemoteHostReachability;
  /** Distinguishes `never_probed` / `never_online` from `previously_online` / `online`. */
  historyState: RemoteHostHistoryState;
  lastAttemptAt: number | null;
  lastOkAt: number | null;
  failureCategory: RemoteFailureCategory | null;
  lastError: string | null;
  /** Milliseconds since `lastOkAt`, or null when the host has never completed an enumeration. */
  inventoryAge: number | null;
  /** True when retained inventory exists and is stale due to failure, partial read, or age. */
  stale: boolean;
  /** True only when the most recent attempt completed a full enumeration cleanly. */
  enumerationComplete: boolean;
  hostKeyStatus: RemoteHostKeyStatus;
  /** Currently trusted/verified SSH host-key fingerprint (alias of trustedHostKeyFingerprint; never set to a rejected key). */
  hostKeyFingerprint: string | null;
  /** Last verified and trusted SSH host-key fingerprint for the current destination. */
  trustedHostKeyFingerprint: string | null;
  /** Most recently observed SSH host-key fingerprint (may differ from trusted on mismatch/change). */
  observedHostKeyFingerprint: string | null;
  expectedHostKeyFingerprint: string | null;
  consecutiveFailures: number;
  nextProbeAt: number | null;
  inFlight: boolean;
  agentCount: number;
  staleAgentCount: number;
}

/** Isolated read-only snapshot of all remote herdr hosts and their agents. */
export interface RemoteInventorySnapshot {
  generatedAt: number;
  hub: RemoteHubStatus;
  machines: RemoteHostView[];
  agents: RemoteAgentView[];
  machineListError: string | null;
  configError: string | null;
  /** Monotonic state revision incremented whenever machine/agent/probe state changes. */
  revision: number;
}

/** Filters a remote inventory snapshot to hosts and agents explicitly associated with `workstreamId`. */
export function filterRemoteInventoryByWorkstream(
  inventory: RemoteInventorySnapshot,
  workstreamId: string,
): RemoteInventorySnapshot {
  const machines = inventory.machines.filter((m) => m.workstreamIds.includes(workstreamId));
  const allowedIds = new Set(machines.map((m) => m.machineId));
  const agents = inventory.agents.filter((a) => allowedIds.has(a.machineId));
  return {
    ...inventory,
    machines,
    agents,
  };
}

/**
 * Stable SSE change-detection signature for `RemoteInventorySnapshot`.
 * Excludes volatile `generatedAt` and derived `inventoryAge` fields so SSE only broadcasts
 * when probe outcomes, host lifecycle, config, or remote agents actually change.
 */
export function remoteInventorySignature(inventory: RemoteInventorySnapshot | undefined): unknown {
  if (!inventory) return null;
  return {
    revision: inventory.revision,
    hub: inventory.hub,
    machineListError: inventory.machineListError,
    configError: inventory.configError,
    machines: inventory.machines.map(({ inventoryAge: _age, ...rest }) => rest),
    agents: inventory.agents.map(({ inventoryAge: _age, ...rest }) => rest),
  };
}
