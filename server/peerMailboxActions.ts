// M5b passive peer-send action (POST /api/act/peer-send).
//
// Security/auth boundary (documented honestly per integration plan):
// While same-user agents share Agent Manager's global bearer token, the link, workstream,
// and live user-linked thread checks below act as workflow guards until sender-bound peer
// tokens are issued.
//
// Explicit M5b root/Main & passive-transport rules:
// - Eligible edges match M5a: stored canonical parent <-> child edges (including workstream root/Main
//   <-> direct top-level children where stored `ideas.parent_id IS NULL`) plus user-approved
//   same-workstream collab links (`idea_links.status = 'approved'`).
// - Strictly passive (`wake: false` ONLY): `wake: true` is rejected until M5c.
// - Never calls desktop wake notices (`codex queue`, Claude socket), never calls `herdr` prompt,
//   never wakes the orchestrator, never calls worker dispatch, and never alters assignments.

import type {
  AgentView,
  IdeaView,
  MessageView,
  PeerDeliveryMode,
  PeerEdgeRelationship,
  PeerSendRequest,
  PeerSendResponse,
  WorkstreamView,
} from "../shared/types.ts";
import { nearestWorkstream } from "../shared/following.ts";
import { placeIndex, type Place } from "../shared/places.ts";
import { MAX_MESSAGE, resolveAgentRef, type ActionContext } from "./actions.ts";
import { CODEX_THREAD_PREFIX, resolveCodexThread } from "./codexThreads.ts";
import { toPeerExchangeView } from "./peerMailbox.ts";
import { RegistryError, type IdeaRow, type MessageRow } from "./registry.ts";
import { locationOf } from "./snapshot.ts";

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

function resolvePlace(ctx: ActionContext, actor: AgentView): Place {
  const workstreams = ctx.workstreams ?? [];
  const ideaViews = ctx.registry.listIdeas().map(
    (i) => ({ id: i.id, workstreamId: i.workstream_id, name: i.name }) as IdeaView,
  );
  const seats = ctx.boardSeats ?? ctx.registry.boards.listAllSeatViews(ctx.agents);
  const place = placeIndex(ctx.agents, workstreams, ideaViews, seats).of(actor);
  if (place.kind === "unlinked" && actor.role === "orchestrator") {
    const ws = nearestWorkstream(actor, ctx.agents, workstreams);
    if (ws && !ws.orchestratorId) return { kind: "orchestrator", ws };
  }
  return place;
}

function toMessageView(m: MessageRow): MessageView {
  return {
    id: m.id,
    fromAgentId: m.from_agent_id,
    text: m.text,
    sentAt: m.sent_at,
    via: m.via,
    outcome: m.outcome,
    error: m.error,
    readAt: m.read_at ?? null,
  };
}

interface ResolvedSenderNode {
  ws: WorkstreamView;
  fromNodeId: string;
  fromIdeaName: string;
  /** Non-null when sender is on a non-root idea; null when sender is Main on the workstream root. */
  fromIdea: IdeaRow | null;
}

/**
 * Revalidates live sender membership directly against registry.db:
 * sender must be either the workstream's live Main thread (root) or a live user-linked
 * (`agent_ideas.by = 'user'`) idea thread on an approved idea in the same workstream.
 */
function revalidateSender(ctx: ActionContext, actor: AgentView, requestedFromIdea: string | null): ResolvedSenderNode {
  if (actor.stopped) {
    throw new RegistryError(409, "sender thread is stopped");
  }
  const place = resolvePlace(ctx, actor);
  if (place.kind === "unlinked") {
    throw new RegistryError(403, "sender thread is detached or not in a workstream");
  }
  if (place.kind === "worker") {
    throw new RegistryError(403, "workers cannot use peer-send; only user-linked idea threads and Main participate");
  }
  if (place.kind === "orchestrator") {
    throw new RegistryError(403, "orchestrators cannot use peer-send; peer-send is strictly between linked idea threads");
  }
  if (place.kind === "advisor") {
    throw new RegistryError(403, "advisory board seats cannot use peer-send");
  }
  if (place.kind === "subagent") {
    throw new RegistryError(403, "subagents cannot use peer-send directly");
  }

  const db = ctx.registry.getDatabase();
  const liveWs = ctx.registry.getWorkstream(place.ws.id);
  if (!liveWs) {
    throw new RegistryError(403, "sender workstream no longer exists");
  }
  // Confirm live workstream_threads membership (catches threads detached since the last snapshot).
  if (ctx.registry.workstreamOf(actor.id) !== liveWs.id) {
    throw new RegistryError(403, "sender thread is detached from its workstream");
  }

  if (place.kind === "main") {
    if (liveWs.main_agent_id !== actor.id) {
      throw new RegistryError(403, "sender is no longer the workstream's Main thread");
    }
    if (requestedFromIdea && requestedFromIdea !== liveWs.id) {
      throw new RegistryError(403, "fromIdea does not match sender's live linked node (workstream root)");
    }
    return {
      ws: place.ws,
      fromNodeId: liveWs.id,
      fromIdeaName: liveWs.name,
      fromIdea: null,
    };
  }

  // place.kind === "idea": confirm live user-linked agent_ideas row.
  const linkRow = db
    .prepare("select idea_id, by from agent_ideas where agent_id = ?")
    .get(actor.id) as { idea_id: string; by: string } | undefined;
  if (!linkRow) {
    throw new RegistryError(403, "sender thread is detached from its idea");
  }
  if (linkRow.by !== "user") {
    throw new RegistryError(403, "only user-linked idea threads may use peer-send (worker assignments are excluded)");
  }
  const ideaRow = ctx.registry.getIdea(linkRow.idea_id);
  if (!ideaRow || ideaRow.workstream_id !== liveWs.id) {
    throw new RegistryError(403, "sender idea is invalid or belongs to another workstream");
  }
  if (ideaRow.pending === "new") {
    throw new RegistryError(403, "sender idea is still waiting for the user's approval");
  }
  if (requestedFromIdea && requestedFromIdea !== ideaRow.id) {
    throw new RegistryError(403, "fromIdea does not match sender's live linked idea");
  }

  // Reject ambiguous multi-thread bindings on the sender idea as well.
  const senderPeers = db
    .prepare("select agent_id from agent_ideas where idea_id = ? and by = 'user'")
    .all(ideaRow.id) as { agent_id: string }[];
  if (senderPeers.length > 1) {
    throw new RegistryError(409, "sender idea has multiple user-linked threads (ambiguous source)");
  }

  return {
    ws: place.ws,
    fromNodeId: ideaRow.id,
    fromIdeaName: ideaRow.name,
    fromIdea: ideaRow,
  };
}

/**
 * Revalidates the actual user-linked target thread on `toNodeId` directly from registry.db + snapshot.
 * Rejects worker-only ideas, detached/offline/stopped threads, and ambiguous multi-thread bindings.
 */
function resolveTargetThread(
  ctx: ActionContext,
  ws: WorkstreamView,
  toNodeId: string,
  targetIdea: IdeaRow | undefined,
  senderId: string,
): AgentView {
  const db = ctx.registry.getDatabase();

  if (!targetIdea) {
    // Target is the workstream root -> Main thread.
    const liveWs = ctx.registry.getWorkstream(ws.id);
    if (!liveWs || !liveWs.main_agent_id) {
      throw new RegistryError(409, "target workstream root has no user-linked Main thread");
    }
    const mainId = liveWs.main_agent_id;
    if (ctx.registry.workstreamOf(mainId) !== ws.id) {
      throw new RegistryError(409, "target Main thread is detached from the workstream");
    }
    const targetAgent = ctx.agents.find((a) => a.id === mainId);
    if (!targetAgent || targetAgent.stopped) {
      throw new RegistryError(409, "target Main thread is offline or stopped");
    }
    if (targetAgent.id === senderId) {
      throw new RegistryError(400, "cannot peer-send to yourself");
    }
    const place = resolvePlace(ctx, targetAgent);
    if (place.kind !== "main" || place.ws.id !== ws.id) {
      throw new RegistryError(409, "target Main thread is not currently active as Main for this workstream");
    }
    return targetAgent;
  }

  // Target is an idea: resolve the single user-linked thread (`agent_ideas.by = 'user'`).
  const allRows = db
    .prepare("select agent_id, by from agent_ideas where idea_id = ?")
    .all(targetIdea.id) as { agent_id: string; by: string }[];
  const userRows = allRows.filter((r) => r.by === "user");
  const workerRows = allRows.filter((r) => r.by !== "user");

  if (userRows.length === 0) {
    if (workerRows.length > 0) {
      throw new RegistryError(
        409,
        "target idea only has assigned worker(s) and no user-linked idea thread; peer-send never targets workers",
      );
    }
    throw new RegistryError(409, "target idea has no user-linked thread");
  }
  if (userRows.length > 1) {
    throw new RegistryError(409, "target idea has multiple user-linked threads (ambiguous target)");
  }

  // Cross-check snapshot agents to catch any ambiguous multi-thread state.
  const snapshotThreadIds = new Set<string>();
  for (const a of ctx.agents) {
    if (!a.id || a.stopped || a.ideaId !== targetIdea.id) continue;
    const p = resolvePlace(ctx, a);
    if (p.kind === "idea" && p.ws.id === ws.id) snapshotThreadIds.add(a.id);
  }
  if (snapshotThreadIds.size > 1) {
    throw new RegistryError(409, "target idea has multiple linked threads in the current snapshot (ambiguous target)");
  }

  const targetAgentId = userRows[0]!.agent_id;
  if (ctx.registry.workstreamOf(targetAgentId) !== ws.id) {
    throw new RegistryError(409, "target thread is detached from the workstream");
  }
  if (ctx.registry.boards.findSeatByAgentId(targetAgentId)) {
    throw new RegistryError(409, "target agent is an advisory board seat, not an idea thread");
  }
  const liveWs = ctx.registry.getWorkstream(ws.id);
  if (liveWs?.orchestrator_id === targetAgentId) {
    throw new RegistryError(409, "target agent is the workstream orchestrator, not an idea thread");
  }
  if (db.prepare("select 1 from dispatch_workers where agent_id = ? and closed_at is null").get(targetAgentId)) {
    throw new RegistryError(409, "target agent is a dispatched worker, not a user-linked idea thread");
  }

  const targetAgent = ctx.agents.find((a) => a.id === targetAgentId);
  if (!targetAgent || targetAgent.stopped) {
    throw new RegistryError(409, "target thread is offline or stopped");
  }
  if (targetAgent.id === senderId) {
    throw new RegistryError(400, "cannot peer-send to yourself");
  }
  const place = resolvePlace(ctx, targetAgent);
  if (place.kind !== "idea" || place.ws.id !== ws.id) {
    throw new RegistryError(409, "target thread is not a live user-linked idea thread in this workstream");
  }
  return targetAgent;
}

/**
 * Passive peer-to-peer delivery (`POST /api/act/peer-send`, M5b).
 * Strictly `wake: false`: queues desktop-app recipients in AM's inbox with ZERO wake notices,
 * stores pane-only recipients in `pane_mailbox` only when `allowPaneMailbox: true` (else rejects),
 * never prompts `herdr`, never wakes the orchestrator, and never dispatches or reassigns workers.
 */
export function peerSendAction(ctx: ActionContext, body: Partial<PeerSendRequest>): PeerSendResponse {
  // 1. Validate flags and strict M5b passive contract.
  if (body.wake !== undefined && typeof body.wake !== "boolean") {
    throw new RegistryError(400, "wake must be a boolean");
  }
  if (body.wake === true) {
    throw new RegistryError(400, "wake: true is not supported in M5b passive peer mailbox; auto-wake is deferred to M5c");
  }
  if (body.noReply !== undefined && typeof body.noReply !== "boolean") {
    throw new RegistryError(400, "noReply must be a boolean");
  }
  if (body.allowPaneMailbox !== undefined && typeof body.allowPaneMailbox !== "boolean") {
    throw new RegistryError(400, "allowPaneMailbox must be a boolean");
  }

  const noReply = body.noReply === true;
  const allowPaneMailbox = body.allowPaneMailbox === true;

  // 2. Validate sender ref, target idea, optional fromIdea, and message body.
  const actorRef = typeof body.actor === "string" ? body.actor.trim() : "";
  const fromRef = typeof body.from === "string" ? body.from.trim() : "";
  if (actorRef && fromRef && actorRef !== fromRef) {
    throw new RegistryError(400, "conflicting actor and from values");
  }
  const senderRef = actorRef || fromRef;
  if (!senderRef) {
    throw new RegistryError(400, "actor (sender agent ref) is required");
  }

  const toIdeaRaw = typeof body.toIdea === "string" ? body.toIdea.trim() : "";
  const ideaAlias = typeof body.idea === "string" ? body.idea.trim() : "";
  if (toIdeaRaw && ideaAlias && toIdeaRaw !== ideaAlias) {
    throw new RegistryError(400, "conflicting toIdea and idea values");
  }
  const toNodeId = toIdeaRaw || ideaAlias;
  if (!toNodeId) {
    throw new RegistryError(400, "toIdea (target idea ID) is required");
  }

  let requestedFromIdea: string | null = null;
  if (body.fromIdea !== undefined && body.fromIdea !== null) {
    if (typeof body.fromIdea !== "string" || !body.fromIdea.trim()) {
      throw new RegistryError(400, "fromIdea must be a non-empty string when supplied");
    }
    requestedFromIdea = body.fromIdea.trim();
  }

  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text || text.length > MAX_MESSAGE) {
    throw new RegistryError(400, `text must be 1 to ${MAX_MESSAGE} characters`);
  }

  // 3. Revalidate live sender membership.
  const actor = needActor(ctx, senderRef);
  const sender = revalidateSender(ctx, actor, requestedFromIdea);

  if (toNodeId === sender.fromNodeId) {
    throw new RegistryError(400, "cannot peer-send to the same idea");
  }

  // 4. Revalidate target node & live canonical/approved-collab edge membership.
  const targetIdea = ctx.registry.getIdea(toNodeId);
  const targetWs = targetIdea ? undefined : ctx.registry.getWorkstream(toNodeId);
  if (!targetIdea && !targetWs) {
    throw new RegistryError(404, "unknown target idea");
  }
  const targetWsId = targetIdea ? targetIdea.workstream_id : targetWs!.id;
  if (targetWsId !== sender.ws.id) {
    throw new RegistryError(403, "cross-workstream peer-send is not allowed");
  }
  if (targetIdea && targetIdea.pending === "new") {
    throw new RegistryError(403, "cannot peer-send to an idea that is still waiting for the user's approval");
  }

  let relationship: PeerEdgeRelationship;
  let linkId: string | null = null;
  let linkRevision: number | null = null;

  if (sender.fromNodeId === sender.ws.id) {
    // Sender is Main on root: only direct stored top-level children (`parent_id === null`) qualify.
    if (targetIdea && targetIdea.parent_id === null) {
      relationship = "child";
    } else {
      throw new RegistryError(403, "target idea is not a direct canonical child of the workstream root");
    }
  } else {
    const fromIdea = sender.fromIdea!;
    const isStoredParent =
      (fromIdea.parent_id === null && toNodeId === sender.ws.id) ||
      (fromIdea.parent_id !== null && fromIdea.parent_id === toNodeId);
    const isStoredChild = targetIdea !== undefined && targetIdea.parent_id === fromIdea.id;

    if (isStoredParent) {
      relationship = "parent";
    } else if (isStoredChild) {
      relationship = "child";
    } else if (!targetIdea) {
      throw new RegistryError(403, "workstream root is not the canonical parent of this idea");
    } else {
      const pair = ctx.registry.ideaLinks.findPair(fromIdea.id, targetIdea.id);
      if (!pair) {
        throw new RegistryError(
          403,
          "ideas are not linked by a canonical parent-child relationship or an approved collab link",
        );
      }
      if (pair.workstream_id !== sender.ws.id) {
        throw new RegistryError(403, "cross-workstream idea link is not allowed");
      }
      if (pair.status === "proposed") {
        throw new RegistryError(403, "collab link is pending user approval");
      }
      if (pair.status === "revoked") {
        throw new RegistryError(403, "collab link has been revoked");
      }
      relationship = "collab";
      linkId = pair.id;
      linkRevision = pair.revision;
    }
  }

  // 5. Revalidate and resolve actual user-linked target thread.
  const targetAgent = resolveTargetThread(ctx, sender.ws, toNodeId, targetIdea, actor.id);

  // 6. Enforce hard passive `wake: false` transport semantics.
  const loc = locationOf(targetAgent);
  let deliveryMode: PeerDeliveryMode;
  if (loc.kind === "app") {
    // Desktop-app thread: queue ONLY in AM's inbox (`via = 'peer-mailbox'`, `outcome = 'queued'`).
    // ZERO wake notices (no codex queue, no Claude socket, no herdr prompts).
    deliveryMode = "inbox_queued";
  } else if (loc.kind === "herdr") {
    // Pane-only thread: NEVER call herdr prompt/send-keys in passive mode!
    if (!allowPaneMailbox) {
      throw new RegistryError(
        409,
        "target thread runs in a herdr pane; passive peer-send never prompts panes (pass allowPaneMailbox: true to store in the passive peer mailbox only)",
      );
    }
    deliveryMode = "pane_mailbox";
  } else {
    throw new RegistryError(409, "target thread has no reachable location");
  }

  const toIdeaName = targetIdea ? targetIdea.name : targetWs!.name;
  const now = ctx.now();
  const { exchange, message } = ctx.registry.peerMailbox.recordPassiveExchange({
    workstreamId: sender.ws.id,
    relationship,
    linkId,
    linkRevision,
    fromIdeaId: sender.fromNodeId,
    toIdeaId: toNodeId,
    fromAgentId: actor.id,
    toAgentId: targetAgent.id,
    fromIdeaName: sender.fromIdeaName,
    toIdeaName,
    text,
    noReply,
    deliveryMode,
    createdAt: now,
  });

  return {
    exchange: toPeerExchangeView(exchange),
    message: message ? toMessageView(message) : null,
    wake: false,
  };
}
