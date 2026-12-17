import type { RequestHost } from "./ideaRequests.ts";
import type { ActionContext } from "./actions.ts";
import { type Attempt, type ExecutionStore, LOCAL_PROTOCOL } from "./executionStore.ts";
import { DispatchError } from "./dispatch/decide.ts";
import { exclusions } from "./dispatch/localExecution.ts";
import type { DispatchRuntime } from "./dispatch/runtime.ts";
import type { PoolAuthority } from "./dispatch/ideaScheduler.ts";
import { localReviewDelivery } from "./localReviewDelivery.ts";
import type { localIdeaService } from "./localIdeaService.ts";
import { serverReviewHost, type ReviewEffects } from "./serverReviewHost.ts";
import { ReviewRuntime, type ReviewBinding } from "./reviewRuntime.ts";

interface Host extends Pick<PoolAuthority,"account"|"live"> {
  runtime: DispatchRuntime;
  service: ReturnType<typeof localIdeaService>;
  context(): ActionContext;
  screen(pane: string): Promise<string>;
  main(ws: string, agent: string, thread: string): boolean;
}

// Fix reconciliation must see durable briefs in addition to the legacy queue.
// Even an old-owner request may cover this finding. Only its owner can cancel it.
function queued(store: ExecutionStore, ws: string) {
  return store.openAttempts(ws).flatMap(a => {
    if (a.state !== "queued") return [];
    const task = store.getTask(a.taskId);
    const p = task?.payload as { protocol?: string; request?: { request?: { label?: string; brief?: string } } };
    const r = p?.request?.request;
    if (p?.protocol !== LOCAL_PROTOCOL || !r?.label || !r.brief) throw Error("Unrecognized queued task");
    return [{ label:r.label, brief:r.brief, at:a.createdAt }];
  });
}

export function localReviewService(binding: ReviewBinding, io: Host) {
  const { runtime, service } = io;
  const { scheduler, owners, store, admit } = service;
  const { coordinator } = runtime;
  const ws = binding.workstream;
  const context = () => {
    const ctx = io.context();
    return { ...ctx, queuedReviewWork: (id: string) => [
      ...queued(store,id), ...(ctx.queuedReviewWork?.(id) ?? []),
    ] };
  };
  const available = (id: string, agent: string, session: string, pane: string) => {
    if (ws !== id || !admit() || coordinator.queue.size(ws) ||
        coordinator.reservations(ws).some(r => r.pane === pane || r.agentId === agent)) return false;
    const worker = io.context().registry.get(agent);
    if (!worker || worker.kind === "codex") return false;
    return !store.openAttempts(ws).some(a => a.worker && (a.worker.worker === agent ||
      a.worker.session === session || a.worker.assignment?.pane === pane));
  };
  const makeDispatch = (blocked = new Set<string>()): ReviewEffects["dispatch"] => async (stream, request, guard) => {
    let chosen = false;
    // pr_review has durably reserved this ticket before requesting a launch.
    // Do not insert a competing launch intent or a second queue entry.
    try {
      const result = await coordinator.dispatchLocal(ws, async () => {
        guard();
        if (stream.id !== ws || !request.reviewAuthor) throw Error("Unverified review");
        const waiting = (rows: Attempt[]) => rows.some(a => a.state === "queued" && scheduler.local.queued(ws,a.attemptId));
        if (waiting(store.openAttempts(ws))) return null;
        // Inventory can change during live reads. No review launch has been
        // requested yet, so this refusal can release the pending ticket.
        const pool = await scheduler.verifiedPool(ws,"review").catch(() => null);
        guard();
        const active = store.openAttempts(ws);
        if (!pool || waiting(active)) return null;
        const slots = pool.slots;
        const excluded = exclusions(store,slots.filter(s=>s.state!=="stopped"),active);
        for (const s of slots) if (s.agentId && blocked.has(s.agentId)) excluded.add(s.pane);
        return { ...pool,slots,request:{ ...request,actorId:"server-review" },local:{
          excluded,check:guard,
          decision(d) {
            if (d.action === "queue") return;
            if (d.action === "reuse-chat") throw Error("Reviewer needs a fresh session");
            chosen = true;
          },
          async prompt(agent,session,pane,provider,text,assign,send) {
            guard();
            if (!agent || !session || blocked.has(agent) || agent === request.reviewImplementer || !available(ws,agent,session,pane))
              throw Error("Unverified review worker");
            const expected = { workstream:ws,scope:"idea:"+request.idea };
            const before = await scheduler.verify(expected,agent,session,pane,"before-assignment");
            if (!before || before.provider !== provider) throw Error("Unverified review placement");
            guard();
            await assign();
            const after = await scheduler.verify(expected,agent,session,pane,"before-prompt");
            if (!after || after.provider !== provider || before.accountKey !== after.accountKey ||
                !available(ws,agent,session,pane)) throw Error("Review worker changed");
            guard();
            await send(text);
          },
        } };
      });
      if (!result) return { status:"deferred" };
      if (result.status !== "dispatched" || result.decision.action === "reuse-chat" || !result.agentId)
        throw Error("Unconfirmed review dispatch");
      return { agent:result.agentId, decision:result.decision.action };
    } catch (err) {
      if (err instanceof DispatchError && err.code === "review_agy_not_started") return { status:"deferred" };
      if (!chosen && err instanceof DispatchError &&
          ["review_deferred","local_deferred","local_held"].includes(err.code)) return { status:"deferred" };
      throw err;
    } finally { runtime.releaseLocalReservations(ws); }
  };
  const send = localReviewDelivery({
    context, available, app:(id,agent,thread) => {
      if (ws !== id || !admit()) return false;
      const b = owners.byThread(thread) ?? owners.byThread("agy:"+thread);
      return (b?.agent === agent && b.workstream === ws) || io.main(ws,agent,thread);
    },
    exclusive:(id,run)=>coordinator.withWorkstreamLock(id,run),
    list:io.live, screen:io.screen,
  });
  const host = serverReviewHost(binding,{current:()=>admit()?binding:null,context,dispatch:makeDispatch(),send});
  const reviews=new ReviewRuntime(binding,host);
  const command: NonNullable<RequestHost["review"]> = async (b,job,current) => {
    const guard=()=>b.workstream===ws && current() && admit();
    const scoped={ ...host, current:guard,
      async dispatch(fields:Record<string,unknown>,signal:AbortSignal) {
        const {excluded,...request}=fields;
        if (job.op!=="dispute" || !Array.isArray(excluded) || !excluded.includes(b.agent) ||
            !excluded.every(id=>typeof id==="string" && id) || request.idea!==b.idea)
          throw Error("Unverified reviewer exclusions");
        const actor=serverReviewHost(binding,{current:()=>guard()?binding:null,context,
          dispatch:makeDispatch(new Set(excluded)),send});
        return actor.dispatch(request,signal);
      }
    };
    return reviews.command({...job,idea:b.idea,agent:b.agent,generation:b.generation},guard,scoped);
  };
  return { host, runtime:reviews, command };
}
