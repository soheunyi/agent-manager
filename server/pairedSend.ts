import type { DatabaseSync } from "node:sqlite";
import type { PeerSendRequest, PeerSendResponse } from "../shared/types.ts";
import type { ActionContext } from "./actions.ts";
import type { HubPeerRelay } from "./hubPeerRelay.ts";
import { isCodexRelayThread } from "./sources/codexApp.ts";
import { IdeaLinkStore } from "./ideaLinks.ts";
import { toPeerExchangeView, type PeerMailboxStore } from "./peerMailbox.ts";
import { passiveKey, peerFields, revalidateEdge, toMessageView, wakeKeys } from "./peerMailboxActions.ts";
import { RegistryError, type IdeaRow, type WorkstreamRow } from "./registry.ts";

export type MountedMailbox = { graph: DatabaseSync; mailbox: PeerMailboxStore; relay: HubPeerRelay };

// Called only on the authenticated desktop route. The shared desktop
// bearer does not cryptographically distinguish local callers.
export function sendPaired(
  mounted: MountedMailbox,
  ctx: ActionContext,
  body: Partial<PeerSendRequest>,
  codexState?: string,
): PeerSendResponse {
  if (body.wake !== undefined && typeof body.wake !== "boolean") throw new RegistryError(400, "wake must be a boolean");
  const fields = peerFields(body);
  const { senderRef } = fields;
  const pane = verifyDesktopSender(ctx, senderRef, codexState);
  return writePaired(mounted, fields, body, () => mounted.relay.localSender(pane), ctx.now);
}

export function verifyDesktopSender(ctx: ActionContext, senderRef: string, codexState?: string) {
  // Fresh agent-created threads are intentionally absent from the desktop
  // list. Verify this one by native ID without adding it to the local graph.
  const native = /^codex-(?:thread|app):([a-zA-Z0-9_-]{1,120})$/.exec(senderRef)?.[1];
  const pane = "codex-app:" + native;
  const seen = ctx.agents.filter((a) => a.key === pane);
  if (
    !native ||
    seen.length > 1 ||
    seen.some(
      (a) =>
        a.stopped ||
        a.herdr ||
        a.sessionUnknown ||
        a.parentKey ||
        a.nativeRole ||
        a.ideaId ||
        a.role !== "unassigned" ||
        a.source !== "codex-app" ||
        a.app?.id !== native,
    ) ||
    ctx.registry
      .getDatabase()
      .prepare(
        `SELECT 1 FROM agents a WHERE source='codex-app' AND external_id=?
        AND (role<>'unassigned' OR parent_id IS NOT NULL OR ended_at IS NOT NULL
          OR EXISTS (SELECT 1 FROM dispatch_workers WHERE agent_id=a.id AND closed_at IS NULL)
          OR EXISTS (SELECT 1 FROM agent_ideas WHERE agent_id=a.id))`,
      )
      .get(native)
  )
    throw new RegistryError(403, "Expected a standalone local Codex desktop thread");
  let verified = false;
  try {
    verified = isCodexRelayThread(native, codexState);
  } catch {
    /* unavailable state cannot prove presence */
  }
  if (!verified) throw new RegistryError(409, "Could not verify the local Codex relay thread");
  return pane;
}

export function pairedIdeas(graph: DatabaseSync) {
  return {
    getIdea: (id: string) => graph.prepare("SELECT * FROM main.ideas WHERE id=?").get(id) as IdeaRow | undefined,
    getWorkstream: (id: string) =>
      graph.prepare("SELECT * FROM main.workstreams WHERE id=?").get(id) as WorkstreamRow | undefined,
    ideaLinks: new IdeaLinkStore(graph),
  };
}

// Server-side resolvers run only under the exchange writer lock.
export function writePaired(
  { graph, mailbox, relay }: MountedMailbox,
  { requestedFromIdea, toNodeId, text, noReply }: ReturnType<typeof peerFields>,
  body: Partial<PeerSendRequest>,
  sender: () => { idea: string; id: string },
  now: () => number,
): PeerSendResponse {
  const registry = pairedIdeas(graph);
  const resolve = () => {
    const { idea, id } = sender();
    const source = registry.getIdea(idea);
    if (!source || (requestedFromIdea && requestedFromIdea !== idea))
      throw new RegistryError(403, "Sender idea mismatch");
    if (idea === toNodeId) throw new RegistryError(400, "Cannot send to the same idea");
    const edge = revalidateEdge({ registry }, source.workstream_id, idea, source, toNodeId);
    const target = edge.targetIdea && relay.target(toNodeId);
    if (!target) throw new RegistryError(409, "Expected a bound receiving idea");
    return {
      workstreamId: source.workstream_id,
      relationship: edge.relationship,
      linkId: edge.linkId,
      linkRevision: edge.linkRevision,
      fromIdeaId: idea,
      toIdeaId: toNodeId,
      fromIdeaName: source.name,
      toIdeaName: edge.toIdeaName,
      fromAgentId: id,
      toAgentId: target.id,
      text,
      noReply,
      deliveryMode: "inbox_queued" as const,
      createdAt: now(),
    };
  };
  if (!body.wake) {
    const idempotencyKey = passiveKey(body);
    const { exchange, message } = mailbox.recordPassiveExchange(() => ({ ...resolve(), idempotencyKey }));
    return { exchange: toPeerExchangeView(exchange), message: message && toMessageView(message), wake: false };
  }
  const keys = wakeKeys(body);
  const { exchange, message, chain, held, idempotentReplay } = mailbox.reserveAutoWakeOrHold(() => ({
    ...resolve(),
    ...keys,
  }));
  return {
    exchange: toPeerExchangeView(exchange, chain),
    message: message && toMessageView(message),
    wake: true,
    held,
    exchangeId: chain.exchange_id,
    wakeCount: chain.wake_count,
    wakeLimit: chain.wake_limit,
    pausedRevision: chain.paused_revision,
    wakeOutcome: exchange.wake_outcome,
    noticeError: exchange.wake_error,
    ...(idempotentReplay && { idempotentReplay }),
  };
}
