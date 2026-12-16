// M5b passive peer-send & M5c auto-wake with durable 6-wake circuit breaker + human Continue.
//
// Security/auth boundary (documented honestly per integration plan):
// While same-user agents share Agent Manager's global bearer token, the link, workstream,
// and live user-linked thread checks below act as workflow guards until sender-bound peer
// tokens are issued.
//
// Rules:
// - Eligible edges match M5a: stored canonical parent <-> child edges (including workstream root/Main
//   <-> direct top-level children where stored `ideas.parent_id IS NULL`) plus user-approved
//   same-workstream collab links (`idea_links.status = 'approved'`).
// - Passive mode (`wake: false`, default): queues desktop-app recipients with ZERO wake notices,
//   stores pane-only recipients in `pane_mailbox` only when `allowPaneMailbox: true` (else rejects).
// - Auto-wake mode (`wake: true`, M5c): requires a per-send `idempotencyKey`. Uses a single SQLite
//   `BEGIN IMMEDIATE` transaction to reserve wake budget (cap = 6 per server-issued causal `exchange_id`
//   inherited across edges), holding the 7th BEFORE any activation (invisible to normal inbox pickup).
// - Authenticated human Continue (`POST /api/peer-exchanges/:exchangeId/continue`) requires
//   `expectedPausedRevision` (`409` on stale/duplicate), revalidates live link & target thread,
//   and releases the held exchange ONCE.
// - Never wakes the coordinator, never calls worker dispatch, and never alters assignments.

import type {
  AgentView,
  IdeaView,
  MessageView,
  PeerDeliveryMode,
  PeerEdgeRelationship,
  PeerExchangeContinueRequest,
  PeerExchangeContinueResponse,
  PeerSendRequest,
  PeerSendResponse,
  PeerWakeOutcome,
  WorkstreamView,
} from "../shared/types.ts";
import { nearestWorkstream } from "../shared/following.ts";
import { placeIndex, type Place } from "../shared/places.ts";
import { MAX_MESSAGE, resolveAgentRef, type ActionContext } from "./actions.ts";
import { CODEX_THREAD_PREFIX, resolveCodexThread } from "./codexThreads.ts";
import { HerdrError } from "./herdr.ts";
import { toPeerExchangeView, type PeerExchangeRow, type PeerWakeChainRow } from "./peerMailbox.ts";
import { RegistryError, type IdeaRow, type MessageRow } from "./registry.ts";
import { livePaneOf, locationOf } from "./snapshot.ts";

import type { PeerRelayTarget } from "./hubPeerRelay.ts";

type PeerTarget = AgentView | PeerRelayTarget;
function peerLocation(target: PeerTarget) {
  return "relay" in target ? { kind: "app" as const } : locationOf(target);
}

const MAX_IDEMPOTENCY_KEY = 128;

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
  const place = placeIndex(ctx.agents, workstreams, ideaViews).of(actor);
  if (place.kind === "unlinked" && actor.role === "coordinator") {
    const ws = nearestWorkstream(actor, ctx.agents, workstreams);
    if (ws && !ws.coordinatorId) return { kind: "coordinator", ws };
  }
  return place;
}

export function toMessageView(m: MessageRow): MessageView {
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

function wakeDeliveryError(err: unknown): string {
  const code = err instanceof HerdrError ? err.code : "";
  if (code === "agent_blocked") return "the recipient is waiting at an approval or question";
  if (code === "timeout") return "herdr timed out; the text may still have been delivered";
  return err instanceof Error ? err.message : String(err);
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
  if (place.kind === "coordinator") {
    throw new RegistryError(403, "coordinators cannot use peer-send; peer-send is strictly between linked idea threads");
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
 * Revalidates that `fromNodeId` and `toNodeId` are currently connected by a canonical parent-child edge
 * or a live user-approved same-workstream collab link.
 */
export function revalidateEdge(
  ctx: {registry: Pick<ActionContext["registry"], "getIdea" | "getWorkstream" | "ideaLinks">},
  wsId: string,
  fromNodeId: string,
  fromIdea: IdeaRow | null,
  toNodeId: string,
): {
  targetIdea: IdeaRow | undefined;
  toIdeaName: string;
  relationship: PeerEdgeRelationship;
  linkId: string | null;
  linkRevision: number | null;
} {
  const targetIdea = ctx.registry.getIdea(toNodeId);
  const targetWs = targetIdea ? undefined : ctx.registry.getWorkstream(toNodeId);
  if (!targetIdea && !targetWs) {
    throw new RegistryError(404, "unknown target idea");
  }
  const targetWsId = targetIdea ? targetIdea.workstream_id : targetWs!.id;
  if (targetWsId !== wsId) {
    throw new RegistryError(403, "cross-workstream peer-send is not allowed");
  }
  if (targetIdea && targetIdea.pending === "new") {
    throw new RegistryError(403, "cannot peer-send to an idea that is still waiting for the user's approval");
  }

  let relationship: PeerEdgeRelationship;
  let linkId: string | null = null;
  let linkRevision: number | null = null;

  if (fromNodeId === wsId) {
    // Sender is Main on root: only direct stored top-level children (`parent_id === null`) qualify.
    if (targetIdea && targetIdea.parent_id === null) {
      relationship = "child";
    } else {
      throw new RegistryError(403, "target idea is not a direct canonical child of the workstream root");
    }
  } else {
    if (!fromIdea) {
      throw new RegistryError(403, "source idea no longer exists");
    }
    const isStoredParent =
      (fromIdea.parent_id === null && toNodeId === wsId) ||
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
      if (pair.workstream_id !== wsId) {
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

  return {
    targetIdea,
    toIdeaName: targetIdea ? targetIdea.name : targetWs!.name,
    relationship,
    linkId,
    linkRevision,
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
): PeerTarget {
  const db = ctx.registry.getDatabase();
  const relay = targetIdea && ctx.registry.peerMailbox.relay?.target(targetIdea.id);
  if (relay) return relay;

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
  const liveWs = ctx.registry.getWorkstream(ws.id);
  if (liveWs?.coordinator_id === targetAgentId) {
    throw new RegistryError(409, "target agent is the workstream coordinator, not an idea thread");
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

interface ParsedPeerSendCommon {
  actor: AgentView;
  sender: ResolvedSenderNode;
  toNodeId: string;
  targetIdea: IdeaRow | undefined;
  toIdeaName: string;
  relationship: PeerEdgeRelationship;
  linkId: string | null;
  linkRevision: number | null;
  targetAgent: PeerTarget;
  text: string;
  noReply: boolean;
  allowPaneMailbox: boolean;
}

export function peerFields(body: Partial<PeerSendRequest>) {
  if (body.noReply !== undefined && typeof body.noReply !== "boolean") {
    throw new RegistryError(400, "noReply must be a boolean");
  }
  if (body.allowPaneMailbox !== undefined && typeof body.allowPaneMailbox !== "boolean") {
    throw new RegistryError(400, "allowPaneMailbox must be a boolean");
  }

  const noReply = body.noReply === true;
  const allowPaneMailbox = body.allowPaneMailbox === true;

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

  return { senderRef, requestedFromIdea, toNodeId, text, noReply, allowPaneMailbox };
}

function parseAndValidatePeerSend(ctx: ActionContext, body: Partial<PeerSendRequest>): ParsedPeerSendCommon {
  const { senderRef, requestedFromIdea, toNodeId, text, noReply, allowPaneMailbox } = peerFields(body);
  const actor = needActor(ctx, senderRef);
  const sender = revalidateSender(ctx, actor, requestedFromIdea);
  if (toNodeId === sender.fromNodeId) {
    throw new RegistryError(400, "cannot peer-send to the same idea");
  }

  const edge = revalidateEdge(ctx, sender.ws.id, sender.fromNodeId, sender.fromIdea, toNodeId);
  const targetAgent = resolveTargetThread(ctx, sender.ws, toNodeId, edge.targetIdea, actor.id);

  return {
    actor,
    sender,
    toNodeId,
    targetIdea: edge.targetIdea,
    toIdeaName: edge.toIdeaName,
    relationship: edge.relationship,
    linkId: edge.linkId,
    linkRevision: edge.linkRevision,
    targetAgent,
    text,
    noReply,
    allowPaneMailbox,
  };
}

export function passiveKey(body: Partial<PeerSendRequest>) {
  let idempotencyKey: string | null = null;
  if (body.idempotencyKey !== undefined && body.idempotencyKey !== null) {
    if (typeof body.idempotencyKey !== "string" || !body.idempotencyKey.trim()) {
      throw new RegistryError(400, "idempotencyKey must be a non-empty string when supplied");
    }
    if (body.idempotencyKey.trim().length > MAX_IDEMPOTENCY_KEY) {
      throw new RegistryError(400, `idempotencyKey must be at most ${MAX_IDEMPOTENCY_KEY} characters`);
    }
    idempotencyKey = body.idempotencyKey.trim();
  }
  return idempotencyKey;
}

export function wakeKeys(body: Partial<PeerSendRequest>) {
  // Per-send idempotencyKey is mandatory for wake: true (also satisfies M5b's 400 check when omitted).
  if (typeof body.idempotencyKey !== "string" || !body.idempotencyKey.trim()) {
    throw new RegistryError(400, "wake: true is not supported without a per-send idempotencyKey");
  }
  const idempotencyKey = body.idempotencyKey.trim();
  if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY) {
    throw new RegistryError(400, `idempotencyKey must be at most ${MAX_IDEMPOTENCY_KEY} characters`);
  }

  let requestedExchangeId: string | null = null;
  if (body.exchangeId !== undefined && body.exchangeId !== null) {
    if (typeof body.exchangeId !== "string" || !body.exchangeId.trim()) {
      throw new RegistryError(400, "exchangeId must be a non-empty string when supplied");
    }
    requestedExchangeId = body.exchangeId.trim();
  }
  return { idempotencyKey, requestedExchangeId };
}

/**
 * Passive peer-to-peer delivery (`POST /api/act/peer-send` with `wake: false` / omitted, M5b).
 * Strictly synchronous & passive: queues desktop-app recipients in AM's inbox with ZERO wake notices,
 * stores pane-only recipients in `pane_mailbox` only when `allowPaneMailbox: true` (else rejects),
 * never prompts `herdr`, never wakes the coordinator, and never dispatches or reassigns workers.
 */
export function peerSendAction(ctx: ActionContext, body: Partial<PeerSendRequest>): PeerSendResponse {
  if (body.wake !== undefined && typeof body.wake !== "boolean") {
    throw new RegistryError(400, "wake must be a boolean");
  }
  if (body.wake === true) {
    throw new RegistryError(
      400,
      "wake: true is not supported without a per-send idempotencyKey (use async peerSendWithWakeAction for auto-wake)",
    );
  }

  const idempotencyKey = passiveKey(body);
  const parsed = parseAndValidatePeerSend(ctx, body);

  // Enforce hard passive `wake: false` transport semantics.
  const loc = peerLocation(parsed.targetAgent);
  let deliveryMode: PeerDeliveryMode;
  if (loc.kind === "app") {
    deliveryMode = "inbox_queued";
  } else if (loc.kind === "herdr") {
    if (!parsed.allowPaneMailbox) {
      throw new RegistryError(
        409,
        "target thread runs in a herdr pane; passive peer-send never prompts panes (pass allowPaneMailbox: true to store in the passive peer mailbox only)",
      );
    }
    deliveryMode = "pane_mailbox";
  } else {
    throw new RegistryError(409, "target thread has no reachable location");
  }

  const now = ctx.now();
  const { exchange, message } = ctx.registry.peerMailbox.recordPassiveExchange({
    workstreamId: parsed.sender.ws.id,
    relationship: parsed.relationship,
    linkId: parsed.linkId,
    linkRevision: parsed.linkRevision,
    fromIdeaId: parsed.sender.fromNodeId,
    toIdeaId: parsed.toNodeId,
    fromAgentId: parsed.actor.id,
    toAgentId: parsed.targetAgent.id,
    fromIdeaName: parsed.sender.fromIdeaName,
    toIdeaName: parsed.toIdeaName,
    text: parsed.text,
    noReply: parsed.noReply,
    deliveryMode,
    createdAt: now,
    idempotencyKey,
  });

  return {
    exchange: toPeerExchangeView(exchange),
    message: message ? toMessageView(message) : null,
    wake: false,
  };
}

/**
 * Fires the actual desktop wake notice or herdr pane prompt AFTER the wake slot has already been
 * durably reserved (or released by human Continue) in SQLite. Any failure or uncertain outcome is
 * recorded on `peer_exchanges` without EVER decrementing `peer_wake_chains.wake_count`.
 */
async function deliverPeerWake(
  ctx: ActionContext,
  opts: {
    exchange: PeerExchangeRow;
    chain: PeerWakeChainRow;
    message: MessageRow | null;
    deliveryMode: "inbox_queued" | "pane_prompt";
    targetAgent: PeerTarget;
    senderRef: string | null;
  },
): Promise<{
  exchange: PeerExchangeRow;
  message: MessageRow | null;
  wakeOutcome: PeerWakeOutcome;
  noticeError: string | null;
}> {
  const { exchange, chain, targetAgent, deliveryMode, senderRef } = opts;
  let message = opts.message;
  if ("relay" in targetAgent) {
    return { exchange, message, wakeOutcome: exchange.wake_outcome, noticeError: exchange.wake_error };
  }
  const loc = locationOf(targetAgent);

  if (deliveryMode === "inbox_queued") {
    let wakeOutcome: PeerWakeOutcome = "queued";
    let noticeError: string | null = null;

    if (message && loc.kind === "app" && targetAgent.app) {
      if (loc.source === "claude-app" && ctx.sendClaudeNotice) {
        try {
          const sid = await ctx.sendClaudeNotice(targetAgent.app.id, targetAgent.app.cliSessionId ?? null, message.id);
          if (!ctx.confirmClaudeNotice || !sid) {
            wakeOutcome = "claude_written";
          } else {
            const confirmed = await ctx.confirmClaudeNotice(sid, message.id);
            if (confirmed) {
              wakeOutcome = "claude_delivered";
            } else {
              wakeOutcome = "unconfirmed";
              noticeError =
                "the notice did not show up in the receiving session within 5 s; the message waits in its inbox";
            }
          }
        } catch (err) {
          wakeOutcome = "unconfirmed";
          noticeError = wakeDeliveryError(err);
        }
      } else if (loc.source === "codex-app" && ctx.queueCodexNotice) {
        try {
          await ctx.queueCodexNotice(targetAgent.app.id, message.id);
          wakeOutcome = "codex_queued";
        } catch (err) {
          wakeOutcome = "unconfirmed";
          noticeError = wakeDeliveryError(err);
        }
      }
    }

    const updated = ctx.registry.peerMailbox.updateWakeOutcome(exchange.id, { wakeOutcome, wakeError: noticeError });
    return { exchange: updated, message, wakeOutcome, noticeError };
  }

  // deliveryMode === "pane_prompt": target is a live user-linked herdr pane.
  if (loc.kind !== "herdr") {
    const noticeError = "target thread is no longer in a live herdr pane";
    const updated = ctx.registry.peerMailbox.updateWakeOutcome(exchange.id, {
      wakeOutcome: "failed",
      wakeError: noticeError,
    });
    return { exchange: updated, message: null, wakeOutcome: "failed", noticeError };
  }

  const paneId = loc.paneId;
  if (ctx.liveAgentKind) {
    const kind = await ctx.liveAgentKind(paneId).catch(() => null);
    if (kind === null || kind === "unknown" || kind !== targetAgent.kind) {
      const noticeError =
        kind === null || kind === "unknown"
          ? `no running agent in ${paneId} (herdr lists none; it may have crashed to a shell); nothing was sent`
          : `${paneId} now runs a different agent (${kind}); nothing was sent`;
      message = ctx.registry.logMessage({
        from_agent_id: exchange.from_agent_id,
        to_agent_id: targetAgent.id,
        text: exchange.text,
        sent_at: ctx.now(),
        via: "peer-mailbox",
        outcome: "error",
        error: noticeError,
      });
      const updated = ctx.registry.peerMailbox.updateWakeOutcome(exchange.id, {
        wakeOutcome: "failed",
        wakeError: noticeError,
        messageId: message.id,
      });
      return { exchange: updated, message, wakeOutcome: "failed", noticeError };
    }
  }

  const promptText =
    exchange.no_reply === 1
      ? `[Peer FYI · no reply requested] from "${exchange.from_idea_name}": ${exchange.text}`
      : `[Peer message · idea "${exchange.from_idea_name}"] (exchange ${chain.exchange_id}${senderRef ? `, ref ${senderRef}` : ""}): ${exchange.text}`;

  try {
    await ctx.prompt(paneId, promptText);
    message = ctx.registry.logMessage({
      from_agent_id: exchange.from_agent_id,
      to_agent_id: targetAgent.id,
      text: exchange.text,
      sent_at: ctx.now(),
      via: "peer-mailbox",
      outcome: "submitted",
      error: null,
    });
    const updated = ctx.registry.peerMailbox.updateWakeOutcome(exchange.id, {
      wakeOutcome: "pane_submitted",
      wakeError: null,
      messageId: message.id,
    });
    return { exchange: updated, message, wakeOutcome: "pane_submitted", noticeError: null };
  } catch (err) {
    const noticeError = wakeDeliveryError(err);
    message = ctx.registry.logMessage({
      from_agent_id: exchange.from_agent_id,
      to_agent_id: targetAgent.id,
      text: exchange.text,
      sent_at: ctx.now(),
      via: "peer-mailbox",
      outcome: "error",
      error: noticeError,
    });
    const updated = ctx.registry.peerMailbox.updateWakeOutcome(exchange.id, {
      wakeOutcome: "unconfirmed",
      wakeError: noticeError,
      messageId: message.id,
    });
    return { exchange: updated, message, wakeOutcome: "unconfirmed", noticeError };
  }
}

/**
 * Full M5b + M5c peer-send handler (`POST /api/act/peer-send`).
 * - When `wake` is false/omitted: delegates to strictly passive `peerSendAction`.
 * - When `wake: true`: requires a per-send `idempotencyKey`, runs a single `BEGIN IMMEDIATE` transaction
 *   to reserve wake budget (cap = 6 per server-issued causal `exchange_id` inherited across edges) or
 *   hold the 7th BEFORE any activation, and fires the wake notice / pane prompt only when reserved.
 */
export async function peerSendWithWakeAction(
  ctx: ActionContext,
  body: Partial<PeerSendRequest>,
): Promise<PeerSendResponse> {
  if (body.wake !== undefined && typeof body.wake !== "boolean") {
    throw new RegistryError(400, "wake must be a boolean");
  }
  if (body.wake !== true) {
    return peerSendAction(ctx, body);
  }

  const { idempotencyKey, requestedExchangeId } = wakeKeys(body);
  const parsed = parseAndValidatePeerSend(ctx, body);
  const loc = peerLocation(parsed.targetAgent);
  let deliveryMode: "inbox_queued" | "pane_prompt";
  if (loc.kind === "app") {
    deliveryMode = "inbox_queued";
  } else if (loc.kind === "herdr") {
    deliveryMode = "pane_prompt";
  } else {
    throw new RegistryError(409, "target thread has no reachable location");
  }

  const now = ctx.now();
  const reserved = ctx.registry.peerMailbox.reserveAutoWakeOrHold({
    workstreamId: parsed.sender.ws.id,
    relationship: parsed.relationship,
    linkId: parsed.linkId,
    linkRevision: parsed.linkRevision,
    fromIdeaId: parsed.sender.fromNodeId,
    toIdeaId: parsed.toNodeId,
    fromAgentId: parsed.actor.id,
    toAgentId: parsed.targetAgent.id,
    fromIdeaName: parsed.sender.fromIdeaName,
    toIdeaName: parsed.toIdeaName,
    text: parsed.text,
    noReply: parsed.noReply,
    deliveryMode,
    idempotencyKey,
    requestedExchangeId,
    createdAt: now,
  });

  if (reserved.idempotentReplay) {
    return {
      exchange: toPeerExchangeView(reserved.exchange, reserved.chain),
      message: reserved.message ? toMessageView(reserved.message) : null,
      wake: true,
      held: reserved.held,
      exchangeId: reserved.chain.exchange_id,
      wakeCount: reserved.chain.wake_count,
      wakeLimit: reserved.chain.wake_limit,
      pausedRevision: reserved.chain.paused_revision,
      wakeOutcome: reserved.exchange.wake_outcome,
      noticeError: reserved.exchange.wake_error ?? null,
      idempotentReplay: true,
    };
  }

  if (reserved.held) {
    // Held BEFORE activation: ZERO messages row, ZERO wake notices, ZERO herdr prompts.
    return {
      exchange: toPeerExchangeView(reserved.exchange, reserved.chain),
      message: null,
      wake: true,
      held: true,
      exchangeId: reserved.chain.exchange_id,
      wakeCount: reserved.chain.wake_count,
      wakeLimit: reserved.chain.wake_limit,
      pausedRevision: reserved.chain.paused_revision,
      wakeOutcome: "held",
      noticeError: null,
    };
  }

  const delivered = await deliverPeerWake(ctx, {
    exchange: reserved.exchange,
    chain: reserved.chain,
    message: reserved.message,
    deliveryMode,
    targetAgent: parsed.targetAgent,
    senderRef: livePaneOf(parsed.actor) ?? parsed.actor.key,
  });

  return {
    exchange: toPeerExchangeView(delivered.exchange, reserved.chain),
    message: delivered.message ? toMessageView(delivered.message) : null,
    wake: true,
    held: false,
    exchangeId: reserved.chain.exchange_id,
    wakeCount: reserved.chain.wake_count,
    wakeLimit: reserved.chain.wake_limit,
    pausedRevision: reserved.chain.paused_revision,
    wakeOutcome: delivered.wakeOutcome,
    noticeError: delivered.noticeError,
  };
}

/**
 * Authenticated human Continue (`POST /api/peer-exchanges/:exchangeId/continue`, M5c).
 * - Requires `expectedPausedRevision` (`409 Conflict` on stale or duplicate Continue).
 * - Revalidates live approved link/membership and target user-linked thread inside `BEGIN IMMEDIATE`.
 * - Releases the held exchange ONCE (incrementing `paused_revision` and `total_wakes`), delivers the
 *   message/wake ONCE, and never triggers a coordinator wake.
 */
export async function continuePeerExchangeAction(
  ctx: ActionContext,
  exchangeOrRowId: string,
  body: Partial<PeerExchangeContinueRequest>,
): Promise<PeerExchangeContinueResponse> {
  if (
    typeof body.expectedPausedRevision !== "number" ||
    !Number.isInteger(body.expectedPausedRevision) ||
    body.expectedPausedRevision < 1
  ) {
    throw new RegistryError(400, "expectedPausedRevision must be a positive integer");
  }

  let peerExchangeId: string | null = null;
  if (body.peerExchangeId !== undefined && body.peerExchangeId !== null) {
    if (typeof body.peerExchangeId !== "string" || !body.peerExchangeId.trim()) {
      throw new RegistryError(400, "peerExchangeId must be a non-empty string when supplied");
    }
    peerExchangeId = body.peerExchangeId.trim();
  }

  let expectedChainId: string | null = null;
  if (body.exchangeId !== undefined && body.exchangeId !== null) {
    if (typeof body.exchangeId !== "string" || !body.exchangeId.trim()) {
      throw new RegistryError(400, "exchangeId must be a non-empty string when supplied");
    }
    expectedChainId = body.exchangeId.trim();
  }

  let resolvedTarget: PeerTarget | null = null;
  let resolvedSenderRef: string | null = null;
  const now = ctx.now();

  const released = ctx.registry.peerMailbox.releaseHeldExchangeOnce({
    exchangeOrRowId,
    expectedPausedRevision: body.expectedPausedRevision,
    peerExchangeId,
    expectedChainId,
    releasedBy: "user",
    now,
    validateLive: (heldRow) => {
      const liveWs = ctx.registry.listWorkstreams().find((w) => w.id === heldRow.workstream_id);
      if (!liveWs) {
        throw new RegistryError(409, "workstream no longer exists");
      }
      const wsView: WorkstreamView = (ctx.workstreams ?? []).find((w) => w.id === liveWs.id) ?? {
        id: liveWs.id,
        name: liveWs.name,
        mainId: liveWs.main_agent_id,
        threadIds: liveWs.thread_ids,
        coordinatorId: liveWs.coordinator_id ?? null,
      };

      const fromIdea = heldRow.from_idea_id === liveWs.id ? null : (ctx.registry.getIdea(heldRow.from_idea_id) ?? null);
      if (heldRow.from_idea_id !== liveWs.id) {
        if (!fromIdea || fromIdea.workstream_id !== liveWs.id) {
          throw new RegistryError(409, "source idea no longer exists in this workstream");
        }
        if (fromIdea.pending === "new") {
          throw new RegistryError(403, "source idea is waiting for the user's approval");
        }
      }

      const edge = revalidateEdge(ctx, liveWs.id, heldRow.from_idea_id, fromIdea, heldRow.to_idea_id);
      const targetAgent = resolveTargetThread(ctx, wsView, heldRow.to_idea_id, edge.targetIdea, heldRow.from_agent_id);
      if (targetAgent.id !== heldRow.to_agent_id) {
        throw new RegistryError(409, "target thread changed while the exchange was held; inspect before continuing");
      }

      const loc = peerLocation(targetAgent);
      let deliveryMode: "inbox_queued" | "pane_prompt";
      if (loc.kind === "app") {
        deliveryMode = "inbox_queued";
      } else if (loc.kind === "herdr") {
        deliveryMode = "pane_prompt";
      } else {
        throw new RegistryError(409, "target thread has no reachable location");
      }

      resolvedTarget = targetAgent;
      const senderAgent = ctx.agents.find((a) => a.id === heldRow.from_agent_id);
      resolvedSenderRef = senderAgent ? (livePaneOf(senderAgent) ?? senderAgent.key) : null;
      return { deliveryMode };
    },
  });

  const delivered = await deliverPeerWake(ctx, {
    exchange: released.exchange,
    chain: released.chain,
    message: released.message,
    deliveryMode: released.deliveryMode,
    targetAgent: resolvedTarget!,
    senderRef: resolvedSenderRef,
  });

  return {
    exchange: toPeerExchangeView(delivered.exchange, released.chain),
    message: delivered.message ? toMessageView(delivered.message) : null,
    exchangeId: released.chain.exchange_id,
    pausedRevision: released.chain.paused_revision,
    wakeCount: released.chain.wake_count,
    totalWakes: released.chain.total_wakes,
    wakeLimit: released.chain.wake_limit,
    wakeOutcome: delivered.wakeOutcome,
    noticeError: delivered.noticeError,
  };
}
