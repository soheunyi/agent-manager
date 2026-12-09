import { titleName } from "./codexThreads.ts";
import { startWorkerWithRetries } from "./dispatch.ts";
import { startInFreshShell } from "./herdr.ts";

/** What rotation knows about the live coordinator before it resets the pane. */
export interface LiveCoordinatorIdentity {
  kind: string;
  herdr?: { agentSession: string | null; terminalTitle?: string } | null;
}

/**
 * The session a failed rotation may resume, verified while the coordinator still runs; null when it
 * cannot be verified. herdr's Codex session ID can name another thread (all Codex agents share one
 * daemon), so for Codex the thread's name must match the live pane title. The check must happen before
 * the reset: a stopped coordinator keeps only its herdr launch name as title, which never matches.
 */
export function restorableSession(live: LiveCoordinatorIdentity, codexNames: ReadonlyMap<string, string>): string | null {
  const sid = live.herdr?.agentSession ?? null;
  if (!sid) return null;
  if (live.kind !== "codex") return sid;
  const expected = codexNames.get(sid)?.trim();
  const actual = titleName(live.herdr?.terminalTitle ?? "").trim();
  return expected && expected === actual ? sid : null;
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
