// Agent manager backend: collects snapshots, keeps the registry, serves the web UI, streams updates with SSE.
// Binds to 127.0.0.1 only. All /api routes need the access token.

import http from "node:http";
import { ideaWorkerRequest, type IdeaRequests } from "./ideaRequests.ts";
import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import type {
  HandoffRequest,
  SendRequest,
  TaskRequest,
  WorkstreamView,
  IdeaView,
  IdeaLinkView,
  AgentPatch,
  AgentStatus,
  AgentView,
  FollowedUnavailable,
  MessageView,
  PromptRequest,
  Snapshot,
  PeerEdgeCountSummary,
  PeerHeldSummaryView,
  TodoSummaryView,
  AttentionTriageSnapshot,
} from "../shared/types.ts";
import type { TimelineResponse } from "../shared/timeline.ts";
import {
  createTab,
  herdrRequest,
  createWorkspace,
  createWorkspacePane,
  DEFAULT_SOCKET,
  focusAgent,
  getAgent,
  getPane,
  getPaneProcessInfo,
  HerdrError,
  roleAgentName,
  HerdrWatcher,
  listAgents,
  listPanes,
  listTabs,
  listWorkspaces,
  promptAgent,
  readAgent,
  readWorkerScreen,
  readWorkerScreenAnsi,
  reportPaneTokens,
  foregroundProgramNames,
  splitTargetPane,
  paneLayout,
  resizePane,
  waitForAgentReady,
  startAgent,
} from "./herdr.ts";
import { collect, finalizeKeys, herdrAgentToView, livePaneOf, stoppedHerdrView } from "./snapshot.ts";
import {
  COORDINATOR_TAB_LABEL,
  coordinatorPaneOccupant,
  CoordinatorStillRunningError,
  placeAndStartCoordinator,
  previousCoordinatorOf,
  withCoordinatorPaneEnvTracking,
  type CoordinatorPaneOps,
} from "./coordinatorPlacement.ts";
import { restorableSession } from "./coordinatorRestore.ts";
import { codexThreadNames } from "./codexThreads.ts";
import { readClaudeAppSessions } from "./sources/claudeApp.ts";
import { codexThreadLoaded, sendCodexDirect } from "./codexDirect.ts";
import { codexWakes, confirmClaudeNotice, queueCodexNotice, sendClaudeNotice, setMessageViewOrigin } from "./desktopNotice.ts";
import { handleMessageRoute, toMessageView } from "./messageRoutes.ts";
import { WorkerLifecycle } from "./workerLifecycle.ts";
import { publishFinishedReview } from "./prReview.ts";
import { healthRefOf, idleNoticeEvents, noticeText, coordinatorChanges, safeResumeSession, TAIL_LINES, userAlertText, type Batch, type CoordMemo, type WorkerEvent } from "./health.ts";
import { readCodexAppThreads } from "./sources/codexApp.ts";
import { readAgyAppConversations } from "./sources/agyApp.ts";
import { createAgyCliReader, enrichAgyCliViews } from "./sources/agyCli.ts";
import { readClaudeSubagents, subagentSessionIds } from "./sources/claudeSubagents.ts";
import { loadOrCreateToken, tokenFromRequest, tokenMatches } from "./auth.ts";
import { reserveModeAwareService } from "./registryWriter.ts";
import { changeServerMain } from "./changeMain.ts";
import { describeRouting } from "./workerRouting.ts";
import { claudeRefusal } from "./claudePeer.ts";
import { localTrial } from "./localTrial.ts";
import { Registry, RegistryError, REGISTRY_FILE, applyRegistry, type MessageRow, type RegistryRow } from "./registry.ts";
import { mirrorPlan, tokenAdoptions } from "./mirror.ts";
import { mainWorkspace, openAgyChat, openOnMac, openTarget, raiseHerdrTerminal, coordinatorReviveArgs, resumeStopped, snapshotOpenTarget, type WorkstreamPlace } from "./open.ts";
import { placeIndex, type PlaceIndex } from "../shared/places.ts";
import { resolveExplicitTranscriptSession } from "../shared/triage.ts";
import { broadcastSnapshot, handleSnapshotRoute, snapshotBroadcastSignature } from "./snapshotWire.ts";
import { subtreeAgents } from "../shared/tree.ts";
import { unavailableFollowed } from "./followed.ts";
import { createVerifiedUsageReader, WorkerAuthEvidence } from "./providerAuth.ts";
import { authAlertText, authAlerts, providerOfKind } from "./health.ts";
import { applyReadOnlyCoordinators, codexReadOnlyIn, coordinatorReviveBlocker, coordinatorStoppedAlert } from "./health.ts";
import { handoff, handleIdeaRequest, managerMessage, resolveAgentRef, sendIdeaToCoordinator, sendMessage, setTask, whoAmI, type ActionContext } from "./actions.ts";
import { createDispatchRuntime, DispatchError } from "./dispatch.ts";
import { loadRoleDefaults, coordinatorHerdrKind, coordinatorPaneEnv, type RoleKind } from "./roleDefaults.ts";
import {
  loadCoordinatorRotationConfig,
  CoordinatorRotationTracker,
} from "./coordinatorRotation.ts";
import {
  createCoordinatorRotationRuntime,
  workstreamWorkersForHandoff,
} from "./coordinatorRotationRuntime.ts";
import { assertSeatEditable, startBoundCoordinator, verifiedLocalLaunch } from "./localCoordinator.ts";
import { localWorkstreamProject } from "./localProject.ts";
import { startCoordinatorAgent } from "./coordinatorLaunch.ts";
import { closeCoordinatorProbeShell, probeCoordinatorBinary } from "./coordinatorShell.ts";
import { RotationPanes } from "./rotationHandoff.ts";
import { buildMainHandoff, type MainHandoffResult } from "./mainHandoff.ts";
import { HookContextTracker, shouldEmitHookContext, type WhoAmISummary } from "./hookContext.ts";
import { handleIdeaLinkRoute, type IdeaLinkRouteContext } from "./ideaLinkRoutes.ts";
import { formatInboxPickup } from "./peerMailbox.ts";
import { handlePeerMailboxRoute, type PeerMailboxRouteContext } from "./peerMailboxRoutes.ts";
import { handleTodoRoute, type TodoRouteContext } from "./todoRoutes.ts";
import { WorkerMetrics, workerMetricsRoute } from "./workerMetrics.ts";
import { TranscriptIndexer } from "./transcriptIndexer.ts";
import { handleTranscriptRoute, type TranscriptRouteContext } from "./transcriptRoutes.ts";
import { ExperimentLogReader } from "./experimentLogReader.ts";
import { handleExperimentLogRoute, type ExperimentLogRouteContext } from "./experimentLogRoutes.ts";
import { isRemoteExperimentLogsEnabled, loadExperimentRootsConfig } from "./experimentRootsConfig.ts";
import { handleRouterRoute, type RouterRouteContext } from "./routerRoutes.ts";
import { resolveLiveHerdrPaneSession } from "./routerActions.ts";
import { remoteInventorySignature } from "../shared/remoteHosts.ts";
import { loadRemoteHostsConfig } from "./remoteHostsConfig.ts";
import { RemoteHostMonitor } from "./remoteInventory.ts";
import { handleRemoteInventoryRoute } from "./remoteInventoryRoutes.ts";
import { coordinatorActor } from "./hubCoordinator.ts";
import { hubMap, hubCatalogRevision } from "./hubMap.ts";
import { openWorkstreams } from "./hubWorkstreams.ts";
import { connectPeerRelay } from "./hubPeerRelay.ts";
import { startHubControl } from "./hubControl.ts";
import { createPhoneProjectionServer, loadPhoneProjectionConfig } from "./phoneServer.ts";
import { handlePhoneAdminRoute, type PhoneAdminRouteContext } from "./phoneAdminRoutes.ts";
import { refreshHubAlerts, hubRuntime } from "./hubAlerts.ts";
import { NotificationDispatcher } from "./notificationDispatcher.ts";
import { handleNotificationRoute } from "./notificationRoutes.ts";

const HOST = "127.0.0.1";
const PORT = Number(process.env.AM_PORT ?? 7777);
/** App sessions older than this are hidden. */
const MAX_AGE_MS = Number(process.env.AM_MAX_AGE_HOURS ?? 24) * 3600 * 1000;
const HERDR_SOCKET = process.env.AM_HERDR_SOCKET ?? DEFAULT_SOCKET;
const POLL_MS = 5000;
const DEBOUNCE_MS = 250;
const MAX_BODY_BYTES = 100_000;
const MAX_PROMPT_CHARS = 20_000;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIR = path.join(ROOT, "dist", "web");

// Reserve before token creation, registry migrations, watchers or dispatch.
const reservation = reserveModeAwareService();
const profile = reservation.db;
const trialIds = new Set(reservation.mode
  ? [reservation.mode.workstream,...(reservation.mode.members??[]).map(m=>m.workstream)] : []);
function requireLegacy(ws: string) {
  if (trialIds.has(ws)) throw new RegistryError(409,"Workstream reserved for direct Idea requests");
}
process.once("exit", () => profile.close());
const token = loadOrCreateToken();
const watcher = new HerdrWatcher(HERDR_SOCKET);
const retentionDaysEnv = process.env.AM_TRANSCRIPT_RETENTION_DAYS;
const maxCacheBytesEnv = process.env.AM_TRANSCRIPT_MAX_CACHE_BYTES;
const registry = new Registry(process.env.AM_REGISTRY ?? REGISTRY_FILE, {
  ...(retentionDaysEnv !== undefined && retentionDaysEnv.trim() !== ""
    ? { retentionDays: Number(retentionDaysEnv) }
    : {}),
  ...(maxCacheBytesEnv !== undefined && maxCacheBytesEnv.trim() !== ""
    ? { maxCacheBytes: Number(maxCacheBytesEnv) }
    : {}),
});
try {
  registry.transcripts.ensureMigrated();
} catch (err) {
  console.error(
    "transcript cache unavailable at startup (will retry on background ticks):",
    err instanceof Error ? err.message : err,
  );
}
const workerMetrics = new WorkerMetrics();
const workerAuth = new WorkerAuthEvidence();
const readVerifiedUsage = createVerifiedUsageReader();
const transcriptIndexer = new TranscriptIndexer(registry.transcripts, {
  onRuntimeRecord: (provider, id, record, now) => {
    workerAuth.observe(provider, id, record, now);
    workerMetrics.record(provider, id, record, now);
  },
  codexDir: process.env.AM_CODEX_SESSIONS_DIR || undefined,
  claudeDir: process.env.AM_CLAUDE_PROJECTS_DIR || undefined,
});
let snapshot: Snapshot = { generatedAt: Date.now(), agents: [], health: [] };
let snapshotBody = "";
const herdrFocusedAtByAgentKey = new Map<string, number>();
const clients = new Set<http.ServerResponse>();
/** pane ID -> JSON of the tokens last written there. */
const writtenTokens = new Map<string, string>();
/** pane ID -> latest raw terminal_title_stripped from herdr agent.list (for launch args). */
let herdrTerminalTitles = new Map<string, string>();

/** Default model and effort per role and provider (config/worker-defaults.json), read once at start. */
const roleDefaults = loadRoleDefaults();
/** Isolated read-only M4a remote herdr host monitor (runs off the 5 s refresh loop; no-op when unconfigured). */
const remoteConfig = loadRemoteHostsConfig();
const remoteMonitor = new RemoteHostMonitor({
  configured: remoteConfig.configured,
  config: remoteConfig.config,
  configError: remoteConfig.error,
  onChange: scheduleRefresh,
});
/** Dedicated read-only M4c phone projection listener (strictly disabled by default). */
const phoneConfig = loadPhoneProjectionConfig(process.env, PORT);
const hubControl = startHubControl(phoneConfig, registry.phoneCredentials);
const relayDirectory = path.join(homedir(), ".config", "agent-manager", "hub");
// The local desktop database remains the phone and host authority. It
// must never send into a different registry through a shared adapter.
const pairedWorkstreams = openWorkstreams(profile, registry.getDatabase(), hubControl?.store);
const peerRelay = pairedWorkstreams?.relay ?? connectPeerRelay(registry.getDatabase(), relayDirectory, hubControl?.store);
if (!pairedWorkstreams) registry.peerMailbox.relay = peerRelay;
registry.peerMailbox.requireRelay = process.env.AM_HUB_MODE === "1" && process.env.AM_HUB_CONTROL === "1";
// Revocation and expiry must also take effect when no reporter reconnects.
const relayMaintenance = hubControl && setInterval(() => {
  try { hubControl.store.expire(Date.now()); }
  catch { console.warn("Hub message expiry deferred."); }
  try { peerRelay?.sweep(); }
  catch { console.warn("Peer enrollment check deferred."); }
}, 60_000);
const phoneServer = createPhoneProjectionServer({
  config: phoneConfig,
  credentials: registry.phoneCredentials,
  getSnapshot: () => snapshot,
});

/** M4b bounded experiment log reader: local-first, remote gated disabled by default (AM_REMOTE_LOGS_ENABLED=1). */
const experimentRootsConfig = loadExperimentRootsConfig();
if (experimentRootsConfig.error) {
  console.error("experiment roots config:", experimentRootsConfig.error);
}
const experimentLogReader = new ExperimentLogReader({
  getRootsConfig: () => experimentRootsConfig.config,
  getRemoteHostsConfig: () => remoteConfig.config,
  remoteEnabled: isRemoteExperimentLogsEnabled(),
  remoteTransport: null,
});

/** Isolated M3 push notification dispatcher (disabled by default; runs off the 5 s refresh/inbox loop). */
const hub = hubRuntime(process.env);
const notificationDispatcher = new NotificationDispatcher({
  config: hub?.config,
  hubMode: Boolean(hub),
  store: registry.notifications,
  env: process.env,
  uiBaseUrl: `http://${HOST}:${PORT}`,
});

const dispatchRuntime = createDispatchRuntime({
  beforePrompt: a => lifecycle.beforePrompt(a, Date.now()),
  onAssignment: (a, ws, idea, now) => {
    lifecycle.assigned(a.id);
    workerMetrics.assigned(a, ws, idea, now);
  },
  registry,
  executorDefaults: { ...roleDefaults.executor, heavyMinHeadroom: roleDefaults.heavyMinHeadroom },
  socketPath: HERDR_SOCKET,
  herdr: {
    listWorkspaces: (sock) => listWorkspaces(sock ?? HERDR_SOCKET),
    createWorkspace: (cwd, label, focus, sock) => createWorkspace(cwd, label, focus, sock ?? HERDR_SOCKET),
    listTabs: (wsId, sock) => listTabs(wsId, sock ?? HERDR_SOCKET),
    createTab: (wsId, label, cwd, focus, sock, env) => createTab(wsId, label, cwd, focus, sock ?? HERDR_SOCKET, env),
    listPanes: (wsId, sock) => listPanes(wsId, sock ?? HERDR_SOCKET),
    splitTargetPane: (paneId, cwd, dir, focus, sock, env) => splitTargetPane(paneId, cwd, dir, focus, sock ?? HERDR_SOCKET, env),
    paneLayout: (paneId, sock) => paneLayout(paneId, sock ?? HERDR_SOCKET),
    resizePane: (paneId, dir, amount, sock) => resizePane(paneId, dir, amount, sock ?? HERDR_SOCKET),
    closeRetiredShell: (pane, sock) => herdrRequest<void>("pane.close", { pane_id: pane }, sock ?? HERDR_SOCKET),
    getPane: (paneId, sock, timeout) => getPane(paneId, sock ?? HERDR_SOCKET, timeout),
    getAgent: (target, sock, timeout) => getAgent(target, sock ?? HERDR_SOCKET, timeout),
    getPaneProcessInfo: (paneId, sock, timeout) => getPaneProcessInfo(paneId, sock ?? HERDR_SOCKET, timeout),
    startAgent: (paneId, name, kind, args, sock) => startAgent(paneId, name, kind, args, sock ?? HERDR_SOCKET),
    promptAgent: (paneId, text, sock) => submitPanePrompt(paneId, text, sock ?? HERDR_SOCKET),
    readWorkerScreen: (paneId, sock) => readWorkerScreen(paneId, sock ?? HERDR_SOCKET),
    readWorkerScreenAnsi: (paneId, sock) => readWorkerScreenAnsi(paneId, sock ?? HERDR_SOCKET),
    readAgent: (paneId, lines, sock) => readAgent(paneId, lines, sock ?? HERDR_SOCKET),
  },
  getSnapshot: () => snapshot,
  getTerminalTitles: () => herdrTerminalTitles,
  refresh,
  scheduleRefresh,
  sendQueueNotice: async (coordinator, text) =>
    (await managerMessage(actionContext(), coordinator, text)).outcome === "submitted",
  alertMain,
  now: () => Date.now(),
});

async function refresh(): Promise<void> {
  const poll = workerMetrics.beginPoll();
  const now = Date.now();
  // Workstream threads are read even past the age limit; this is a short list of IDs per source.
  let keep = new Map<string, Set<string>>();
  try {
    keep = registry.threadExternalIds();
  } catch (err) {
    console.error("workstream thread lookup failed:", err instanceof Error ? err.message : err);
  }
  const keepOf = (source: string): ReadonlySet<string> => keep.get(source) ?? new Set();
  let rawHerdrAgents: Awaited<ReturnType<typeof listAgents>> = [];
  const raw = await collect(
    {
      herdr: async () => {
        const agents = await listAgents(HERDR_SOCKET);
        rawHerdrAgents = agents;
        watcher.setPanes(agents.map((a) => a.pane_id));
        herdrTerminalTitles = new Map(
          agents.flatMap((a) => (a.terminal_title_stripped ? [[a.pane_id, a.terminal_title_stripped] as const] : [])),
        );
        return agents.map(herdrAgentToView);
      },
      // Also keeps old parents of Claude subagents that are workstream threads (matched by cliSessionId), and no others.
      "claude-app": () =>
        readClaudeAppSessions(now, MAX_AGE_MS, undefined, keepOf("claude-app"), subagentSessionIds(keepOf("claude-subagent"))),
      "codex-app": () => readCodexAppThreads(now, MAX_AGE_MS, undefined, keepOf("codex-app")),
      "agy-app": () => readAgyAppConversations(now, MAX_AGE_MS, undefined, keepOf("agy-app")),
      // After herdr and claude-app: subagents attach to Claude sessions found there.
      "claude-subagent": (sofar) => readClaudeSubagents(sofar, now, MAX_AGE_MS, keepOf("claude-subagent")),
    },
    now,
  );

  let agents: AgentView[] = raw.agents;
  let followedUnavailable: FollowedUnavailable[] = [];
  let workstreams: WorkstreamView[] = [];
  let ideas: IdeaView[] = [];
  let ideaLinks: IdeaLinkView[] = [];
  let rootFindings: Snapshot["rootFindings"] = {};
  let todoCounts: Record<string, TodoSummaryView> = {};
  let triage: AttentionTriageSnapshot | undefined;
  let peerEdgeCounts: Record<string, PeerEdgeCountSummary> = {};
  let peerHeldExchanges: PeerHeldSummaryView[] = [];
  let catalogRevision: string | undefined;
  let hubMailWorkstreams: Snapshot["hubMailWorkstreams"];
  const health = [...raw.health];
  try {
    const herdrOk = raw.health.some((h) => h.source === "herdr" && h.ok);
    const rows = registry.reconcile(raw.agents, now, herdrOk, {
      verifyAgySession: (input) => agyCliReader.verify(input, now),
    });
    dispatchRuntime.followRotatedSessions(trialIds);
    // Places (4.15): no herdr pane labels are read or written any more; the idea map and the
    // workstream's stored coordinator place every agent.
    // herdr agents that exited stay visible as "stopped" for AM_MAX_AGE_HOURS (workstream threads and
    // bound coordinators always), so their workers and provider defaults stay intact. They are not
    // reconciled: herdr no longer lists them.
    const liveIds = new Set([...rows.values()].map((r) => r.id));
    const stopped = registry.retainedStoppedHerdr(now - MAX_AGE_MS, liveIds).map((r) => {
      const v = stoppedHerdrView(r);
      rows.set(v.key, r);
      return v;
    });
    const finalized = finalizeKeys([...raw.agents, ...stopped], rows);
    agents = applyRegistry(finalized.views, finalized.rows);
    agents = enrichAgyCliViews(agents, finalized.rows, (ids) => agyCliReader.read(ids, now));
    const tasks = registry.latestTasks();
    const agentIdeas = registry.agentIdeas();
    const ideaLabels = registry.agentIdeaLabels();
    const queued = registry.inboxCounts();
    agents = agents.map((a) => {
      const t = tasks.get(a.id);
      const ideaId = agentIdeas.get(a.id);
      const ideaLabel = ideaLabels.get(a.id);
      const q = queued.get(a.id);
      return t || ideaId || q
        ? {
            ...a,
            ...(t ? { task: { text: t.task, at: t.at, by: t.by } } : {}),
            ...(ideaId ? { ideaId } : {}),
            ...(ideaLabel ? { ideaLabel } : {}),
            ...(q ? { queued: q } : {}),
          }
        : a;
    });
    // Idea map (4.14): every idea with its latest finding; root findings by workstream ID.
    const finds = registry.latestFindings();
    const findView = (f: { text: string; at: number; by: string } | undefined) => (f ? { text: f.text, at: f.at, by: f.by } : null);
    ideas = registry.listIdeas().map((i) => ({
      id: i.id,
      workstreamId: i.workstream_id,
      parentId: i.parent_id,
      name: i.name,
      description: i.description,
      status: i.status,
      pending: i.pending,
      latestFinding: findView(finds.get(i.id)),
      rationale: i.rationale ?? null,
      pendingReason: i.pending_reason ?? null,
      proposedBy: i.proposed_by,
      proposedAt: i.proposed_at ?? null,
      hasPlan: !!i.plan,
    }));
    workstreams = registry
      .listWorkstreams()
      .map((w) => ({ id: w.id, name: w.name, mainId: w.main_agent_id, threadIds: w.thread_ids, coordinatorId: w.coordinator_id ?? null, orchestratorId: w.coordinator_id ?? null }));
    ideaLinks = registry.ideaLinks.listLinks();
    rootFindings = Object.fromEntries(workstreams.flatMap((w) => (finds.has(w.id) ? [[w.id, findView(finds.get(w.id))!]] : [])));
    // Workstream threads that the readers could not find.
    registry.rememberThreadTitles(agents);
    followedUnavailable = unavailableFollowed(registry.threadRows(), new Set(agents.map((a) => a.id)), health);
    registry.recordStatuses(agents, now);
    todoCounts = registry.todos.workstreamSummaries();
    for (const a of agents) {
      if (a.source === "herdr" && a.herdr?.focused) {
        herdrFocusedAtByAgentKey.set(a.key, now);
      }
    }
    try {
      triage = registry.transcripts.triageSnapshot(agents, { herdrFocusedAtByAgentKey, now });
    } catch (err) {
      console.error(
        "transcript triage skipped (cache temporarily busy):",
        err instanceof Error ? err.message : err,
      );
    }
    const mail = pairedWorkstreams?.mailbox ?? registry.peerMailbox;
    peerEdgeCounts = mail.workstreamCounts();
    peerHeldExchanges = mail.listHeldExchanges();
    if (pairedWorkstreams) {
      catalogRevision = hubCatalogRevision(pairedWorkstreams.graph);
      hubMailWorkstreams = pairedWorkstreams.graph.prepare(
        "SELECT id,name FROM main.workstreams ORDER BY name COLLATE NOCASE,id",
      ).all() as { id: string; name: string }[];
    }
    health.push({ source: "registry", ok: true, error: null, count: agents.length });
  } catch (err) {
    health.push({ source: "registry", ok: false, error: err instanceof Error ? err.message : String(err), count: 0 });
  }
  const usage = workerAuth.usage({ agents, workstreams, ideas }, readVerifiedUsage(now), now);
  const followedMissing = followedUnavailable.length;
  // Synchronous read of cached remote host state (probes run asynchronously off this 5 s loop).
  const remoteInventory = remoteMonitor.isConfigured ? remoteMonitor.getSnapshot(now) : undefined;
  // Detection reads herdr's own status; the snapshot then shows a read-only coordinator as stopped.
  const herdrAgents = agents;
  agents = applyReadOnlyCoordinators(agents, readOnlyCoordinators);
  const next: Snapshot = {
    localMachine: remoteMonitor.getHubStatus().observer,
    generatedAt: now,
    agents,
    health,
    followedMissing,
    followedUnavailable,
    workstreams,
    ideas,
    ideaLinks,
    rootFindings,
    usage,
    ...(remoteInventory ? { remoteInventory } : {}),
    todoCounts,
    ...(triage ? { triage } : {}),
    ...(hubMailWorkstreams && { hubMailWorkstreams, hubCatalogRevision: catalogRevision }),
    peerEdgeCounts,
    ...(peerHeldExchanges.length > 0 ? { peerHeldExchanges } : {}),
  };
  // A concurrent snapshot read must see the route even during pane inspection.
  for (const ws of workstreams) ws.workerRouting = workerRouting(ws,next);
  snapshot = next;
  try {
    workerMetrics.refresh(next, poll);
  } catch {
    workerMetrics.interrupt(poll);
  }
  await dispatchRuntime.syncLiveLaunchArgs(next, rawHerdrAgents).catch(() => undefined);
  notifyAuth(next);
  trial?.poll(next,lifecycle,now);
  for (const ws of workstreams) ws.workerRouting = workerRouting(ws,next);
  notifyCoordinators(next, now, rawHerdrAgents);
  void checkReadOnlyCoordinators(herdrAgents, workstreams.filter(w => !trialIds.has(w.id)), now);
  notificationDispatcher.scheduleSync(next, refreshHubAlerts(next, hub, hubControl));
  if (raw.health.some((h) => h.source === "herdr" && h.ok)) {
    void dispatchRuntime.onRecoveryRefresh(next).catch(err => console.error("dispatch recovery refresh failed:", err));
    const tabs = await listTabs(null, HERDR_SOCKET).catch(() => []);
    if (tabs.some((t) => t.label === "workers")) {
      const spaces = await listWorkspaces(HERDR_SOCKET).catch(() => []);
      dispatchRuntime.checkHandStartedWorkers(next, tabs, spaces);
    }
  }
  phoneServer?.broadcast(next);

  // Compare without the timestamp, so clients only get real changes.
  const body = snapshotBroadcastSignature(next, remoteInventorySignature(remoteInventory));
  if (body === snapshotBody) return;
  snapshotBody = body;
  broadcastSnapshot(clients, next);
}

/** Push side of the health check (server/health.ts). State carried between refreshes. */
const lifecycle = new WorkerLifecycle({
  current: () => snapshot,
  list: () => listAgents(HERDR_SOCKET),
  read: pane => readAgent(pane, TAIL_LINES, HERDR_SOCKET),
  terminal: (s,ws,e) => trial?.service.terminal(s,ws,e),
  dispatch: async (s,ws,events,now,tails) => {
    await dispatchRuntime.onWorkerTurnEvents(s,ws,events,now,tails);
    if (trialIds.has(ws)) trial?.service.pump(ws);
  },
  publish: async (name,e) => {
    if (!trial || !await trial.publish(name,e.label)) await publishFinishedReview(name,e);
  },
  blocked: (s, ws, e) => alertMain(s, ws, userAlertText(ws.name, e.ref, `worker${e.label ? ` "${e.label}"` : ""}`)),
  error: (operation, err) => console.error(`${operation} failed:`, err),
});
let coordMemo = new Map<string, CoordMemo>();
let workerBatch: Batch = new Map();
const rotationPanes = new RotationPanes();
function submitPanePrompt(pane: string, text: string, socket = HERDR_SOCKET): Promise<void> {
  return rotationPanes.send(pane, () => promptAgent(pane, text, socket));
}
const rotationTracker = new CoordinatorRotationTracker(loadCoordinatorRotationConfig());
const hookContextTracker = new HookContextTracker();
const agyCliReader = createAgyCliReader();

/**
 * Agreed with the user (2026-12-03, updated 2026-12-04): the server's notice is the coordinator's main
 * signal that a worker's turn ended (workers cannot always report: Antigravity's sandbox blocks all
 * outbound connections). After the 4s settle, ordinary turn ends are sent immediately when the
 * coordinator is idle/done, or held per workstream while it is working and flushed together as soon as
 * it leaves working; blocked and stopped workers go at once. Only the user answers approvals, so a
 * blocked worker or coordinator also alerts the workstream's Main thread directly. A crashed worker is
 * revived by the coordinator; a crashed coordinator is resumed once by the server.
 */
function notifyCoordinators(s: Snapshot, now: number, raw: Awaited<ReturnType<typeof listAgents>>): void {
  const wsList = (s.workstreams ?? []).filter(w => !trialIds.has(w.id));
  const places = placeIndex(s.agents, wsList, s.ideas ?? []);
  const refOf = (a: AgentView): string => livePaneOf(a) ?? a.stopped?.paneId ?? a.key;
  const threadRefs = new Set(
    s.agents
      .filter((a) => {
        const k = places.of(a).kind;
        return k === "main" || k === "idea";
      })
      .map((a) => healthRefOf(a, s.agents)),
  );
  const fresh = lifecycle.observe(s, now, raw);
  for (const trialId of trialIds) {
    fresh.delete(trialId);
    workerBatch.delete(trialId);
  }
  const skip = dispatchRuntime.notices.observe(s, fresh, now,
    (ws, event) => Boolean(workerAuth.forWorker(s, ws, event.ref, event.agentId)), workerBatch);
  const b = idleNoticeEvents(workerBatch, fresh, s.agents, wsList, now, threadRefs, skip);
  workerBatch = b.held;
  lifecycle.notify(b.ready, workerBatch, now, id => rotationTracker.isRotating(id),
    (id, events) => sendWorkerNotice(s, id, events, now));
  const o = coordinatorChanges(coordMemo, s.agents, wsList, now);
  coordMemo = o.memo;
  for (const e of o.events) {
    if (rotationTracker.isRotating(e.ws.id)) continue;
    const ref = refOf(e.coordinator);
    if (e.kind === "blocked") void alertMain(s, e.ws, userAlertText(e.ws.name, ref, "the coordinator"));
    else void reviveCoordinator(s, e.ws, e.coordinator, e.revive, ref);
  }
  checkCoordinatorRotations(trialIds.size ? { ...s,workstreams:wsList } : s, now);
}

/** Auto-rotates idle coordinators that cross context-token, wake, age, or usage thresholds. */
function checkCoordinatorRotations(s: Snapshot, now: number): void {
  void coordinatorRotationRuntime().checkRotations(s, now);
}

let authAlerted = new Set<string>();

/** Alerts the user once per provider and episode: Main of every workstream whose coordinator has a worker on it. */
function notifyAuth(s: Snapshot): void {
  const r = authAlerts(authAlerted, s.usage ?? []);
  authAlerted = r.alerted;
  const wsList = s.workstreams ?? [];
  const places = placeIndex(s.agents, wsList, s.ideas ?? []);
  for (const { provider, reason } of r.alerts) {
    const text = authAlertText(provider, reason);
    const targets = wsList.filter((ws) => places.members(ws.id).some((a) => a.id !== ws.coordinatorId && providerOfKind(a.kind) === provider));
    if (targets.length === 0) console.error(`sign-in needed, no workstream to tell: ${text}`);
    for (const ws of targets) void alertMain(s, ws, text);
  }
}

async function sendWorkerNotice(s: Snapshot, wsId: string, events: WorkerEvent[], now: number): Promise<void> {
  const ws = (s.workstreams ?? []).find((x) => x.id === wsId);
  const orch = ws?.coordinatorId ? s.agents.find((a) => a.id === ws.coordinatorId) : undefined;
  const orchPane = orch ? livePaneOf(orch) : null;
  if (!orch || !orchPane || orch.stopped || orch.status === "stopped") return; // coordinatorChanges handles a stopped coordinator.
  const tails = await lifecycle.repliesFor(events);
  const current = lifecycle.recipient(wsId, orch);
  if (!current) return;
  const auth = new Map<WorkerEvent, { provider: string; reason: string }>();
  for (const e of events) {
    const evidence = workerAuth.forWorker(s, wsId, e.ref, e.agentId);
    if (evidence) auth.set(e, evidence);
  }
  const text = noticeText(events, tails, auth);
  const log = (outcome: "submitted" | "error", error: string | null) =>
    registry.logMessage({ from_agent_id: null, to_agent_id: orch.id, text, sent_at: now, via: "am", outcome, error });
  if (current.status === "blocked") return void log("error", "the coordinator is blocked at an approval or a question; worker notice not typed");
  await promptAgent(orchPane, text, HERDR_SOCKET)
    .then(() => {
      dispatchRuntime.notices.delivered(events, tails, auth);
      rotationTracker.recordWake(wsId, orch.id, now);
      log("submitted", null);
    })
    .catch((err) => log("error", err instanceof Error ? err.message : String(err)));
}

/** Queues an alert for the workstream's Main thread (woken like any message). Logged either way. */
async function alertMain(s: Snapshot, ws: WorkstreamView, text: string): Promise<void> {
  const main = ws.mainId ? s.agents.find((a) => a.id === ws.mainId) : undefined;
  if (!main) {
    console.error(`alert for ${ws.name} has no Main thread: ${text}`);
    return;
  }
  await managerMessage(actionContext(), main, text).catch((err) => console.error("alert failed:", err));
}

/** Resumes a stopped coordinator once, in its old pane when free, without moving the user's focus. */
async function reviveCoordinator(s: Snapshot, ws: WorkstreamView, orch: AgentView, first: boolean, ref: string): Promise<void> {
  const fail = (why: string) => alertMain(s, ws, coordinatorStoppedAlert(ws.name, ref, why));
  const readOnly = (orch.id && readOnlyCoordinators.get(orch.id)?.reason) || null;
  if (readOnly) return void fail(coordinatorReviveBlocker(orch.kind, readOnly, null)!);
  if (!first) return void fail("stopped again after the server resumed it once");
  const target = openTarget(orch, new Map(s.agents.map((a) => [a.key, a])));
  const sid = safeResumeSession(orch);
  if (!target || target.kind !== "resume" || !sid) return void fail("cannot be resumed automatically (no verified session ID)");
  // Issue #74: a resume while Codex Desktop holds the thread's writer lock only opens a read-only chat.
  const blocked = orch.kind === "codex" ? coordinatorReviveBlocker(orch.kind, null, await codexThreadLoaded(sid)) : null;
  if (blocked) return void fail(blocked);
  try {
    // Keep the coordinator's compact limit across a revive: a flag for Claude and Codex, pane env for agy.
    const args = coordinatorReviveArgs(orch.kind, sid, roleDefaults.coordinator[orch.kind as RoleKind]?.compactAt);
    const env = coordinatorPaneEnv(roleDefaults, orch.kind);
    const msg = await resumeStopped({ ...target, session: sid, args }, workstreamPlace(orch), HERDR_SOCKET, false, env);
    console.log(`coordinator of ${ws.name}: ${msg}`);
  } catch (err) {
    await fail(`the server could not resume it (${err instanceof Error ? err.message : String(err)})`);
  }
}

/** Coordinator panes that show Codex's read-only banner (issue #74). Applied to the next snapshot. */
let readOnlyCoordinators = new Map<string, { pane: string; reason: string }>();
const readOnlyChecks = new Map<string, number>();
const READ_ONLY_CHECK_MS = 15_000;

/**
 * Reads the pane of each live Codex coordinator that is not working, at most every READ_ONLY_CHECK_MS, and
 * records whether it shows a read-only banner. `agents` must carry herdr's statuses, before the override.
 */
async function checkReadOnlyCoordinators(agents: AgentView[], workstreams: WorkstreamView[], now: number): Promise<void> {
  if (checkingReadOnly) return; // A slower earlier check would otherwise overwrite this one's result.
  checkingReadOnly = true;
  try {
    await readOnlyPass(agents, workstreams, now);
  } finally {
    checkingReadOnly = false;
  }
}
let checkingReadOnly = false;

async function readOnlyPass(agents: AgentView[], workstreams: WorkstreamView[], now: number): Promise<void> {
  const next = new Map<string, { pane: string; reason: string }>();
  const reads: Promise<void>[] = [];
  for (const ws of workstreams) {
    const orch = ws.coordinatorId ? agents.find((a) => a.id === ws.coordinatorId) : undefined;
    const pane = orch ? livePaneOf(orch) : null;
    if (!orch || !pane || orch.stopped || orch.kind !== "codex" || orch.status === "working" || orch.status === "blocked") continue;
    const known = readOnlyCoordinators.get(orch.id);
    if (now - (readOnlyChecks.get(pane) ?? 0) < READ_ONLY_CHECK_MS) {
      if (known?.pane === pane) next.set(orch.id, known);
      continue;
    }
    readOnlyChecks.set(pane, now);
    reads.push(
      readAgent(pane, 40, HERDR_SOCKET)
        .then((tail) => {
          const reason = codexReadOnlyIn(tail);
          if (reason) next.set(orch.id, { pane, reason });
        })
        .catch(() => {
          if (known?.pane === pane) next.set(orch.id, known);
        }),
    );
  }
  await Promise.all(reads);
  const changed = next.size !== readOnlyCoordinators.size || [...next].some(([id, v]) => readOnlyCoordinators.get(id)?.pane !== v.pane);
  for (const [id, v] of next) if (!readOnlyCoordinators.has(id)) console.log(`coordinator ${v.pane} shows a read-only Codex chat: ${v.reason}`);
  readOnlyCoordinators = next;
  if (changed) scheduleRefresh();
}

/** Adoptions that failed (for example a cycle), so each is logged once instead of every refresh. */
const failedAdoptions = new Set<string>();

/** Applies roles and parents that agents wrote on their herdr panes. Updates rows in place. */
function adoptTokens(views: AgentView[], rows: Map<string, RegistryRow>): void {
  for (const { id, patch } of tokenAdoptions(views, rows, writtenTokens)) {
    const sig = `${id} ${JSON.stringify(patch)}`;
    try {
      const row = registry.update(id, patch, parentMap(), { actor: "herdr-token", kind: "token" });
      for (const [key, r] of rows) if (r.id === id) rows.set(key, row);
      failedAdoptions.delete(sig);
    } catch (err) {
      if (!failedAdoptions.has(sig)) {
        failedAdoptions.add(sig);
        console.error(`herdr token for ${id} not adopted:`, err instanceof Error ? err.message : err);
      }
    }
  }
}

async function mirrorToHerdr(agents: AgentView[]): Promise<void> {
  for (const [paneId, tokens] of mirrorPlan(agents, writtenTokens)) {
    try {
      await reportPaneTokens(paneId, tokens, HERDR_SOCKET);
      if (Object.values(tokens).every((v) => v === null)) writtenTokens.delete(paneId);
      else writtenTokens.set(paneId, JSON.stringify(tokens));
    } catch (err) {
      console.error(`herdr token write for ${paneId} failed:`, err instanceof Error ? err.message : err);
    }
  }
}

let pending: NodeJS.Timeout | null = null;
function scheduleRefresh(): void {
  if (pending) return;
  pending = setTimeout(() => {
    pending = null;
    refresh().catch((err) => console.error("refresh failed:", err));
  }, DEBOUNCE_MS);
}

/** Agent id -> effective parent id (declared or native) in the current snapshot. */
function parentMap(): Map<string, string | null> {
  const idByKey = new Map(snapshot.agents.map((a) => [a.key, a.id]));
  return new Map(snapshot.agents.map((a) => [a.id, a.parentKey ? (idByKey.get(a.parentKey) ?? null) : null]));
}

function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new RegistryError(413, "body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new RegistryError(400, "body must be JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

function serveStatic(url: URL, res: http.ServerResponse): void {
  const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
  const file = path.resolve(WEB_DIR, rel);
  // Block path traversal out of the web directory.
  if (!file.startsWith(WEB_DIR + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      const hint = rel === "index.html" ? "UI not built. Run: npm run build\n" : "not found\n";
      res.writeHead(404, { "content-type": "text/plain" }).end(hint);
      return;
    }
    res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" }).end(data);
  });
}

const ALLOWED_HOSTS = new Set([`${HOST}:${PORT}`, `localhost:${PORT}`]);

// The mode pin is installed only through the stopped-profile operation.
const trial = localTrial(reservation,registry,dispatchRuntime,{
  context:actionContext,
  live:()=>listAgents(HERDR_SOCKET),
  screen:pane=>readWorkerScreenAnsi(pane,HERDR_SOCKET),
  account:(id,session)=>registry.codexWorkerAccount(id,session),
  issue:reason=>console.error("Local trial requires reconciliation",reason),
});
function workerRouting(ws: import("../shared/types.ts").WorkstreamView, s:Snapshot) {
  return describeRouting(ws,s,trialIds.has(ws.id) ? trial?.service : undefined,
    reservation.mode?.phase==="draining");
}
const ideaWorkers: IdeaRequests | undefined = trial?.service.requests;

async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const method = req.method ?? "GET";
  // Changes need the token in the Authorization header. A cross-site page cannot set that header
  // without a CORS preflight, which this server never approves.
  const metrics = workerMetricsRoute(workerMetrics, url, method, req.headers.authorization, token);
  if (metrics) return sendJson(res, metrics.status, metrics.body);
  const given = method === "GET" ? tokenFromRequest(req.headers.authorization, url) : tokenFromRequest(req.headers.authorization, new URL("http://x/"));
  if (!tokenMatches(token, given)) {
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }
  if (handleSnapshotRoute({ getSnapshot: () => snapshot, clients }, req, res, url, method)) return;
  if (handleRemoteInventoryRoute({ getInventory: () => remoteMonitor.getSnapshot(Date.now()), sendJson }, req, res, url, method)) return;
  if (
    handleNotificationRoute(
      {
        getStatus: () => notificationDispatcher.getStatus(Date.now()),
        listDeliveries: (opts) => notificationDispatcher.listDeliveries(opts),
        sendJson,
      },
      req,
      res,
      url,
      method,
    )
  ) {
    return;
  }
  if (method === "GET" && url.pathname === "/api/timeline") {
    // Window in hours, 1 to 720 (the 30-day retention of status_events).
    const hours = Math.min(Math.max(Number(url.searchParams.get("hours") ?? 24) || 24, 1), 720);
    const until = Date.now();
    const since = until - hours * 3600 * 1000;
    const ids = snapshot.agents.map((a) => a.id).filter(Boolean);
    const events: TimelineResponse["events"] = {};
    for (const [id, rows] of registry.statusEventsSince(ids, since)) {
      events[id] = rows.map((r) => ({ status: r.status as AgentStatus, at: r.at }));
    }
    const body: TimelineResponse = { since, until, events };
    sendJson(res, 200, body);
    return;
  }
  if (await handleIdeaLinkRoute(ideaLinkRouteContext(), req, res, url, method)) return;
  if (await handlePeerMailboxRoute(peerMailboxRouteContext(), req, res, url, method)) return;
  if (await handleTodoRoute(todoRouteContext(), req, res, url, method)) return;
  if (await handleTranscriptRoute(transcriptRouteContext(), req, res, url, method)) return;
  if (await handlePhoneAdminRoute(phoneAdminRouteContext(), req, res, url, method)) return;
  if (await handleExperimentLogRoute(experimentLogRouteContext(), req, res, url, method)) return;
  if (await handleRouterRoute(routerRouteContext(), req, res, url, method)) return;
  // One message, for the link in the "Inbox message #N is waiting" notice (read only).
  if (handleMessageRoute({ getMessage: (id) => registry.message(id), agents: () => snapshot.agents, sendJson }, req, res, url, method)) return;
  if (url.pathname.startsWith("/api/act/") || url.pathname.startsWith("/api/workstreams") || url.pathname.startsWith("/api/ideas")) {
    await handleWrites(req, res, url, method);
    return;
  }
  const changes = url.pathname.match(/^\/api\/agents\/([0-9a-f-]{36})\/parent-changes$/);
  if (method === "GET" && changes) {
    sendJson(
      res,
      200,
      registry.parentChanges(changes[1]!).map((c) => ({
        at: c.at,
        oldParentId: c.old_parent_id,
        newParentId: c.new_parent_id,
        actor: c.actor,
        kind: c.kind,
        outcome: c.outcome,
        error: c.error,
      })),
    );
    return;
  }
  const sub = url.pathname.match(/^\/api\/agents\/([0-9a-f-]{36})\/(output|messages|prompt|open)$/);
  if (sub) {
    await handleAgentSub(req, res, url, sub[1]!, sub[2] as AgentAction, method);
    return;
  }
  const m = url.pathname.match(/^\/api\/agents\/([0-9a-f-]{36})$/);
  if (method === "PATCH" && m) {
    if (!req.headers["content-type"]?.startsWith("application/json")) {
      sendJson(res, 415, { error: "content-type must be application/json" });
      return;
    }
    try {
      const parsed = await readJson(req);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new RegistryError(400, "the body must be a JSON object");
      const body = parsed as AgentPatch;
      const patch: AgentPatch = {};
      if ("role" in body) patch.role = (body.role as unknown) === "orchestrator" ? "coordinator" : body.role;
      if ("roleNote" in body) patch.roleNote = body.roleNote;
      if ("parentId" in body) patch.parentId = body.parentId;
      if ("task" in body) patch.task = body.task;
      if ("ideaId" in body) patch.ideaId = body.ideaId;
      const row = registry.update(m[1]!, patch, parentMap());
      await refresh();
      sendJson(res, 200, {
        id: row.id,
        role: row.role,
        roleNote: row.role_note,
        parentId: row.parent_id,
      });
    } catch (err) {
      if (err instanceof RegistryError) sendJson(res, err.status, { error: err.message });
      else {
        console.error("PATCH failed:", err);
        sendJson(res, 500, { error: "internal error" });
      }
    }
    return;
  }
  sendJson(res, 404, { error: "not found" });
}

/**
 * A message to a desktop thread whose earlier wake (at most this old) is still unread sends no new wake:
 * one inbox read takes all waiting messages. 26 of 270 live wakes (10%) found an empty inbox (2026-12-06).
 */
const WAKE_COALESCE_MS = 10 * 60_000;

function actionContext(): ActionContext {
  return {
    localTrial: reservation.mode ?? undefined,
    workerRouting: ws => workerRouting(ws,snapshot),
    registry,
    agents: snapshot.agents,
    parentOf: parentMap(),
    prompt: (paneId, text) => submitPanePrompt(paneId, text, HERDR_SOCKET),
    queueCodexNotice,
    isCodexTurnInProgress: threadId => snapshot.triage?.byAgentKey[`codex-app:${threadId}`]?.turnInProgress === true,
    sendCodexDirect,
    sendClaudeNotice,
    confirmClaudeNotice,
    liveAgentKind: async (paneId) => (await listAgents(HERDR_SOCKET)).find((a) => a.pane_id === paneId)?.agent ?? null,
    liveAgentSession: async (paneId) => {
      const live = await listAgents(HERDR_SOCKET);
      return resolveLiveHerdrPaneSession(paneId, live).sessionId;
    },
    now: () => Date.now(),
    wakeCoalesceMs: WAKE_COALESCE_MS,
    workstreams: snapshot.workstreams ?? [],
    usage: snapshot.usage,
    launchArgsByPane: dispatchRuntime.liveLaunchArgs(),
    tierDefaultsConfigured: Object.values(roleDefaults.executor).some((byKind) => Object.keys(byKind).length > 0),
    dispatchWorker: async input => { requireLegacy(input.workstream.id); return dispatchRuntime.dispatchFromAction(input); },
    queuedReviewWork: ws => dispatchRuntime.queue.list(ws).map(({ request, enqueuedAt }) => ({ label: request.label, brief: request.brief, at: enqueuedAt })),
    dispatchQueue: ws => dispatchRuntime.queuedDispatches(ws),
    cancelQueuedDispatch: (ws, id) => dispatchRuntime.cancelQueuedDispatch(ws, id),
    isDispatchedWorker: (agentId) => dispatchRuntime.isDispatchedWorker(agentId),
    onHandStartedAssign: ({ ws, agent, label }) =>
      dispatchRuntime.alertHandStartedAssign({ snapshot, ws, agent, label }),
  };
}

function todoRouteContext(): TodoRouteContext {
  return {
    store: registry.todos,
    refresh,
    sendJson,
    readJson,
  };
}

function phoneAdminRouteContext(): PhoneAdminRouteContext {
  return {
    credentials: registry.phoneCredentials,
    config: phoneConfig,
    isListening: () => Boolean(phoneServer?.isListening),
    getBoundHost: () => phoneServer?.host ?? null,
    getBoundPort: () => phoneServer?.port ?? null,
    activeStreamCount: () => phoneServer?.activeStreamCount() ?? 0,
    onRevoke: (credentialId) => phoneServer?.disconnectCredential(credentialId) ?? 0,
    sendJson,
    readJson,
  };
}

function experimentLogRouteContext(): ExperimentLogRouteContext {
  return {
    registry,
    reader: experimentLogReader,
    getRootsConfig: () => experimentRootsConfig.config,
    getRemoteHostsConfig: () => remoteConfig.config,
    getActorsContext: () => ({
      agents: snapshot.agents,
      workstreams: snapshot.workstreams ?? [],
      ideas: snapshot.ideas,
    }),
    sendJson,
    readJson,
  };
}

function ideaLinkRouteContext(): IdeaLinkRouteContext {
  return {
    actionContext,
    refresh,
    sendJson,
    readJson,
  };
}

function transcriptRouteContext(): TranscriptRouteContext {
  return {
    store: registry.transcripts,
    indexer: transcriptIndexer,
    getAgents: () => snapshot.agents,
    getWorkstreams: () => snapshot.workstreams ?? [],
    getIdeas: () => snapshot.ideas ?? [],
    herdrFocusedAtByAgentKey,
    refresh,
    sendJson,
    readJson,
  };
}

function peerMailboxRouteContext(): PeerMailboxRouteContext {
  return {
    paired: pairedWorkstreams,
    actionContext,
    refresh,
    sendJson,
    readJson,
  };
}

function routerRouteContext(): RouterRouteContext {
  return {
    actionContext: () => ({
      ...actionContext(),
      ideas: snapshot.ideas ?? [],
    }),
    refresh,
    sendJson,
    readJson,
  };
}

/**
 * Agent actions (/api/act/task, /api/act/send, /api/act/handoff) and workstream changes
 * (/api/workstreams...). All are POST, PATCH or DELETE, so the token must be in the Authorization header.
 */
async function handleWrites(req: http.IncomingMessage, res: http.ServerResponse, url: URL, method: string): Promise<void> {
  try {
    const hasBody = method === "POST" || method === "PATCH";
    if (hasBody && !req.headers["content-type"]?.startsWith("application/json")) {
      sendJson(res, 415, { error: "content-type must be application/json" });
      return;
    }
    const parsed = hasBody ? await readJson(req) : {};
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendJson(res, 400, { error: "the body must be a JSON object" });
      return;
    }
    const body = parsed as Record<string, unknown>;
    const p = url.pathname;
    if (p === "/api/act/idea-worker" && method === "POST") {
      if("receipt" in body){
        const ok=Object.keys(body).length===2 && await ideaWorkers?.confirm(req.socket,body.thread,body.receipt);
        sendJson(res,ok?200:403,{confirmed:!!ok});
        return;
      }
      const refusal=await claudeRefusal(req.socket,body.thread);
      if (refusal) {
        sendJson(res,refusal.status,refusal.body);
        return;
      }
      const reply = await ideaWorkerRequest(ideaWorkers, token, req.headers.authorization, body);
      sendJson(res, reply.status, reply.body);
      return;
    }
    if (p === "/api/act/hub-coordinator" && pairedWorkstreams && method === "POST") {
      const { workstream, edit, revision } = body;
      if (typeof workstream !== "string" || (body.op !== "list" && body.op !== "edit") ||
          Object.keys(body).some(k => !["instance","workstream","generation","agent","actor","session","op","edit","revision"].includes(k)) ||
          (body.op === "list" && (edit !== undefined || revision !== undefined)))
        throw new RegistryError(400, "Expected one coordinator operation.");
      const live = await listAgents(HERDR_SOCKET).catch(() => []);
      const graph = pairedWorkstreams.graph;
      const map = hubMap(graph, workstream, body.op === "list" ? undefined : { revision, edit },
        () => coordinatorActor(profile, graph, registry.getDatabase(), workstream, body, live, process.env.AM_HUB_LOCAL_ENROLLMENT));
      return sendJson(res, 200, map);
    }
    const mountedMap = p.match(/^\/api\/workstreams\/(new|[0-9a-f-]{36})\/hub-map$/);
    if (mountedMap && pairedWorkstreams) {
      if (method !== "GET" && method !== "POST") throw new RegistryError(405, "method not allowed");
      const map = hubMap(pairedWorkstreams.graph, mountedMap[1]!, method === "POST" ? body : undefined);
      if (method === "POST") scheduleRefresh();
      return sendJson(res, 200, map);
    }
    // Inbox of a desktop-app thread: its queued messages, marked as picked up (peek=1 leaves them).
    // The prompt hooks call it with the app's own session ID; the skill calls it with agent=$ME.
    if (method === "GET" && p === "/api/act/inbox") {
      const ref = url.searchParams.get("agent");
      const session = url.searchParams.get("session");
      const me = ref
        ? resolveAgentRef(ref, snapshot.agents)
        : session
          ? snapshot.agents.find((a) => a.app?.id === session || a.app?.cliSessionId === session)
            ?? snapshot.agents.find((a) => a.herdr?.agentSession === session || a.session?.id === session)
          : undefined;
      if (!me || !me.id) {
        sendJson(res, 200, { agent: null, messages: [], text: "" });
        return;
      }
      const rows = registry.inbox(me.id);
      const isPeek = url.searchParams.get("peek") === "1";
      if (!isPeek && rows.length) {
        const ids = rows.map(r => r.id);
        registry.markRead(ids);
        // Never hold up the prompt hook waiting for the Codex subprocess.
        void codexWakes.pickedUp(ids).catch(err => console.warn("Could not cancel Codex wake", err));
      }
      const { messages, text } = formatInboxPickup(rows, snapshot.agents, registry.peerMailbox);
      let contextHeader = "";
      // Ordinary inbox readers and older hooks ignore this field and must not consume it.
      // Antigravity only needs a pending-mail signal and older hooks display the header.
      if (!isPeek && url.searchParams.get("context") === "1" && shouldEmitHookContext(me.source)) {
        try {
          contextHeader = hookContextTracker.nextHeader(me.id, whoAmI(actionContext(), me.key) as WhoAmISummary);
        } catch {
          contextHeader = "";
        }
      }
      if (rows.length) scheduleRefresh();
      sendJson(res, 200, { agent: me.key, messages, text, ...(contextHeader ? { contextHeader } : {}) });
      return;
    }
    if (method === "GET" && p === "/api/act/whoami") {
      sendJson(res, 200, whoAmI(actionContext(), url.searchParams.get("agent")));
      return;
    }
    // Idea map (4.14): the coordinator's writes, and the user's.
    if (method === "POST" && p === "/api/act/idea") {
      const out = await handleIdeaRequest(actionContext(), body, refresh, wsId => {
        void dispatchRuntime.drainWorkstream(snapshot, wsId).catch(err => console.error("dispatch drain failed:", err));
      });
      sendJson(res, 200, out);
      return;
    }
    if (method === "POST" && p === "/api/ideas") {
      if (typeof body.parent !== "string") throw new RegistryError(400, "parent (an idea ID or a workstream ID) is required");
      const idea = registry.addIdea(body.parent, body.name, body.description, "user", false);
      await refresh();
      sendJson(res, 200, { id: idea.id });
      return;
    }
    const idea = p.match(/^\/api\/ideas\/([0-9a-f-]{36})(?:\/(resolve|send|findings))?$/);
    if (idea && !idea[2] && method === "PATCH") {
      const row = registry.updateIdea(idea[1]!, { name: body.name, description: body.description, status: body.status });
      await refresh();
      sendJson(res, 200, { id: row.id, status: row.status });
      return;
    }
    if (idea && !idea[2] && method === "DELETE") {
      registry.deleteIdea(idea[1]!);
      await refresh();
      sendJson(res, 200, { id: idea[1] });
      return;
    }
    if (idea && idea[2] === "resolve" && method === "POST") {
      if (typeof body.accept !== "boolean") throw new RegistryError(400, "accept must be true or false");
      const row = registry.resolveIdea(idea[1]!, body.accept, Date.now(), typeof body.expect === "string" ? body.expect : undefined);
      await refresh();
      sendJson(res, 200, { id: idea[1], kept: row !== null, status: row?.status ?? null });
      return;
    }
    if (idea && idea[2] === "send" && method === "POST") {
      const m = await sendIdeaToCoordinator(actionContext(), idea[1]!);
      sendJson(res, m.outcome === "submitted" ? 200 : 502, toMessageView(m));
      return;
    }
    if (idea && !idea[2] && method === "GET") {
      const row = registry.getIdea(idea[1]!);
      if (!row) throw new RegistryError(404, "unknown idea");
      sendJson(res, 200, {
        id: row.id,
        name: row.name,
        description: row.description,
        rationale: row.rationale ?? null,
        plan: row.plan ?? null,
        pendingReason: row.pending_reason ?? null,
        proposedBy: row.proposed_by,
        proposedAt: row.proposed_at ?? null,
      });
      return;
    }
    if (idea && idea[2] === "findings" && method === "GET") {
      registry.nodeWorkstream(idea[1]!);
      sendJson(res, 200, registry.findings(idea[1]!).map((f) => ({ text: f.text, at: f.at, by: f.by })));
      return;
    }
    const orchRotate = p.match(/^\/api\/workstreams\/([0-9a-f-]{36})\/(?:coordinator|orchestrator)\/rotate$/);
    if (orchRotate && method === "POST") {
      const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "manual rotation";
      sendJson(res, 200, await rotateCoordinator(orchRotate[1]!, { reason, automatic: false }));
      return;
    }
    const mainHandoff = p.match(/^\/api\/workstreams\/([0-9a-f-]{36})\/main-handoff$/);
    if (mainHandoff && method === "GET") {
      sendJson(res, 200, mainHandoffForWorkstream(mainHandoff[1]!));
      return;
    }
    const orch = p.match(/^\/api\/workstreams\/([0-9a-f-]{36})\/(?:coordinator|orchestrator)$/);
    if (orch && method === "POST") {
      sendJson(res, 200, { opened: await startCoordinator(orch[1]!, body.kind) });
      return;
    }
    if (method === "POST" && p === "/api/act/task") {
      const t = setTask(actionContext(), body as Partial<TaskRequest>);
      await refresh();
      sendJson(res, 200, { agentId: t.agent_id, task: t.task, at: t.at });
      return;
    }
    if (method === "POST" && p === "/api/act/send") {
      const m = await sendMessage(actionContext(), body as Partial<SendRequest>);
      sendJson(res, m.outcome === "submitted" ? 200 : m.outcome === "queued" ? 202 : 502, {
        ...toMessageView(m),
        codexNotice: m.codexNotice,
        claudeNotice: m.claudeNotice,
        noticeError: m.noticeError,
      });
      return;
    }
    if (method === "POST" && p === "/api/act/handoff") {
      const { change, message } = await handoff(actionContext(), body as Partial<HandoffRequest>);
      await refresh();
      const status = change.outcome === "applied" ? 200 : change.outcome === "rejected" ? 409 : 502;
      sendJson(res, status, {
        outcome: change.outcome,
        error: change.error,
        workerId: change.agent_id,
        oldParentId: change.old_parent_id,
        newParentId: change.new_parent_id,
        message: message ? toMessageView(message) : null,
      });
      return;
    }
    if (method === "POST" && p === "/api/workstreams") {
      const main = typeof body.mainAgentId === "string" ? body.mainAgentId : null;
      const w = registry.createWorkstream(body.name, main);
      await refresh();
      sendJson(res, 200, { id: w.id, name: w.name });
      return;
    }
    const ws = p.match(/^\/api\/workstreams\/([0-9a-f-]{36})$/);
    if (ws && method === "DELETE") requireLegacy(ws[1]!);
    if (ws && method === "PATCH" && trialIds.has(ws[1]!)) {
      const id = ws[1]!;
      const w = changeServerMain(registry, id, body, snapshot.agents, trial?.service.admit(id) === true);
      await refresh();
      sendJson(res, 200, { id: w.id, name: w.name, mainId: w.main_agent_id });
      return;
    }
    if (ws && method === "PATCH") {
      const patch: { name?: unknown; mainAgentId?: string | null } = {};
      if ("name" in body) patch.name = body.name;
      if ("mainAgentId" in body) patch.mainAgentId = body.mainAgentId as string | null;
      if ("coordinatorId" in body || "orchestratorId" in body) {
        if ("coordinatorId" in body && "orchestratorId" in body && body.coordinatorId !== body.orchestratorId) {
          throw new RegistryError(400, "conflicting coordinator IDs");
        }
        const id = "coordinatorId" in body ? body.coordinatorId : body.orchestratorId;
        assertSeatEditable(startingCoordinators, ws[1]!, rotationTracker.isRotating(ws[1]!));
        if (id !== null && typeof id !== "string") throw new RegistryError(400, "coordinatorId must be an agent ID or null");
        registry.setCoordinator(ws[1]!, id);
      }
      const w = registry.updateWorkstream(ws[1]!, patch);
      await refresh();
      sendJson(res, 200, { id: w.id, name: w.name, mainId: w.main_agent_id });
      return;
    }
    if (ws && method === "DELETE") {
      registry.deleteWorkstream(ws[1]!);
      await refresh();
      sendJson(res, 200, { id: ws[1] });
      return;
    }
    const add = p.match(/^\/api\/workstreams\/([0-9a-f-]{36})\/threads$/);
    if (add && method === "POST") {
      if (typeof body.agentId !== "string") throw new RegistryError(400, "agentId is required");
      registry.addThread(add[1]!, body.agentId);
      await refresh();
      sendJson(res, 200, { workstreamId: add[1], agentId: body.agentId });
      return;
    }
    const rm = p.match(/^\/api\/workstreams\/([0-9a-f-]{36})\/threads\/([0-9a-f-]{36})$/);
    if (rm && method === "DELETE") {
      registry.removeThread(rm[1]!, rm[2]!);
      await refresh();
      sendJson(res, 200, { workstreamId: rm[1], agentId: rm[2] });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  } catch (err) {
    if (err instanceof RegistryError || err instanceof DispatchError) sendJson(res, err.status, { error: err.message });
    else {
      console.error("write failed:", err);
      sendJson(res, 500, { error: "internal error" });
    }
  }
}

type AgentAction = "output" | "messages" | "prompt" | "open";

/**
 * POST open: focuses a herdr agent's pane (and raises the terminal that shows herdr), or opens an
 * app agent in its app. The response says what happened, so the UI can tell the user.
 */

/**
 * Starts a coordinator for a workstream (4.14): a pane in the workstream's coordinator tab (see coordinatorPane), in the
 * Main thread's folder; labelled coordinator under Main with herdr pane tokens (adopted like any agent's
 * labels); then one first prompt that names its job. Reuses startAgent and the token path.
 */
/** Workstreams whose coordinator is being started now; a second start waits for the first. */
const startingCoordinators = new Set<string>();

async function startCoordinator(wsId: string, product: unknown): Promise<string> {
  requireLegacy(wsId);
  const kind = coordinatorHerdrKind(product);
  if (!kind) throw new RegistryError(400, "kind must be claude, codex or agy-cli");
  const ws = (snapshot.workstreams ?? []).find((w) => w.id === wsId);
  if (!ws) throw new RegistryError(404, "unknown workstream");
  const members = places().members(wsId);
  const main = snapshot.agents.find((a) => a.id === ws.mainId) ?? null;
  assertSeatEditable(startingCoordinators, wsId, rotationTracker.isRotating(wsId));
  startingCoordinators.add(wsId);
  try {
    return await startCoordinatorIn(ws, kind, members, main);
  } catch (err) {
    if (err instanceof CoordinatorStillRunningError) throw new RegistryError(409, err.message);
    if (err instanceof HerdrError) throw new RegistryError(502, `herdr could not finish coordinator setup: ${err.message}`);
    throw err;
  } finally {
    startingCoordinators.delete(wsId);
  }
}

/** Program names of a pane's foreground processes, or null when herdr cannot say. */
async function foregroundPrograms(paneId: string): Promise<string[] | null> {
  const info = await getPaneProcessInfo(paneId, HERDR_SOCKET);
  return foregroundProgramNames(info);
}

const coordinatorPaneOps: CoordinatorPaneOps = withCoordinatorPaneEnvTracking({
  listWorkspaces: () => listWorkspaces(HERDR_SOCKET),
  listTabs: (workspaceId) => listTabs(workspaceId, HERDR_SOCKET),
  listPanes: (workspaceId) => listPanes(workspaceId, HERDR_SOCKET),
  isReadOnlyCodexPane: async (pane) => !!codexReadOnlyIn(await readAgent(pane, 40, HERDR_SOCKET)),
  getAgent: async (paneId) => coordinatorPaneOccupant(paneId, await listAgents(HERDR_SOCKET), codexThreadNames()),
  foregroundPrograms,
  createTab: (workspaceId, label, cwd, env) => createTab(workspaceId, label, cwd, false, HERDR_SOCKET, env),
  splitTargetPane: (paneId, cwd, env) => splitTargetPane(paneId, cwd, "right", false, HERDR_SOCKET, env),
  createWorkspacePane: (cwd, label, env, tabLabel, focus) =>
    createWorkspacePane(cwd, label, HERDR_SOCKET, env, tabLabel ?? COORDINATOR_TAB_LABEL, focus),
});

async function startCoordinatorIn(
  ws: WorkstreamView,
  kind: string,
  members: AgentView[],
  main: AgentView | null,
): Promise<string> {
  const cwd = localWorkstreamProject(main, members);
  // Never the workspace's focused tab (often "workers"): the previous coordinator's pane or the coordinator tab.
  // A reused pane or moved-from bare shell can still hold the previous coordinator's herdr name: retry with a suffix.
  const { pane, where, name } = await startBoundCoordinator(ws.coordinatorId ?? null, kind, {
    agents: () => snapshot.agents,
    binding: () => registry.getWorkstream(ws.id)?.coordinator_id,
    launch: (current, check) => placeAndStartCoordinator(
      {
        ...coordinatorPaneOps,
        startAgent: (paneId, candidate) => {
          check();
          return startCoordinatorAgent(paneId, candidate, kind, roleDefaults, HERDR_SOCKET);
        },
      },
      {
        workspaceId: mainWorkspace(members),
        workspaceName: ws.name,
        cwd,
        kind,
        env: coordinatorPaneEnv(roleDefaults, kind),
        previous: previousCoordinatorOf(current),
        baseName: roleAgentName("coord", ws.name),
      },
    ),
    refresh,
    pause: () => new Promise(resolve => setTimeout(resolve, 500)),
    bind: id => registry.setCoordinator(ws.id, id),
    ready: (target, expectedName) => waitForAgentReady(target, { expectedKind: kind, expectedName, socketPath: HERDR_SOCKET }),
    prompt: pane => promptAgent(
      pane,
      `You are the coordinator of the workstream "${ws.name}" in the Agent Manager, in herdr pane ${pane}. Coordinate its agents using the agent-manager skill: read its coordinator.md (dispatch and idea map). ` +
        `Resolve the current idea link before dispatch, delegate execution to the linked agent or an assigned worker, ` +
        `manage dependencies and blockers, and relay results to Main. Run the every-wake procedure in coordinator.md, then list the idea map and wait for instructions.`,
      HERDR_SOCKET,
    ),
  });
  await focusAgent(pane, HERDR_SOCKET);
  await raiseHerdrTerminal().catch(() => null);
  await refresh();
  const startedOrch = verifiedLocalLaunch(snapshot.agents, pane, kind, name);
  if (startedOrch) rotationTracker.observe(ws.id, startedOrch.id, Date.now());
  return `started a ${kind === "agy" ? "agy-cli" : kind} coordinator in ${where} (${pane})`;
}

let rotationRuntimeInstance: ReturnType<typeof createCoordinatorRotationRuntime> | null = null;
function coordinatorRotationRuntime() {
  if (!rotationRuntimeInstance) {
    rotationRuntimeInstance = createCoordinatorRotationRuntime({
      getSnapshot: () => snapshot,
      registry,
      rotationTracker,
      rotationPanes,
      roleDefaults,
      codexThreadNames,
      codexThreadLoaded,
      hasPendingNotice: (wsId) => workerBatch.has(wsId),
      isNoticeDelivering: (wsId) => lifecycle.isDelivering(wsId),
      isCoordinatorStarting: (wsId) => startingCoordinators.has(wsId),
      refresh,
      alertMain,
      places,
      herdr: {
        listAgents: () => listAgents(HERDR_SOCKET),
        getAgent: (p) => getAgent(p, HERDR_SOCKET),
        foregroundPrograms,
        startAgent: (p, name, k, a) => startAgent(p, name, k, a, HERDR_SOCKET),
        startCoordinatorAgent: (p, name, k, defaults) => startCoordinatorAgent(p, name, k, defaults, HERDR_SOCKET),
        waitForAgentReady: (p, opts) => waitForAgentReady(p, { ...opts, socketPath: HERDR_SOCKET }),
        promptAgent: (p, text) => promptAgent(p, text, HERDR_SOCKET),
        coordinatorPaneOps,
        destinationShell: {
          probe: (pane, kind) => probeCoordinatorBinary(pane, kind, HERDR_SOCKET),
          close: (pane) => closeCoordinatorProbeShell(pane, HERDR_SOCKET),
        },
        resetOptions: { getPaneProcessInfo, socketPath: HERDR_SOCKET },
      },
    });
  }
  return rotationRuntimeInstance;
}

/**
 * Rotates a workstream's live herdr coordinator in place or fails over to a verified destination shell: builds a zero-LLM-cost SQLite handoff, resets the pane to a bare shell, starts a
 * fresh session with role defaults (keeping healthy providers or failing over on limits/authError),
 * rebinds coordinator_id, and sends the handoff boot prompt. Refuses while working or blocked.
 */
function rotateCoordinator(
  wsId: string,
  opts: { reason?: string; automatic?: false } = {},
): Promise<{ rotated: string; pane: string; reason: string; handoffLines: number }> {
  requireLegacy(wsId);
  return coordinatorRotationRuntime().rotate(wsId, opts);
}

/** Builds a 1-click copyable markdown handoff for rotating a workstream's Main chat. */
function mainHandoffForWorkstream(wsId: string): MainHandoffResult {
  const ws = (snapshot.workstreams ?? []).find((w) => w.id === wsId);
  if (!ws) throw new RegistryError(404, "unknown workstream");
  const main = ws.mainId ? (snapshot.agents.find((a) => a.id === ws.mainId) ?? null) : null;
  const orch = ws.coordinatorId ? (snapshot.agents.find((a) => a.id === ws.coordinatorId) ?? null) : null;
  const wsIdeas = (snapshot.ideas ?? []).filter((i) => i.workstreamId === ws.id);
  const todos = registry.todos.listWorkstreamTodos(ws.id).todos;
  const workers = workstreamWorkersForHandoff(snapshot, ws.id, places());

  let recentTurns: { role: "user" | "assistant"; body: string; at: number }[] = [];
  let transcriptNote: string | null = null;
  if (main) {
    const join = resolveExplicitTranscriptSession(main);
    if (join.coverageHint === "eligible" && join.sessionId) {
      try {
        const hist = registry.transcripts.getHistory(join.sessionId, { limit: 6 });
        recentTurns = hist.messages.map((m) => ({ role: m.role, body: m.body, at: m.at }));
        if (recentTurns.length === 0) transcriptNote = "No retained transcript turns indexed yet for this Main session.";
      } catch {
        transcriptNote = "Transcript cache temporarily busy; state above comes from the registry.";
      }
    } else if (join.coverageHint === "metadata_only") {
      transcriptNote = "Antigravity chats are metadata-only (no transcript text indexed); copy any key message from the previous chat if needed.";
    }
  }

  return buildMainHandoff({
    workstream: ws,
    main,
    coordinator: orch
      ? { title: orch.title, paneId: livePaneOf(orch), status: orch.stopped ? "stopped" : orch.status }
      : null,
    rootFinding: snapshot.rootFindings?.[ws.id] ?? null,
    ideas: wsIdeas,
    todos,
    workers,
    recentTurns,
    transcriptNote,
    now: Date.now(),
  });
}

/** Places of the current snapshot (4.15). */
function places(): PlaceIndex {
  return placeIndex(snapshot.agents, snapshot.workstreams ?? [], snapshot.ideas ?? []);
}

/** The herdr workspace of the agent's workstream: where most of its live herdr agents run. */
function workstreamPlace(agent: AgentView): WorkstreamPlace {
  const idx = places();
  const p = idx.of(agent);
  const ws = p.kind === "unlinked" ? null : p.ws;
  if (!ws) return { name: null, workspaceId: null };
  return { name: ws.name, workspaceId: mainWorkspace(idx.members(ws.id)) };
}

function markAgentOpenedSeen(agent: AgentView, triage: Snapshot["triage"], openedAt: number): void {
  try {
    const join = resolveExplicitTranscriptSession(agent);
    const sid = join.sessionId;
    if (!sid) return;
    const att = triage?.byAgentKey[agent.key] ?? triage?.bySessionId[sid];
    registry.transcripts.markRead(
      [
        {
          sessionId: sid,
          displayedHighWaterSeq: att?.latestAssistantSeq ?? 0,
          ...(att?.latestAssistantUid ? { displayedHighWaterUid: att.latestAssistantUid } : {}),
          markSeenNew: true,
          seenAt: openedAt,
        },
      ],
    );
  } catch {
    // Never let a transient transcript cache lock fail Open.
  }
}

async function handleOpen(res: http.ServerResponse, agent: AgentView): Promise<void> {
  const target = snapshotOpenTarget(agent, snapshot);
  if (!target) {
    sendJson(res, 409, { error: "this agent has nothing to open" });
    return;
  }
  // Capture the displayed anchor before focus/resume can race another snapshot refresh.
  const triageAtOpen = snapshot.triage;
  const openedAt = Date.now();
  try {
    let opened: string;
    if (target.kind === "resume") {
      const msg = await resumeStopped(target, workstreamPlace(agent), HERDR_SOCKET);
      const app = await raiseHerdrTerminal().catch(() => null);
      opened = app ? msg : `${msg}; no herdr window is open, run herdr in a terminal to see it`;
    } else if (target.kind === "herdr") {
      await focusAgent(target.paneId, HERDR_SOCKET);
      const app = await raiseHerdrTerminal().catch(() => null);
      opened = app ? `focused ${target.paneId} in herdr` : `focused ${target.paneId} in herdr; no herdr window is open, run herdr in a terminal to see it`;
    } else if (target.kind === "agy-chat") {
      opened = await openAgyChat(target, agent.title);
    } else {
      await openOnMac(target);
      opened =
        agent.source === "agy-app"
          ? `Antigravity ${target.kind === "url" ? "at the chat's project" : "app"}. Click the chat “${agent.title}” there.`
          : target.kind === "url"
            ? target.url
            : target.app;
    }
    markAgentOpenedSeen(agent, triageAtOpen, openedAt);
    await refresh();
    sendJson(res, 200, { opened });
  } catch (err) {
    sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
  }
}

/** Output, message log, prompt and open routes for one agent. Only herdr agents can be read or prompted. */
async function handleAgentSub(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  id: string,
  action: AgentAction,
  method: string,
): Promise<void> {
  if (action === "messages" && method === "GET") {
    sendJson(res, 200, registry.messagesTo(id, 20).map(toMessageView));
    return;
  }
  const agent = snapshot.agents.find((a) => a.id === id);
  if (!agent) {
    sendJson(res, 404, { error: "agent is not in the current snapshot" });
    return;
  }
  if (action === "open") {
    if (method !== "POST") sendJson(res, 405, { error: "method not allowed" });
    else await handleOpen(res, agent);
    return;
  }
  const paneId = livePaneOf(agent);
  if (!paneId) {
    sendJson(res, 409, { error: "only herdr agents can be read or prompted from here; open the app instead" });
    return;
  }

  if (action === "output" && method === "GET") {
    const lines = Math.min(Math.max(Number(url.searchParams.get("lines") ?? 120) || 120, 10), 1000);
    try {
      sendJson(res, 200, { text: await readAgent(paneId, lines, HERDR_SOCKET) });
    } catch (err) {
      sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (action === "prompt" && method === "POST") {
    if (!req.headers["content-type"]?.startsWith("application/json")) {
      sendJson(res, 415, { error: "content-type must be application/json" });
      return;
    }
    let text: string;
    try {
      const body = (await readJson(req)) as Partial<PromptRequest>;
      text = typeof body.text === "string" ? body.text.trim() : "";
    } catch (err) {
      const status = err instanceof RegistryError ? err.status : 400;
      sendJson(res, status, { error: err instanceof Error ? err.message : "bad body" });
      return;
    }
    if (!text || text.length > MAX_PROMPT_CHARS) {
      sendJson(res, 400, { error: `text must be 1 to ${MAX_PROMPT_CHARS} characters` });
      return;
    }
    const log = (outcome: MessageRow["outcome"], error: string | null) =>
      registry.logMessage({ from_agent_id: null, to_agent_id: id, text, sent_at: Date.now(), via: "web", outcome, error });
    // Never type into a pane whose agent has gone (it may have crashed to a bare shell).
    const live = (await listAgents(HERDR_SOCKET).catch(() => [])).find((a) => a.pane_id === paneId);
    if (!live || !live.agent || live.agent === "unknown") {
      const msg = log("error", `no running agent in ${paneId} (herdr lists none; it may have crashed to a shell); nothing was sent`);
      sendJson(res, 409, toMessageView(msg));
      return;
    }
    try {
      await submitPanePrompt(paneId, text, HERDR_SOCKET);
      const msg = log("submitted", null);
      scheduleRefresh();
      sendJson(res, 200, toMessageView(msg));
    } catch (err) {
      const code = err instanceof HerdrError ? err.code : "error";
      const message =
        code === "agent_blocked"
          ? "the agent is waiting at an approval or question; answer it in its terminal"
          : err instanceof Error
            ? err.message
            : String(err);
      log("error", message);
      // A timeout does not prove the text was not delivered; say so instead of inviting a blind retry.
      const hint = code === "timeout" ? " (it may still have been delivered; check the output before resending)" : "";
      sendJson(res, code === "agent_blocked" ? 409 : 502, { error: message + hint });
    }
    return;
  }
  sendJson(res, 405, { error: "method not allowed" });
}

const server = http.createServer((req, res) => {
  // Reject other Host headers, to block DNS-rebinding pages from reaching the API.
  if (!req.headers.host || !ALLOWED_HOSTS.has(req.headers.host)) {
    res.writeHead(421).end();
    return;
  }
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  if (url.pathname.startsWith("/api/")) {
    handleApi(req, res, url).catch((err) => {
      console.error("API error:", err);
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
    });
    return;
  }
  serveStatic(url, res);
});

watcher.on("change", scheduleRefresh);
watcher.on("error", (err: Error) => console.error("herdr watcher:", err.message));

await refresh();
watcher.start();
remoteMonitor.start();
transcriptIndexer.start(4000, scheduleRefresh);
notificationDispatcher.start();
hub?.watcher?.start();
setInterval(scheduleRefresh, POLL_MS);
// Keep SSE connections open through idle proxies and browsers.
setInterval(() => {
  for (const res of clients) res.write(": ping\n\n");
}, 25_000);

server.listen(PORT, HOST, () => {
  const address = server.address();
  const listenPort = address && typeof address === "object" ? address.port : PORT;
  // One UI origin for the startup link and the notice link: a new tab can borrow the token only from a
  // tab of the same origin, and localhost and 127.0.0.1 are different origins.
  const uiOrigin = `http://${HOST}:${listenPort}`;
  // With AM_PORT=0 the port is known only now; accept requests that name it.
  ALLOWED_HOSTS.add(`${HOST}:${listenPort}`);
  ALLOWED_HOSTS.add(`localhost:${listenPort}`);
  setMessageViewOrigin(uiOrigin);
  console.log(`agent-manager on ${uiOrigin}/?token=${token}`);
  for (const h of snapshot.health) {
    let detail = `error: ${h.error}`;
    if (h.ok && h.source === "codex-app") {
      const children = snapshot.agents.filter(a => a.source === "codex-app" && a.parentSource === "codex-spawn");
      const older = children.filter(a => a.lastActivityAt !== null && a.lastActivityAt < snapshot.generatedAt - MAX_AGE_MS);
      detail = `${h.count - children.length} top-level chats, ${children.length} child threads (${older.length} outside the activity window)`;
    } else if (h.ok) {
      detail = h.source === "registry" ? `${h.count} total snapshot entries` : `${h.count} sessions`;
    }
    console.log(`  ${h.source}: ${detail}`);
  }
});

if (phoneServer) {
  phoneServer
    .listen()
    .then(({ host, port }) => {
      console.log(
        `phone projection (read-only) on http://${host}:${port}/phone (allowed hosts: ${phoneConfig.allowedHosts.join(", ")})`,
      );
    })
    .catch((err) => {
      console.error("phone projection listener failed to start:", err instanceof Error ? err.message : err);
    });
} else if (phoneConfig.enabled && phoneConfig.configError) {
  console.error("phone projection listener disabled:", phoneConfig.configError);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    watcher.stop();
    remoteMonitor.stop();
    transcriptIndexer.stop();
    if (relayMaintenance) clearInterval(relayMaintenance);
    pairedWorkstreams?.close();
    hubControl?.stop();
    void phoneServer?.close();
    hub?.watcher?.stop();
    notificationDispatcher.stop();
    server.close();
    registry.close();
    process.exit(0);
  });
}
