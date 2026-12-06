// M4c allowlist-only read-only phone projection and native steering handoff guide.
// Pure browser- and server-safe module: zero Node built-in imports, zero filesystem/network access.
//
// Security invariant:
// - Default projection (`allowSensitiveDetails: false`) exposes ONLY workstream/idea/host status
//   summaries, safe counts, and provider headroom summaries.
// - It NEVER exposes filesystem paths (`projects`, `cwd`), raw transcripts, pane outputs, log bodies,
//   agent tasks/notes, prompt text, internal socket paths, raw errors, or any tokens/credentials.
// - Explicit opt-in (`allowSensitiveDetails: true`) adds bounded summary text fields while STILL
//   excluding all writes, controls, filesystem paths, raw outputs/logs, socket paths, and tokens.

import { placeIndex } from "./places.ts";
import type {
  AgentStatus,
  IdeaPending,
  IdeaStatus,
  RemoteFailureCategory,
  RemoteHostHistoryState,
  RemoteHostReachability,
  RemoteHubRole,
  Snapshot,
  SourceHealth,
  UsageWindow,
} from "./types.ts";

export const PHONE_PROJECTION_SCHEMA_VERSION = 1 as const;
const MAX_SENSITIVE_SUMMARY_CHARS = 240;

export interface PhoneProjectionOptions {
  /**
   * Explicit opt-in for bounded summary text (idea description/finding/pendingReason, workstream
   * root finding, usage plan/windows). Defaults to false.
   * Even when true, filesystem paths, raw transcripts, pane outputs, log bodies, tokens, and
   * write/control metadata are NEVER projected.
   */
  allowSensitiveDetails?: boolean;
}

export interface PhoneWorkerCounts {
  total: number;
  working: number;
  blocked: number;
  idle: number;
  stopped: number;
}

export interface PhoneIdeaSummary {
  id: string;
  parentId: string | null;
  name: string;
  status: IdeaStatus;
  pending: IdeaPending | null;
  hasPlan: boolean;
  workerCounts: PhoneWorkerCounts;
  /** Included ONLY when allowSensitiveDetails === true. */
  description?: string;
  /** Included ONLY when allowSensitiveDetails === true. */
  latestFinding?: { text: string; at: number } | null;
  /** Included ONLY when allowSensitiveDetails === true. */
  pendingReason?: string | null;
}

export interface PhoneWorkstreamCounts {
  activeAgents: number;
  working: number;
  blocked: number;
  idle: number;
  stopped: number;
  queuedMessages: number;
  openIdeas: number;
  activeIdeas: number;
  doneIdeas: number;
  pendingApprovals: number;
  openTodos: number;
  totalTodos: number;
}

export interface PhoneWorkstreamSummary {
  id: string;
  name: string;
  hasMain: boolean;
  hasCoordinator: boolean;
  hasOrchestrator: boolean;
  orchestratorStatus: AgentStatus | null;
  coordinatorStatus: AgentStatus | null;
  counts: PhoneWorkstreamCounts;
  ideas: PhoneIdeaSummary[];
  /** Included ONLY when allowSensitiveDetails === true. */
  rootFinding?: { text: string; at: number } | null;
}

export interface PhoneRemoteHostItem {
  machineId: string;
  label: string;
  reachability: RemoteHostReachability;
  historyState: RemoteHostHistoryState;
  stale: boolean;
  inventoryAge: number | null;
  lastOkAt: number | null;
  lastAttemptAt: number | null;
  failureCategory: RemoteFailureCategory | null;
  workstreamIds: string[];
  remoteAgentCounts: {
    total: number;
    working: number;
    blocked: number;
    idle: number;
    other: number;
  };
}

export interface PhoneRemoteHostsSummary {
  configured: boolean;
  hubRole: RemoteHubRole | null;
  hosts: PhoneRemoteHostItem[];
}

export interface PhoneUsageSummary {
  provider: "claude" | "codex" | "agy";
  headroom: number | null;
  stale: boolean;
  updatedAt: number | null;
  hasAuthError: boolean;
  /** Included ONLY when allowSensitiveDetails === true. */
  plan?: string | null;
  /** Included ONLY when allowSensitiveDetails === true. */
  windows?: UsageWindow[];
}

export interface PhoneSourceHealthSummary {
  source: SourceHealth["source"];
  ok: boolean;
  count: number;
}

export interface PhoneSnapshotSummary {
  workstreamCount: number;
  pendingApprovals: number;
  blockedAgents: number;
  workingAgents: number;
  idleAgents: number;
  stoppedAgents: number;
  queuedMessages: number;
  openTodos: number;
  remoteHostsOnline: number;
  remoteHostsTotal: number;
  sourcesHealthy: number;
  sourcesTotal: number;
}

export interface PhoneSnapshot {
  schemaVersion: typeof PHONE_PROJECTION_SCHEMA_VERSION;
  mode: "read-only";
  allowSensitiveDetails: boolean;
  generatedAt: number;
  summary: PhoneSnapshotSummary;
  health: PhoneSourceHealthSummary[];
  workstreams: PhoneWorkstreamSummary[];
  remoteHosts: PhoneRemoteHostsSummary;
  usage: PhoneUsageSummary[];
}

export interface PhoneCredentialView {
  id: string;
  label: string;
  createdAt: number;
  revokedAt: number | null;
  lastUsedAt: number | null;
  allowSensitiveDetails: boolean;
}

export interface PhoneCredentialCreateRequest {
  label: string;
  allowSensitiveDetails?: boolean;
}

export interface PhoneCredentialCreateResponse {
  credential: PhoneCredentialView;
  /** Plaintext token shown ONCE on creation. Stored server-side only as SHA-256 hash. */
  token: string;
  warning: string;
}

export interface PhoneCredentialRevokeResponse {
  credential: PhoneCredentialView;
  alreadyRevoked: boolean;
  disconnectedStreams: number;
}

export interface PhoneHandoffTarget {
  id: "herdr-mobile" | "codex-remote-control" | "claude-remote-control" | "antigravity-remote-control";
  toolName: string;
  officialName: string;
  forAgents: string;
  commandHint: string | null;
  howToSteer: string[];
  deepLink: null;
}

export interface PhoneHandoffGuide {
  mode: "read-only";
  readOnlyNotice: string;
  customDeepLinksClaimed: false;
  targets: PhoneHandoffTarget[];
}

export interface PhoneSetupInstructions {
  disabledByDefault: true;
  tailscaleServeAutoRun: false;
  summary: string;
  envVars: string[];
  tailscaleServeExample: string;
  authNotes: string[];
}

export interface PhoneStatusView {
  enabled: boolean;
  listening: boolean;
  host: string | null;
  port: number | null;
  allowedHosts: string[];
  requireTailscaleIdentity: boolean;
  trustedTailscaleUsers: string[];
  allowSensitiveDetailsDefault: boolean;
  configError: string | null;
  activeStreamCount: number;
  credentials: PhoneCredentialView[];
  setupInstructions: PhoneSetupInstructions;
  handoff: PhoneHandoffGuide;
}

function capSummaryText(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= MAX_SENSITIVE_SUMMARY_CHARS) return clean;
  return `${clean.slice(0, MAX_SENSITIVE_SUMMARY_CHARS - 1)}…`;
}

function isWorkingStatus(status: AgentStatus): boolean {
  return status === "working" || status === "active";
}

function isIdleStatus(status: AgentStatus): boolean {
  return status === "idle" || status === "done" || status === "recent";
}

function emptyWorkerCounts(): PhoneWorkerCounts {
  return { total: 0, working: 0, blocked: 0, idle: 0, stopped: 0 };
}

function countStatusInto(counts: PhoneWorkerCounts, status: AgentStatus, stopped: boolean): void {
  counts.total += 1;
  if (stopped || status === "stopped") {
    counts.stopped += 1;
  } else if (status === "blocked") {
    counts.blocked += 1;
  } else if (isWorkingStatus(status)) {
    counts.working += 1;
  } else if (isIdleStatus(status)) {
    counts.idle += 1;
  }
}

/**
 * Strictly allowlist-only projection of an Agent Manager Snapshot for read-only phone access.
 * Strips all filesystem paths, agent arrays, pane outputs, transcript/log bodies, tasks,
 * role notes, raw errors, internal socket/session IDs, and credentials.
 */
export function projectSnapshotForPhone(
  snapshot: Snapshot,
  options: PhoneProjectionOptions = {},
): PhoneSnapshot {
  const allowSensitiveDetails = Boolean(options.allowSensitiveDetails);
  const workstreams = snapshot.workstreams ?? [];
  const ideas = snapshot.ideas ?? [];
  const agents = snapshot.agents ?? [];
  const boardSeats = snapshot.boardSeats ?? [];
  const todoCounts = snapshot.todoCounts ?? {};
  const rootFindings = snapshot.rootFindings ?? {};
  const places = placeIndex(agents, workstreams, ideas, boardSeats);

  let totalPendingApprovals = 0;
  let totalBlocked = 0;
  let totalWorking = 0;
  let totalIdle = 0;
  let totalStopped = 0;
  let totalQueued = 0;
  let totalOpenTodos = 0;

  const projectedWorkstreams: PhoneWorkstreamSummary[] = workstreams.map((ws) => {
    const wsIdeas = ideas.filter((idea) => idea.workstreamId === ws.id);
    const wsMembers = places.members(ws.id);
    const orch = ws.coordinatorId ? agents.find((a) => a.id === ws.coordinatorId) : undefined;

    const counts: PhoneWorkstreamCounts = {
      activeAgents: 0,
      working: 0,
      blocked: 0,
      idle: 0,
      stopped: 0,
      queuedMessages: 0,
      openIdeas: 0,
      activeIdeas: 0,
      doneIdeas: 0,
      pendingApprovals: 0,
      openTodos: todoCounts[ws.id]?.open ?? 0,
      totalTodos: todoCounts[ws.id]?.total ?? 0,
    };

    const ideaWorkerCounts = new Map<string, PhoneWorkerCounts>();
    for (const idea of wsIdeas) {
      ideaWorkerCounts.set(idea.id, emptyWorkerCounts());
      if (idea.status === "open") counts.openIdeas += 1;
      else if (idea.status === "active") counts.activeIdeas += 1;
      else if (idea.status === "done") counts.doneIdeas += 1;
      if (idea.pending) counts.pendingApprovals += 1;
    }

    for (const agent of wsMembers) {
      const stopped = Boolean(agent.stopped) || agent.status === "stopped";
      if (stopped) {
        counts.stopped += 1;
      } else {
        counts.activeAgents += 1;
        if (agent.status === "blocked") counts.blocked += 1;
        else if (isWorkingStatus(agent.status)) counts.working += 1;
        else if (isIdleStatus(agent.status)) counts.idle += 1;
      }
      counts.queuedMessages += Math.max(0, agent.queued ?? 0);

      const place = places.of(agent);
      if (place.kind === "worker" && agent.ideaId && ideaWorkerCounts.has(agent.ideaId)) {
        countStatusInto(ideaWorkerCounts.get(agent.ideaId)!, agent.status, stopped);
      }
    }

    totalPendingApprovals += counts.pendingApprovals;
    totalBlocked += counts.blocked;
    totalWorking += counts.working;
    totalIdle += counts.idle;
    totalStopped += counts.stopped;
    totalQueued += counts.queuedMessages;
    totalOpenTodos += counts.openTodos;

    const projectedIdeas: PhoneIdeaSummary[] = wsIdeas.map((idea) => {
      const base: PhoneIdeaSummary = {
        id: idea.id,
        parentId: idea.parentId,
        name: idea.name,
        status: idea.status,
        pending: idea.pending,
        hasPlan: Boolean(idea.hasPlan),
        workerCounts: ideaWorkerCounts.get(idea.id) ?? emptyWorkerCounts(),
      };
      if (allowSensitiveDetails) {
        base.description = capSummaryText(idea.description);
        base.latestFinding = idea.latestFinding
          ? { text: capSummaryText(idea.latestFinding.text), at: idea.latestFinding.at }
          : null;
        base.pendingReason = idea.pendingReason ? capSummaryText(idea.pendingReason) : null;
      }
      return base;
    });

    const summary: PhoneWorkstreamSummary = {
      id: ws.id,
      name: ws.name,
      hasMain: Boolean(ws.mainId),
      hasCoordinator: Boolean(ws.coordinatorId),
      hasOrchestrator: Boolean(ws.coordinatorId),
      orchestratorStatus: orch ? (orch.stopped ? "stopped" : orch.status) : null,
      coordinatorStatus: orch ? (orch.stopped ? "stopped" : orch.status) : null,
      counts,
      ideas: projectedIdeas,
    };
    if (allowSensitiveDetails) {
      const rf = rootFindings[ws.id];
      summary.rootFinding = rf ? { text: capSummaryText(rf.text), at: rf.at } : null;
    }
    return summary;
  });

  const remoteInv = snapshot.remoteInventory;
  const remoteHosts: PhoneRemoteHostsSummary = {
    configured: Boolean(remoteInv && remoteInv.hub.role !== "unconfigured"),
    hubRole: remoteInv?.hub.role ?? null,
    hosts: (remoteInv?.machines ?? []).map((m) => {
      const hostAgents = (remoteInv?.agents ?? []).filter((a) => a.machineId === m.machineId);
      let working = 0;
      let blocked = 0;
      let idle = 0;
      let other = 0;
      for (const ra of hostAgents) {
        if (ra.status === "blocked") blocked += 1;
        else if (isWorkingStatus(ra.status)) working += 1;
        else if (isIdleStatus(ra.status)) idle += 1;
        else other += 1;
      }
      return {
        machineId: m.machineId,
        label: m.label,
        reachability: m.reachability,
        historyState: m.historyState,
        stale: Boolean(m.stale),
        inventoryAge: m.inventoryAge,
        lastOkAt: m.lastOkAt,
        lastAttemptAt: m.lastAttemptAt,
        failureCategory: m.failureCategory,
        workstreamIds: [...m.workstreamIds],
        remoteAgentCounts: {
          total: hostAgents.length,
          working,
          blocked,
          idle,
          other,
        },
      };
    }),
  };

  const projectedUsage: PhoneUsageSummary[] = (snapshot.usage ?? []).map((u) => {
    const base: PhoneUsageSummary = {
      provider: u.provider,
      headroom: u.headroom,
      stale: Boolean(u.stale),
      updatedAt: u.updatedAt,
      hasAuthError: Boolean(u.authError),
    };
    if (allowSensitiveDetails) {
      base.plan = u.plan;
      base.windows = u.windows.map((w) => ({
        name: w.name,
        usedPercent: w.usedPercent,
        resetsAt: w.resetsAt,
        windowMinutes: w.windowMinutes,
      }));
    }
    return base;
  });

  const projectedHealth: PhoneSourceHealthSummary[] = (snapshot.health ?? []).map((h) => ({
    source: h.source,
    ok: Boolean(h.ok),
    count: h.count,
  }));

  const remoteHostsOnline = remoteHosts.hosts.filter((h) => h.reachability === "online").length;

  return {
    schemaVersion: PHONE_PROJECTION_SCHEMA_VERSION,
    mode: "read-only",
    allowSensitiveDetails,
    generatedAt: snapshot.generatedAt,
    summary: {
      workstreamCount: projectedWorkstreams.length,
      pendingApprovals: totalPendingApprovals,
      blockedAgents: totalBlocked,
      workingAgents: totalWorking,
      idleAgents: totalIdle,
      stoppedAgents: totalStopped,
      queuedMessages: totalQueued,
      openTodos: totalOpenTodos,
      remoteHostsOnline,
      remoteHostsTotal: remoteHosts.hosts.length,
      sourcesHealthy: projectedHealth.filter((h) => h.ok).length,
      sourcesTotal: projectedHealth.length,
    },
    health: projectedHealth,
    workstreams: projectedWorkstreams,
    remoteHosts,
    usage: projectedUsage,
  };
}

/** Stable comparison signature for phone SSE broadcasts (excludes generatedAt). */
export function phoneSnapshotSignature(projected: PhoneSnapshot): string {
  const { generatedAt: _ignored, ...stable } = projected;
  return JSON.stringify(stable);
}

/**
 * Native steering handoff guide.
 * Strictly descriptive using official tool names; never fabricates or claims unverified custom deep links.
 */
export function buildPhoneHandoffGuide(): PhoneHandoffGuide {
  return {
    mode: "read-only",
    readOnlyNotice:
      "This phone view is strictly read-only. It never approves ideas, prompts panes, consumes inboxes, or mutates workstreams. Use the native mobile remote-control tools below to steer or approve agents.",
    customDeepLinksClaimed: false,
    targets: [
      {
        id: "herdr-mobile",
        toolName: "Herdr mobile app",
        officialName: "Herdr mobile app",
        forAgents: "Live herdr terminal panes (coordinators, workers, and advisory board seats)",
        commandHint: null,
        howToSteer: [
          "Open the Herdr mobile app on your phone and connect to your workstation over your private tailnet.",
          "Select the workstream workspace and pane shown as blocked or active to inspect terminal output or answer approval prompts directly.",
        ],
        deepLink: null,
      },
      {
        id: "codex-remote-control",
        toolName: "ChatGPT Codex Remote Control",
        officialName: "ChatGPT Codex Remote Control",
        forAgents: "Codex desktop threads and Codex CLI sessions started with remote control",
        commandHint: "codex remote-control",
        howToSteer: [
          "Ensure the Codex session on your desktop was started with Codex Remote Control enabled.",
          "Open ChatGPT on your phone and attach to that Codex session via ChatGPT Codex Remote Control to review and reply.",
        ],
        deepLink: null,
      },
      {
        id: "claude-remote-control",
        toolName: "Claude mobile Remote Control",
        officialName: "Claude mobile Remote Control",
        forAgents: "Claude Code sessions started with --remote-control",
        commandHint: "claude --remote-control",
        howToSteer: [
          "Ensure the Claude Code session was launched with `claude --remote-control`.",
          "Open the Claude mobile app and select the active Remote Control session to answer prompts or steer work.",
        ],
        deepLink: null,
      },
      {
        id: "antigravity-remote-control",
        toolName: "Antigravity Remote Control",
        officialName: "Antigravity Remote Control",
        forAgents: "Antigravity conversations with Remote Control enabled",
        commandHint: "agy remote-control",
        howToSteer: [
          "Enable Antigravity Remote Control on the desktop host (`agy remote-control`).",
          "Open your Antigravity Remote Control client to view conversation details and send follow-up instructions.",
        ],
        deepLink: null,
      },
    ],
  };
}

/** Manual Tailscale Serve setup instructions (Agent Manager never runs tailscale serve automatically). */
export function buildPhoneSetupInstructions(portHint = 7778): PhoneSetupInstructions {
  return {
    disabledByDefault: true,
    tailscaleServeAutoRun: false,
    summary:
      "Read-only phone projection is disabled by default. Agent Manager keeps its desktop control API strictly on 127.0.0.1 and never runs `tailscale serve` automatically.",
    envVars: [
      "AM_PHONE_PROJECTION_ENABLED=1",
      "AM_PHONE_HOST=127.0.0.1",
      `AM_PHONE_PORT=${portHint}`,
      "AM_PHONE_ALLOWED_HOSTS=<your-machine>.<your-tailnet>.ts.net",
      "AM_PHONE_REQUIRE_TAILSCALE_IDENTITY=1  # optional: require Tailscale-User-Login from loopback proxy",
      "AM_PHONE_TRUSTED_TAILSCALE_USERS=you@example.com  # optional: restrict to specific Tailscale logins",
    ],
    tailscaleServeExample: `tailscale serve --bg --https=443 http://127.0.0.1:${portHint}`,
    authNotes: [
      "Issue a dedicated revocable phone credential from this desktop panel (stored only as a SHA-256 hash in registry.db).",
      "Send the phone credential ONLY via `Authorization: Bearer <token>` or an `HttpOnly; Secure; SameSite=Strict` cookie (`am_phone_token`).",
      "URL query strings (`?token=...`) are always rejected on the phone listener, and desktop AM tokens never work on the phone listener.",
    ],
  };
}
