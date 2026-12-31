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
  DEFAULT_SOCKET,
  focusAgent,
  getAgent,
  getPane,
  getPaneProcessInfo,
  HerdrError,
  HerdrWatcher,
  listAgents,
  listPanes,
  listTabs,
  listWorkspaces,
  promptAgent,
  readAgent,
  readWorkerScreen,
  readWorkerScreenAnsi,
  splitTargetPane,
  paneLayout,
  resizePane,
  startAgent,
} from "./herdr.ts";
import { collect, finalizeKeys, herdrAgentToView, livePaneOf, stoppedHerdrView } from "./snapshot.ts";
import { readClaudeAppSessions } from "./sources/claudeApp.ts";
import { sendCodexDirect } from "./codexDirect.ts";
import { wakeForUser } from "./ideaWake.ts";
import { keepUnsentNotices } from "./claudeReconnect.ts";
import { claudeSession } from "./claudeIdea.ts";
import { ClaudeRelay } from "./claudeRelay.ts";
import { atWork, UnreadWatch } from "./unreadWake.ts";
import { CodexWakeStore } from "./codexWake.ts";
import { claudeAbsent, claudeDesktopLive, claudeInboxIdle, codexWakes, confirmClaudeNotice, queueCodexNotice, sendClaudeNotice, sendClaudeRelayNotice, setMessageViewOrigin } from "./desktopNotice.ts";
import { AgyWakeBroker, canWakeAgy, createAgyWakeSender, handleAgyWakeRoute } from "./agyWake.ts";
import { handleMessageRoute, toMessageView } from "./messageRoutes.ts";
import { handleOpenFileRoute, openInApp } from "./openFile.ts";
import { localChats } from "./hubChats.ts";
import { HubChatReader } from "./hubChatReader.ts";
import { handleHubChatRoute } from "./hubChatRoutes.ts";
import { handleAtlasRoute, type AtlasRouteContext } from "./atlasRoutes.ts";
import { historyFolder } from "./researchMap.ts";
import { WorkerLifecycle } from "./workerLifecycle.ts";
import { TAIL_LINES, userAlertText } from "./health.ts";
import { readCodexAppThreads } from "./sources/codexApp.ts";
import { checkAgyConversationIdle, markAgyTimers, readAgyAppConversations } from "./sources/agyApp.ts";
import { createAgyCliReader, enrichAgyCliViews } from "./sources/agyCli.ts";
import { readClaudeSubagents, subagentSessionIds } from "./sources/claudeSubagents.ts";
import { loadOrCreateToken, tokenFromRequest, tokenMatches } from "./auth.ts";
import { reserveModeAwareService } from "./registryWriter.ts";
import { changeLocalMain, changeServerMain, renameServerProject } from "./changeMain.ts";
import { describeRouting, describeWorkerStatus } from "./workerRouting.ts";
import { applyHerdrHealth, classifyHerdrPresence, hasActiveHerdrRegistryState, type HerdrPresence } from "./herdrStatus.ts";
import { claudeRefusal } from "./claudePeer.ts";
import { createLocalMapService } from "./localMapService.ts";
import { createLocalTrial } from "./localTrialCore.ts";
import { Registry, RegistryError, REGISTRY_FILE, applyRegistry, type MessageRow } from "./registry.ts";
import { mainWorkspace, openAgyChat, openOnMac, raiseHerdrTerminal, resumeStopped, snapshotOpenTarget, type WorkstreamPlace } from "./open.ts";
import { placeIndex, type PlaceIndex } from "../shared/places.ts";
import { resolveExplicitTranscriptSession } from "../shared/triage.ts";
import { broadcastSnapshot, handleSnapshotRoute, snapshotBroadcastSignature } from "./snapshotWire.ts";
import { unavailableFollowed } from "./followed.ts";
import { createVerifiedUsageReader, WorkerAuthEvidence } from "./providerAuth.ts";
import { authAlertText, authAlerts, providerOfKind } from "./health.ts";
import { handoff, managerMessage, noticeReturnedClaudeChats, resolveAgentRef, sendMessage, setTask, whoAmI, type ActionContext } from "./actions.ts";
import { createDispatchRuntime, DispatchError } from "./dispatch.ts";
import { loadRoleDefaults } from "./roleDefaults.ts";
import { workstreamWorkersForHandoff } from "./mainHandoff.ts";
import { buildMainHandoff, type MainHandoffResult } from "./mainHandoff.ts";
import { HookContextTracker, shouldEmitHookContext, type WhoAmISummary } from "./hookContext.ts";
import { handleIdeaLinkRoute, type IdeaLinkRouteContext } from "./ideaLinkRoutes.ts";
import { formatInboxPickup } from "./peerMailbox.ts";
import { handlePeerMailboxRoute, type PeerMailboxRouteContext } from "./peerMailboxRoutes.ts";
import { handleIdeaCanvasRoute } from "./ideaCanvasStore.ts";
import { handleTodoRoute, type TodoRouteContext } from "./todoRoutes.ts";
import { TokenUsage } from "./tokenUsage.ts";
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
import { RefreshQueue, waitWithTimeout } from "./refreshQueue.ts";

const HOST = "127.0.0.1";
const PORT = Number(process.env.AM_PORT ?? 7777);
/** App sessions older than this are hidden. */
const MAX_AGE_MS = Number(process.env.AM_MAX_AGE_HOURS ?? 24) * 3600 * 1000;
const HERDR_SOCKET = process.env.AM_HERDR_SOCKET ?? DEFAULT_SOCKET;
const POLL_MS = 5000;
const DEBOUNCE_MS = 250;
const SHUTDOWN_TIMEOUT_MS = 3000;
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
codexWakes.keepIn(new CodexWakeStore(registry.getDatabase()));
keepUnsentNotices(registry);
const unreadWatch = new UnreadWatch(registry.getDatabase());
const claudeRelay = new ClaudeRelay(registry.getDatabase(), {
  session: host => claudeSession(host)?.id ?? null,
  absent: (host, cli) => claudeAbsent(host, cli),
  live: (host, cli, idle) => claudeDesktopLive(host, cli, idle),
  ask: (host, cli) => sendClaudeRelayNotice(host, cli),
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
// An unavailable metrics file must never block dispatch or transcript indexing.
let tokenUsage: TokenUsage | undefined;
function track(run: (tracker: TokenUsage) => void) {
  try { if (tokenUsage) run(tokenUsage); }
  catch {
    console.error("Token usage recording stopped until restart");
    try { tokenUsage?.close(); } catch { /* best effort */ }
    tokenUsage = undefined;
  }
}
if (process.env.AM_TOKEN_USAGE !== "0" && process.env.AM_REGISTRY !== ":memory:") {
  try { tokenUsage = new TokenUsage((process.env.AM_REGISTRY ?? REGISTRY_FILE) + ".usage.db", {
    home: homedir(),
    second: (agent,session) => registry.codexWorkerAccount(agent,session)==="second",
  }); }
  catch { console.error("Token usage recording unavailable"); }
}
process.once("exit", () => tokenUsage?.close());
const workerAuth = new WorkerAuthEvidence();
const readVerifiedUsage = createVerifiedUsageReader();
const transcriptIndexer = new TranscriptIndexer(registry.transcripts, {
  onRuntimeRecord: (provider, id, record, now) => {
    workerAuth.observe(provider, id, record, now);
    workerMetrics.record(provider, id, record, now);
    track(t => t.record(provider, id, record, now));
  },
  codexDir: process.env.AM_CODEX_SESSIONS_DIR || undefined,
  claudeDir: process.env.AM_CLAUDE_PROJECTS_DIR || undefined,
});
let snapshot: Snapshot = { generatedAt: Date.now(), agents: [], health: [] };
let snapshotBody = "";
let herdrSeenLive = false;
let herdrPresence: HerdrPresence = trialIds.size > 0 ? "disconnected" : "unused";
let watcherStarted = false;
let lastWatcherError: string | null = null;
const herdrFocusedAtByAgentKey = new Map<string, number>();
const clients = new Set<http.ServerResponse>();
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
if (hubControl) hubControl.store.localChats = () => localChats(snapshot.agents, places(), pairedWorkstreams?.graph);
/** Chats of other machines, read from the home hub that this computer reports to. */
const hubChatReader = new HubChatReader();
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

const refreshQueue = new RefreshQueue(runRefresh, {
  debounceMs: DEBOUNCE_MS,
  onError: (err) => console.error("refresh failed:", err),
});
function refresh(): Promise<void> {
  return refreshQueue.runNow();
}
function scheduleRefresh(): void {
  refreshQueue.schedule();
}

const dispatchRuntime = createDispatchRuntime({
  beforePrompt: a => lifecycle.beforePrompt(a, Date.now()),
  onAssignment: (a, ws, idea, now) => {
    lifecycle.assigned(a.id);
    workerMetrics.assigned(a, ws, idea, now);
    track(t => t.assigned(a, ws, now, snapshot.agents, idea));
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
    promptAgent: (paneId, text, sock) => promptAgent(paneId, text, sock ?? HERDR_SOCKET),
    readWorkerScreen: (paneId, sock) => readWorkerScreen(paneId, sock ?? HERDR_SOCKET),
    readWorkerScreenAnsi: (paneId, sock) => readWorkerScreenAnsi(paneId, sock ?? HERDR_SOCKET),
    readAgent: (paneId, lines, sock) => readAgent(paneId, lines, sock ?? HERDR_SOCKET),
  },
  getSnapshot: () => snapshot,
  getTerminalTitles: () => herdrTerminalTitles,
  refresh,
  scheduleRefresh,
  alertMain,
  now: () => Date.now(),
});

async function runRefresh(): Promise<void> {
  const poll = workerMetrics.beginPoll();
  const usagePoll = tokenUsage?.beginPoll();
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
  let herdrErrorCode: string | undefined;
  const raw = await collect(
    {
      herdr: async () => {
        try {
          const agents = await listAgents(HERDR_SOCKET);
          rawHerdrAgents = agents;
          watcher.setPanes(agents.map((a) => a.pane_id));
          herdrTerminalTitles = new Map(
            agents.flatMap((a) => (a.terminal_title_stripped ? [[a.pane_id, a.terminal_title_stripped] as const] : [])),
          );
          return agents.map(herdrAgentToView);
        } catch (err) {
          herdrErrorCode = err && typeof err === "object" && "code" in err && typeof err.code === "string"
            ? err.code
            : undefined;
          throw err;
        }
      },
      // Also keeps old parents of Claude subagents that are workstream threads (matched by cliSessionId), and no others.
      "claude-app": () =>
        readClaudeAppSessions(now, MAX_AGE_MS, undefined, keepOf("claude-app"), subagentSessionIds(keepOf("claude-subagent"))),
      "codex-app": () => readCodexAppThreads(now, MAX_AGE_MS, undefined, keepOf("codex-app")),
      "agy-app": () => markAgyTimers(readAgyAppConversations(now, MAX_AGE_MS, undefined, keepOf("agy-app"))),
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
  let health = [...raw.health];
  const rawHerdrHealth = raw.health.find((h) => h.source === "herdr");
  const herdrOk = rawHerdrHealth?.ok === true;
  if (herdrOk) {
    herdrSeenLive = true;
    lastWatcherError = null;
  }
  let registryOk = false;
  try {
    const rows = registry.reconcile(raw.agents, now, herdrOk, {
      verifyAgySession: (input) => agyCliReader.verify(input, now),
    });
    herdrPresence = classifyHerdrPresence({
      herdrOk,
      errorCode: herdrErrorCode,
      errorMessage: rawHerdrHealth?.error ?? null,
      workersConfigured: trialIds.size > 0,
      herdrSeenLive,
      hasActiveHerdrState: hasActiveHerdrRegistryState(registry.getDatabase()),
    });
    health = applyHerdrHealth(health, herdrPresence);
    dispatchRuntime.followRotatedSessions(trialIds);
    // Keep recent exits and pinned threads visible without reconciling them as live panes.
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
    const hubChats = registry.hubChats.list();
    hubChatReader.poll(hubChats, scheduleRefresh);
    const hubChatOf = new Map(hubChats.map((row) => [row.ideaId, hubChatReader.view(row)]));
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
      ...(hubChatOf.has(i.id) && { hubChat: hubChatOf.get(i.id) }),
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
    registryOk = true;
  } catch (err) {
    herdrPresence = classifyHerdrPresence({
      herdrOk,
      errorCode: herdrErrorCode,
      errorMessage: rawHerdrHealth?.error ?? null,
      workersConfigured: trialIds.size > 0,
      herdrSeenLive,
      hasActiveHerdrState: true,
    });
    health.push({ source: "registry", ok: false, error: err instanceof Error ? err.message : String(err), count: 0 });
  }
  localMap?.setRegistryHealthy(registryOk);
  ensureWatcher();
  const usage = workerAuth.usage({ agents, workstreams, ideas }, readVerifiedUsage(now), now);
  const followedMissing = followedUnavailable.length;
  // Synchronous read of cached remote host state (probes run asynchronously off this 5 s loop).
  const remoteInventory = remoteMonitor.isConfigured ? remoteMonitor.getSnapshot(now) : undefined;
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
    herdrStatus: herdrPresence,
    peerEdgeCounts,
    ...(peerHeldExchanges.length > 0 ? { peerHeldExchanges } : {}),
  };
  // A concurrent snapshot read must see the route even during pane inspection.
  for (const ws of workstreams) {
    ws.workerRouting = workerRouting(ws, next);
    ws.workerStatus = workerStatus(ws, next);
  }
  snapshot = next;
  track(t => t.refresh(next, usagePoll));
  try {
    workerMetrics.refresh(next, poll);
  } catch {
    workerMetrics.interrupt(poll);
  }
  await dispatchRuntime.syncLiveLaunchArgs(next, rawHerdrAgents).catch(() => undefined);
  notifyAuth(next);
  void codexWakes.retryPickedUp().catch(err => console.warn("Could not cancel Codex wake", err));
  void noticeReturnedClaudeChats(actionContext(), claudeInboxIdle,
    id => agyWakeBroker.hasWaiter() && canWakeAgy(checkAgyConversationIdle(id))).catch(err => console.error("Reconnect notice failed:", err));
  const chatAtWork = (chat: AgentView) => atWork(chat, next.triage?.byAgentKey[chat.key]?.turnInProgress);
  void claudeRelay.check(actionContext(), chatAtWork).catch(err => console.error("Claude relay failed:", err));
  void unreadWatch.check(actionContext(), chatAtWork, id => claudeRelay.asked(actionContext(), id))
    .catch(err => console.error("Unread message check failed:", err));
  trial?.poll(next,lifecycle,now);
  for (const ws of workstreams) {
    ws.workerRouting = workerRouting(ws, next);
    ws.workerStatus = workerStatus(ws, next);
  }
  if (herdrOk) lifecycle.observe(next, now, rawHerdrAgents);
  notificationDispatcher.scheduleSync(next, refreshHubAlerts(next, hub, hubControl));
  if (herdrOk) {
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
  publish: async () => {},
  blocked: (s, ws, e) => alertMain(s, ws, userAlertText(ws.name, e.ref, `worker${e.label ? ` "${e.label}"` : ""}`)),
  error: (operation, err) => console.error(`${operation} failed:`, err),
});
const hookContextTracker = new HookContextTracker();
const agyCliReader = createAgyCliReader();

let authAlerted = new Set<string>();

/** Alerts the user once per provider and episode: Main of every workstream with a worker on it. */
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

/** Queues an alert for the workstream's Main thread (woken like any message). Logged either way. */
async function alertMain(s: Snapshot, ws: WorkstreamView, text: string): Promise<void> {
  const main = ws.mainId ? s.agents.find((a) => a.id === ws.mainId) : undefined;
  if (!main) {
    console.error(`alert for ${ws.name} has no Main thread: ${text}`);
    return;
  }
  await managerMessage(actionContext(), main, text).catch((err) => console.error("alert failed:", err));
}

/** Agent id -> effective parent id (declared or native) in the current snapshot. */
function parentMap(): Map<string, string | null> {
  const idByKey = new Map(snapshot.agents.map((a) => [a.key, a.id]));
  return new Map(snapshot.agents.map((a) => [a.id, a.parentKey ? (idByKey.get(a.parentKey) ?? null) : null]));
}

function readJson(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > maxBytes) {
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
const trial = createLocalTrial(reservation, registry, dispatchRuntime, {
  context: actionContext,
  live: () => listAgents(HERDR_SOCKET),
  screen: pane => readWorkerScreenAnsi(pane, HERDR_SOCKET),
  account: (id, session) => registry.codexWorkerAccount(id, session),
  issue: reason => console.error("Local trial requires reconciliation", reason),
  onMapChange: scheduleRefresh,
});
const localMap = pairedWorkstreams
  ? undefined
  : createLocalMapService(reservation, registry, trialIds, {
      context: actionContext,
      issue: reason => console.error("Local map request requires reconciliation", reason),
      onChange: scheduleRefresh,
    });
function workerRouting(ws: import("../shared/types.ts").WorkstreamView, s:Snapshot) {
  return describeRouting(ws,s,trialIds.has(ws.id) ? trial?.service : undefined,
    reservation.mode?.phase==="draining");
}
function workerStatus(ws: import("../shared/types.ts").WorkstreamView, s:Snapshot) {
  return describeWorkerStatus(ws,s,trialIds.has(ws.id) ? trial?.service : undefined,
    reservation.mode?.phase==="draining");
}
const ideaWorkers: IdeaRequests | undefined = trial?.service.requests;

const agyWakeBroker = new AgyWakeBroker();
const sendAgyNotice = createAgyWakeSender({ broker: agyWakeBroker, registry });

async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const method = req.method ?? "GET";
  // Changes need the token in the Authorization header. A cross-site page cannot set that header
  // without a CORS preflight, which this server never approves.
  const metrics = workerMetricsRoute(workerMetrics, url, method, req.headers.authorization, token);
  if (metrics) return sendJson(res, metrics.status, metrics.body);
  if (await handleAgyWakeRoute({ broker: agyWakeBroker, token, readJson, sendJson }, req, res, url, method)) return;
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
  if (await handleIdeaCanvasRoute({ store: registry.ideaCanvas, sendJson, readJson }, req, res, url, method)) return;
  if (await handleAtlasRoute(atlasRouteContext(), req, res, url, method)) return;
  if (await handleHubChatRoute({ store: registry.hubChats, reader: hubChatReader, refresh, sendJson, readJson }, req, res, url, method)) return;
  if (await handleTodoRoute(todoRouteContext(), req, res, url, method)) return;
  if (await handleTranscriptRoute(transcriptRouteContext(), req, res, url, method)) return;
  if (await handlePhoneAdminRoute(phoneAdminRouteContext(), req, res, url, method)) return;
  if (await handleExperimentLogRoute(experimentLogRouteContext(), req, res, url, method)) return;
  if (await handleRouterRoute(routerRouteContext(), req, res, url, method)) return;
  // One message, for the link in the "Inbox message #N is waiting" notice (read only).
  if (handleMessageRoute({ getMessage: (id) => registry.message(id), agents: () => snapshot.agents, sendJson }, req, res, url, method)) return;
  if (await handleOpenFileRoute({ agents: () => snapshot.agents, readJson, sendJson }, req, res, url, method)) return;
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
      if ((body.role as unknown) === "orchestrator" || body.role === "coordinator") throw new RegistryError(400, "Retired role");
      if ("role" in body) patch.role = body.role;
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
  const context: ActionContext = {
    localTrial: reservation.mode ?? undefined,
    workerRouting: ws => workerRouting(ws,snapshot),
    registry,
    agents: snapshot.agents,
    parentOf: parentMap(),
    prompt: (paneId, text) => promptAgent(paneId, text, HERDR_SOCKET),
    queueCodexNotice,
    isCodexTurnInProgress: threadId => snapshot.triage?.byAgentKey[`codex-app:${threadId}`]?.turnInProgress === true,
    sendCodexDirect,
    sendClaudeNotice,
    confirmClaudeNotice,
    sendAgyNotice,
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
    queuedReviewWork: ws => dispatchRuntime.queue.list(ws).map(({ request, enqueuedAt }) => ({ label: request.label, brief: request.brief, at: enqueuedAt })),
    dispatchQueue: ws => dispatchRuntime.queuedDispatches(ws),
    cancelQueuedDispatch: (ws, id) => dispatchRuntime.cancelQueuedDispatch(ws, id),
    isDispatchedWorker: (agentId) => dispatchRuntime.isDispatchedWorker(agentId),
    onHandStartedAssign: ({ ws, agent, label }) =>
      dispatchRuntime.alertHandStartedAssign({ snapshot, ws, agent, label }),
  };
  context.wakeClosedCodexChat = (threadId, messageId) => wakeForUser(context, threadId, messageId);
  return context;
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
        const ok=Object.keys(body).length===2 && (
          await ideaWorkers?.confirm(req.socket,body.thread,body.receipt) === true ||
          await localMap?.requests.confirm(req.socket,body.thread,body.receipt) === true
        );
        sendJson(res,ok?200:403,{confirmed:!!ok});
        return;
      }
      const refusal=await claudeRefusal(req.socket,body.thread);
      if (refusal) {
        sendJson(res,refusal.status,refusal.body);
        return;
      }
      const handler = typeof body.thread === "string" && localMap?.handlesThread(body.thread)
        ? localMap.requests
        : (ideaWorkers ?? localMap?.requests);
      const reply = await ideaWorkerRequest(handler, token, req.headers.authorization, body);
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
      const isPeek = url.searchParams.get("peek") === "1";
      // Only the prompt hook of the asked chat gets the wake request. Ask before the mail is marked as read.
      const wake = session && !ref && !isPeek && url.searchParams.get("context") === "1" && me.source === "claude-app"
        ? await claudeRelay.take(actionContext(), me.id, session).catch(() => "") : "";
      const rows = registry.inbox(me.id);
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
      sendJson(res, 200, { agent: me.key, messages, text: [text, wake].filter(Boolean).join("\n\n"), ...(contextHeader ? { contextHeader } : {}) });
      return;
    }
    if (method === "GET" && p === "/api/act/whoami") {
      sendJson(res, 200, whoAmI(actionContext(), url.searchParams.get("agent")));
      return;
    }
    if (method === "POST" && p === "/api/ideas") {
      if (typeof body.parent !== "string") throw new RegistryError(400, "parent (an idea ID or a workstream ID) is required");
      const idea = registry.addIdea(body.parent, body.name, body.description, "user", false);
      await refresh();
      sendJson(res, 200, { id: idea.id });
      return;
    }
    const idea = p.match(/^\/api\/ideas\/([0-9a-f-]{36})(?:\/(resolve|findings))?$/);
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
    const mainHandoff = p.match(/^\/api\/workstreams\/([0-9a-f-]{36})\/main-handoff$/);
    if (mainHandoff && method === "GET") {
      sendJson(res, 200, mainHandoffForWorkstream(mainHandoff[1]!));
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
        agyNotice: m.agyNotice,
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
      const active = trial?.service.projectActive(id) === true;
      const w = Object.keys(body).join() === "name" ? renameServerProject(registry, id, body.name, active)
        : changeServerMain(registry, id, body, snapshot.agents, active);
      await refresh();
      sendJson(res, 200, { id: w.id, name: w.name, mainId: w.main_agent_id });
      return;
    }
    if (ws && method === "PATCH") {
      if ("coordinatorId" in body || "orchestratorId" in body)
        throw new RegistryError(400, "Coordinator registration has been retired");
      if ("mainAgentId" in body && body.mainAgentId !== null) {
        const w = changeLocalMain(registry, ws[1]!, body, snapshot.agents);
        await refresh();
        sendJson(res, 200, { id: w.id, name: w.name, mainId: w.main_agent_id });
        return;
      }
      const patch: { name?: unknown; mainAgentId?: string | null } = {};
      if ("name" in body) patch.name = body.name;
      if ("mainAgentId" in body) patch.mainAgentId = null;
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

/** Builds a 1-click copyable markdown handoff for rotating a workstream's Main chat. */
function mainHandoffForWorkstream(wsId: string): MainHandoffResult {
  const ws = (snapshot.workstreams ?? []).find((w) => w.id === wsId);
  if (!ws) throw new RegistryError(404, "unknown workstream");
  const main = ws.mainId ? (snapshot.agents.find((a) => a.id === ws.mainId) ?? null) : null;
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
    rootFinding: snapshot.rootFindings?.[ws.id] ?? null,
    ideas: wsIdeas,
    todos,
    workers,
    recentTurns,
    transcriptNote,
    historyFolder: historyFolderOf(ws.id),
    now: Date.now(),
  });
}

function historyFolderOf(wsId: string): string | null {
  const root = registry.atlas.project(wsId);
  return root && historyFolder(root);
}

function atlasRouteContext(): AtlasRouteContext {
  return {
    store: registry.atlas,
    folders: (wsId) => new Set(places().members(wsId).filter((a) => !a.key.startsWith("machine:")).flatMap((a) => a.projects)),
    home: homedir(),
    open: openInApp,
    sendJson,
    readJson,
  };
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
      await promptAgent(paneId, text, HERDR_SOCKET);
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

function ensureWatcher(): void {
  if (watcherStarted || (trialIds.size === 0 && herdrPresence === "unused")) return;
  watcherStarted = true;
  watcher.start();
}

watcher.on("change", scheduleRefresh);
watcher.on("error", (err: Error) => {
  if (err.message === lastWatcherError) return;
  lastWatcherError = err.message;
  console.error("herdr watcher:", err.message);
});

await refresh();
ensureWatcher();
remoteMonitor.start();
transcriptIndexer.start(4000, scheduleRefresh);
const usageTimer = tokenUsage && setInterval(() => {
  void tokenUsage?.scanNative().catch(() => console.error("Native usage scan incomplete"));
}, 4000);
notificationDispatcher.start();
hub?.watcher?.start();
const pollTimer = setInterval(scheduleRefresh, POLL_MS);
// Keep SSE connections open through idle proxies and browsers.
const pingTimer = setInterval(() => {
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
  if (herdrPresence === "unused") {
    console.log("  herdr: not running (optional)");
  }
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

let shuttingDown: Promise<void> | null = null;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = (async () => {
      try {
        clearInterval(pollTimer);
        clearInterval(pingTimer);
        const drainRefresh = refreshQueue.stop();
        watcher.stop();
        remoteMonitor.stop();
        transcriptIndexer.stop();
        if (usageTimer) clearInterval(usageTimer);
        if (relayMaintenance) clearInterval(relayMaintenance);
        hub?.watcher?.stop();
        notificationDispatcher.stop();
        agyWakeBroker.close();
        for (const res of clients) res.end();
        clients.clear();
        const closeHttp = server.listening
          ? new Promise<void>((resolve) => server.close(() => resolve()))
          : Promise.resolve();
        server.closeIdleConnections?.();
        const closePhone = phoneServer?.isListening
          ? phoneServer.close().catch(() => undefined)
          : Promise.resolve();
        await waitWithTimeout(Promise.allSettled([drainRefresh, closeHttp, closePhone]), SHUTDOWN_TIMEOUT_MS);
        try { pairedWorkstreams?.close(); } catch { /* best effort on shutdown */ }
        try { hubControl?.stop(); } catch { /* best effort on shutdown */ }
        try { registry.close(); } catch { /* best effort on shutdown */ }
      } finally {
        process.exit(0);
      }
    })();
  });
}
