// Mechanical routing for the local execution protocol. No text classification,
// inbox fallback or retries after a possible send. The host chooses a verified
// delivery transport and must check the target again before any external write.
import type { DeliveryTarget, ExecutionStore, Json, Receipt, Task } from "./executionStore.ts";

type Batch = { batch: string; size: number };
export type Completion = "individual" | "record-only" | Batch;
const object = (value: Json | undefined): value is Record<string, Json> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export function completion(request: Json): Completion | undefined {
  if (!object(request) || !Object.hasOwn(request, "completion")) return undefined;
  const mode = request.completion;
  if (mode === "individual" || mode === "record-only") return mode;
  if (object(mode) && typeof mode.batch === "string" && mode.batch.trim() && mode.batch.length <= 128 &&
      !mode.batch.includes("\0") && typeof mode.size === "number" && Number.isSafeInteger(mode.size) && mode.size > 0)
    return { batch: mode.batch, size: mode.size };
  throw new TypeError("Invalid completion mode");
}

export function route(task: Task) {
  if (!object(task.payload)) return undefined;
  const { request, agent, generation } = task.payload;
  if (request === undefined || typeof agent !== "string" || !agent.trim() ||
      typeof generation !== "number" || !Number.isSafeInteger(generation) || generation <= 0) return undefined;
  const mode = completion(request);
  return mode && { agent, generation, mode };
}

export interface Report {
  batch: string | null;
  cancelled: string[];
  abandonedAfterStart: string[];
  results: Receipt[];
}

export interface DeliveryHost {
  // Return null when the Idea is not uniquely bound or delivery is disabled.
  current(workstream: string, scope: string): DeliveryTarget | null;
  // Resolve true only on positive evidence for this exact target. Acceptance
  // does not establish a wake, a user-visible message or a human read.
  send(target: Readonly<DeliveryTarget>, report: Report): Promise<boolean>;
}

export async function forwardResults(store: ExecutionStore, workstream: string, host: DeliveryHost) {
  const counts = { accepted: 0, unknown: 0 };
  const sends = store.localCandidates(workstream).map(async candidate => {
    const owner = host.current(workstream, candidate.scope);
    if (!owner || owner.workstream !== workstream || owner.scope !== candidate.scope) return;
    const target = Object.freeze({ ...owner });
    const group = store.claimReport(candidate.receiptId, target);
    if (!group) return;
    // Start immediately. A delayed receipt cannot prevent the next independent
    // result reaching its owner. A thrown transport error never authorizes retry.
    let accepted = false;
    try {
      const current = host.current(workstream, target.scope);
      if (current && current.workstream === workstream && current.scope === target.scope &&
          current.agent === target.agent && current.generation === target.generation)
        accepted = (await host.send(target, group.report)) === true;
    } catch { /* unknown */ }
    store.finishReport(group.claims, accepted);
    if (accepted) counts.accepted++;
    else counts.unknown++;
  });
  // Even when one database operation fails, account for every other in-flight
  // send before returning to the caller (including shutdown and test faults).
  const outcomes = await Promise.allSettled(sends);
  const failure = outcomes.find(r => r.status === "rejected");
  if (failure) throw failure.reason;
  return counts;
}
