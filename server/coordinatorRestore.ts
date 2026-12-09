import type { AgentView } from "../shared/types.ts";
import { codexPaneSession, titleName } from "./codexThreads.ts";
import { startWorkerWithRetries } from "./dispatch.ts";
import { startInFreshShell } from "./herdr.ts";

/** What rotation knows about the live coordinator before it resets the pane. */
export interface LiveCoordinatorIdentity {
  kind: string;
  source?: string;
  title?: string;
  stopped?: unknown;
  sessionUnknown?: boolean;
  session?: { id: string } | null;
  herdr?: { paneId?: string; agentSession: string | null; terminalTitle?: string } | null;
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
          terminalTitle: agent.herdr.terminalTitle,
        } as AgentView["herdr"])
      : undefined,
  } as AgentView;
}

/**
 * The session a failed rotation may resume, verified while the coordinator still runs; null when it
 * cannot be verified. herdr's Codex session ID can name another thread (all Codex agents share one
 * daemon), and thread titles are not unique. For Codex, we accept either a resolved `session.id`
 * whose indexed thread name matches the live pane title, or a unique, pane-verified match from
 * `codexPaneSession` (unique in `session_index.jsonl` and unique across live herdr Codex panes).
 * Otherwise we fail closed. The check must happen before the reset: a stopped coordinator keeps only
 * its herdr launch name as title, which never matches.
 */
export function restorableSession(
  live: LiveCoordinatorIdentity,
  codexNames: ReadonlyMap<string, string>,
  liveAgents?: readonly LiveCoordinatorIdentity[],
): string | null {
  if (live.stopped) return null;
  if (live.kind !== "codex") {
    const sid = [live.session?.id, live.herdr?.agentSession].find((s): s is string => typeof s === "string" && s.length > 0);
    return sid ?? null;
  }
  if (!live.herdr) return null;
  const actual = titleName(live.herdr.terminalTitle ?? "").trim();
  if (!actual) return null;
  const paneId = live.herdr.paneId;
  if (paneId && (live.title === paneId || live.title === `herdr:${paneId}` || actual === paneId || actual === `herdr:${paneId}`)) {
    return null;
  }

  // Resolved session ID: verify its indexed thread name still matches this pane's live title.
  const resolvedId = !live.sessionUnknown && typeof live.session?.id === "string" && live.session.id.length > 0 ? live.session.id : null;
  if (resolvedId) {
    const expected = codexNames.get(resolvedId)?.trim();
    return expected && expected === actual ? resolvedId : null;
  }

  // No resolved session ID: require a unique match across both session_index.jsonl and live Codex panes.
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
  const match = codexPaneSession(liveView, pool, codexNames);
  return match.status === "matched" ? match.sessionId : null;
}

/** The herdr calls a restore needs. Injected so tests can run without herdr. */
export interface RestoreOps {
  getAgent: (paneId: string) => Promise<{ agent?: string | null } | null>;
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

const AGENT_PROGRAMS = new Set(["claude", "codex", "agy", "antigravity"]);

/**
 * Resumes the previous coordinator session in its own pane after a rotation reset the pane but could
 * not start the fresh session. Starts nothing unless the pane is a bare shell, so a fresh session that
 * did launch is never joined by a second agent.
 */
export async function restorePreviousCoordinator(ops: RestoreOps, input: RestoreInput): Promise<RestoreResult> {
  const occupant = await ops.getAgent(input.pane).catch(() => null);
  if (occupant?.agent) return { restored: false, why: `${input.pane} already runs ${occupant.agent}` };
  const programs = await ops.foregroundPrograms(input.pane).catch(() => null);
  if (programs === null) return { restored: false, why: `cannot read the processes of ${input.pane}` };
  if (programs.some((p) => AGENT_PROGRAMS.has((p.split("/").pop() ?? p).toLowerCase()))) {
    return { restored: false, why: `an agent process is still in the foreground of ${input.pane}` };
  }
  const name = await startWorkerWithRetries(
    (candidate) => ops.startAgent(input.pane, candidate, input.kind, input.args),
    input.baseName,
    input.pane,
    ops.waitForShell ?? startInFreshShell,
  );
  await ops.waitReady(input.pane, input.kind, name);
  return { restored: true, name };
}

/** Minimal agent view fields needed to match a freshly restored coordinator after refresh. */
export interface RestoredAgentCandidate {
  id: string;
  kind: string;
  stopped?: unknown;
  location?: { kind: string; paneId?: string } | null;
  session?: { id: string } | null;
  herdr?: { paneId: string; name?: string | null; agentSession?: string | null } | null;
}

/**
 * Matches the live agent in `pane` corresponding to the coordinator just resumed by
 * `restorePreviousCoordinator`. Matches by herdr launch name first (always present once
 * `waitReady` sees `expectedName`), then reconciled `session.id`, then `herdr.agentSession`,
 * so Codex panes and fresh registry rows without `herdr.agentSession` still rebind.
 */
export function findRestoredCoordinator<T extends RestoredAgentCandidate>(
  agents: readonly T[],
  pane: string,
  kind: string,
  resumedName: string,
  sid: string,
): T | undefined {
  const wantKind = kind === "agy-cli" ? "agy" : kind;
  const onPane = agents.filter((a) => {
    if (!a.id || a.stopped) return false;
    const livePane = a.location ? (a.location.kind === "herdr" ? a.location.paneId : null) : (a.herdr?.paneId ?? null);
    if (livePane !== pane) return false;
    const aKind = a.kind === "agy-cli" ? "agy" : a.kind;
    return aKind === wantKind;
  });
  return (
    onPane.find((a) => a.herdr?.name === resumedName) ??
    onPane.find((a) => a.session?.id === sid) ??
    onPane.find((a) => a.herdr?.agentSession === sid)
  );
}

export interface RestoreAfterFailedRotationOps extends RestoreOps {
  getCoordinatorId: () => string | null;
  refresh: () => Promise<readonly RestoredAgentCandidate[]>;
  setCoordinator: (agentId: string) => void;
  /** Optional pause between refresh retries while waiting for the resumed coordinator to appear. */
  pause?: () => Promise<void>;
  /** Maximum number of refresh scans to confirm the coordinator binding (default 5). */
  maxRefreshAttempts?: number;
}

export interface RestoreAfterFailedRotationInput {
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
    const r = await restorePreviousCoordinator(ops, {
      pane: input.pane,
      kind: input.kind,
      baseName: input.baseName,
      args: input.args,
    });
    if (!r.restored) return { restored: false, note: `the previous session was not resumed: ${r.why}`, reboundTo: null };
    const label = input.kind === "agy" ? "agy-cli" : input.kind;
    const maxAttempts = Math.max(1, ops.maxRefreshAttempts ?? 5);
    const pause = ops.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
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
