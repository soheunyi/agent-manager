import type { AgentPatch, FindingView, IdeaDetail, MessageView, PromptRequest } from "../../shared/types.ts";
import type { TimelineResponse } from "../../shared/timeline.ts";

let token: string | null = null;

export function setToken(t: string | null): void {
  token = t;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { authorization: `Bearer ${token ?? ""}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `request failed (${res.status})`);
  return data;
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
export function patchWorkstream(id: string, patch: { name?: string; mainAgentId?: string | null; orchestratorId?: string | null }): Promise<unknown> {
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

/** Sends the idea to the workstream's orchestrator through herdr (one attempt, logged). */
export function sendIdea(id: string): Promise<MessageView> {
  return request("POST", `/api/ideas/${id}/send`, {});
}

export function ideaFindings(id: string): Promise<FindingView[]> {
  return request("GET", `/api/ideas/${id}/findings`);
}

export function startOrchestrator(workstreamId: string, kind: string): Promise<{ opened: string }> {
  return request("POST", `/api/workstreams/${workstreamId}/orchestrator`, { kind });
}

/** One idea's details, with the orchestrator's reason and plan. */
export function getIdea(id: string): Promise<IdeaDetail> {
  return request("GET", `/api/ideas/${id}`);
}
