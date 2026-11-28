import type { AgentPatch } from "../../shared/types.ts";

let token: string | null = null;

export function setToken(t: string | null): void {
  token = t;
}

export async function patchAgent(id: string, patch: AgentPatch): Promise<void> {
  const res = await fetch(`/api/agents/${id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: `Bearer ${token ?? ""}` },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `request failed (${res.status})`);
  }
}
