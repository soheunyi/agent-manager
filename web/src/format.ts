import { splitMachineKey } from "../../shared/machineIdentity.ts";
import type { AgentSource, AgentView } from "../../shared/types.ts";

/** Short relative time, for example "3m ago". Empty when unknown. */
export function ago(ms: number | null, now: number): string {
  if (ms === null) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** Where a thread lives, as the user knows the product. */
export const SOURCE_NAME: Record<AgentSource, string> = {
  herdr: "herdr",
  "claude-app": "Claude Desktop",
  "codex-app": "Codex Desktop",
  "agy-app": "Antigravity",
  "claude-subagent": "Claude subagent",
};

const providerNames = new Map([
  ["claude", "Claude"], ["codex", "Codex"], ["agy", "Antigravity"], ["agy-cli", "Antigravity"],
]);

/** The hosting machine, provider and client are independent of an agent's task. */
export function activityMetadata(agent: AgentView, localMachine?: string): string {
  let machine = localMachine?.trim() || "Local machine";
  if (agent.key.startsWith("machine:")) {
    try {
      machine = splitMachineKey(agent.key).machine;
    } catch {
      machine = "Unknown machine";
    }
  }
  const kind = agent.kind.trim();
  const provider = providerNames.get(kind.toLowerCase()) ?? (kind && kind !== "unknown" ? kind : "Unknown provider");
  const source = agent.source === "herdr" ? "herdr" : agent.source === "claude-subagent" ? "Subagent" : "Desktop";
  return [machine, provider, source].join(" · ");
}
