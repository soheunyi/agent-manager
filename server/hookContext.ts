// Turn-1 / on-change 1-line context header for desktop prompt hooks (Claude, Codex, Antigravity).
// Lets Main and workstream threads skip redundant `whoami` shell round-trips while keeping
// unlinked chats and unchanged turns completely free of repeated header noise.

export interface WhoAmISummary {
  workerRouting?: import("../shared/types.ts").WorkstreamView["workerRouting"];
  agent?: { id?: string; title?: string; place?: string } | null;
  workstream?: { id?: string; name?: string } | null;
  idea?: { id?: string; name?: string; status?: string; description?: string } | null;
  isMain?: boolean;
}

const MAX_TRACKED_AGENTS = 512;
const BINDING_CLEARED = "[Agent Manager] Context: binding=cleared (discard earlier workstream and idea context)";

/**
 * Antigravity uses a fixed inbox notice. Keep workstream and agent names out
 * of its system instructions and preserve compatibility with older visible hooks.
 */
export function shouldEmitHookContext(source: string | null | undefined): boolean {
  return source !== "agy-app";
}

function cleanInline(text: string, max: number): string {
  const s = text.replace(/[\r\n"]+/g, " ").replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function selfRoutingEntry(info: WhoAmISummary) {
  const ideaId = info.idea?.id;
  const agentId = info.agent?.id;
  if (!ideaId || !agentId || !info.workerRouting) return null;
  return info.workerRouting.eligibleIdeas.find((o) => o.idea === ideaId && o.agent === agentId) ?? null;
}

/**
 * Formats a compact 1-line identity header for Main and workstream threads.
 * Returns "" for unlinked chats, workers or subagents so they get zero clutter.
 */
export function formatHookContextHeader(info: WhoAmISummary | null | undefined): string {
  if (!info || !info.workstream?.name) return "";
  const place = info.isMain ? "main" : info.agent?.place;
  if (place !== "main" && place !== "idea") return "";

  const ws = cleanInline(info.workstream.name, 80);
  const route = info.workerRouting;
  const direct = selfRoutingEntry(info) !== null;
  const routing = route
    ? ` dispatch=${route.mode} state=${route.state} eligibleIdeas=${route.eligibleIdeas.length} enrolled=${direct ? "yes" : "no"}`
    : " dispatch=unavailable";
  if (route && place==="main") {
    return `[Agent Manager] Context: workstream="${ws}" place=main${routing} (whoami for routing details)`;
  }
  if (place === "main") {
    return `[Agent Manager] Context: workstream="${ws}" place=main${routing} (already known; skip whoami)`;
  }
  if (!info.idea?.id || !info.idea.name) {
    return `[Agent Manager] Context: workstream="${ws}" place=member idea=none${routing} (no linked idea)`;
  }
  const ideaName = cleanInline(info.idea.name, 80);
  return `[Agent Manager] Context: workstream="${ws}" idea="${ideaName}" (${info.idea.id}) place=idea${routing} (already known; skip whoami)`;
}

/**
 * Remembers the last injected header per agent ID in memory.
 * Emits on the first turn of a linked session or whenever workstream, Idea or routing changes;
 * emits once on loss of a binding, then returns "" until a binding appears again.
 */
export class HookContextTracker {
  private readonly lastSent = new Map<string, string>();

  nextHeader(agentId: string, info: WhoAmISummary | null | undefined): string {
    const header = formatHookContextHeader(info);
    if (!header) {
      return this.lastSent.delete(agentId) ? BINDING_CLEARED : "";
    }
    const place = info?.isMain ? "main" : info?.agent?.place;
    // Main inspects the full routing roster; Idea and member chats only need changes to their own entry (or header fields).
    const routingKey = place === "main" ? info?.workerRouting : (info ? selfRoutingEntry(info) : null);
    const contextKey = JSON.stringify([info?.workstream?.id, header, routingKey]);
    if (this.lastSent.get(agentId) === contextKey) return "";
    this.lastSent.delete(agentId);
    this.lastSent.set(agentId, contextKey);
    if (this.lastSent.size > MAX_TRACKED_AGENTS) {
      const oldest = this.lastSent.keys().next().value;
      if (oldest !== undefined) this.lastSent.delete(oldest);
    }
    return header;
  }

  clear(agentId?: string): void {
    if (agentId === undefined) this.lastSent.clear();
    else this.lastSent.delete(agentId);
  }
}
