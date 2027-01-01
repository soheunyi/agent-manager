// Historical local API fixture. Exercises real worker, registry and review behavior
// under pre-upgrade inputs. Never imported by the service.
import { type ActionContext, resolveAgentRef, MAX_MESSAGE, reviewDelivery, reachOf, managerMessage } from "../server/actions.ts";
import type { AgentView, HandoffRequest, IdeaView, ProviderUsage, SendRequest, TaskRequest, WorkstreamView } from "../shared/types.ts";
import { dropSuperseded, nearestWorkstream, workstreamMembers } from "../shared/following.ts";
import { placeIndex } from "../shared/places.ts";
import { CODEX_THREAD_PREFIX, resolveCodexThread } from "../server/codexThreads.ts";
import {
  DispatchError,
  WORKER_KINDS,
  type WorkerKind,
  dispatchRegistryOf,
  type DispatchActionOutput,
  type DispatchFollowUp,
  type DispatchRequest,
} from "../server/dispatch.ts";
import { healthReport } from "../server/health.ts";
import { HerdrError } from "../server/herdr.ts";
import { MAX_TASK, RegistryError, type MessageRow, type ParentChangeRow, type Registry, type TaskRow } from "../server/registry.ts";
import { livePaneOf } from "../server/snapshot.ts";

function stoppedByPane(pane: string, agents: AgentView[]): AgentView | undefined {
  const m = agents.filter((a) => a.id && a.stopped?.paneId === pane);
  return m.length === 1 ? m[0] : undefined;
}

function need(ref: unknown, agents: AgentView[], what: string, fallback?: typeof stoppedByPane): AgentView {
  const a = resolveAgentRef(ref, agents) ?? (typeof ref === "string" && ref ? fallback?.(ref, agents) : undefined);
  if (!a || !a.id) {
    if (typeof ref === "string" && ref.startsWith(CODEX_THREAD_PREFIX)) {
      const m = resolveCodexThread(ref.slice(CODEX_THREAD_PREFIX.length), agents);
      if ("error" in m) throw new RegistryError(404, `${what}: ${m.error}`);
    }
    throw new RegistryError(404, `${what} is not in the current snapshot: ${String(ref)}`);
  }
  return a;
}

function serverManaged(ctx:ActionContext, ws:string|undefined) {
  return !!ws && (ctx.localTrial?.workstream===ws || ctx.localTrial?.members?.some(m=>m.workstream===ws));
}

function parked(ctx:ActionContext, agent:string|undefined) {
  return !!agent && !!ctx.workstreams?.some(w=>w.coordinatorId===agent && serverManaged(ctx,w.id));
}

function retireStoppedTwins(ctx: ActionContext, wsId: string, idea: string, label: string, keep: string, by: string, now: number): string[] {
  const places = contextPlaces(ctx);
  const out: string[] = [];
  for (const a of ctx.agents) {
    if (!a.stopped || !a.id || a.id === keep || a.ideaLabel !== label) continue;
    const p = places.of(a);
    if (p.kind !== "worker" || p.ws.id !== wsId || (a.ideaId ?? wsId) !== idea) continue;
    ctx.registry.setAgentIdea(a.id, null, by, now);
    out.push(a.id);
  }
  return out;
}

export interface IdeaRequest {
  actor: string;
  op: "list" | "propose" | "finding" | "status" | "assign" | "unassign" | "explain" | "health" | "dispatch" | "review-delivery" | "dispatch-cancel";
  /** dispatch-cancel: the queued dispatch ID from op:"health" `dispatchQueue` (for example "dq-5"). */
  id?: string;
  /** propose: parent node; finding, status, assign, dispatch: the node. An idea ID; omitted = the workstream root. */
  idea?: string;
  name?: string;
  description?: string;
  text?: string;
  status?: string;
  /** propose and status (done, dropped): why, in 1 to 3 sentences. The skill requires it; the page flags a proposal without it. */
  why?: string;
  /** propose: a detailed plan (markdown). Optional but expected for real proposals. */
  plan?: string;
  /** assign: the agent to put on the idea (manager ID, snapshot key or herdr pane ID). */
  agent?: string;
  /** assign, dispatch: a short label for what the worker does (for example "reviewer"), shown on the page. */
  label?: string;
  /** dispatch: task brief for the worker. */
  brief?: string;
  /** dispatch: earlier task, label, session, or pane this continues. */
  followUp?: string | DispatchFollowUp | null;
  /** dispatch: requested worker kind (claude, codex, agy). */
  kind?: string | null;
  /** dispatch: requested model name. */
  model?: string | null;
  reviewImplementer?: string;
  reviewKey?: string;
  reviewUrl?: string;
  reconciledThrough?: number;
  probe?: boolean;
  reviewAuthor?: WorkerKind | "human";
  /** dispatch: executor tier, "light" (default) or "heavy". */
  tier?: string | null;
  /** dispatch: one line on why the task needs the heavy tier (required with tier "heavy"). */
  tierReason?: string | null;
}

/** The workstream whose coordinator `actor` is, or throws 403. */
/**
 * The workstream whose coordinator `actor` is: the one that stores it (4.15). Legacy rule, only for a
 * workstream with no stored coordinator: an agent with the coordinator role in its old tree. After the
 * 2026-12-03 reset no agent has that role, so in practice only the stored coordinator counts.
 */
function coordinatorWorkstream(ctx: ActionContext, actor: AgentView): WorkstreamView {
  const all = ctx.workstreams ?? [];
  const stored = all.find((w) => w.coordinatorId && w.coordinatorId === actor.id);
  if (parked(ctx,actor.id) || serverManaged(ctx,stored?.id))
    throw new RegistryError(409,"This workstream uses direct Idea requests");
  if (stored) return stored;
  if (actor.role === "coordinator") {
    const ws = nearestWorkstream(actor, ctx.agents, all);
    if (ws && !ws.coordinatorId && !serverManaged(ctx,ws.id)) return ws;
    throw new RegistryError(403, "this coordinator is in no workstream; the user sets it on a workstream (root idea's panel)");
  }
  throw new RegistryError(403, "only a workstream's coordinator writes to its idea map");
}

/** A workstream's coordinator: the stored one, else (no stored one) the legacy role rule. */
function coordinatorOf(members: AgentView[]): AgentView | null {
  const orchs = members.filter((a) => a.role === "coordinator");
  return orchs.find((a) => a.herdr && !a.stopped) ?? orchs.find((a) => !a.stopped) ?? orchs[0] ?? null;
}

function coordinatorFor(ctx: ActionContext, ws: WorkstreamView): AgentView | null {
  if (serverManaged(ctx,ws.id)) return null;
  if (ws.coordinatorId) return ctx.agents.find((a) => a.id === ws.coordinatorId) ?? null;
  return coordinatorOf(workstreamMembers(ctx.agents, ctx.workstreams ?? [], ws.id));
}

function contextPlaces(ctx: ActionContext) {
  const ideas = ctx.registry.listIdeas().map((i) => ({ id: i.id, workstreamId: i.workstream_id, name: i.name }) as IdeaView);
  return placeIndex(ctx.agents, ctx.workstreams ?? [], ideas);
}

/**
 * The model a coordinator named that the server ignores: any non-empty name while worker defaults are
 * configured (the tier's model is used instead), else null.
 */
export function ignoredCoordinatorModel(model: unknown, tierDefaultsConfigured: boolean): string | null {
  const name = typeof model === "string" ? model.trim() : "";
  return tierDefaultsConfigured && name ? name : null;
}

async function dispatchIdeaOp(ctx: ActionContext, body: Partial<IdeaRequest>): Promise<DispatchActionOutput> {
  const actor = need(body.actor, ctx.agents, "actor");
  const ws = coordinatorWorkstream(ctx, actor);
  const node = body.idea || ws.id;
  if (ctx.registry.nodeWorkstream(node) !== ws.id) {
    throw new RegistryError(403, "that idea belongs to another workstream");
  }
  if (!ctx.dispatchWorker) {
    throw new RegistryError(501, "dispatch is not configured");
  }
  const brief = typeof body.brief === "string" ? body.brief.trim() : "";
  if (!brief) throw new RegistryError(400, "brief is required");
  if (brief.length > MAX_MESSAGE) throw new RegistryError(400, `brief must be at most ${MAX_MESSAGE} characters`);
  const label = typeof body.label === "string" ? body.label.trim() : "";
  if (!label) throw new RegistryError(400, "label is required");

  if (
    body.followUp !== undefined &&
    body.followUp !== null &&
    typeof body.followUp !== "string" &&
    (typeof body.followUp !== "object" || Array.isArray(body.followUp))
  ) {
    throw new RegistryError(400, "followUp must be a string or object");
  }
  if (body.kind !== undefined && body.kind !== null && typeof body.kind !== "string") {
    throw new RegistryError(400, "kind must be a string or null");
  }
  if (body.model !== undefined && body.model !== null && typeof body.model !== "string") {
    throw new RegistryError(400, "model must be a string or null");
  }
  const tier = body.tier === undefined || body.tier === null || body.tier === "" ? null : body.tier;
  if (tier !== null && tier !== "light" && tier !== "heavy") {
    throw new RegistryError(400, 'tier must be "light" or "heavy"');
  }
  const tierReason = typeof body.tierReason === "string" ? body.tierReason.trim().slice(0, 300) : "";
  if (tier === "heavy" && !tierReason) {
    throw new RegistryError(400, "tierReason is required with tier \"heavy\": say in one line why the task needs it");
  }

  if (body.reviewAuthor !== undefined && body.reviewAuthor !== "human" && !WORKER_KINDS.includes(body.reviewAuthor)) {
    throw new RegistryError(400, "unsupported PR author provider");
  }
  const hasKind = typeof body.kind === "string" && body.kind.trim().length > 0;
  const ignoredModel = hasKind ? null : ignoredCoordinatorModel(body.model, ctx.tierDefaultsConfigured === true);

  try {
    const result = await ctx.dispatchWorker({
      actor,
      workstream: ws,
      nodeId: node,
      request: {
        brief,
        idea: node,
        label,
        followUp: body.followUp ?? null,
        kind: body.kind ?? null,
        model: ignoredModel ? null : (body.model ?? null),
        ...(body.reviewAuthor ? { reviewAuthor: body.reviewAuthor, reviewImplementer: body.reviewImplementer } : {}),
        ...(tier ? { tier } : {}),
        ...(tierReason ? { tierReason } : {}),
      },
    });
    return ignoredModel ? { ...result, modelIgnored: ignoredModel } : result;
  } catch (err) {
    if (err instanceof DispatchError) {
      throw new RegistryError(err.status, err.message);
    }
    throw err;
  }
}

/** Refresh the HTTP view before draining work that a successful unassign made runnable. */
export async function handleIdeaRequest(
  ctx: ActionContext,
  body: Partial<IdeaRequest>,
  refresh: () => Promise<void>,
  onWorkerUnassigned: (wsId: string) => void,
): Promise<unknown> {
  const result = await ideaAction(ctx, body);
  await refresh();
  if (body.op === "unassign") {
    onWorkerUnassigned(coordinatorWorkstream(ctx, need(body.actor, ctx.agents, "actor")).id);
  }
  return result;
}

/** The coordinator's idea-map operations. Returns a plain object (or Promise for op:"dispatch") for the JSON reply. */
export function ideaAction(ctx: ActionContext, body: Partial<IdeaRequest>): unknown {
  if (body.op === "dispatch") {
    return dispatchIdeaOp(ctx, body);
  }
  const actor = need(body.actor, ctx.agents, "actor");
  const ws = coordinatorWorkstream(ctx, actor);
  const node = body.idea || ws.id;
  if (ctx.registry.nodeWorkstream(node) !== ws.id) throw new RegistryError(403, "that idea belongs to another workstream");
  const now = ctx.now();
  switch (body.op) {
    case "review-delivery": return reviewDelivery(ctx, ws, actor, body);
    case "dispatch-cancel": {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) throw new RegistryError(400, "id is required: the queued dispatch ID from op:\"health\" dispatchQueue");
      if (!ctx.cancelQueuedDispatch) throw new RegistryError(501, "dispatch is not configured");
      try {
        return { cancelled: ctx.cancelQueuedDispatch(ws.id, id) };
      } catch (err) {
        if (err instanceof DispatchError) throw new RegistryError(err.status, err.message);
        throw err;
      }
    }
    case "list": return workstreamBoard(ctx, ws);
    case "propose": {
      const idea = ctx.registry.addIdea(node, body.name, body.description, actor.id, true, now, { rationale: body.why, plan: body.plan });
      return { id: idea.id, pending: idea.pending, note: "waits for the user's approval on the map" };
    }
    case "finding": {
      const f = ctx.registry.addFinding(node, body.text, actor.id, now);
      return { idea: f.idea_id, at: f.at };
    }
    case "status": {
      if (node === ws.id) throw new RegistryError(400, "the workstream root has no status");
      const idea = ctx.registry.proposeIdeaStatus(node, body.status, actor.id, now, body.why);
      return { id: idea.id, status: idea.status, pending: idea.pending };
    }
    case "assign": {
      const agent = need(body.agent, ctx.agents, "agent");
      // Workers only: not Main, an idea's thread or a coordinator, and not a worker of another workstream.
      const place = contextPlaces(ctx).of(agent);
      if (place.kind === "main" || place.kind === "idea" || place.kind === "coordinator") {
        throw new RegistryError(403, "that agent is a thread or coordinator, not a worker");
      }
      if (place.kind === "worker" && place.ws.id !== ws.id) throw new RegistryError(403, "that agent works for another workstream");
      const label = typeof body.label === "string" ? body.label : null;
      ctx.registry.setAgentIdea(agent.id, node, actor.id, now, label);
      // A revived worker takes over its stopped record: same idea and label (live test 2026-12-03).
      const replaced = label ? retireStoppedTwins(ctx, ws.id, node, label, agent.id, actor.id, now) : [];
      const isDispatched =
        Boolean(agent.dispatch) ||
        (ctx.isDispatchedWorker?.(agent.id) ?? false) ||
        Boolean(dispatchRegistryOf(ctx.registry)?.dispatchedWorkers(ws.id).some((r) => r.agent_id === agent.id && r.closed_at == null));
      if (!isDispatched) {
        ctx.onHandStartedAssign?.({ ws, actor, agent, ideaId: node, label, now });
      }
      return replaced.length ? { agent: agent.id, idea: node, replaced } : { agent: agent.id, idea: node };
    }
    case "unassign": {
      // Health can name a stopped worker by its old pane when that pane is unoccupied and unambiguous.
      const agent = need(body.agent, ctx.agents, "agent", stoppedByPane);
      const place = contextPlaces(ctx).of(agent);
      if (place.kind !== "worker" || place.ws.id !== ws.id) throw new RegistryError(403, "that agent is not a worker of your workstream");
      ctx.registry.setAgentIdea(agent.id, null, actor.id, now);
      dispatchRegistryOf(ctx.registry)?.closeDispatched(agent.id, now);
      return { agent: agent.id, idea: null };
    }
    case "explain": {
      if (node === ws.id) throw new RegistryError(400, "give the idea ID to explain");
      const idea = ctx.registry.explainIdea(node, body.why, body.plan, now);
      return { id: idea.id, hasPlan: !!idea.plan };
    }
    case "health": {
      // Workers, threads and problems of the coordinator's workstream (server/health.ts).
      const wsView = (ctx.workstreams ?? []).find((w) => w.id === ws.id);
      if (!wsView) throw new RegistryError(404, "workstream not in the snapshot");
      const ideas = ctx.registry.listIdeas().map((i) => ({ id: i.id, workstreamId: i.workstream_id, name: i.name }) as IdeaView);
      const ids = contextPlaces(ctx).members(ws.id).flatMap((a) => (a.id ? [a.id] : []));
      const report = healthReport({
        ws: wsView,
        agents: ctx.agents,
        workstreams: ctx.workstreams ?? [],
        ideas,
        now,
        oldestQueued: ctx.registry.oldestQueued(),
        errors: ctx.registry
          .messageErrors(ids, now - 2 * 3600_000)
          .map((m) => ({ from: m.from_agent_id, to: m.to_agent_id, error: m.error, sentAt: m.sent_at })),
        launchArgsByPane: ctx.launchArgsByPane,
      });
      return {
        ...report,
        ...(ws.name === "Agent Manager" ? { prReviewWake: "Historical fixture." } : {}),
        usage: ctx.usage ?? [],
        peerDigest: ctx.registry.peerMailbox.workstreamDigest(ws.id),
        ...(ctx.dispatchQueue ? { dispatchQueue: ctx.dispatchQueue(ws.id) } : {}),
      };
    }
    default:
      throw new RegistryError(400, "op must be list, propose, finding, status, assign, unassign, explain, health, dispatch or dispatch-cancel");
  }
}

/**
 * The user's "start an agent on this idea": one herdr delivery of the idea to the workstream's
 * coordinator, logged like any message. Throws 409 when the workstream has no coordinator.
 */
export async function sendIdeaToCoordinator(ctx: ActionContext, nodeId: string): Promise<MessageRow> {
  const wsId = ctx.registry.nodeWorkstream(nodeId);
  const ws = (ctx.workstreams ?? []).find((w) => w.id === wsId);
  if (serverManaged(ctx,wsId ?? undefined))
    throw new RegistryError(409,"Server dispatch is enabled. Request work from an enrolled Idea chat.");
  const orch = ws ? coordinatorFor(ctx, ws) : null;
  if (!ws || !orch) throw new RegistryError(409, "this workstream has no coordinator; start one on the workstream card");
  const idea = ctx.registry.getIdea(nodeId);
  const what = idea ? `the idea "${idea.name}" (id ${idea.id})` : `the workstream's main question (root)`;
  const desc = idea?.description ? ` Description: ${idea.description}` : "";
  const text =
    `[agent-manager] The user asks you to start work on ${what} in workstream "${ws.name}".${desc} ` +
    `Use the idea-map section of the agent-manager skill to resolve the current idea link and check for conflicting assignments before dispatch. Delegate to one owner and report the result to Main.`;
  return (await managerMessage(ctx, orch, text)) as MessageRow;
}

/** What the retired op:"list" answered. */
function workstreamBoard(ctx: ActionContext, ws: WorkstreamView) {
  const ideas = ctx.registry.listIdeas().filter((i) => i.workstream_id === ws.id);
  const idx = contextPlaces(ctx);
  // Hide stopped rows that a newer agent replaced (same pane), as the page does.
  const shown = new Set(dropSuperseded(ctx.agents, new Set(ws.threadIds)).map((a) => a.key));
  return {
    workstream: { id: ws.id, name: ws.name },
    ideas: ideas.map((i) => ({ id: i.id, parent: i.parent_id ?? "root", name: i.name, status: i.status, pending: i.pending })),
    // Every agent of the workstream with its place (4.15); workers show the idea and label you gave them.
    agents: idx
      .members(ws.id)
      .filter((a) => shown.has(a.key))
      .map((a) => {
        const p = idx.of(a);
        return {
          pane: livePaneOf(a) ?? a.stopped?.paneId ?? null,
          id: a.id,
          kind: a.kind,
          key: a.key,
          title: a.title,
          status: a.status,
          place: p.kind,
          idea: a.ideaId && a.ideaId !== ws.id ? a.ideaId : null,
          label: a.ideaLabel ?? null,
          reach: reachOf(a),
        };
      }),
  };
}
