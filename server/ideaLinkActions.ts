// M5a agent-facing idea-link actions:
// 1. Bounded, 0-wake, read-only GET /api/act/idea-context across canonical parent-child edges
//    or user-approved same-workstream collab links.
// 2. Agent collab link proposals (POST /api/act/idea-links) waiting for user approval.
//
// Explicit M5a root/Main participation rule (documented before M5b):
// - Workstream root / Main participates in stored canonical parent <-> child context edges
//   (root <-> direct top-level ideas where stored `ideas.parent_id IS NULL`).
// - Collab links (`idea_links`) connect only two non-root ideas; the workstream root never
//   participates in collab links.
// - Deeper descendants (`ideas.parent_id IS NOT NULL`) are never treated as direct children of
//   the root, even if a UI filter would hide their stored parent.

import type {
  AgentView,
  FindingView,
  IdeaContextRelationship,
  IdeaContextResponse,
  IdeaLinkView,
  IdeaView,
  ProposeIdeaLinkRequest,
  WorkstreamView,
} from "../shared/types.ts";
import { nearestWorkstream } from "../shared/following.ts";
import { placeIndex, type Place } from "../shared/places.ts";
import { resolveAgentRef, type ActionContext } from "./actions.ts";
import { CODEX_THREAD_PREFIX, resolveCodexThread } from "./codexThreads.ts";
import { RegistryError, type IdeaRow } from "./registry.ts";

export const IDEA_CONTEXT_BOUNDS = {
  defaultFindingsLimit: 5,
  maxFindingsLimit: 10,
  defaultMaxFindingChars: 500,
  maxFindingChars: 500,
  defaultMaxPlanChars: 4000,
  maxPlanChars: 8000,
  defaultMaxDescriptionChars: 1000,
  maxDescriptionChars: 2000,
  defaultMaxRationaleChars: 1000,
  maxRationaleChars: 2000,
  maxLinkedIdeas: 20,
} as const;

export interface IdeaContextInput {
  actor: unknown;
  idea: unknown;
  findingsLimit?: unknown;
  maxFindingChars?: unknown;
  maxPlanChars?: unknown;
  maxDescriptionChars?: unknown;
  maxRationaleChars?: unknown;
}

function needActor(ctx: ActionContext, ref: unknown): AgentView {
  if (typeof ref !== "string" || !ref.trim()) {
    throw new RegistryError(400, "actor is required");
  }
  const clean = ref.trim();
  const agent = resolveAgentRef(clean, ctx.agents);
  if (!agent || !agent.id) {
    if (clean.startsWith(CODEX_THREAD_PREFIX)) {
      const m = resolveCodexThread(clean.slice(CODEX_THREAD_PREFIX.length), ctx.agents);
      if ("error" in m) throw new RegistryError(404, `actor: ${m.error}`);
    }
    throw new RegistryError(404, `actor is not in the current snapshot: ${clean}`);
  }
  return agent;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function truncateText(text: string, maxChars: number): { value: string; truncated: boolean } {
  if (text.length <= maxChars) return { value: text, truncated: false };
  return { value: text.slice(0, maxChars), truncated: true };
}

function truncateNullable(text: string | null | undefined, maxChars: number): { value: string | null; truncated: boolean } {
  if (!text) return { value: null, truncated: false };
  const out = truncateText(text, maxChars);
  return { value: out.value, truncated: out.truncated };
}

function resolvePlace(ctx: ActionContext, actor: AgentView): Place {
  const workstreams = ctx.workstreams ?? [];
  const ideaViews = ctx.registry.listIdeas().map(
    (i) => ({ id: i.id, workstreamId: i.workstream_id, name: i.name }) as IdeaView,
  );
  const seats = ctx.boardSeats ?? ctx.registry.boards.listAllSeatViews(ctx.agents);
  const place = placeIndex(ctx.agents, workstreams, ideaViews, seats).of(actor);
  if (place.kind === "unlinked" && actor.role === "orchestrator") {
    // Preserve legacy orchestrator fallback used when a workstream has no stored orchestratorId.
    const ws = nearestWorkstream(actor, ctx.agents, workstreams);
    if (ws && !ws.orchestratorId) return { kind: "orchestrator", ws };
  }
  return place;
}

interface ResolvedActorScope {
  place: "main" | "idea" | "worker" | "orchestrator";
  ws: WorkstreamView;
  /** Canonical node ID for main (ws.id), idea thread (idea.id), or worker (idea.id or ws.id). Null for orchestrator. */
  nodeId: string | null;
  /** Non-null when nodeId is a non-root idea row. */
  idea: IdeaRow | null;
}

function resolveActorScope(ctx: ActionContext, actor: AgentView): ResolvedActorScope {
  const place = resolvePlace(ctx, actor);
  if (place.kind === "unlinked") {
    throw new RegistryError(403, "actor is not in a workstream");
  }
  if (place.kind === "advisor") {
    throw new RegistryError(403, "advisory board seats cannot access idea context");
  }
  if (place.kind === "subagent") {
    throw new RegistryError(403, "subagents cannot access idea context directly");
  }
  if (place.kind === "orchestrator") {
    return { place: "orchestrator", ws: place.ws, nodeId: null, idea: null };
  }
  if (place.kind === "main") {
    return { place: "main", ws: place.ws, nodeId: place.ws.id, idea: null };
  }
  // Authoritative idea binding comes from registry `agent_ideas` so unlinking takes effect immediately.
  const boundNodeId = ctx.registry.agentIdeas().get(actor.id) ?? null;
  if (place.kind === "idea") {
    if (!boundNodeId) {
      throw new RegistryError(403, "actor thread is not linked to an idea");
    }
    const actorIdea = ctx.registry.getIdea(boundNodeId);
    if (!actorIdea || actorIdea.workstream_id !== place.ws.id) {
      throw new RegistryError(403, "actor idea is invalid or detached");
    }
    if (actorIdea.pending === "new") {
      throw new RegistryError(403, "actor idea is still waiting for the user's approval");
    }
    return { place: "idea", ws: place.ws, nodeId: actorIdea.id, idea: actorIdea };
  }
  // place.kind === "worker"
  if (!boundNodeId) {
    throw new RegistryError(403, "worker is not assigned to an idea");
  }
  if (boundNodeId === place.ws.id) {
    return { place: "worker", ws: place.ws, nodeId: place.ws.id, idea: null };
  }
  const workerIdea = ctx.registry.getIdea(boundNodeId);
  if (!workerIdea || workerIdea.workstream_id !== place.ws.id) {
    throw new RegistryError(403, "worker idea is invalid or detached");
  }
  if (workerIdea.pending === "new") {
    throw new RegistryError(403, "worker idea is still waiting for the user's approval");
  }
  return { place: "worker", ws: place.ws, nodeId: workerIdea.id, idea: workerIdea };
}

/**
 * Bounded, 0-wake, strictly read-only context lookup across canonical parent-child edges
 * or user-approved same-workstream collab links. Performs zero writes, zero wakes, zero inbox pickup.
 */
export function readIdeaContext(ctx: ActionContext, input: IdeaContextInput): IdeaContextResponse {
  const actor = needActor(ctx, input.actor);
  const targetId = typeof input.idea === "string" ? input.idea.trim() : "";
  if (!targetId) {
    throw new RegistryError(400, "idea (target idea ID) is required");
  }

  const scope = resolveActorScope(ctx, actor);

  const targetIdea = ctx.registry.getIdea(targetId);
  const targetWs = targetIdea ? undefined : ctx.registry.getWorkstream(targetId);
  if (!targetIdea && !targetWs) {
    throw new RegistryError(404, "unknown idea");
  }

  const targetWsId = targetIdea ? targetIdea.workstream_id : targetWs!.id;
  if (targetWsId !== scope.ws.id) {
    throw new RegistryError(403, "cross-workstream idea context is not allowed");
  }
  if (targetIdea && targetIdea.pending === "new") {
    throw new RegistryError(403, "cannot read context of an idea that is still waiting for the user's approval");
  }

  let relationship: IdeaContextRelationship;
  let linkInfo: IdeaContextResponse["link"] = null;

  if (scope.place === "orchestrator") {
    relationship = "orchestrator";
  } else if (scope.nodeId === targetId) {
    relationship = "self";
  } else if (scope.nodeId === scope.ws.id) {
    // Actor is on the workstream root: only direct stored top-level children (`parent_id === null`) qualify.
    if (targetIdea && targetIdea.parent_id === null) {
      relationship = "child";
    } else {
      throw new RegistryError(403, "target idea is not a direct canonical child of the workstream root");
    }
  } else {
    const actorIdea = scope.idea!;
    // Stored canonical parent check (never display fallbacks).
    const isStoredParent =
      (actorIdea.parent_id === null && targetId === scope.ws.id) ||
      (actorIdea.parent_id !== null && actorIdea.parent_id === targetId);
    const isStoredChild = targetIdea !== undefined && targetIdea.parent_id === actorIdea.id;

    if (isStoredParent) {
      relationship = "parent";
    } else if (isStoredChild) {
      relationship = "child";
    } else if (!targetIdea) {
      throw new RegistryError(403, "workstream root is not the canonical parent of this idea");
    } else {
      const pair = ctx.registry.ideaLinks.findPair(actorIdea.id, targetIdea.id);
      if (!pair) {
        throw new RegistryError(403, "ideas are not linked by a canonical parent-child relationship or an approved collab link");
      }
      if (pair.workstream_id !== scope.ws.id) {
        throw new RegistryError(403, "cross-workstream idea link is not allowed");
      }
      if (pair.status === "proposed") {
        throw new RegistryError(403, "idea link is pending user approval");
      }
      if (pair.status === "revoked") {
        throw new RegistryError(403, "idea link has been revoked");
      }
      relationship = "collab";
      linkInfo = { id: pair.id, revision: pair.revision, rationale: pair.rationale };
    }
  }

  const findingsLimit = clampInt(input.findingsLimit, IDEA_CONTEXT_BOUNDS.defaultFindingsLimit, 0, IDEA_CONTEXT_BOUNDS.maxFindingsLimit);
  const maxFindingChars = clampInt(input.maxFindingChars, IDEA_CONTEXT_BOUNDS.defaultMaxFindingChars, 0, IDEA_CONTEXT_BOUNDS.maxFindingChars);
  const maxPlanChars = clampInt(input.maxPlanChars, IDEA_CONTEXT_BOUNDS.defaultMaxPlanChars, 0, IDEA_CONTEXT_BOUNDS.maxPlanChars);
  const maxDescriptionChars = clampInt(input.maxDescriptionChars, IDEA_CONTEXT_BOUNDS.defaultMaxDescriptionChars, 0, IDEA_CONTEXT_BOUNDS.maxDescriptionChars);
  const maxRationaleChars = clampInt(input.maxRationaleChars, IDEA_CONTEXT_BOUNDS.defaultMaxRationaleChars, 0, IDEA_CONTEXT_BOUNDS.maxRationaleChars);

  // Reuse existing findings storage read-only.
  const totalRow = ctx.registry
    .getDatabase()
    .prepare("select count(*) as n from idea_findings where idea_id = ?")
    .get(targetId) as { n: number };
  const findingsTotal = totalRow.n;
  const rawFindings = findingsLimit > 0 ? ctx.registry.findings(targetId, findingsLimit) : [];
  const findings: FindingView[] = rawFindings.map((f) => ({
    text: truncateText(f.text, maxFindingChars).value,
    at: f.at,
    by: f.by,
  }));

  const desc = truncateText(targetIdea ? targetIdea.description : "", maxDescriptionChars);
  const rationale = truncateNullable(targetIdea ? targetIdea.rationale : null, maxRationaleChars);
  const plan = truncateNullable(targetIdea ? targetIdea.plan : null, maxPlanChars);

  // Bounded list of target's approved canonical + collab neighbors (names & IDs only, same workstream).
  const wsIdeas = ctx.registry
    .listIdeas()
    .filter((i) => i.workstream_id === scope.ws.id && i.pending !== "new");
  const wsIdeaById = new Map(wsIdeas.map((i) => [i.id, i]));
  const linkedIdeas: Array<{ id: string; name: string; relationship: "parent" | "child" | "collab" }> = [];
  const pushNeighbor = (entry: { id: string; name: string; relationship: "parent" | "child" | "collab" }) => {
    if (linkedIdeas.length < IDEA_CONTEXT_BOUNDS.maxLinkedIdeas) linkedIdeas.push(entry);
  };

  if (targetIdea) {
    if (targetIdea.parent_id === null) {
      pushNeighbor({ id: scope.ws.id, name: scope.ws.name, relationship: "parent" });
    } else {
      const parent = wsIdeaById.get(targetIdea.parent_id);
      if (parent) pushNeighbor({ id: parent.id, name: parent.name, relationship: "parent" });
    }
    for (const child of wsIdeas) {
      if (child.parent_id === targetIdea.id) {
        pushNeighbor({ id: child.id, name: child.name, relationship: "child" });
      }
    }
    const approvedLinks = ctx.registry.ideaLinks.listLinks({
      workstreamId: scope.ws.id,
      status: "approved",
      ideaId: targetIdea.id,
    });
    for (const l of approvedLinks) {
      const peerId = l.ideaAId === targetIdea.id ? l.ideaBId : l.ideaAId;
      const peer = wsIdeaById.get(peerId);
      if (peer) pushNeighbor({ id: peer.id, name: peer.name, relationship: "collab" });
    }
  } else {
    for (const child of wsIdeas) {
      if (child.parent_id === null) {
        pushNeighbor({ id: child.id, name: child.name, relationship: "child" });
      }
    }
  }

  return {
    actor: {
      id: actor.id,
      place: scope.place,
      workstreamId: scope.ws.id,
      ideaId: scope.nodeId,
    },
    relationship,
    link: linkInfo,
    target: {
      id: targetId,
      workstreamId: scope.ws.id,
      isRoot: !targetIdea,
      parentId: targetIdea ? targetIdea.parent_id : null,
      name: targetIdea ? targetIdea.name : targetWs!.name,
      status: targetIdea ? targetIdea.status : "root",
      pending: targetIdea ? targetIdea.pending : null,
      description: desc.value,
      descriptionTruncated: desc.truncated,
      rationale: rationale.value,
      rationaleTruncated: rationale.truncated,
      plan: plan.value,
      planTruncated: plan.truncated,
      hasPlan: Boolean(targetIdea?.plan),
      findings,
      findingsTotal,
      findingsTruncated: findingsTotal > findings.length,
      linkedIdeas,
    },
    bounds: {
      findingsLimit,
      maxFindingChars,
      maxPlanChars,
      maxDescriptionChars,
      maxRationaleChars,
      maxLinkedIdeas: IDEA_CONTEXT_BOUNDS.maxLinkedIdeas,
    },
  };
}

/**
 * Agent-initiated collab link proposal (POST /api/act/idea-links).
 * Always stays `proposed` until the user explicitly approves it; respects workstream and actor rules.
 */
export function proposeIdeaLinkAction(
  ctx: ActionContext,
  body: Partial<ProposeIdeaLinkRequest>,
): { link: IdeaLinkView; created: boolean } {
  const actor = needActor(ctx, body.actor);
  const scope = resolveActorScope(ctx, actor);
  if (scope.place !== "orchestrator" && scope.place !== "idea") {
    throw new RegistryError(403, "only a workstream's orchestrator or a linked idea thread can propose a collab link");
  }

  const ideaA = body.ideaA ?? body.fromIdea;
  const ideaB = body.ideaB ?? body.toIdea;
  const aId = typeof ideaA === "string" ? ideaA.trim() : "";
  const bId = typeof ideaB === "string" ? ideaB.trim() : "";
  if (!aId || !bId) {
    throw new RegistryError(400, "ideaA and ideaB are required");
  }

  if (scope.place === "idea" && aId !== scope.nodeId && bId !== scope.nodeId) {
    throw new RegistryError(403, "an idea thread can only propose collab links involving its own idea");
  }

  // Enforce actor's workstream boundary before delegating to store validation.
  for (const id of [aId, bId]) {
    if (ctx.registry.getWorkstream(id)) {
      throw new RegistryError(400, "collab links connect two ideas, not the workstream root");
    }
    const row = ctx.registry.getIdea(id);
    if (!row) throw new RegistryError(404, "unknown idea");
    if (row.workstream_id !== scope.ws.id) {
      throw new RegistryError(403, "collab links must connect ideas in your own workstream");
    }
  }

  const rationale = body.rationale ?? body.why;
  return ctx.registry.ideaLinks.proposeLink(aId, bId, {
    by: actor.id,
    rationale,
    now: ctx.now(),
  });
}
