// Agent manager backend: collects snapshots, keeps the registry, serves the web UI, streams updates with SSE.
// Binds to 127.0.0.1 only. All /api routes need the access token.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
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
  BoardView,
  BoardSeatView,
  BoardTopicView,
  PeerEdgeCountSummary,
  PeerHeldSummaryView,
  TodoSummaryView,
  AttentionTriageSnapshot,
} from "../shared/types.ts";
import type { TimelineResponse } from "../shared/timeline.ts";
import {
  createTab,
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
  type PreviousCoordinator,
} from "./coordinatorPlacement.ts";
import { captureCoordinatorSession, replaceCoordinatorSession, stillOwnsPreviousSession, type CoordinatorSession } from "./coordinatorHandoff.ts";
import { restorableSession, restoreAndRebindCoordinator } from "./coordinatorRestore.ts";
import { codexThreadNames } from "./codexThreads.ts";
import { readClaudeAppSessions } from "./sources/claudeApp.ts";
import { codexThreadLoaded, sendCodexDirect } from "./codexDirect.ts";
import { confirmClaudeNotice, queueCodexNotice, sendClaudeNotice, setMessageViewOrigin } from "./desktopNotice.ts";
import { handleMessageRoute, toMessageView } from "./messageRoutes.ts";
import { healthRefOf, idleNoticeEvents, noticeText, coordinatorChanges, safeResumeSession, TAIL_LINES, userAlertText, workerChanges, type Batch, type CoordMemo, type WorkerEvent, type WorkerMemo } from "./health.ts";
import { readCodexAppThreads } from "./sources/codexApp.ts";
import { readAgyAppConversations } from "./sources/agyApp.ts";
import { createAgyCliReader, enrichAgyCliViews } from "./sources/agyCli.ts";
import { readClaudeSubagents, subagentSessionIds } from "./sources/claudeSubagents.ts";
import { loadOrCreateToken, tokenFromRequest, tokenMatches } from "./auth.ts";
import { Registry, RegistryError, REGISTRY_FILE, applyRegistry, type MessageRow, type RegistryRow } from "./registry.ts";
import { mirrorPlan, tokenAdoptions } from "./mirror.ts";
import { mainWorkspace, openAgyChat, openOnMac, openTarget, raiseHerdrTerminal, resumeArgs, resumeStopped, type WorkstreamPlace } from "./open.ts";
import { placeIndex, type PlaceIndex } from "../shared/places.ts";
import { resolveExplicitTranscriptSession } from "../shared/triage.ts";
import { subtreeAgents } from "../shared/tree.ts";
import { unavailableFollowed } from "./followed.ts";
import { readUsage } from "./usage.ts";
import { authAlertText, authAlerts, authErrorIn, mergeAuth, providerOfKind, type PaneAuth } from "./health.ts";
import { applyReadOnlyCoordinators, codexReadOnlyIn, coordinatorReviveBlocker, coordinatorStoppedAlert } from "./health.ts";
import { handoff, ideaAction, managerMessage, resolveAgentRef, sendIdeaToCoordinator, sendMessage, setTask, whoAmI, type ActionContext } from "./actions.ts";
import { createDispatchRuntime, DispatchError, startWorkerWithRetries } from "./dispatch.ts";
import { loadRoleDefaults, compactArgs, coordinatorHerdrKind, coordinatorLaunchArgs, coordinatorPaneEnv, type RoleKind } from "./roleDefaults.ts";
import {
  buildCoordinatorHandoff,
  loadCoordinatorRotationConfig,
  CoordinatorRotationTracker,
  type CoordinatorHandoffWorker,
} from "./coordinatorRotation.ts";
import { finishRotation, RotationPanes } from "./rotationHandoff.ts";
import { buildMainHandoff, type MainHandoffResult } from "./mainHandoff.ts";
import { HookContextTracker, shouldEmitHookContext, type WhoAmISummary } from "./hookContext.ts";
import type { BoardActionContext } from "./boardActions.ts";
import type { BoardFlowContext } from "./boardStore.ts";
import { handleBoardRoute, type BoardRouteContext } from "./boardRoutes.ts";
import { handleIdeaLinkRoute, type IdeaLinkRouteContext } from "./ideaLinkRoutes.ts";
import { formatInboxPickup } from "./peerMailbox.ts";
import { handlePeerMailboxRoute, type PeerMailboxRouteContext } from "./peerMailboxRoutes.ts";
import { handleTodoRoute, type TodoRouteContext } from "./todoRoutes.ts";
import { TranscriptIndexer } from "./transcriptIndexer.ts";
import { handleTranscriptRoute, type TranscriptRouteContext } from "./transcriptRoutes.ts";
import { ExperimentLogReader } from "./experimentLogReader.ts";
import { handleExperimentLogRoute, type ExperimentLogRouteContext } from "./experimentLogRoutes.ts";
import { isRemoteExperimentLogsEnabled, loadExperimentRootsConfig } from "./experimentRootsConfig.ts";
import { handleRouterRoute, type RouterRouteContext } from "./routerRoutes.ts";
import { resolveLiveHerdrPaneSession } from "./routerActions.ts";
import { interruptTopic, onBoardSnapshot, onSeatBoardReply, onUserBoardMessage, reviveBoardSeat, startBoardSeat, synthesizeTopic } from "./boardFlow.ts";
import { BoardOutboxWatcher, collectOutboxTargets } from "./boardOutbox.ts";
import { remoteInventorySignature } from "../shared/remoteHosts.ts";
import { loadRemoteHostsConfig } from "./remoteHostsConfig.ts";
import { RemoteHostMonitor } from "./remoteInventory.ts";
import { handleRemoteInventoryRoute } from "./remoteInventoryRoutes.ts";
import { createPhoneProjectionServer, loadPhoneProjectionConfig } from "./phoneServer.ts";
import { handlePhoneAdminRoute, type PhoneAdminRouteContext } from "./phoneAdminRoutes.ts";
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
const transcriptIndexer = new TranscriptIndexer(registry.transcripts, {
  codexDir: process.env.AM_CODEX_SESSIONS_DIR || undefined,
  claudeDir: process.env.AM_CLAUDE_PROJECTS_DIR || undefined,
});
const outboxWatcher = new BoardOutboxWatcher({
  registry,
  getActionContext: actionContext,
  onReplyAccepted: (out) => {
    scheduleRefresh();
    void onSeatBoardReply(boardFlowContext(), out.topic.id, out.message, out.request).catch((err) =>
      console.error("board outbox onSeatBoardReply failed:", err),
    );
  },
  onSummaryAccepted: () => {
    scheduleRefresh();
  },
});
let outboxSyncLock: Promise<void> = Promise.resolve();
function syncOutboxWatchers(s: Snapshot): Promise<void> {
  const targets = collectOutboxTargets(s, registry);
  outboxSyncLock = outboxSyncLock
    .catch(() => undefined)
    .then(() => outboxWatcher.syncTargets(targets))
    .catch((err) => console.error("board outbox sync failed:", err instanceof Error ? err.message : err));
  return outboxSyncLock;
}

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
const notificationDispatcher = new NotificationDispatcher({
  store: registry.notifications,
  env: process.env,
  uiBaseUrl: `http://${HOST}:${PORT}`,
});

const dispatchRuntime = createDispatchRuntime({
  registry,
  executorDefaults: { ...roleDefaults.executor, heavyMinHeadroom: roleDefaults.heavyMinHeadroom },
  socketPath: HERDR_SOCKET,
  herdr: {
    listWorkspaces: (sock) => listWorkspaces(sock ?? HERDR_SOCKET),
    createWorkspace: (cwd, label, focus, sock) => createWorkspace(cwd, label, focus, sock ?? HERDR_SOCKET),
    listTabs: (wsId, sock) => listTabs(wsId, sock ?? HERDR_SOCKET),
    createTab: (wsId, label, cwd, focus, sock) => createTab(wsId, label, cwd, focus, sock ?? HERDR_SOCKET),
    listPanes: (wsId, sock) => listPanes(wsId, sock ?? HERDR_SOCKET),
    splitTargetPane: (paneId, cwd, dir, focus, sock) => splitTargetPane(paneId, cwd, dir, focus, sock ?? HERDR_SOCKET),
    paneLayout: (paneId, sock) => paneLayout(paneId, sock ?? HERDR_SOCKET),
    resizePane: (paneId, dir, amount, sock) => resizePane(paneId, dir, amount, sock ?? HERDR_SOCKET),
    getPane: (paneId, sock, timeout) => getPane(paneId, sock ?? HERDR_SOCKET, timeout),
    getAgent: (target, sock, timeout) => getAgent(target, sock ?? HERDR_SOCKET, timeout),
    getPaneProcessInfo: (paneId, sock, timeout) => getPaneProcessInfo(paneId, sock ?? HERDR_SOCKET, timeout),
    startAgent: (paneId, name, kind, args, sock) => startAgent(paneId, name, kind, args, sock ?? HERDR_SOCKET),
    promptAgent: (paneId, text, sock) => submitPanePrompt(paneId, text, sock ?? HERDR_SOCKET),
    readAgent: (paneId, lines, sock) => readAgent(paneId, lines, sock ?? HERDR_SOCKET),
  },
  getSnapshot: () => snapshot,
  getTerminalTitles: () => herdrTerminalTitles,
  refresh,
  scheduleRefresh,
  alertMain,
  now: () => Date.now(),
});

async function refresh(): Promise<void> {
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
  let boards: BoardView[] = [];
  let boardSeats: BoardSeatView[] = [];
  let boardTopics: BoardTopicView[] = [];
  let todoCounts: Record<string, TodoSummaryView> = {};
  let triage: AttentionTriageSnapshot | undefined;
  let peerEdgeCounts: Record<string, PeerEdgeCountSummary> = {};
  let peerHeldExchanges: PeerHeldSummaryView[] = [];
  const health = [...raw.health];
  try {
    const herdrOk = raw.health.some((h) => h.source === "herdr" && h.ok);
    const rows = registry.reconcile(raw.agents, now, herdrOk, {
      verifyAgySession: (input) => agyCliReader.verify(input, now),
    });
    dispatchRuntime.followRotatedSessions();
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
    registry.boards.reconcileSeatAgents(agents, now);
    boards = registry.boards.listBoards();
    boardSeats = registry.boards.listAllSeatViews(agents);
    boardTopics = registry.boards.listAllTopics();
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
    peerEdgeCounts = registry.peerMailbox.workstreamCounts();
    peerHeldExchanges = registry.peerMailbox.listHeldExchanges();
    health.push({ source: "registry", ok: true, error: null, count: agents.length });
  } catch (err) {
    health.push({ source: "registry", ok: false, error: err instanceof Error ? err.message : String(err), count: 0 });
  }
  const merged = mergeAuth(readUsage(now), paneAuth);
  paneAuth = merged.pane;
  const usage = merged.usage;
  const followedMissing = followedUnavailable.length;
  // Synchronous read of cached remote host state (probes run asynchronously off this 5 s loop).
  const remoteInventory = remoteMonitor.isConfigured ? remoteMonitor.getSnapshot(now) : undefined;
  // Detection reads herdr's own status; the snapshot then shows a read-only coordinator as stopped.
  const herdrAgents = agents;
  agents = applyReadOnlyCoordinators(agents, readOnlyCoordinators);
  const next: Snapshot = {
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
    boards,
    boardSeats,
    boardTopics,
    ...(remoteInventory ? { remoteInventory } : {}),
    todoCounts,
    ...(triage ? { triage } : {}),
    peerEdgeCounts,
    ...(peerHeldExchanges.length > 0 ? { peerHeldExchanges } : {}),
  };
  snapshot = next;
  await dispatchRuntime.syncLiveLaunchArgs(next, rawHerdrAgents).catch(() => undefined);
  notifyAuth(next);
  notifyCoordinators(next, now);
  void checkReadOnlyCoordinators(herdrAgents, workstreams, now);
  notificationDispatcher.scheduleSync(next);
  if (raw.health.some((h) => h.source === "herdr" && h.ok)) {
    const tabs = await listTabs(null, HERDR_SOCKET).catch(() => []);
    if (tabs.some((t) => t.label === "workers")) {
      const spaces = await listWorkspaces(HERDR_SOCKET).catch(() => []);
      dispatchRuntime.checkHandStartedWorkers(next, tabs, spaces);
    }
  }
  runBoardSnapshot(next);
  await syncOutboxWatchers(next);
  phoneServer?.broadcast(next);

  // Compare without the timestamp, so clients only get real changes.
  const body = JSON.stringify({
    agents: next.agents,
    health: next.health,
    followedUnavailable,
    workstreams,
    ideas,
    ideaLinks,
    rootFindings,
    boards,
    boardSeats,
    boardTopics,
    remoteInventory: remoteInventorySignature(remoteInventory),
    todoCounts,
    triage: triage ? { revision: triage.revision, totalUnread: triage.totalUnread, totalNew: triage.totalNew } : null,
    peerEdgeCounts,
    peerHeldExchanges,
  });
  if (body === snapshotBody) return;
  snapshotBody = body;
  const event = `data: ${JSON.stringify(next)}\n\n`;
  for (const res of clients) res.write(event);
}

/** Push side of the health check (server/health.ts). State carried between refreshes. */
let workerMemo = new Map<string, WorkerMemo>();
let coordMemo = new Map<string, CoordMemo>();
let workerBatch: Batch = new Map();
const rotationPanes = new RotationPanes();
const deliveringNotices = new Set<string>();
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
function notifyCoordinators(s: Snapshot, now: number): void {
  const wsList = s.workstreams ?? [];
  const places = placeIndex(s.agents, wsList, s.ideas ?? [], s.boardSeats ?? []);
  const refOf = (a: AgentView): string => livePaneOf(a) ?? a.stopped?.paneId ?? a.key;
  const threadRefs = new Set(
    s.agents
      .filter((a) => {
        const k = places.of(a).kind;
        return k === "main" || k === "idea";
      })
      .map((a) => healthRefOf(a, s.agents)),
  );
  const w = workerChanges(workerMemo, s.agents, wsList, s.ideas ?? [], now);
  workerMemo = w.memo;
  const b = idleNoticeEvents(workerBatch, w.events, s.agents, wsList, now, threadRefs);
  workerBatch = b.held;
  for (const [wsId, events] of b.ready) {
    const fresh = w.events.get(wsId) ?? [];
    if (rotationTracker.isRotating(wsId) || deliveringNotices.has(wsId)) {
      workerBatch.set(wsId, { since: now, events });
      if (fresh.length) b.dispatchOnly.set(wsId, fresh);
      continue;
    }
    deliveringNotices.add(wsId);
    void sendWorkerNotice(s, wsId, events, now, fresh)
      .catch((err) => console.error("worker notice failed:", err))
      .finally(() => deliveringNotices.delete(wsId));
  }
  for (const [wsId, events] of b.dispatchOnly) {
    void dispatchRuntime.onWorkerTurnEvents(s, wsId, events, now)
      .catch((err) => console.error("dispatch drain failed:", err));
  }
  for (const [wsId, evs] of w.events) {
    const ws = wsList.find((x) => x.id === wsId);
    for (const e of evs) if (e.kind === "blocked" && ws) void alertMain(s, ws, userAlertText(ws.name, e.ref, `worker${e.label ? ` "${e.label}"` : ""}`));
  }
  const o = coordinatorChanges(coordMemo, s.agents, wsList, now);
  coordMemo = o.memo;
  for (const e of o.events) {
    if (rotationTracker.isRotating(e.ws.id)) continue;
    const ref = refOf(e.coordinator);
    if (e.kind === "blocked") void alertMain(s, e.ws, userAlertText(e.ws.name, ref, "the coordinator"));
    else void reviveCoordinator(s, e.ws, e.coordinator, e.revive, ref);
  }
  checkCoordinatorRotations(s, now);
}

/** Auto-rotates idle coordinators that cross context-token, wake, or age thresholds. */
function checkCoordinatorRotations(s: Snapshot, now: number): void {
  const wsList = s.workstreams ?? [];
  for (const ws of wsList) {
    if (!ws.coordinatorId || !rotationTracker.getConfig().enabled || deliveringNotices.has(ws.id)) continue;
    if (startingCoordinators.has(ws.id) || rotationTracker.isRotating(ws.id)) continue;
    const orch = s.agents.find((a) => a.id === ws.coordinatorId);
    if (!orch || !livePaneOf(orch) || orch.stopped || orch.status !== "idle") continue;
    const row = registry.get(orch.id);
    const check = rotationTracker.evaluate({
      wsId: ws.id,
      orch,
      now,
      createdAt: row?.created_at ?? null,
      hasPendingNotice: workerBatch.has(ws.id),
    });
    if (!check.rotate) continue;
    console.log(`auto-rotating coordinator of "${ws.name}" (${livePaneOf(orch)}): ${check.reason}`);
    void rotateCoordinator(ws.id, { reason: check.reason, automatic: true }).catch((err) =>
      console.error(`auto-rotate coordinator for "${ws.name}" failed:`, err instanceof Error ? err.message : err),
    );
  }
}

/** Provider -> sign-in problem seen in a worker pane (cleared by a later good usage reading). */
let paneAuth: PaneAuth = new Map();
let authAlerted = new Set<string>();

/** Alerts the user once per provider and episode: Main of every workstream whose coordinator has a worker on it. */
function notifyAuth(s: Snapshot): void {
  const r = authAlerts(authAlerted, s.usage ?? []);
  authAlerted = r.alerted;
  const wsList = s.workstreams ?? [];
  const places = placeIndex(s.agents, wsList, s.ideas ?? [], s.boardSeats ?? []);
  for (const { provider, reason } of r.alerts) {
    const text = authAlertText(provider, reason);
    const targets = wsList.filter((ws) => places.members(ws.id).some((a) => a.id !== ws.coordinatorId && providerOfKind(a.kind) === provider));
    if (targets.length === 0) console.error(`sign-in needed, no workstream to tell: ${text}`);
    for (const ws of targets) void alertMain(s, ws, text);
  }
}

async function sendWorkerNotice(s: Snapshot, wsId: string, events: WorkerEvent[], now: number, fresh: WorkerEvent[]): Promise<void> {
  const ws = (s.workstreams ?? []).find((x) => x.id === wsId);
  const orch = ws?.coordinatorId ? s.agents.find((a) => a.id === ws.coordinatorId) : undefined;
  const orchPane = orch ? livePaneOf(orch) : null;
  if (!orch || !orchPane || orch.stopped || orch.status === "stopped") return; // coordinatorChanges handles a stopped coordinator.
  const tails = new Map<string, string>();
  const auth = new Map<string, { provider: string; reason: string }>();
  for (const e of events) {
    const tail = await readAgent(e.ref, TAIL_LINES, HERDR_SOCKET).catch(() => null);
    if (!tail) continue;
    if (e.kind === "finished") tails.set(e.ref, tail);
    const reason = authErrorIn(tail);
    const provider = providerOfKind(s.agents.find((a) => livePaneOf(a) === e.ref)?.kind ?? "");
    if (reason && provider) {
      auth.set(e.ref, { provider, reason });
      paneAuth.set(provider, { reason, at: now });
    }
  }
  const freshUsage = mergeAuth(s.usage ?? [], paneAuth);
  paneAuth = freshUsage.pane;
  // Held notices can arrive after their worker's slot has already been reused.
  if (fresh.length) {
    void dispatchRuntime.onWorkerTurnEvents({ ...s, usage: freshUsage.usage }, wsId, fresh, now, tails)
      .catch((err) => console.error("dispatch drain failed:", err));
  }
  const text = noticeText(events, tails, auth);
  const log = (outcome: "submitted" | "error", error: string | null) =>
    registry.logMessage({ from_agent_id: null, to_agent_id: orch.id, text, sent_at: now, via: "am", outcome, error });
  if (orch.status === "blocked") return void log("error", "the coordinator is blocked at an approval or a question; worker notice not typed");
  await promptAgent(orchPane, text, HERDR_SOCKET)
    .then(() => {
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
    const base = resumeArgs(orch.kind, sid);
    const args = base ? [...base, ...compactArgs(orch.kind, roleDefaults.coordinator[orch.kind as RoleKind]?.compactAt)] : null;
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

async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const method = req.method ?? "GET";
  // Changes need the token in the Authorization header. A cross-site page cannot set that header
  // without a CORS preflight, which this server never approves.
  const given = method === "GET" ? tokenFromRequest(req.headers.authorization, url) : tokenFromRequest(req.headers.authorization, new URL("http://x/"));
  if (!tokenMatches(token, given)) {
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }
  if (method === "GET" && url.pathname === "/api/snapshot") {
    sendJson(res, 200, snapshot);
    return;
  }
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
  if (method === "GET" && url.pathname === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
    clients.add(res);
    req.on("close", () => clients.delete(res));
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
  if (await handleBoardRoute(boardRouteContext(), req, res, url, method)) return;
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

function actionContext(): BoardActionContext {
  return {
    registry,
    boardStore: registry.boards,
    agents: snapshot.agents,
    parentOf: parentMap(),
    prompt: (paneId, text) => submitPanePrompt(paneId, text, HERDR_SOCKET),
    queueCodexNotice,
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
    boardSeats: snapshot.boardSeats ?? [],
    usage: snapshot.usage,
    launchArgsByPane: dispatchRuntime.liveLaunchArgs(),
    tierDefaultsConfigured: Object.values(roleDefaults.executor).some((byKind) => Object.keys(byKind).length > 0),
    dispatchWorker: (input) => dispatchRuntime.dispatchFromAction(input),
    queuedReviewWork: ws => dispatchRuntime.queue.list(ws).map(({ request, enqueuedAt }) => ({ label: request.label, brief: request.brief, at: enqueuedAt })),
    isDispatchedWorker: (agentId) => dispatchRuntime.isDispatchedWorker(agentId),
    onHandStartedAssign: ({ ws, agent, label }) =>
      dispatchRuntime.alertHandStartedAssign({ snapshot, ws, agent, label }),
  };
}

function boardFlowContext(): BoardFlowContext {
  return {
    registry,
    store: registry.boards,
    snapshot,
    herdrSocket: HERDR_SOCKET,
    promptAgent: (paneId, text) => submitPanePrompt(paneId, text, HERDR_SOCKET),
    readAgent: (paneId, lines) => readAgent(paneId, lines, HERDR_SOCKET),
    listAgents: () => listAgents(HERDR_SOCKET),
    startAgent: (paneId, name, kind, args) => startAgent(paneId, name, kind, args, HERDR_SOCKET),
    refresh,
    scheduleRefresh,
    now: () => Date.now(),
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
      boardSeats: snapshot.boardSeats,
    }),
    sendJson,
    readJson,
  };
}

function boardRouteContext(): BoardRouteContext {
  return {
    actionContext,
    flowContext: boardFlowContext,
    flow: {
      onUserBoardMessage,
      onSeatBoardReply,
      synthesizeTopic,
      startBoardSeat,
      reviveBoardSeat,
      interruptTopic,
    },
    refresh,
    scheduleRefresh,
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
    refresh,
    sendJson,
    readJson,
  };
}

function peerMailboxRouteContext(): PeerMailboxRouteContext {
  return {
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

let boardSnapshotRunning = false;
let boardSnapshotQueued: Snapshot | null = null;

function runBoardSnapshot(s: Snapshot): void {
  if (boardSnapshotRunning) {
    boardSnapshotQueued = s;
    return;
  }
  boardSnapshotRunning = true;
  void onBoardSnapshot(boardFlowContext(), s)
    .catch((err) => console.error("board onBoardSnapshot failed:", err))
    .finally(() => {
      boardSnapshotRunning = false;
      const next = boardSnapshotQueued;
      boardSnapshotQueued = null;
      if (next) runBoardSnapshot(next);
    });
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
      if (!isPeek) registry.markRead(rows.map((r) => r.id));
      const { messages, text } = formatInboxPickup(rows, snapshot.agents, registry.peerMailbox);
      let contextHeader = "";
      // Ordinary inbox readers and older hooks ignore this field and must not consume it.
      // Also skip agy-app, whose PreInvocation hook would render it as a visible user bubble.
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
      const out = await ideaAction(actionContext(), body);
      await refresh();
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
    if (ws && method === "PATCH") {
      const patch: { name?: unknown; mainAgentId?: string | null } = {};
      if ("name" in body) patch.name = body.name;
      if ("mainAgentId" in body) patch.mainAgentId = body.mainAgentId as string | null;
      if ("coordinatorId" in body || "orchestratorId" in body) {
        if ("coordinatorId" in body && "orchestratorId" in body && body.coordinatorId !== body.orchestratorId) {
          throw new RegistryError(400, "conflicting coordinator IDs");
        }
        const id = "coordinatorId" in body ? body.coordinatorId : body.orchestratorId;
        if (rotationTracker.isRotating(ws[1]!)) throw new RegistryError(409, "coordinator handoff is in progress");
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
  const kind = coordinatorHerdrKind(product);
  if (!kind) throw new RegistryError(400, "kind must be claude, codex or agy-cli");
  const ws = (snapshot.workstreams ?? []).find((w) => w.id === wsId);
  if (!ws) throw new RegistryError(404, "unknown workstream");
  const members = places().members(wsId);
  const main = snapshot.agents.find((a) => a.id === ws.mainId) ?? null;
  // "The" coordinator: one per workstream. A running herdr one blocks a new start; a stopped one or one
  // in a desktop app (no herdr route) is replaced.
  const current = snapshot.agents.find((a) => a.id && a.id === ws.coordinatorId);
  if (current && livePaneOf(current) && !current.stopped && current.status !== "stopped") throw new RegistryError(409, `this workstream already has a coordinator: ${current.title}`);
  if (rotationTracker.isRotating(wsId) || startingCoordinators.has(wsId)) throw new RegistryError(409, "a coordinator for this workstream is starting already");
  startingCoordinators.add(wsId);
  const previous = previousCoordinatorOf(current);
  try {
    return await startCoordinatorIn(ws, kind, members, main, previous);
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
  createWorkspacePane: (cwd, label, env, tabLabel) =>
    createWorkspacePane(cwd, label, HERDR_SOCKET, env, tabLabel ?? COORDINATOR_TAB_LABEL),
});

async function startCoordinatorIn(
  ws: WorkstreamView,
  kind: string,
  members: AgentView[],
  main: AgentView | null,
  previous: PreviousCoordinator | null,
): Promise<string> {
  const cwd = main?.projects[0] ?? members.find((a) => a.projects[0])?.projects[0] ?? null;
  // Never the workspace's focused tab (often "workers"): the previous coordinator's pane or the coordinator tab.
  // A reused pane or moved-from bare shell can still hold the previous coordinator's herdr name: retry with a suffix.
  const { pane, where, name } = await placeAndStartCoordinator(
    {
      ...coordinatorPaneOps,
      startAgent: (paneId, candidate) =>
        startAgent(paneId, candidate, kind, coordinatorLaunchArgs(roleDefaults, kind), HERDR_SOCKET),
    },
    {
      workspaceId: mainWorkspace(members),
      workspaceName: ws.name,
      cwd,
      kind,
      env: coordinatorPaneEnv(roleDefaults, kind),
      previous,
      baseName: roleAgentName("coord", ws.name),
    },
  );
  // Store it on the workstream once the registry knows the new agent (it appears on the next scan).
  let stored = false;
  for (let i = 0; i < 10 && !stored; i++) {
    await refresh();
    const agent = snapshot.agents.find((a) => livePaneOf(a) === pane && a.id && a.kind === kind && a.herdr?.name === name);
    if (agent) {
      registry.setCoordinator(ws.id, agent.id);
      stored = true;
    } else await new Promise((r) => setTimeout(r, 500));
  }
  // agent.start may return while the named agent is still launching. Keep its binding during this wait.
  await waitForAgentReady(pane, { expectedKind: kind, expectedName: name, socketPath: HERDR_SOCKET });
  await promptAgent(
    pane,
    `You are the coordinator of the workstream "${ws.name}" in the Agent Manager, in herdr pane ${pane}. Coordinate its agents using the agent-manager skill: read its coordinator.md (dispatch and idea map). ` +
      `Resolve the current idea link before dispatch, delegate execution to the linked agent or an assigned worker, ` +
      `manage dependencies and blockers, and relay results to Main. Run the every-wake procedure in coordinator.md, then list the idea map and wait for instructions.`,
    HERDR_SOCKET,
  );
  await focusAgent(pane, HERDR_SOCKET);
  await raiseHerdrTerminal().catch(() => null);
  await refresh();
  const startedOrch = snapshot.agents.find((a) => livePaneOf(a) === pane && a.id && a.kind === kind && a.herdr?.name === name);
  if (startedOrch) rotationTracker.observe(ws.id, startedOrch.id, Date.now());
  return `started a ${kind === "agy" ? "agy-cli" : kind} coordinator in ${where} (${pane})${stored ? "" : "; it is not stored on the workstream yet: set it in the root idea's panel"}`;
}

function workstreamWorkersForHandoff(wsId: string): CoordinatorHandoffWorker[] {
  const idx = places();
  const ideasById = new Map((snapshot.ideas ?? []).map((i) => [i.id, i]));
  const out: CoordinatorHandoffWorker[] = [];
  for (const a of idx.members(wsId)) {
    if (a.stopped) continue;
    const p = idx.of(a);
    if (p.kind !== "worker") continue;
    const ideaName = p.idea ? (ideasById.get(p.idea)?.name ?? null) : null;
    out.push({
      ref: livePaneOf(a) ?? a.key,
      label: p.label ?? a.title,
      status: a.status,
      ideaName,
      task: a.task?.text ?? null,
    });
  }
  return out;
}

/**
 * Rotates a workstream's live herdr coordinator in place: builds a zero-LLM-cost SQLite handoff,
 * resets the pane to a bare shell, starts a fresh session with role defaults, rebinds coordinator_id,
 * and sends the handoff boot prompt. Refuses while working or blocked.
 */
async function rotateCoordinator(
  wsId: string,
  opts: { reason?: string; automatic?: boolean } = {},
): Promise<{ rotated: string; pane: string; reason: string; handoffLines: number }> {
  const ws = (snapshot.workstreams ?? []).find((w) => w.id === wsId);
  if (!ws) throw new RegistryError(404, "unknown workstream");
  const current = ws.coordinatorId ? snapshot.agents.find((a) => a.id === ws.coordinatorId) : undefined;
  const pane = current ? livePaneOf(current) : null;
  if (!current || !pane || current.stopped) {
    throw new RegistryError(409, "no live herdr coordinator to rotate");
  }
  if (current.status !== "idle" && current.status !== "done") {
    throw new RegistryError(409, `coordinator is currently ${current.status}; wait until idle before rotating`);
  }
  const kind = coordinatorHerdrKind(current.kind);
  if (!kind) throw new RegistryError(400, `unsupported coordinator kind: ${current.kind}`);
  if (registry.getWorkstream(wsId)?.coordinator_id !== current.id) throw new RegistryError(409, "coordinator binding changed");
  if (workerBatch.has(wsId) || deliveringNotices.has(wsId)) throw new RegistryError(409, "worker notice pending");
  if (startingCoordinators.has(wsId) || rotationTracker.isRotating(wsId)) {
    throw new RegistryError(409, "coordinator start or rotation already in flight");
  }

  rotationPanes.begin(pane);
  rotationTracker.beginRotation(wsId);
  let newAgentId: string | null = null;
  const reason = opts.reason?.trim() || (opts.automatic ? "automatic rotation" : "manual rotation");
  try {
    const wsIdeas = (snapshot.ideas ?? []).filter((i) => i.workstreamId === ws.id);
    const workers = workstreamWorkersForHandoff(ws.id);
    const orchMsgs = registry.messagesTo(current.id, 10);
    const mainMsgs = ws.mainId ? registry.messagesTo(ws.mainId, 10).filter((m) => m.from_agent_id === current.id) : [];
    const recentMessages = [...orchMsgs, ...mainMsgs]
      .filter((m) => m.outcome !== "error" && !m.text.startsWith("[Agent Manager] worker status:"))
      .sort((a, b) => a.sent_at - b.sent_at)
      .slice(-3);

    const handoffText = buildCoordinatorHandoff({
      workstreamName: ws.name,
      reason,
      rootFinding: snapshot.rootFindings?.[ws.id] ?? null,
      ideas: wsIdeas,
      workers,
      recentMessages,
      mainId: ws.mainId,
    });

    const previous = captureCoordinatorSession(current, ws.name, codexThreadNames(), snapshot.agents);
    const ownsPrevious = () => registry.getWorkstream(wsId)?.coordinator_id === previous.previousId &&
      stillOwnsPreviousSession(previous, registry.get(previous.previousId));
    await replaceCoordinatorSession(previous, {
      listAgents: () => listAgents(HERDR_SOCKET),
      codexNames: codexThreadNames,
      ownsPrevious,
      resetOptions: { getPaneProcessInfo, socketPath: HERDR_SOCKET },
      recover: (identity) => restoreAfterFailedRotation(ws.id, identity),
      replace: async () => {
        await refresh(); // Observe the shell before the next launch can reuse its pane.
        const name = await startWorkerWithRetries(
          (candidate) => {
            if (!ownsPrevious()) throw new RegistryError(409, "coordinator binding changed");
            return startAgent(pane, candidate, kind, coordinatorLaunchArgs(roleDefaults, kind), HERDR_SOCKET);
          },
          previous.baseName,
          pane,
        );

        const bootPrompt =
          `You are the coordinator of the workstream "${ws.name}" in the Agent Manager, in herdr pane ${pane}. ` +
          `Coordinate its agents using the agent-manager skill: read its coordinator.md (dispatch and idea map). ` +
          `Run the every-wake procedure in coordinator.md, then op:list and wait for instructions.\n\n${handoffText}`;
        await finishRotation({
          previousId: current.id,
          ready: async () => { await waitForAgentReady(pane, { expectedKind: kind, expectedName: name, socketPath: HERDR_SOCKET }); },
          findReplacement: async () => {
            await refresh();
            const agent = snapshot.agents.find((a) => livePaneOf(a) === pane && a.kind === current.kind && a.herdr?.name === name);
            if (!agent || agent.id === current.id || registry.get(agent.id)?.ended_at !== null) return null;
            const live = await getAgent(pane, HERDR_SOCKET);
            if (live?.name !== name || live.agent !== kind || !live.interactive_ready || live.launch_pending ||
                (live.agent_status !== "idle" && live.agent_status !== "done")) return null;
            // A new Codex thread can be unnamed until its boot prompt. Herdr's raw daemon ID
            // cannot identify it. Use the verified launch name and row, checking any resolved thread.
            const sid = kind === "codex"
              ? restorableSession(herdrAgentToView(live), codexThreadNames(), snapshot.agents)
              : live.agent_session?.value;
            if (sid === previous.sid || agent.session?.id === previous.sid) return null;
            if (kind === "codex") {
              if (agent.session?.id && sid !== agent.session.id) return null;
            } else if (sid && sid !== agent.herdr?.agentSession) return null;
            return agent.id;
          },
          bind: (id) => {
            if (registry.getWorkstream(ws.id)?.coordinator_id !== current.id) throw new RegistryError(409, "coordinator binding changed");
            registry.setCoordinator(ws.id, id);
            newAgentId = id;
          },
          boot: async (id) => {
            // The boot prompt can immediately call whoami. Publish the new binding before submission.
            const entry = snapshot.workstreams?.find((w) => w.id === ws.id);
            if (entry) entry.coordinatorId = entry.orchestratorId = id;
            const log = (outcome: "submitted" | "error", error: string | null) =>
              registry.logMessage({ from_agent_id: null, to_agent_id: id, text: bootPrompt, sent_at: Date.now(), via: "am", outcome, error });
            try {
              await promptAgent(pane, bootPrompt, HERDR_SOCKET);
            } catch (err) {
              log("error", err instanceof Error ? err.message : String(err));
              throw err;
            }
            log("submitted", null);
          },
          pause: () => new Promise((resolve) => setTimeout(resolve, 500)),
        });
        await refresh();
      },
    });
    return {
      rotated: `rotated ${kind === "agy" ? "agy-cli" : kind} coordinator in ${pane} (${reason})`,
      pane,
      reason,
      handoffLines: handoffText.split("\n").length,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    void alertMain(snapshot, ws, `[Agent Manager] Coordinator rotation in ${pane} failed: ${detail}. Inspect the pane before retrying.`);
    if (err instanceof HerdrError) throw new RegistryError(502, `herdr could not finish coordinator rotation: ${detail}`);
    if (err instanceof RegistryError) throw new RegistryError(err.status, detail);
    throw err;
  } finally {
    rotationPanes.end(pane);
    rotationTracker.endRotation(wsId, newAgentId, Date.now());
  }
}

/**
 * After a rotation reset the pane but started no verified fresh coordinator: resumes the previous
 * session in the same pane (same kind) when the pane is a bare shell and the session was verified
 * before the reset. Keeps or rebinds coordinator_id to the resumed agent. Returns a note for the alert.
 */
async function restoreAfterFailedRotation(wsId: string, previous: CoordinatorSession): Promise<string> {
  const { kind, sid } = previous;
  const args = [...previous.args, ...compactArgs(kind, roleDefaults.coordinator[kind as RoleKind]?.compactAt)];
  const result = await restoreAndRebindCoordinator(
    {
      codexThreadLoaded,
      getAgent: (p) => getAgent(p, HERDR_SOCKET),
      foregroundPrograms,
      startAgent: (p, name, k, a) => {
        if (!stillOwnsPreviousSession(previous, registry.get(previous.previousId))) {
          throw new Error("the previous coordinator's pane, session or launch name changed");
        }
        return startAgent(p, name, k, a, HERDR_SOCKET);
      },
      waitReady: async (p, k, name) => { await waitForAgentReady(p, { expectedKind: k, expectedName: name, socketPath: HERDR_SOCKET }); },
      getCoordinatorId: () => registry.getWorkstream(wsId)?.coordinator_id ?? null,
      refresh: async () => {
        await refresh();
        // A retained registry session can lag a pane switch, especially on the shared Codex daemon.
        return snapshot.agents.filter((a) => livePaneOf(a) === previous.pane &&
          restorableSession(a, codexThreadNames(), snapshot.agents) === sid);
      },
      setCoordinator: (agentId) => {
        registry.setCoordinator(wsId, agentId);
        const entry = snapshot.workstreams?.find((w) => w.id === wsId);
        if (entry) entry.coordinatorId = entry.orchestratorId = agentId;
      },
      pause: () => new Promise((r) => setTimeout(r, 500)),
      maxRefreshAttempts: 10,
    },
    { ...previous, args },
  );
  return result.note;
}

/** Builds a 1-click copyable markdown handoff for rotating a workstream's Main chat. */
function mainHandoffForWorkstream(wsId: string): MainHandoffResult {
  const ws = (snapshot.workstreams ?? []).find((w) => w.id === wsId);
  if (!ws) throw new RegistryError(404, "unknown workstream");
  const main = ws.mainId ? (snapshot.agents.find((a) => a.id === ws.mainId) ?? null) : null;
  const orch = ws.coordinatorId ? (snapshot.agents.find((a) => a.id === ws.coordinatorId) ?? null) : null;
  const wsIdeas = (snapshot.ideas ?? []).filter((i) => i.workstreamId === ws.id);
  const todos = registry.todos.listWorkstreamTodos(ws.id).todos;
  const workers = workstreamWorkersForHandoff(ws.id);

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
  return placeIndex(snapshot.agents, snapshot.workstreams ?? [], snapshot.ideas ?? [], snapshot.boardSeats ?? []);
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
  const target = openTarget(agent, new Map(snapshot.agents.map((a) => [a.key, a])));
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
outboxWatcher.start();
remoteMonitor.start();
transcriptIndexer.start(4000, scheduleRefresh);
notificationDispatcher.start();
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
    outboxWatcher.stop();
    remoteMonitor.stop();
    transcriptIndexer.stop();
    void phoneServer?.close();
    notificationDispatcher.stop();
    server.close();
    registry.close();
    process.exit(0);
  });
}
