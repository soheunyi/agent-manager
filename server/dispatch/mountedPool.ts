// One explicitly configured runner on an already mounted, single-writer profile.
// Only the exchange method is exposed to a device. Never use a device poll as
// evidence of local Herdr occupancy, provider policy or operator approval.
import type { DatabaseSync } from "node:sqlite";
import { runnerKey } from "../../shared/herdrDispatchProtocol.ts";
import type { HerdrAgent } from "../herdr.ts";
import { coordinatorActor } from "../hubCoordinator.ts";
import { createApprovedDispatchPool } from "./approvedPool.ts";
import { dispatchDigest, heldDispatchStates, type Grant, type Scope, type Task } from "./remoteAuthority.ts";

type Selector = { instance: string; agent: string; actor: string; session: string; generation: number };
export interface MountedDispatch {
  scope: Scope;
  coordinator: Selector;
  // Local reader only. Use the original reconciliation timestamp.
  observe: () => { received: number; agents: HerdrAgent[]; allowed: readonly Task["provider"][] } | undefined;
}

function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unavailable or mismatched mounted dispatch");
}

export function mountDispatch(
  profile: DatabaseSync,
  graph: DatabaseSync,
  local: DatabaseSync,
  ledger: DatabaseSync,
  pin: string,
  checkFiles: () => void,
  options: MountedDispatch,
) {
  const { scope, coordinator } = structuredClone({ scope: options.scope, coordinator: options.coordinator });
  const key = runnerKey(scope.runner);
  const ws = scope.workstream;
  const observe = options.observe;
  requireMatch((scope.role === "cpu" || scope.role === "hub") && scope.runner.machine === scope.role);
  const matches = (grant: Scope) =>
    grant.workstream === ws && grant.role === scope.role && runnerKey(grant.runner) === key;

  // The graph's own connection already has the ledger attached. Read only
  // main and peer_devices here, so the authority can commit on its own handle.
  function locked<T>(fn: () => T) {
    requireMatch(profile.isTransaction && !graph.isTransaction && !local.isTransaction && !ledger.isTransaction);
    checkFiles();
    graph.exec("BEGIN");
    try {
      local.exec("BEGIN");
      try {
        return fn();
      } finally {
        observation = undefined;
        local.exec("ROLLBACK");
      }
    } finally {
      graph.exec("ROLLBACK");
    }
  }

  function available() {
    requireMatch(graph.isTransaction && local.isTransaction && ledger.isTransaction);
    const observation = observe();
    if (!observation) return;
    const { agents, received } = observation;
    const rows = local
      .prepare("SELECT pane_id,agent_session,kind,last_seen_at FROM agents WHERE source='herdr' AND ended_at IS NULL")
      .all();
    if (
      rows.length !== agents.length ||
      new Set(agents.map((a) => a.pane_id)).size !== agents.length ||
      agents.some(
        (a) =>
          !a.agent ||
          a.launch_pending ||
          !a.agent_session?.value ||
          !rows.some(
            (r) =>
              r.pane_id === a.pane_id &&
              r.agent_session === a.agent_session?.value &&
              r.kind === a.agent &&
              r.last_seen_at === received,
          ),
      )
    )
      return;
    if (
      local.prepare("SELECT 1 FROM dispatch_workers WHERE closed_at IS NULL").get() ||
      graph.prepare("SELECT 1 FROM dispatch_workers WHERE workstream_id=? AND closed_at IS NULL").get(ws)
    )
      return;
    return observation;
  }

  // Reject a second tree for an idea, including one registered while this
  // runner is offline. Existing chat/transfer guards protect the first tree.
  let observation: ReturnType<typeof available>;
  const pool = createApprovedDispatchPool(
    ledger,
    (context) => {
      const current = observation;
      if (!current || !matches(context) || !current.allowed.includes(context.task.provider)) return;
      const { idea, worktree } = context.task;
      if (
        !graph
          .prepare(
            `SELECT 1 FROM ideas i WHERE i.workstream_id=? AND i.id=?
      AND i.pending IS NULL AND i.status IN ('open','active')
      AND NOT EXISTS(SELECT 1 FROM agent_ideas a WHERE a.idea_id=i.id)`,
          )
          .get(ws, idea) ||
        ledger.prepare("SELECT 1 FROM owners WHERE idea=? AND worktree<>?").get(idea, worktree) ||
        ledger.prepare("SELECT 1 FROM active_relay_chats WHERE idea=?").get(idea)
      )
        return;
      try {
        const seat = coordinatorActor(profile, graph, local, ws, coordinator, current.agents, pin);
        return {
          workstream: ws,
          coordinator: seat.id,
          generation: seat.generation,
          observedAt: seat.observedAt,
          providerAllowed: true,
        };
      } catch {
        return;
      }
    },
    (workstream) => {
      observation = undefined;
      if (workstream !== ws) return;
      observation = available();
      if (!observation) return;
      // Count even unrelated local panes conservatively. Never infer a stop
      // from a lost heartbeat, or deduplicate a pane against a remote receipt.
      return {
        workstream,
        received: observation.received,
        workers: [],
        reservations: observation.agents
          .filter((a) => a.pane_id !== coordinator.actor)
          .map((a) => ({ workstreamId: ws, pane: a.pane_id, agentId: null, status: "busy" as const })),
      };
    },
  );
  ledger.exec(`CREATE TRIGGER IF NOT EXISTS dispatch_hold_idea BEFORE INSERT ON owners
    WHEN EXISTS (SELECT 1 FROM owners o JOIN dispatch_operations d USING(worktree)
       WHERE o.idea=NEW.idea AND d.state IN ${heldDispatchStates})
    BEGIN SELECT RAISE(ABORT,'Reconcile dispatch before registering another checkout'); END;`);
  const registered = ledger.prepare("SELECT scope FROM dispatch_runners WHERE runner=?").get(key);
  if (registered) requireMatch(matches(JSON.parse(String(registered.scope))));
  const { authority } = pool;
  const checkRunner = (id: string) =>
    requireMatch(
      ledger.prepare("SELECT 1 FROM dispatch_operations WHERE id=? AND runner=? AND workstream=?").get(id, key, ws),
    );
  return {
    exchange(token: string, body: unknown) {
      requireMatch(runnerKey((body as Scope).runner) === key);
      return locked(() => authority.exchange(token, body));
    },
    operator: {
      enroll: () => locked(() => authority.enroll(scope)),
      revoke: () => locked(() => authority.revoke(scope.runner)),
      approve: (grant: Grant, decision: Parameters<typeof pool.approve>[1]) =>
        locked(() => {
          requireMatch(matches(grant));
          return pool.approve(grant, decision);
        }),
      reserve: (grant: Grant) =>
        locked(() => {
          requireMatch(matches(grant));
          return authority.reserve(grant);
        }),
      withdraw: (grant: Grant, digest: string) =>
        locked(() => {
          requireMatch(matches(grant) && dispatchDigest(grant) === digest);
          return pool.withdraw(grant.task.id, digest);
        }),
      status: (id: string) =>
        locked(() => {
          checkRunner(id);
          return authority.status(id);
        }),
      resolve: (id: string, digest: string, proof: Parameters<typeof authority.resolve>[2]) =>
        locked(() => {
          checkRunner(id);
          authority.resolve(id, digest, proof);
        }),
    },
  };
}
