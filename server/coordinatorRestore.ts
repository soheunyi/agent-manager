import { coordinatorReviveBlocker } from "./health.ts";
import type { AgentView } from "../shared/types.ts";
import { codexPaneSession, titleName, type CodexPaneSessionMatch } from "./codexThreads.ts";
import { startWorkerWithRetries } from "./dispatch.ts";
import { canWaitForAgentExit, isKnownBareShell, roleAgentName, startInFreshShell } from "./herdr.ts";

/**
 * Starting launch name for rotating or restoring a live coordinator in place: keeps the verified
 * pre-reset herdr name when valid so a coordinator moved to a suffixed name (for example `coord-ws-r1`
 * while an old pane still holds `coord-ws`) never collides with the old pane during rotation or rollback.
 *
 * Note on unique coordinator launch names (issue #116):
 * - Not necessary for disambiguating same-title Codex threads: Codex thread titles in
 *   `session_index.jsonl` come from Codex's thread naming, not Herdr launch names, and
 *   `coordinatorCodexThread` intentionally refuses to use launch names to corroborate thread IDs.
 *   Positive `herdr:codex` session verification within same-title candidates handles historic and
 *   future collisions directly without altering user-visible `coord-<ws>` names.
 * - Compatible with rotation and resume when kept within Herdr's 32-char lowercase rules and
 *   `coord-` prefix (`coordinatorLaunchName` / `rotationLaunchBaseName` preserve the current name
 *   and `startWorkerWithRetries` increments `-r<n>`, `coordinatorPlacement` recognizes `coord-*`
 *   occupants, `findRestoredCoordinator` matches `resumedName`, and manual UI resume in `open.ts`
 *   assigns `${kind}-${id8}` independently).
 */
export function rotationLaunchBaseName(wsName: string, currentHerdrName: string | null | undefined): string {
  return coordinatorLaunchName(roleAgentName("coord", wsName), currentHerdrName);
}

/** A stopped row can contain a display title when Herdr supplied no launch name. */
export function coordinatorLaunchName(fallback: string, previousName: string | null | undefined): string {
  const existing = previousName?.trim();
  return existing && /^[a-z][a-z0-9_-]{0,31}$/.test(existing) ? existing : fallback;
}

/** What rotation knows about the live coordinator before it resets the pane. */
export interface LiveCoordinatorIdentity {
  kind: string;
  source?: string;
  title?: string;
  stopped?: unknown;
  sessionUnknown?: boolean;
  session?: { id: string } | null;
  herdr?: {
    paneId?: string;
    agentSession: string | null;
    agentSessionSource?: string | null;
    agentSessionAgent?: string | null;
    agentSessionKind?: string | null;
    terminalTitle?: string;
  } | null;
}

function toCodexView(agent: LiveCoordinatorIdentity, fallbackPaneId: string): AgentView {
  const paneId = agent.herdr?.paneId || fallbackPaneId;
  return {
    source: (agent.source ?? "herdr") as AgentView["source"],
    stopped: agent.stopped as AgentView["stopped"],
    kind: agent.kind,
    title: agent.title ?? "",
    herdr: agent.herdr
      ? ({
          paneId,
          agentSession: agent.herdr.agentSession,
          ...(agent.herdr.agentSessionSource !== undefined ? { agentSessionSource: agent.herdr.agentSessionSource } : {}),
          ...(agent.herdr.agentSessionAgent !== undefined ? { agentSessionAgent: agent.herdr.agentSessionAgent } : {}),
          ...(agent.herdr.agentSessionKind !== undefined ? { agentSessionKind: agent.herdr.agentSessionKind } : {}),
          terminalTitle: agent.herdr.terminalTitle,
        } as AgentView["herdr"])
      : undefined,
  } as AgentView;
}

/**
 * The session a failed rotation may resume, verified while the coordinator still runs; null when it
 * cannot be verified.
 * - Honors rejected/unknown identities (`sessionUnknown: true` or reconciled `session: null`) for all
 *   kinds so a rejected raw `herdr.agentSession` (such as an unverified agy session) is never resumed.
 * - For Codex, the pane title is corroborated via `codexPaneSession` against `session_index.jsonl`
 *   and live herdr Codex panes (requiring either a unique title or, on an ambiguous title, a
 *   positively verified `herdr:codex` session ID matching one of those same-title candidates); if a
 *   reconciled `session.id` is also present, it must agree with the current match. Otherwise we fail closed.
 */
export function restorableSession(
  live: LiveCoordinatorIdentity,
  codexNames: ReadonlyMap<string, string>,
  liveAgents?: readonly LiveCoordinatorIdentity[],
): string | null {
  if (live.stopped || live.sessionUnknown) return null;
  if (live.kind !== "codex") {
    // When reconcile explicitly produced `session: null` (rejected/unverified raw session), do not
    // fall back to the raw `herdr.agentSession`.
    if (live.session === null) return null;
    const sid = [live.session?.id, live.herdr?.agentSession].find((s): s is string => typeof s === "string" && s.length > 0);
    return sid ?? null;
  }
  const match = coordinatorCodexThread(live, codexNames, liveAgents);
  if (match.status !== "matched") return null;

  const resolvedId = typeof live.session?.id === "string" && live.session.id.length > 0 ? live.session.id : null;
  if (resolvedId && resolvedId !== match.sessionId) return null;
  return match.sessionId;
}

/** Match the actual terminal title. The launch name alone cannot corroborate a Codex thread ID. */
export function coordinatorCodexThread(
  live: LiveCoordinatorIdentity,
  codexNames: ReadonlyMap<string, string>,
  liveAgents?: readonly LiveCoordinatorIdentity[],
): CodexPaneSessionMatch {
  if (!live.herdr) return { status: "none" };
  const actual = titleName(live.herdr.terminalTitle ?? "").trim();
  if (!actual) return { status: "none" };
  const paneId = live.herdr.paneId;
  if (paneId && (live.title === paneId || live.title === `herdr:${paneId}` || actual === paneId || actual === `herdr:${paneId}`)) {
    return { status: "none" };
  }

  // Always verify uniqueness of the current Codex pane title across session_index.jsonl and live panes:
  // a retained reconciled session.id must not bypass uniqueness if the pane switched to another thread
  // sharing the same title.
  const liveView = toCodexView(live, "<coordinator-pane>");
  let pool: AgentView[];
  if (liveAgents) {
    let included = false;
    pool = liveAgents.map((a, idx) => {
      if (a === live || (paneId && a.herdr?.paneId === paneId)) {
        included = true;
        return liveView;
      }
      return toCodexView(a, `<pane-${idx}>`);
    });
    if (!included) pool.push(liveView);
  } else {
    pool = [liveView];
  }
  return codexPaneSession(liveView, pool, codexNames);
}

/** The herdr calls a restore needs. Injected so tests can run without herdr. */
export interface RestoreOps {
  getAgent: (paneId: string) => Promise<{ agent?: string | null; name?: string | null } | null>;
  /** Program names of the pane's foreground processes, or null if unknown. */
  foregroundPrograms: (paneId: string) => Promise<string[] | null>;
  startAgent: (paneId: string, name: string, kind: string, args: string[]) => Promise<void>;
  waitReady: (paneId: string, kind: string, name: string) => Promise<void>;
  waitForShell?: (launch: () => Promise<void>) => Promise<void>;
}

export interface RestoreInput {
  pane: string;
  kind: string;
  baseName: string;
  /** Resume arguments for the verified previous session. */
  args: string[];
}

export type RestoreResult = { restored: true; name: string } | { restored: false; why: string };

class RestorePaneUnavailable extends Error {}

/**
 * Resumes the previous coordinator session in its own pane after a rotation reset the pane but could
 * not start the fresh session. Starts nothing unless the pane is a bare shell, so a fresh session that
 * did launch is never joined by a second agent.
 */
export async function restorePreviousCoordinator(ops: RestoreOps, input: RestoreInput): Promise<RestoreResult> {
  return resumeInIdleShell(ops, input);
}

async function resumeInIdleShell(
  ops: RestoreOps, input: RestoreInput,
  teardown?: { name: string | null; waitForNextSample: () => Promise<boolean> },
): Promise<RestoreResult> {
  try {
    const name = await startWorkerWithRetries(
      async (candidate) => {
        for (;;) {
          const occupant = await ops.getAgent(input.pane);
          if (occupant?.agent && (!teardown || occupant.agent !== input.kind || (occupant.name ?? null) !== teardown.name)) {
            throw new RestorePaneUnavailable(`${input.pane} already runs ${occupant.agent}`);
          }
          const programs = await ops.foregroundPrograms(input.pane).catch(() => null);
          if (!occupant?.agent && isKnownBareShell(programs)) break;
          if (!canWaitForAgentExit(programs, input.kind) || !teardown || !await teardown.waitForNextSample()) {
            throw new RestorePaneUnavailable(`cannot confirm an idle shell in ${input.pane}`);
          }
        }
        await ops.startAgent(input.pane, candidate, input.kind, input.args);
      },
      input.baseName,
      input.pane,
      ops.waitForShell ?? startInFreshShell,
    );
    await ops.waitReady(input.pane, input.kind, name);
    return { restored: true, name };
  } catch (err) {
    if (err instanceof RestorePaneUnavailable) return { restored: false, why: err.message };
    throw err;
  }
}

/** Minimal agent view fields needed to match a freshly restored coordinator after refresh. */
export interface RestoredAgentCandidate {
  status?: string;
  id: string;
  kind: string;
  stopped?: unknown;
  sessionUnknown?: boolean;
  location?: { kind: string; paneId?: string } | null;
  session?: { id: string } | null;
  herdr?: { paneId: string; name?: string | null; agentSession?: string | null } | null;
}

/**
 * Matches the live agent in `pane` corresponding to the coordinator just resumed by
 * `restorePreviousCoordinator`. Rejects any candidate carrying contradictory identity evidence
 * (different launch name, different reconciled session, or for non-Codex a different raw herdr
 * session), and never matches Codex solely on raw `herdr.agentSession` (shared Codex daemon).
 */
export function findRestoredCoordinator<T extends RestoredAgentCandidate>(
  agents: readonly T[],
  pane: string,
  kind: string,
  resumedName: string,
  sid: string,
): T | undefined {
  const wantKind = kind === "agy-cli" ? "agy" : kind;
  const consistent = agents.filter((a) => {
    if (!a.id || a.stopped || a.status === "stopped") return false;
    const livePane = a.location ? (a.location.kind === "herdr" ? a.location.paneId : null) : (a.herdr?.paneId ?? null);
    if (livePane !== pane) return false;
    const aKind = a.kind === "agy-cli" ? "agy" : a.kind;
    if (aKind !== wantKind) return false;
    // Reject contradictory identity evidence so a pane change after waitReady cannot bind another agent.
    if (a.herdr?.name && a.herdr.name !== resumedName) return false;
    if (a.session?.id && a.session.id !== sid) return false;
    if (wantKind !== "codex" && a.herdr?.agentSession && a.herdr.agentSession !== sid) return false;
    return true;
  });
  return (
    consistent.find((a) => a.herdr?.name === resumedName) ??
    consistent.find((a) => !a.sessionUnknown && a.session?.id === sid) ??
    (wantKind !== "codex" ? consistent.find((a) => !a.sessionUnknown && a.session !== null && a.herdr?.agentSession === sid) : undefined)
  );
}

export interface RestoreAfterFailedRotationOps extends RestoreOps {
  codexThreadLoaded?: (sid: string) => Promise<boolean | null>;
  getCoordinatorId: () => string | null;
  refresh: () => Promise<readonly RestoredAgentCandidate[]>;
  setCoordinator: (agentId: string) => void;
  /** Optional pause between refresh retries while waiting for the resumed coordinator to appear. */
  pause?: () => Promise<void>;
  /** Maximum number of refresh scans to confirm the coordinator binding (default 5). */
  maxRefreshAttempts?: number;
}

export interface RestoreAfterFailedRotationInput {
  /** The original Herdr name, including null for manually started agents. */
  name?: string | null;
  previousId: string;
  pane: string;
  kind: string;
  baseName: string;
  sid: string | null;
  args: string[] | null;
}

/**
 * Resumes the previous coordinator session after a failed rotation reset and rebinds `coordinator_id`
 * if reconcile assigned a new registry row. Refuses to launch anything if the workstream's coordinator
 * binding already changed away from `previousId`, and only reports `restored: true` after a live
 * coordinator match is discovered and the workstream's binding is confirmed.
 */
export async function restoreAndRebindCoordinator(
  ops: RestoreAfterFailedRotationOps,
  input: RestoreAfterFailedRotationInput,
): Promise<{ restored: boolean; note: string; reboundTo: string | null }> {
  if (ops.getCoordinatorId() !== input.previousId) {
    return { restored: false, note: "the coordinator binding changed, so the previous session was not resumed", reboundTo: null };
  }
  if (!input.sid || !input.args) {
    return { restored: false, note: "the previous session could not be verified, so it was not resumed", reboundTo: null };
  }
  try {
    const maxAttempts = Math.max(1, ops.maxRefreshAttempts ?? 5);
    const pause = ops.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
    const previousName = input.name === undefined ? input.baseName : input.name;
    let shellChecksLeft = maxAttempts;
    const r = await resumeInIdleShell({
      ...ops,
      startAgent: async (pane, name, kind, args) => {
        if (kind === "codex" && ops.codexThreadLoaded) {
          const blocked = coordinatorReviveBlocker(kind, null, await ops.codexThreadLoaded(input.sid!));
          if (blocked) throw new RestorePaneUnavailable(blocked);
        }
        if (ops.getCoordinatorId() !== input.previousId) throw new Error("coordinator binding changed");
        return ops.startAgent(pane, name, kind, args);
      },
    }, {
      pane: input.pane,
      kind: input.kind,
      baseName: input.baseName,
      args: input.args,
    }, {
      name: previousName,
      waitForNextSample: async () => {
        if (--shellChecksLeft <= 0 || ops.getCoordinatorId() !== input.previousId) return false;
        await pause();
        return ops.getCoordinatorId() === input.previousId;
      },
    });
    if (!r.restored) return { restored: false, note: `the previous session was not resumed: ${r.why}`, reboundTo: null };
    const label = input.kind === "agy" ? "agy-cli" : input.kind;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const agents = await ops.refresh();
      const agent = findRestoredCoordinator(agents, input.pane, input.kind, r.name, input.sid);
      if (agent) {
        const currentCoord = ops.getCoordinatorId();
        if (currentCoord !== input.previousId && currentCoord !== agent.id) {
          return {
            restored: false,
            note: `resumed the previous ${label} session ${input.sid} in ${input.pane}, but the coordinator binding changed before rebinding could be confirmed`,
            reboundTo: null,
          };
        }
        let reboundTo: string | null = null;
        if (agent.id !== input.previousId) {
          ops.setCoordinator(agent.id);
          reboundTo = agent.id;
        }
        if (ops.getCoordinatorId() !== agent.id) {
          return {
            restored: false,
            note: `resumed the previous ${label} session ${input.sid} in ${input.pane}, but confirming the coordinator binding failed`,
            reboundTo: null,
          };
        }
        return { restored: true, note: `resumed the previous ${label} session ${input.sid} in ${input.pane}`, reboundTo };
      }
      if (attempt < maxAttempts) await pause();
    }
    return {
      restored: false,
      note: `resumed the previous ${label} session ${input.sid} in ${input.pane}, but the coordinator binding could not be verified in the registry`,
      reboundTo: null,
    };
  } catch (restoreErr) {
    return {
      restored: false,
      note: `resuming the previous session failed too (${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)})`,
      reboundTo: null,
    };
  }
}
