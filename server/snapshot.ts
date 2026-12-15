// Builds one snapshot of all agents from herdr and the desktop apps.

import type { AgentLocation, AgentSessionRef, AgentSource, AgentView, Snapshot, SourceHealth } from "../shared/types.ts";
import type { HerdrAgent } from "./herdr.ts";
import type { RegistryRow } from "./registry.ts";

/** Machine-qualified views are observations. Only the owning device can resolve a local target. */
export function locationOf(v: AgentView): AgentLocation {
  return localLocation(v, v.location);
}

/** Live herdr pane ID for a view, routed through its location. */
export function livePaneOf(v: AgentView): string | null {
  const loc = locationOf(v);
  return loc.kind === "herdr" ? loc.paneId : null;
}

function localLocation(v: AgentView, explicit?: AgentLocation): AgentLocation {
  if (v.key?.startsWith("machine:")) return { kind: "none" };
  if (explicit) return explicit;
  if (v.stopped) return { kind: "none" };
  if (v.source === "herdr" && v.herdr) return { kind: "herdr", paneId: v.herdr.paneId };
  if (v.source === "claude-app" || v.source === "codex-app" || v.source === "agy-app") {
    return { kind: "app", source: v.source };
  }
  return { kind: "none" };
}

/** Canonical product name for a herdr agent kind, or null when kind is unknown. */
export function herdrProduct(kind: string | null | undefined): string | null {
  if (!kind || kind === "unknown") return null;
  if (kind === "agy") return "agy-cli";
  return kind;
}

/** Canonical session view key `<product>:<session>`. */
export function sessionKeyOf(product: string, sessionId: string): string {
  return `${product}:${sessionId}`;
}

/** Temporary view key `pane:<paneId>` when a live herdr pane has no verified session yet. */
export function tempPaneKey(paneId: string): string {
  return `pane:${paneId}`;
}

/** Fields every reader fills the same way; the registry sets id and role later. */
export const VIEW_DEFAULTS = {
  id: "",
  role: "unassigned",
  roleNote: "",
  parentKey: null,
  parentSource: null,
} as const satisfies Partial<AgentView>;

/** Keeps only the manager's tokens (am_*); other tools' tokens are not ours to read. */
function managerTokens(tokens: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!tokens) return undefined;
  const out = Object.fromEntries(Object.entries(tokens).filter(([k]) => k.startsWith("am_")));
  return Object.keys(out).length > 0 ? out : undefined;
}

export function herdrAgentToView(a: HerdrAgent): AgentView {
  const cwd = a.foreground_cwd || a.cwd || null;
  const tokens = managerTokens(a.tokens);
  return {
    ...VIEW_DEFAULTS,
    key: `herdr:${a.pane_id}`,
    source: "herdr",
    kind: a.agent ?? "unknown",
    title: a.name || a.terminal_title_stripped || a.pane_id,
    status: a.agent_status,
    projects: cwd ? [cwd] : [],
    lastActivityAt: null,
    herdr: {
      paneId: a.pane_id,
      workspaceId: a.workspace_id,
      tabId: a.tab_id,
      name: a.name ?? null,
      ...(a.agent === "codex" && a.terminal_title_stripped ? { terminalTitle: a.terminal_title_stripped } : {}),
      focused: a.focused,
      agentSession: a.agent_session?.value ?? null,
      ...(a.agent_session?.source !== undefined ? { agentSessionSource: a.agent_session.source } : {}),
      ...(a.agent_session?.agent !== undefined ? { agentSessionAgent: a.agent_session.agent } : {}),
      ...(a.agent_session?.kind !== undefined ? { agentSessionKind: a.agent_session.kind } : {}),
      ...(tokens ? { tokens } : {}),
      ...(typeof a.interactive_ready === "boolean"
        ? { interactiveReady: a.interactive_ready && a.launch_pending !== true }
        : {}),
    },
  };
}

/** Key prefix of stopped herdr agents. The registry ID follows, since the pane may now hold another agent. */
export const STOPPED_KEY = "herdr-stopped:";

/** A herdr agent that exited, from its registry record. registry.ts applyRegistry fills role and parent. */
export function stoppedHerdrView(row: RegistryRow): AgentView {
  return {
    ...VIEW_DEFAULTS,
    key: `${STOPPED_KEY}${row.id}`,
    source: "herdr",
    kind: row.kind ?? "unknown",
    title: row.title || row.pane_id || "stopped agent",
    status: "stopped",
    projects: row.cwd ? [row.cwd] : [],
    lastActivityAt: row.ended_at,
    ...(row.session_unknown ? { sessionUnknown: true } : {}),
    stopped: {
      paneId: row.pane_id,
      agentSession: row.agent_session,
      stoppedAt: row.ended_at ?? row.last_seen_at,
      ...(row.terminal_title ? { terminalTitle: row.terminal_title } : {}),
    },
  };
}

/**
 * Post-reconcile key finalization (Step 2):
 * - Live herdr views with a retained/verified session get `<product>:<session>`.
 * - Live herdr views with no verified session get `pane:<paneId>` and `sessionUnknown: true`.
 * - Stopped herdr views with a session get `<product>:<session>` only when unique in the snapshot,
 *   falling back to `herdr-stopped:<id>` on collision or missing session (D3).
 * - External app/subagent views keep their `<source>:<native id>` keys and gain `session`.
 * - Remaps `parentKey` (including Claude subagents) and returns a re-keyed `rows` map.
 */
export function finalizeKeys(
  views: readonly AgentView[],
  rows: ReadonlyMap<string, RegistryRow>,
): { views: AgentView[]; rows: Map<string, RegistryRow> } {
  const usedKeys = new Set<string>();
  const keyMap = new Map<string, string>();
  const resolved = new Map<number, { key: string; session: AgentSessionRef | null; sessionUnknown?: boolean }>();

  const claimUnique = (candidate: string, fallback: string, original: string): string => {
    if (!usedKeys.has(candidate)) return candidate;
    if (!usedKeys.has(fallback)) return fallback;
    if (!usedKeys.has(original)) return original;
    let n = 2;
    while (usedKeys.has(`${fallback}#${n}`)) n++;
    return `${fallback}#${n}`;
  };

  // Pass 1: retain scoped keys and give live local views first choice of their native keys.
  for (let i = 0; i < views.length; i++) {
    const v = views[i]!;
    // A report already has a machine-qualified key. Local pane and
    // session fallbacks would erase its origin and could claim a local key.
    if (v.key.startsWith("machine:")) {
      const key = claimUnique(v.key, v.key, v.key);
      usedKeys.add(key);
      keyMap.set(v.key, key);
      resolved.set(i, { key, session: null });
      continue;
    }
    if (v.source === "herdr" && v.stopped) continue;
    const row = rows.get(v.key);
    if (v.source !== "herdr") {
      const prefix = `${v.source}:`;
      const nativeId = v.key.startsWith(prefix) ? v.key.slice(prefix.length) : (v.app?.id ?? v.key);
      const session: AgentSessionRef | null = v.session ?? (nativeId ? { product: v.source, id: nativeId } : null);
      const finalKey = claimUnique(v.key, v.key, v.key);
      usedKeys.add(finalKey);
      keyMap.set(v.key, finalKey);
      resolved.set(i, { key: finalKey, session });
      continue;
    }

    const product = row?.product ?? herdrProduct(v.kind);
    const effectiveSession = row ? row.agent_session : (v.herdr?.agentSession ?? null);
    const paneId = v.herdr?.paneId ?? row?.pane_id ?? null;
    const paneKey = paneId ? tempPaneKey(paneId) : v.key;

    if (product && effectiveSession) {
      const candidate = sessionKeyOf(product, effectiveSession);
      const finalKey = claimUnique(candidate, paneKey, v.key);
      const collided = finalKey !== candidate;
      const sessionUnknown = row ? Boolean(row.session_unknown) || collided : collided;
      usedKeys.add(finalKey);
      keyMap.set(v.key, finalKey);
      resolved.set(i, {
        key: finalKey,
        session: collided ? null : { product, id: effectiveSession },
        sessionUnknown,
      });
    } else {
      const finalKey = claimUnique(paneKey, v.key, v.key);
      usedKeys.add(finalKey);
      keyMap.set(v.key, finalKey);
      resolved.set(i, {
        key: finalKey,
        session: null,
        sessionUnknown: true,
      });
    }
  }

  // Pass 2: stopped herdr views use `<product>:<session>` only when unique in this snapshot (D3).
  for (let i = 0; i < views.length; i++) {
    const v = views[i]!;
    if (resolved.has(i) || !v.stopped) continue;
    const row = rows.get(v.key);
    const product = row?.product ?? herdrProduct(v.kind);
    const effectiveSession = row ? row.agent_session : (v.stopped.agentSession ?? null);
    const fallback = row ? `${STOPPED_KEY}${row.id}` : v.key;

    if (product && effectiveSession) {
      const candidate = sessionKeyOf(product, effectiveSession);
      const finalKey = !usedKeys.has(candidate) ? candidate : claimUnique(fallback, fallback, v.key);
      usedKeys.add(finalKey);
      keyMap.set(v.key, finalKey);
      resolved.set(i, {
        key: finalKey,
        session: { product, id: effectiveSession },
      });
    } else {
      const finalKey = claimUnique(fallback, fallback, v.key);
      usedKeys.add(finalKey);
      keyMap.set(v.key, finalKey);
      resolved.set(i, {
        key: finalKey,
        session: null,
      });
    }
  }

  const finalRows = new Map<string, RegistryRow>();
  const finalViews = views.map((v, i) => {
    const meta = resolved.get(i)!;
    const row = rows.get(v.key);
    if (row) finalRows.set(meta.key, row);
    if (v.key.startsWith("machine:")) {
      // Legacy consumers can fall back to raw pane, app and project fields.
      // Preserve status and explicit scoped links without exporting local handles.
      const parentKey = v.parentKey?.startsWith("machine:") ? keyMap.get(v.parentKey) ?? null : null;
      return {
        ...v, key: meta.key, location: localLocation(v), parentKey,
        parentSource: parentKey ? v.parentSource : null,
        session: null, herdr: undefined, app: undefined, projects: [],
        stopped: v.stopped ? { stoppedAt: v.stopped.stoppedAt, paneId: null, agentSession: null } : undefined,
      };
    }
    const nextParentKey = v.parentKey ? (keyMap.get(v.parentKey) ?? v.parentKey) : null;
    return {
      ...v,
      key: meta.key,
      session: meta.session,
      ...(meta.sessionUnknown !== undefined ? { sessionUnknown: meta.sessionUnknown } : {}),
      location: localLocation(v),
      parentKey: nextParentKey,
    };
  });

  return { views: finalViews, rows: finalRows };
}

/** A reader gets the views collected so far, so that child readers can find their parents. */
export type SourceReader = (sofar: AgentView[]) => Promise<AgentView[]> | AgentView[];

/**
 * Runs the readers in order. A failing reader does not block the others; its error goes to health.
 * Readers that depend on others (for example Claude subagents) must come after them.
 */
export async function collect(readers: Partial<Record<AgentSource, SourceReader>>, now: number): Promise<Snapshot> {
  const agents: AgentView[] = [];
  const health: SourceHealth[] = [];
  for (const [source, read] of Object.entries(readers) as [AgentSource, SourceReader][]) {
    try {
      const views = await read(agents);
      agents.push(...views);
      health.push({ source, ok: true, error: null, count: views.length });
    } catch (err) {
      health.push({ source, ok: false, error: err instanceof Error ? err.message : String(err), count: 0 });
    }
  }
  return { generatedAt: now, agents, health };
}
