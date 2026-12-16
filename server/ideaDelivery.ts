import { agyId } from "./agyIdea.ts";
import { claudeHost } from "./claudeIdea.ts";
import { MAX_MESSAGE } from "./actions.ts";
import { withIdeaResultOwner } from "./codexDirect.ts";
import type { DeliveryTarget } from "./executionStore.ts";
import type { IdeaBinding } from "./ideaCaller.ts";
import type { DeliveryHost, Report } from "./resultRouting.ts";

type Rpc = <T>(method: string, params: Record<string, unknown>) => Promise<T>;
type Owner = Readonly<DeliveryTarget>;
type Observation = "context-accepted" | "wake-requested" | "turn-started";
interface IdeaDirectory {
  inbox?: import("./desktopTrial.ts").Inbox;
  // Resolve a pinned, primary, local Idea. Return null during transitions.
  current(workstream: string, scope: string): IdeaBinding | null;
  observe?(event: Observation, receipts: readonly string[], turn?: string): void;
}

async function state(rpc: Rpc, threadId: string) {
  const { thread } = await rpc<{ thread?: {
    id: string; status?: { type: string; activeFlags?: unknown };
  } }>("thread/read", { threadId, includeTurns: false });
  if (thread?.id !== threadId) return null;
  const flags = thread.status?.activeFlags;
  if (flags !== undefined && (!Array.isArray(flags) || flags.length)) return null;
  const type = thread.status?.type;
  return type === "active" || type === "idle" || type === "notLoaded" ? type : null;
}

// forwardResults has already excluded quiet successes, checked group
// completeness and durably claimed each receipt. Never retry an uncertain
// write. Return false for reconciliation, even if only the wake is uncertain.
export function ideaDelivery(directory: IdeaDirectory, connect = withIdeaResultOwner): DeliveryHost {
  const pending = new Map<string, Promise<boolean>>();
  function binding(workstream: string, scope: string) {
    const b = directory.current(workstream, scope);
    if (!b?.threadId.trim() || b.workstream !== workstream || "idea:" + b.idea !== scope ||
        !b.agent.trim() || !Number.isSafeInteger(b.generation) || b.generation < 1) return null;
    return { ...b };
  }
  function current(workstream: string, scope: string) {
    const b = binding(workstream, scope);
    return b && { workstream, scope, agent: b.agent, generation: b.generation };
  }

  async function deliver(owner: Owner, threadId: string, report: Report) {
    const { workstream, scope, agent, generation } = owner;
    function valid() {
      const b = binding(workstream, scope);
      return b?.threadId === threadId && b.agent === agent && b.generation === generation;
    }
    if (!valid() || !report.results.length || report.results.some(r =>
        r.workstream !== workstream || r.scope !== scope || r.state !== "claimed")) return false;
    const ids = Object.freeze(report.results.map(r => r.receiptId));
    const observe = (event: Observation, turn?: string) => {
      try { directory.observe?.(event, ids, turn); } catch { /* diagnostics never authorize a retry */ }
    };
    const call_id = "am_result_" + crypto.randomUUID();
    const frame = (receipts: readonly string[], untrusted: object) => [
      { type: "function_call", call_id, name: "agent_manager_worker_results", arguments: JSON.stringify({ receipts }) },
      { type: "function_call_output", call_id,
        output: JSON.stringify({ source: "Agent Manager", event: "worker-results", untrusted }) },
    ];
    // Budget the serialized envelope, including nested escaping. A large
    // report remains available by the original job key in the durable store.
    const bounded = (inbox=false) => {
      const { batch, cancelled, abandonedAfterStart, results } = report;
      const fits = (items: ReturnType<typeof frame>) => inbox
        ? items[1]!.output!.length <= MAX_MESSAGE-128
        : Buffer.byteLength(JSON.stringify(items)) <= 256 * 1024;
      let bytes = 0;
      if (results.length + cancelled.length + abandonedAfterStart.length <= 2048 &&
          results.every(r => (bytes += Buffer.byteLength(JSON.stringify(r.payload))) <= 256 * 1024)) {
        const full = frame(ids, { batch, cancelled, abandonedAfterStart,
          results: results.map(r => ({ attempt: r.attemptId, status: r.payload.status, result: r.payload.result })) });
        if (fits(full)) return full;
      }
      const summary = { batch, truncated: true, totalResults: results.length,
        failed: results.filter(r => r.payload.status === "failed").length,
        cancelledCount: cancelled.length, abandonedAfterStartCount: abandonedAfterStart.length,
        retrieve: "Check status by original job key for full results. Do not repeat execution." };
      const sample = results.slice(0, inbox ? 128 : 512).map(r => ({ attempt: r.attemptId, status: r.payload.status }));
      return frame(ids.slice(0, sample.length), { ...summary, results: sample, omittedResults: results.length - sample.length });
    };
    if(agyId(threadId)||claudeHost(threadId)){
      const b=binding(workstream,scope);
      if(!directory.inbox || !b || !valid()) return false;
      return directory.inbox(b,JSON.parse(bounded(true)[1]!.output!),valid,true);
    }

    return connect(async rpc => {
      const initial=await state(rpc,threadId);
      if (!initial || !valid()) return false;
      if(initial==="notLoaded"){
        const b=binding(workstream,scope);
        if (!directory.inbox || !b || !valid()) return false;
        return directory.inbox(b,JSON.parse(bounded(true)[1]!.output!),valid,true);
      }
      const items=bounded();
      const ack = await rpc("thread/inject_items", { threadId, items });
      if (!ack || typeof ack !== "object" || Array.isArray(ack) || Object.keys(ack).length) return false;
      observe("context-accepted");
      // A turn may have started or ended during injection. Never steer a
      // running user conversation or wake a blocked or replaced owner.
      const now = await state(rpc, threadId);
      if (!now || now==="notLoaded" || !valid()) return false;
      if (now === "active") return true;
      // Empty input consumes the application tool data without attributing
      // words to the user. Even a blank text item creates a user message.
      observe("wake-requested");
      if (!valid()) return false;
      const { turn } = await rpc<{ turn?: { id?: string; status?: string } }>("turn/start", { threadId, input: [] });
      if (typeof turn?.id !== "string" || !turn.id.trim() || turn.status !== "inProgress") return false;
      observe("turn-started", turn.id);
      return true;
    });
  }

  return { current, send(owner, report) {
    const b = binding(owner.workstream, owner.scope);
    if (!b || b.agent !== owner.agent || b.generation !== owner.generation) return Promise.resolve(false);
    // Serialize only the short native writes for one thread. A second
    // independent completion can join a turn the first one just started.
    const prior = pending.get(b.threadId);
    const run = () => deliver(owner, b.threadId, report);
    const sent = prior ? prior.then(run, run) : run();
    pending.set(b.threadId, sent);
    return sent.finally(() => {
      if (pending.get(b.threadId) === sent) pending.delete(b.threadId);
    });
  } };
}
