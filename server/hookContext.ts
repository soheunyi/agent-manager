// Turn-1 / on-change 1-line context header for desktop prompt hooks (Claude, Codex, Antigravity).
// Lets linked Main and idea threads skip redundant `whoami` shell round-trips while keeping
// unlinked chats and unchanged turns completely free of repeated header noise.

export interface WhoAmISummary {
  agent?: { id?: string; title?: string; place?: string } | null;
  workstream?: { id?: string; name?: string } | null;
  idea?: { id?: string; name?: string; status?: string; description?: string } | null;
  isMain?: boolean;
  coordinator?: { pane?: string | null; key?: string; title?: string; status?: string } | null;
}

const MAX_TRACKED_AGENTS = 512;

function cleanInline(text: string, max: number): string {
  const s = text.replace(/[\r\n"]+/g, " ").replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/**
 * Formats a compact 1-line identity header for linked desktop threads (Main or idea thread).
 * Returns "" for unlinked chats, workers, coordinators, or subagents so they get zero clutter.
 */
export function formatHookContextHeader(info: WhoAmISummary | null | undefined): string {
  if (!info || !info.workstream?.name) return "";
  const place = info.isMain ? "main" : info.agent?.place;
  if (place !== "main" && place !== "idea") return "";

  const ws = cleanInline(info.workstream.name, 80);
  const coord = info.coordinator?.pane?.trim() || "none";
  if (place === "main") {
    return `[Agent Manager] Context: workstream="${ws}" place=main coord=${coord} (already known; skip whoami)`;
  }
  const ideaName = info.idea?.name ? cleanInline(info.idea.name, 80) : null;
  const ideaId = info.idea?.id?.trim() || null;
  const ideaPart = ideaName && ideaId ? ` idea="${ideaName}" (${ideaId})` : ideaName ? ` idea="${ideaName}"` : "";
  return `[Agent Manager] Context: workstream="${ws}"${ideaPart} place=idea coord=${coord} (already known; skip whoami)`;
}

/**
 * Remembers the last injected header per agent ID in memory.
 * Emits on the first turn of a linked session or whenever workstream/idea/coordinator pane changes;
 * returns "" on unchanged subsequent turns (including repeated Antigravity PreInvocation steps).
 */
export class HookContextTracker {
  private readonly lastSent = new Map<string, string>();

  nextHeader(agentId: string, info: WhoAmISummary | null | undefined): string {
    const header = formatHookContextHeader(info);
    if (!header) {
      this.lastSent.delete(agentId);
      return "";
    }
    if (this.lastSent.get(agentId) === header) return "";
    if (this.lastSent.has(agentId)) this.lastSent.delete(agentId);
    this.lastSent.set(agentId, header);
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
