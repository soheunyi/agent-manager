import type { AgentPatch, MessageView, PromptRequest } from "../../shared/types.ts";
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
