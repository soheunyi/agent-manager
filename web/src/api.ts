import type { HubMapView, MapEdit } from "../../shared/hubMap.ts";
import type { HubChatChoices, HubChatConnectRequest, HubChatLinkView } from "../../shared/hubChats.ts";
import type { IdeaCanvasSaveRequest, IdeaCanvasView } from "../../shared/ideaCanvas.ts";
import type { AtlasChoices, AtlasLinkRequest, AtlasLinks, AtlasMapSaved, AtlasMapSaveRequest, AtlasSource, AtlasSourceRequest, AtlasView } from "../../shared/projectAtlas.ts";
import type {
  AgentPatch,
  AttentionTriageSnapshot,
  EdgeActivityResponse,
  ExperimentLogMetricsResponse,
  ExperimentLogSourceView,
  ExperimentLogTailResponse,
  FindingView,
  IdeaDetail,
  IdeaLinkView,
  MarkReadRequest,
  MarkReadResponse,
  MessageDetailView,
  MessageView,
  PeerEdgeMarkReadRequest,
  PeerEdgeMarkReadResponse,
  PeerExchangeContinueRequest,
  PeerExchangeContinueResponse,
  PhoneCredentialCreateRequest,
  PhoneCredentialCreateResponse,
  PhoneCredentialRevokeResponse,
  PhoneStatusView,
  NotificationChannel,
  NotificationDeliveriesResponse,
  NotificationDeliveryStatus,
  NotificationStatusView,
  PromptRequest,
  RegisterExperimentLogRequest,
  RemoteInventorySnapshot,
  RouterFindRequest,
  RouterFindResponse,
  RouterSendRequest,
  RouterSendResponse,
  RouterStatusResponse,
  Snapshot,
  TodoCreateRequest,
  TodoDeleteRequest,
  TodoMoveRequest,
  TodoPatchRequest,
  TodoUndoRequest,
  TodoUndoResult,
  TodoView,
  TranscriptHistoryResponse,
  TranscriptSearchResponse,
  WorkstreamPeerEdgesResponse,
  WorkstreamExperimentLogsResponse,
  WorkstreamTodosView,
} from "../../shared/types.ts";
import { isSnapshotDeltaPatch, resolveWireFrame, type StreamWireFrame, type WireFrame } from "../../shared/wireFrame.ts";
import type { TimelineResponse } from "../../shared/timeline.ts";
import { getRuntimeFixture } from "./fixtureMode.ts";

let token: string | null = null;

function normalizeLegacySnapshotFields(snapshot: Snapshot): Snapshot {
  const legacy = snapshot.workstreams?.some((ws) => "orchestratorId" in ws && !("coordinatorId" in ws));
  if (legacy) {
    for (const ws of snapshot.workstreams ?? []) {
      if (!("coordinatorId" in ws)) ws.coordinatorId = ws.orchestratorId;
    }
  }
  for (const agent of snapshot.agents) {
    if ((agent.role as unknown) === "orchestrator") agent.role = "coordinator";
  }
  return snapshot;
}

/** A rebuilt UI can connect to the previous server until its next restart. */
export function readWireSnapshot(data: string): Snapshot {
  return normalizeLegacySnapshotFields(JSON.parse(data) as Snapshot);
}

/**
 * Reads one SSE frame (full snapshot, `triageOmitted` frame, or `SnapshotDeltaPatch` frame).
 * Returns null when the page cannot resolve the frame (gap or mismatch) and must reconnect.
 */
export function applyWireFrame(data: string, previous: Snapshot | null): Snapshot | null {
  const parsed = JSON.parse(data) as StreamWireFrame;
  if (isSnapshotDeltaPatch(parsed)) {
    if (parsed.agentsUpsert) {
      for (const agent of parsed.agentsUpsert) {
        if ((agent.role as unknown) === "orchestrator") agent.role = "coordinator";
      }
    }
    const wsList = parsed.set?.workstreams;
    if (Array.isArray(wsList) && wsList.some((ws) => "orchestratorId" in ws && !("coordinatorId" in ws))) {
      for (const ws of wsList) {
        if (!("coordinatorId" in ws)) ws.coordinatorId = ws.orchestratorId;
      }
    }
    return resolveWireFrame(parsed, previous);
  }
  return resolveWireFrame(normalizeLegacySnapshotFields(parsed) as WireFrame, previous);
}

export function setToken(t: string | null): void {
  token = t;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const fixture = getRuntimeFixture();
  if (fixture.active) {
    if (!fixture.store) {
      throw new Error(fixture.error ?? "Fixture mode failed closed: live API calls are disabled.");
    }
    return fixture.store.request<T>(method, path, body);
  }
  const headers: Record<string, string> = { authorization: `Bearer ${token ?? ""}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw Object.assign(new Error(data.error ?? `request failed (${res.status})`), { status: res.status });
  return data;
}

export function loadIdeaCanvas(workstreamId: string): Promise<IdeaCanvasView> {
  return request("GET", `/api/workstreams/${workstreamId}/canvas`);
}

export function saveIdeaCanvas(workstreamId: string, body: IdeaCanvasSaveRequest): Promise<IdeaCanvasView> {
  return request("PUT", `/api/workstreams/${workstreamId}/canvas`, body);
}

const atlasPath = (ws: string, rest = ""): string => `/api/atlas/${encodeURIComponent(ws)}${rest}`;

export function loadAtlas(ws: string): Promise<AtlasView> {
  return request("GET", atlasPath(ws));
}

/** Folders to choose from. Nothing in them is read. */
export function atlasChoices(ws: string): Promise<AtlasChoices> {
  return request("GET", atlasPath(ws, "/choices"));
}

/** Null forgets the project. No file of it changes. */
export function chooseAtlasProject(ws: string, root: string | null): Promise<AtlasView> {
  return root === null ? request("DELETE", atlasPath(ws, "/project")) : request("PUT", atlasPath(ws, "/project"), { root });
}

export function saveAtlasMap(ws: string, body: AtlasMapSaveRequest): Promise<AtlasMapSaved> {
  return request("PUT", atlasPath(ws, "/map"), body);
}

export function linkAtlasNote(ws: string, body: AtlasLinkRequest): Promise<AtlasLinks> {
  return request("PUT", atlasPath(ws, "/links"), body);
}

export function readAtlasSource(ws: string, { root, path, from }: AtlasSourceRequest): Promise<AtlasSource> {
  return request("GET", atlasPath(ws, `/source?root=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}${from ? `&from=${from}` : ""}`));
}

export function openAtlasSource(ws: string, body: AtlasSourceRequest): Promise<{ result: "opened" | "revealed" | "missing" }> {
  return request("POST", atlasPath(ws, "/source/open"), body);
}

export function loadHubMap(ws: string, change?: { revision: string; edit: MapEdit }): Promise<HubMapView> {
  return request(change ? "POST" : "GET", `/api/workstreams/${encodeURIComponent(ws)}/hub-map`, change);
}

/** Asks the hub now, so it can take a few seconds. */
export function loadHubChats(): Promise<HubChatChoices> {
  return request("GET", "/api/hub-chats");
}

export function connectHubChat(ideaId: string, body: HubChatConnectRequest): Promise<HubChatLinkView> {
  return request("PUT", `/api/ideas/${ideaId}/hub-chat`, body);
}

export function disconnectHubChat(ideaId: string, linkId: string): Promise<unknown> {
  return request("DELETE", `/api/ideas/${ideaId}/hub-chat?link=${linkId}`);
}

export function patchAgent(id: string, patch: AgentPatch): Promise<unknown> {
  return request("PATCH", `/api/agents/${id}`, patch);
}

export function readOutput(id: string, lines = 150): Promise<{ text: string }> {
  return request("GET", `/api/agents/${id}/output?lines=${lines}`);
}

export function listMessages(id: string): Promise<MessageView[]> {
  return request("GET", `/api/agents/${id}/messages`);
}

/** One message by number, read only (it stays queued for its recipient). */
export function getMessage(id: number): Promise<MessageDetailView> {
  return request("GET", `/api/messages/${id}`);
}

/** Shows a file of this computer in its app, or in Finder when opening it could run something. `agent` wrote the link. */
export function openFile(path: string, agent: string | null): Promise<{ result: "opened" | "revealed" | "missing" }> {
  return request("POST", "/api/open-file", { path, ...(agent ? { agent } : {}) });
}

/** Opens the agent in herdr or in its app. Returns a short description of what was opened. */
export function openAgent(id: string): Promise<{ opened: string }> {
  return request("POST", `/api/agents/${id}/open`);
}

export function sendPrompt(id: string, text: string): Promise<MessageView> {
  const body: PromptRequest = { text };
  return request("POST", `/api/agents/${id}/prompt`, body);
}

/** Status changes of the agents in the current snapshot over the last `hours` hours. */
export function readTimeline(hours: number): Promise<TimelineResponse> {
  return request("GET", `/api/timeline?hours=${hours}`);
}

/** Creates a named workstream; with mainAgentId that thread joins it as Main. */
export function createWorkstream(name: string, mainAgentId: string | null): Promise<{ id: string; name: string }> {
  return request("POST", "/api/workstreams", { name, mainAgentId });
}

/** Renames a workstream or sets its Main thread. */
export function patchWorkstream(id: string, patch: { name?: string; mainAgentId?: string | null }): Promise<unknown> {
  return request("PATCH", `/api/workstreams/${id}`, patch);
}

export function deleteWorkstream(id: string): Promise<unknown> {
  return request("DELETE", `/api/workstreams/${id}`);
}

/** Adds a top-level thread to a workstream (moving it from another one). */
export function addWorkstreamThread(id: string, agentId: string): Promise<unknown> {
  return request("POST", `/api/workstreams/${id}/threads`, { agentId });
}

export function removeWorkstreamThread(id: string, agentId: string): Promise<unknown> {
  return request("DELETE", `/api/workstreams/${id}/threads/${agentId}`);
}

// Idea map (4.14). `parent` and `id` may be a workstream ID for the workstream's root idea.

export function createIdea(parent: string, name: string, description = ""): Promise<{ id: string }> {
  return request("POST", "/api/ideas", { parent, name, description });
}

export function patchIdea(id: string, patch: { name?: string; description?: string; status?: string }): Promise<unknown> {
  return request("PATCH", `/api/ideas/${id}`, patch);
}

export function deleteIdea(id: string): Promise<unknown> {
  return request("DELETE", `/api/ideas/${id}`);
}

/** `expect`: the pending change the page showed; the server refuses if it changed since. */
export function resolveIdea(id: string, accept: boolean, expect?: string): Promise<unknown> {
  return request("POST", `/api/ideas/${id}/resolve`, { accept, expect });
}

export function ideaFindings(id: string): Promise<FindingView[]> {
  return request("GET", `/api/ideas/${id}/findings`);
}

export interface MainHandoffResponse {
  workstreamId: string;
  workstreamName: string;
  mainTitle: string | null;
  handoff: string;
  turnCount: number;
  generatedAt: number;
}

export function getMainHandoff(workstreamId: string): Promise<MainHandoffResponse> {
  return request("GET", `/api/workstreams/${workstreamId}/main-handoff`);
}

/** One idea's details, with the proposal's reason and plan. */
export function getIdea(id: string): Promise<IdeaDetail> {
  return request("GET", `/api/ideas/${id}`);
}

// Canonical undirected collab links (M5a).

export function listIdeaLinks(workstreamId?: string): Promise<IdeaLinkView[]> {
  const qs = workstreamId ? `?workstreamId=${encodeURIComponent(workstreamId)}` : "";
  return request("GET", `/api/idea-links${qs}`);
}

export function createIdeaLink(
  ideaA: string,
  ideaB: string,
  rationale?: string,
): Promise<{ link: IdeaLinkView; created: boolean }> {
  return request("POST", "/api/idea-links", { ideaA, ideaB, ...(rationale ? { rationale } : {}) });
}

export function approveIdeaLink(id: string, expectedRevision?: number): Promise<IdeaLinkView> {
  return request("POST", `/api/idea-links/${id}/approve`, expectedRevision === undefined ? {} : { expectedRevision });
}

export function revokeIdeaLink(id: string, expectedRevision?: number): Promise<IdeaLinkView> {
  return request("POST", `/api/idea-links/${id}/revoke`, expectedRevision === undefined ? {} : { expectedRevision });
}

export function deleteIdeaLink(id: string, expectedRevision: number): Promise<{ id: string }> {
  return request("DELETE", `/api/idea-links/${id}`, { expectedRevision });
}

// M5b: Passive peer mailbox & Edge Activity (human read cursor independent of agent inbox).

export function listWorkstreamPeerEdges(workstreamId: string): Promise<WorkstreamPeerEdgesResponse> {
  return request("GET", `/api/workstreams/${encodeURIComponent(workstreamId)}/peer-edges`);
}

export function getPeerEdgeActivity(
  edgeKey: string,
  workstreamId?: string,
  limit?: number,
  held?: string,
): Promise<EdgeActivityResponse> {
  const params = new URLSearchParams();
  if (workstreamId) params.set("workstreamId", workstreamId);
  if (held) params.set("held", held);
  if (limit !== undefined) params.set("limit", String(limit));
  const qs = params.toString();
  return request("GET", `/api/peer-edges/${encodeURIComponent(edgeKey)}/activity${qs ? `?${qs}` : ""}`);
}

export function markPeerEdgeRead(
  edgeKey: string,
  body: PeerEdgeMarkReadRequest = {},
): Promise<PeerEdgeMarkReadResponse> {
  return request("POST", `/api/peer-edges/${encodeURIComponent(edgeKey)}/mark-read`, body);
}

/** Minimal displayed held row shape shared by Idea Map (`PeerHeldSummaryView`) and Edge Activity (`PeerExchangeView`). */
export interface HeldContinueTarget {
  id: string;
  exchangeId?: string | null;
  pausedRevision?: number | null;
}

/**
 * M5c: Authenticated human Continue bound to a specific held auto-wake peer exchange row
 * (`held.id` / `ex.id`) with optimistic `expectedPausedRevision` and optional causal chain cross-check.
 */
export function continuePeerExchange(
  heldRowId: string,
  expectedPausedRevision: number,
  chainExchangeId?: string | null,
): Promise<PeerExchangeContinueResponse> {
  const body: PeerExchangeContinueRequest = {
    expectedPausedRevision,
    ...(chainExchangeId ? { exchangeId: chainExchangeId } : {}),
  };
  return request("POST", `/api/peer-exchanges/${encodeURIComponent(heldRowId)}/continue`, body);
}

/** Binds Continue directly to the displayed held row (`held.id` / `ex.id`) in Idea Map and Edge Activity. */
export function continueHeldPeerRow(row: HeldContinueTarget): Promise<PeerExchangeContinueResponse> {
  if (
    typeof row.pausedRevision !== "number" ||
    !Number.isInteger(row.pausedRevision) ||
    row.pausedRevision < 1
  ) {
    return Promise.reject(new Error("held peer exchange is missing a valid pausedRevision"));
  }
  return continuePeerExchange(row.id, row.pausedRevision, row.exchangeId);
}

/** Read-only M4a remote herdr host inventory and reachability snapshot. */
export function readRemoteInventory(workstreamId?: string): Promise<RemoteInventorySnapshot> {
  const qs = workstreamId ? `?workstreamId=${encodeURIComponent(workstreamId)}` : "";
  return request("GET", `/api/remote-inventory${qs}`);
}

// M1b: Single-owner sticky-note To-dos and scoped 10-step undo.

export function listWorkstreamTodos(workstreamId: string): Promise<WorkstreamTodosView> {
  return request("GET", `/api/workstreams/${workstreamId}/todos`);
}

export function createTodo(
  workstreamId: string,
  body: TodoCreateRequest,
): Promise<WorkstreamTodosView & { todo: TodoView }> {
  return request("POST", `/api/workstreams/${workstreamId}/todos`, body);
}

export function updateTodo(
  todoId: string,
  body: TodoPatchRequest,
): Promise<WorkstreamTodosView & { todo: TodoView }> {
  return request("PATCH", `/api/todos/${todoId}`, body);
}

export function moveTodo(todoId: string, body: TodoMoveRequest): Promise<WorkstreamTodosView> {
  return request("POST", `/api/todos/${todoId}/move`, body);
}

export function deleteTodo(todoId: string, body: TodoDeleteRequest): Promise<WorkstreamTodosView> {
  return request("DELETE", `/api/todos/${todoId}`, body);
}

export function undoWorkstreamTodo(workstreamId: string, body: TodoUndoRequest): Promise<TodoUndoResult> {
  return request("POST", `/api/workstreams/${workstreamId}/todos/undo`, body);
}

// M2a: Separate-cache transcript search, on-demand history, and three-state attention triage.

export function searchTranscripts(
  q: string,
  opts: { workstreamId?: string; sessionId?: string; limit?: number; scope?: "ideas" | "all" } = {},
): Promise<TranscriptSearchResponse> {
  const params = new URLSearchParams({ q });
  if (opts.workstreamId) params.set("workstreamId", opts.workstreamId);
  if (opts.scope === "ideas") params.set("scope", "ideas");
  if (opts.sessionId) params.set("sessionId", opts.sessionId);
  if (opts.limit !== undefined) params.set("limit", String(opts.limit));
  return request("GET", `/api/search?${params.toString()}`);
}

export function readTranscriptHistory(
  sessionId: string,
  opts: { beforeSeq?: number; limit?: number } = {},
): Promise<TranscriptHistoryResponse> {
  const params = new URLSearchParams({ sessionId });
  if (opts.beforeSeq !== undefined) params.set("beforeSeq", String(opts.beforeSeq));
  if (opts.limit !== undefined) params.set("limit", String(opts.limit));
  return request("GET", `/api/history?${params.toString()}`);
}

export function readTriage(): Promise<AttentionTriageSnapshot> {
  return request("GET", "/api/triage");
}

export function markTriageRead(body: MarkReadRequest): Promise<MarkReadResponse> {
  return request("POST", "/api/triage/mark-read", body);
}

export function rebuildTranscriptIndex(): Promise<{ rebuilt: boolean; triage: AttentionTriageSnapshot }> {
  return request("POST", "/api/triage/rebuild");
}

// M4c: Dedicated read-only phone projection management (desktop 127.0.0.1 control API only).

export function getPhoneStatus(): Promise<PhoneStatusView> {
  return request("GET", "/api/phone/status");
}

export function issuePhoneCredential(body: PhoneCredentialCreateRequest): Promise<PhoneCredentialCreateResponse> {
  return request("POST", "/api/phone/credentials", body);
}

export function revokePhoneCredential(id: string): Promise<PhoneCredentialRevokeResponse> {
  return request("DELETE", `/api/phone/credentials/${id}`);
}

// M4b: Bounded registered experiment logs & structured metrics (never placed in Snapshot/SSE).

export function listExperimentLogs(workstreamId: string): Promise<WorkstreamExperimentLogsResponse> {
  return request("GET", `/api/workstreams/${workstreamId}/experiment-logs`);
}

export function registerExperimentLog(
  workstreamId: string,
  body: RegisterExperimentLogRequest,
): Promise<{ source: ExperimentLogSourceView }> {
  return request("POST", `/api/workstreams/${workstreamId}/experiment-logs`, body);
}

export function deleteExperimentLog(sourceId: string): Promise<{ sourceId: string; deleted: true }> {
  return request("DELETE", `/api/experiment-logs/${sourceId}`);
}

export function tailExperimentLog(sourceId: string, bytes?: number): Promise<ExperimentLogTailResponse> {
  const qs = bytes !== undefined ? `?bytes=${encodeURIComponent(String(bytes))}` : "";
  return request("GET", `/api/experiment-logs/${sourceId}/tail${qs}`);
}

export function readExperimentMetrics(
  sourceId: string,
  opts: { runId?: string; bytes?: number } = {},
): Promise<ExperimentLogMetricsResponse> {
  const params = new URLSearchParams();
  if (opts.runId) params.set("runId", opts.runId);
  if (opts.bytes !== undefined) params.set("bytes", String(opts.bytes));
  const qs = params.toString();
  return request("GET", `/api/experiment-logs/${sourceId}/metrics${qs ? `?${qs}` : ""}`);
}

// M3: Read-only push notification status and durable delivery log.

export function readNotificationStatus(): Promise<NotificationStatusView> {
  return request("GET", "/api/notifications/status");
}

export function readNotificationDeliveries(opts?: {
  limit?: number;
  channel?: NotificationChannel;
  status?: NotificationDeliveryStatus;
}): Promise<NotificationDeliveriesResponse> {
  const params = new URLSearchParams();
  if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
  if (opts?.channel) params.set("channel", opts.channel);
  if (opts?.status) params.set("status", opts.status);
  const qs = params.toString();
  return request("GET", `/api/notifications/deliveries${qs ? `?${qs}` : ""}`);
}

// M2b: Right-side Activity & Router panel (Find -> Send -> Gated Auto).

export function findRouterTargets(body: RouterFindRequest): Promise<RouterFindResponse> {
  return request("POST", "/api/router/find", body);
}

export function sendRouterMessage(body: RouterSendRequest): Promise<RouterSendResponse> {
  return request("POST", "/api/router/send", body);
}

export function readRouterStatus(draftId: string): Promise<RouterStatusResponse> {
  return request("GET", `/api/router/status?draftId=${encodeURIComponent(draftId)}`);
}
