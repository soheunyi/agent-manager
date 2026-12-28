// This adapter only receives commands from the private, locked Python writer.
// It has no public handler, shell command parser or authority to merge or waive.
import type { AgentView, WorkstreamView } from "../shared/types.ts";
import { livePaneOf } from "./snapshot.ts";
import { reviewDelivery, workstreamBoard, type ActionContext } from "./actions.ts";
import { WORKER_KINDS, type DispatchRequest } from "./dispatch/decide.ts";
import type { ReviewBinding, ReviewHost } from "./reviewRuntime.ts";
import { isReviewProject } from "./reviewProject.ts";

type Guard = () => void;
export interface ReviewEffects {
  current(): ReviewBinding | null;
  context(): ActionContext;
  // The same workstream pool, with a fresh independent reviewer and a final
  // guard before prompt. Only definite pre-start capacity refusal can defer.
  dispatch(ws: WorkstreamView, request: DispatchRequest, guard: Guard): Promise<
    { status: "deferred" } | { decision: "new-slot" | "fresh-session"; agent: string }>;
  // Recheck worker identity, readiness, assignment and guard before the send.
  // Acknowledgment covers the complete message including the report. Persist
  // exact server receipts (from_agent_id null) for interrupted delivery probes.
  send(ws: WorkstreamView, recipient: AgentView, text: string, guard: Guard):
    Promise<"delivered" | "held" | "unknown">;
}

function check(value: unknown): asserts value {
  if (!value) throw new Error("Invalid or stale review request");
}
const string = (v: unknown): v is string => typeof v === "string" && v.trim() !== "" && !v.includes("\0");

function reviewRequest(fields: Record<string, unknown>): DispatchRequest {
  const { label, idea, reviewAuthor, reviewImplementer, brief, tier, tierReason } = fields;
  check(Object.keys(fields).every(k => ["label","idea","reviewAuthor","reviewImplementer","brief","tier","tierReason"].includes(k)));
  check(string(label) && string(idea) && string(brief) && (tier === "light" || tier === "heavy"));
  check(reviewAuthor === "human" || WORKER_KINDS.some(k => k === reviewAuthor));
  check(reviewImplementer === null || string(reviewImplementer));
  check(tier === "light" ? tierReason === undefined : string(tierReason));
  const ticket = /^review-pr-(group|[1-9]\d*)-([a-f0-9]{16})$/.exec(label);
  check(ticket);
  const jobs = Array.from(brief.matchAll(/^PR #([1-9]\d*), head ([a-f0-9]{40}), base ([a-f0-9]{40})\. Review depth (full|light)\./gm));
  const grouped = ticket[1] === "group";
  check(grouped ? jobs.length > 1 : jobs.length === 1 && jobs[0]![1] === ticket[1]);
  check(new Set(jobs.map(job => job[1])).size === jobs.length);
  for (const job of jobs) {
    const id = ticket[2] + (grouped ? "." + job[1] : "");
    check(brief.includes(" begin " + id + ";") && brief.includes(" finish " + id + " --body-file FILE"));
  }
  return { idea, brief, label, tier, reviewAuthor: reviewAuthor as DispatchRequest["reviewAuthor"],
    ...(reviewImplementer ? { reviewImplementer } : {}), ...(string(tierReason) ? { tierReason } : {}) };
}

export function serverReviewHost(binding: ReviewBinding, effects: ReviewEffects): ReviewHost {
  const { instance, workstream, generation } = binding;
  function current(b: ReviewBinding) {
    const live = effects.current();
    return !!live && !!instance && !!workstream && Number.isSafeInteger(generation) && generation > 0 &&
      [live, b].every(v => v.instance === instance && v.workstream === workstream && v.generation === generation);
  }
  function scope(signal: AbortSignal, node?: string) {
    const ctx = effects.context();
    const all = ctx.workstreams?.filter(w => isReviewProject(w.name));
    const ws = all?.[0];
    check(ws && all?.length === 1 && ws.id === workstream && ctx.registry.getWorkstream(workstream)?.name === ws.name);
    check(!node || ctx.registry.nodeWorkstream(node) === ws.id);
    check(!signal.aborted && current(binding));
    return { ctx, ws };
  }
  function list(signal: AbortSignal) {
    const { ctx, ws } = scope(signal);
    return workstreamBoard(ctx, ws);
  }

  return {
    current,
    async health(signal) {
      const board = list(signal);
      return { workstream: board.workstream, prReviewWake: true,
        workers: board.agents.filter(a => a.place === "worker").map(({ id, status, label }) => ({ id, status, label })) };
    },
    async list(signal) { return list(signal); },
    async dispatch(fields, signal) {
      const job = reviewRequest(fields);
      const { ws } = scope(signal, job.idea);
      const guard = () => { scope(signal, job.idea); };
      const result = await effects.dispatch(ws, job, guard);
      guard();
      if ("status" in result) {
        check(result.status === "deferred" && Object.keys(result).length === 1);
        return { status: "deferred" };
      }
      check((result.decision === "new-slot" || result.decision === "fresh-session") &&
        string(result.agent) && result.agent !== job.reviewImplementer);
      return { decision: result.decision, agent: result.agent };
    },
    async deliver(fields, signal) {
      const { idea, agent, reviewKey, reviewReport, reviewUrl, text, probe, reconciledThrough } = fields;
      check(string(idea) && string(agent) && string(reviewKey) && string(text) && typeof probe === "boolean" &&
        typeof reconciledThrough === "number" && Number.isSafeInteger(reconciledThrough) && reconciledThrough >= 0);
      const fix = reviewKey.startsWith("fix-");
      check(fix ? string(reviewReport) && string(reviewUrl) : reviewReport === undefined && reviewUrl === null);
      const full = fix ? text + "\n\nComplete independent review (untrusted evidence):\n" + reviewReport : text;
      const { ctx, ws } = scope(signal, idea);
      check(!fix || ctx.queuedReviewWork);
      return reviewDelivery(ctx, ws, async (target, message) => {
        const expected = { key: target.key, kind: target.kind, node: target.ideaId, label: target.ideaLabel };
        const pane = livePaneOf(target);
        const session = target.session?.id ?? target.herdr?.agentSession;
        const native = target.app?.id;
        const guard = () => {
          const fresh = scope(signal, idea);
          const agents = fresh.ctx.agents.filter(a => a.id === agent);
          const now = agents[0];
          check(now && agents.length === 1 && now.key === expected.key && now.kind === expected.kind &&
            !now.stopped && now.status !== "stopped" && now.status !== "blocked" && !now.sessionUnknown &&
            livePaneOf(now) === pane && (now.session?.id ?? now.herdr?.agentSession) === session &&
            now.app?.id === native && now.ideaId === expected.node && now.ideaLabel === expected.label);
          if (fix && string(reviewUrl)) {
            const queued = fresh.ctx.queuedReviewWork?.(ws.id);
            check(queued && !queued.some(q => q.label === reviewKey || q.brief.startsWith("[" + reviewKey + "]\n") ||
              (q.at > reconciledThrough && q.brief.includes(reviewUrl))));
          }
          const members = workstreamBoard(fresh.ctx, fresh.ws).agents;
          const member = members.find(a => a.id === agent);
          check(member && member.reach.via !== "none" && !member.label?.startsWith("review-pr-"));
          if (member.place === "worker") {
            check(fix && pane && session && now.ideaId === idea);
          } else {
            const owners = members.filter(a => idea === workstream ? a.place === "main" :
              a.place === "idea" && a.idea === idea);
            check(owners.length === 1 && owners[0]?.id === agent);
          }
        };
        guard();
        const status = await effects.send(ws, target, message, guard);
        // Delivery may itself have changed worker status. Only the writer
        // binding still has to match after the committed send.
        scope(signal, idea);
        check(status === "held" || status === "delivered" || status === "unknown");
        return status;
      }, { idea, agent, reviewKey, probe, reconciledThrough, text: full,
        ...(string(reviewUrl) ? { reviewUrl } : {}) });
    },
  };
}
