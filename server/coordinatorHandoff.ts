import type { AgentView } from "../shared/types.ts";
import { titleName } from "./codexThreads.ts";
import { coordinatorCodexThread, restorableSession, rotationLaunchBaseName, type RestoreAfterFailedRotationInput } from "./coordinatorRestore.ts";
import { type HerdrAgent, HerdrError, resetPaneToShell, type ResetPaneOptions } from "./herdr.ts";
import { resumeArgs } from "./open.ts";
import { RegistryError, type RegistryRow } from "./registry.ts";
import { coordinatorHerdrKind } from "./roleDefaults.ts";
import { herdrAgentToView } from "./snapshot.ts";

export interface CoordinatorSession extends RestoreAfterFailedRotationInput {
  name: string | null;
  sid: string;
  args: string[];
}

/** Capture a resumable session before any pane input. Keep the observed name separate from the
 * launch fallback because a manually started coordinator may be unnamed. */
export function captureCoordinatorSession(
  current: AgentView, wsName: string, names: ReadonlyMap<string, string>, agents: readonly AgentView[],
): CoordinatorSession {
  const sid = restorableSession(current, names, agents);
  const args = sid && resumeArgs(current.kind, sid);
  if (!current.herdr || !sid || !args) throw new RegistryError(409, "could not verify a resumable coordinator session");
  const name = current.herdr.name;
  return {
    previousId: current.id, pane: current.herdr.paneId, kind: current.kind, name,
    sid, args, baseName: rotationLaunchBaseName(wsName, name),
  };
}

/** The fresh launch can report a raw Codex session before its first prompt gives the thread an indexed title. */
export function freshCoordinatorId(
  previous: CoordinatorSession, name: string, candidate: AgentView, live: HerdrAgent | null,
  codexNames: () => ReadonlyMap<string, string>, agents: readonly AgentView[],
  target: { pane?: string; kind?: string } = {},
): string | null {
  const wantPane = target.pane ?? previous.pane;
  const wantKind = coordinatorHerdrKind(target.kind ?? previous.kind);
  if (!live || live.pane_id !== wantPane || live.name !== name || live.agent !== wantKind ||
      !live.interactive_ready || live.launch_pending || (live.agent_status !== "idle" && live.agent_status !== "done")) {
    return null;
  }
  const rowSid = candidate.session?.id;
  if (candidate.id === previous.previousId || rowSid === previous.sid) return null;
  const reported = live.agent_session?.value;
  if (live.agent !== "codex") {
    return reported && (reported === previous.sid || reported !== candidate.herdr?.agentSession) ? null : candidate.id;
  }

  const names = codexNames();
  const match = coordinatorCodexThread(herdrAgentToView(live), names, agents);
  if (match.status === "ambiguous") return null;
  if (match.status === "matched") {
    if (match.sessionId === previous.sid || (rowSid && rowSid !== match.sessionId)) return null;
  } else if (rowSid) {
    // A retained or indexed ID needs a title match. Only accept an unindexed ID while both reads agree.
    if (match.status !== "none" || names.has(rowSid) || reported !== rowSid) return null;
  }
  return candidate.id;
}

/** Reconcile may have moved or repurposed the bound row while the reset was in flight. */
export function stillOwnsPreviousSession(previous: CoordinatorSession, row: RegistryRow | null | undefined): boolean {
  return row?.id === previous.previousId && row.pane_id === previous.pane && row.kind === previous.kind &&
    !row.session_unknown && row.agent_session === previous.sid && (!previous.name || row.title === previous.name);
}

interface HandoffOps {
  listAgents: () => Promise<HerdrAgent[]>;
  codexNames: () => ReadonlyMap<string, string>;
  ownsPrevious: () => boolean;
  resetOptions: ResetPaneOptions;
  replace: () => Promise<void>;
  recover: (previous: CoordinatorSession) => Promise<string>;
}

/** One failure boundary covers every operation from the first possible /exit write through handoff. */
export async function replaceCoordinatorSession(previous: CoordinatorSession, ops: HandoffOps): Promise<void> {
  let exitAttempted = false;
  let liveAgents: HerdrAgent[] = [];
  const checkBinding = () => {
    if (!ops.ownsPrevious()) throw new RegistryError(409, "coordinator binding changed");
  };
  try {
    await resetPaneToShell(previous.pane, {
      ...ops.resetOptions,
      expectedKind: previous.kind,
      expectedName: previous.name,
      getAgent: async (pane) => {
        liveAgents = await ops.listAgents();
        return liveAgents.find((agent) => agent.pane_id === pane) ?? null;
      },
      verifyOccupant: async (pane, agent) => {
        checkBinding();
        if (pane.pane_id !== previous.pane || !agent || agent.agent !== previous.kind ||
            (agent.name ?? null) !== previous.name || pane.agent !== previous.kind) {
          throw new HerdrError("occupant_changed", `coordinator changed in ${previous.pane}`);
        }
        // pane.get and agent.list are separate reads. Disagreement can be a mid-read thread switch.
        const paneTitle = pane.terminal_title_stripped;
        const agentTitle = agent.terminal_title_stripped;
        let sid = agent.agent_session?.value ?? pane.agent_session?.value;
        if (previous.kind === "codex") {
          if (paneTitle && agentTitle && titleName(paneTitle) !== titleName(agentTitle)) {
            throw new HerdrError("occupant_changed", `thread title changed in ${previous.pane}`);
          }
          if (
            pane.agent_session &&
            agent.agent_session &&
            (pane.agent_session.value !== agent.agent_session.value ||
              (pane.agent_session.source ?? null) !== (agent.agent_session.source ?? null) ||
              (pane.agent_session.agent ?? null) !== (agent.agent_session.agent ?? null) ||
              (pane.agent_session.kind ?? null) !== (agent.agent_session.kind ?? null))
          ) {
            throw new HerdrError("occupant_changed", `session changed in ${previous.pane}`);
          }
          const live = herdrAgentToView({
            ...agent,
            terminal_title_stripped: agentTitle || paneTitle,
            agent_session: agent.agent_session ?? pane.agent_session,
          });
          sid = restorableSession(live, ops.codexNames(), liveAgents.map(herdrAgentToView)) ?? undefined;
        } else if (pane.agent_session && pane.agent_session.value !== previous.sid) {
          throw new HerdrError("occupant_changed", `session changed in ${previous.pane}`);
        }
        if (sid !== previous.sid) {
          throw new HerdrError("occupant_changed", `coordinator session changed or is unverified in ${previous.pane}`);
        }
      },
      onExitAttempt: () => { exitAttempted = true; },
    });
    checkBinding();
    await ops.replace();
  } catch (err) {
    if (!exitAttempted) throw err;
    // The write or any subsequent read may time out after the agent has already exited.
    const note = await ops.recover(previous).catch((cause: unknown) =>
      `recovery failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    const status = err instanceof RegistryError ? err.status : err instanceof HerdrError ? 502 : 500;
    throw new RegistryError(status, `${err instanceof Error ? err.message : String(err)}; ${note}`);
  }
}
