import type { HerdrAgent } from "./herdr.ts";
import type { AgentView } from "../shared/types.ts";
import { RegistryError } from "./registry.ts";
import { livePaneOf } from "./snapshot.ts";

// The absence of a local pane does not release a remote or unobserved seat.
// Compare with the authoritative binding immediately before each launch.
export function localPredecessor(
  expected: string | null, registered: string | null | undefined, agents: readonly AgentView[],
) {
  if (expected !== registered) throw new RegistryError(409, "coordinator binding changed");
  if (expected === null) return;
  const matches = agents.filter(a => a.id === expected);
  const current = matches[0];
  if (!expected || !current || matches.length !== 1 || current.key.startsWith("machine:"))
    throw new RegistryError(409, "verify and release the assigned coordinator before starting a local one");
  if (livePaneOf(current) && !current.stopped && current.status !== "stopped")
    throw new RegistryError(409, `this workstream already has a coordinator: ${current.title}`);
  return current;
}

export function verifiedLocalLaunch(agents: readonly AgentView[], pane: string, kind: string, name: string) {
  const candidates = agents.filter(a => livePaneOf(a) === pane);
  const agent = candidates[0];
  if (candidates.length === 1 && agent?.id && !agent.stopped && agent.status !== "stopped" &&
      agent.kind === kind && agent.herdr?.name === name) return agent;
}

export function assertSeatEditable(starting: ReadonlySet<string>, id: string, rotating: boolean) {
  if (rotating || starting.has(id)) throw new RegistryError(409, "coordinator handoff is in progress");
}

interface StartOps {
  agents(): readonly AgentView[];
  binding(): string | null | undefined;
  launch(current: AgentView | undefined, beforeStart: () => void): Promise<{ pane: string; where: string; name: string }>;
  refresh(): Promise<void>;
  pause(): Promise<void>;
  bind(id: string): void;
  ready(pane: string, name: string): Promise<HerdrAgent>;
  prompt(pane: string): Promise<void>;
}

export async function startBoundCoordinator(expected: string | null, kind: string, ops: StartOps) {
  const check = () => localPredecessor(expected, ops.binding(), ops.agents());
  const started = await ops.launch(check(), check);
  const { pane, name } = started;
  const occupant = () => verifiedLocalLaunch(ops.agents(), pane, kind, name);
  for (let attempt = 0; attempt < 10; attempt++) {
    await ops.refresh();
    const candidate = occupant();
    if (!candidate) {
      await ops.pause();
      continue;
    }

    // A stopped local seat may itself be the verified new occupant.
    const id = candidate.id;
    if (id !== expected) check();
    else if (ops.binding() !== expected) throw new RegistryError(409, "coordinator binding changed during launch");
    const initialSession = candidate.session?.id;
    ops.bind(id);

    const ready = await ops.ready(pane, name);
    await ops.refresh();
    const current = occupant();
    // Codex shares a daemon. A raw session can refer to another pane.
    // Use reconciled identity, including a formerly unknown session resolving
    // in place. A changed manager row is never a continuation of this launch.
    const session = current?.session?.id;
    const reported = ready.agent_session?.value;
    if (ops.binding() !== id || current?.id !== id || ready.pane_id !== pane ||
        ready.name !== name || ready.agent !== kind || !ready.interactive_ready || ready.launch_pending ||
        current.herdr?.interactiveReady === false || (initialSession && initialSession !== session) ||
        (kind !== "codex" && reported && reported !== (session ?? current.herdr?.agentSession)))
      throw new RegistryError(409, "coordinator binding changed before the first prompt");
    await ops.prompt(pane);
    return started;
  }
  throw new RegistryError(409, `coordinator launched in ${pane} but not verified; inspect it before retrying`);
}
