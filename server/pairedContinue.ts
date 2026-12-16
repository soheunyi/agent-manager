// Local desktop approval only. Reuse the mailbox writer and durable wake
// budget. No notice or pane prompt is sent from the hub itself.
import { uniqueId } from "../shared/hubProtocol.ts";
import type { PeerExchangeContinueRequest, PeerExchangeContinueResponse } from "../shared/types.ts";
import type { ActionContext } from "./actions.ts";
import { pausedChats, relayEnrollmentFilter } from "./hubRelayChats.ts";
import { pairedIdeas, verifyDesktopSender, type MountedMailbox } from "./pairedSend.ts";
import { toPeerExchangeView } from "./peerMailbox.ts";
import { revalidateEdge, toMessageView } from "./peerMailboxActions.ts";
import { RegistryError } from "./registry.ts";

export function continuePaired(
  { graph, mailbox, relay }: MountedMailbox,
  ctx: ActionContext,
  id: string,
  body: Partial<PeerExchangeContinueRequest>,
): PeerExchangeContinueResponse {
  const { exchangeId, expectedPausedRevision: revision, peerExchangeId } = body;
  if (
    !uniqueId.test(id) ||
    typeof exchangeId !== "string" ||
    !uniqueId.test(exchangeId) ||
    (peerExchangeId !== undefined && peerExchangeId !== id) ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  )
    throw new RegistryError(400, "Select a held message with its chain and current revision.");
  const changed = () =>
    new RegistryError(409, "The original chat, link or ownership changed. Check the handoff before continuing.");
  const { exchange, chain, message } = mailbox.releaseHeldExchangeOnce({
    exchangeOrRowId: id,
    peerExchangeId: id,
    expectedChainId: exchangeId,
    expectedPausedRevision: revision,
    releasedBy: "user",
    now: ctx.now(),
    validateLive(row) {
      // checkSender has already rechecked the active reporter and authority.
      // Both endpoints must still be the original bindings, even if a later
      // handback reused the exact same native chat.
      const route = graph
        .prepare(
          `SELECT s.machine AS sender,s.pane AS source,t.pane,t.binding,d.digest,d.received
        FROM main.hub_relay_origins h JOIN main.hub_relay_senders proof ON proof.exchange=h.exchange
        JOIN peer_owners.active_relay_chats s ON s.binding=proof.binding AND s.idea=?
        JOIN peer_owners.relay_confirmation_devices p ON p.transfer_id=s.binding AND p.enrollment=proof.enrollment
        JOIN peer_owners.active_relay_chats t ON t.binding=h.binding AND t.idea=h.idea
        JOIN peer_owners.owners o ON o.worktree=t.worktree AND o.idea=t.idea AND o.owner=t.machine
        JOIN peer_devices.devices d ON d.machine=t.machine AND d.digest=h.enrollment
        WHERE h.exchange=? AND h.sender=proof.sender AND h.sender=? AND h.idea=? AND h.recipient=?
          AND h.sender_key='machine:'||s.machine||':'||s.pane AND h.message IS NULL
          AND NOT EXISTS (SELECT 1 FROM (${pausedChats(graph, "peer_owners")}) q WHERE q.machine=t.machine AND q.pane=t.pane)
          AND NOT EXISTS (SELECT 1 FROM peer_owners.transfers WHERE worktree=t.worktree AND state='pending')`,
        )
        .get(row.from_idea_id, id, row.from_agent_id, row.to_idea_id, row.to_agent_id);
      if (
        !route ||
        typeof route.digest !== "string" ||
        typeof route.pane !== "string" ||
        typeof route.binding !== "string" ||
        relay.target(row.to_idea_id)?.id !== row.to_agent_id ||
        !relayEnrollmentFilter(
          graph,
          "peer_owners",
          route.digest,
          Number(route.received),
        )({ pane: route.pane, binding: route.binding })
      )
        throw changed();
      if (route.sender === "hub") verifyDesktopSender(ctx, String(route.source));
      else if (route.sender !== "laptop") throw changed();
      const registry = pairedIdeas(graph);
      const source = registry.getIdea(row.from_idea_id);
      if (!source || source.workstream_id !== row.workstream_id || source.pending === "new") throw changed();
      const edge = revalidateEdge({ registry }, row.workstream_id, source.id, source, row.to_idea_id);
      if (
        !edge.targetIdea ||
        edge.relationship !== row.relationship ||
        edge.linkId !== row.link_id ||
        edge.linkRevision !== row.link_revision
      )
        throw changed();
      return { deliveryMode: "inbox_queued" };
    },
  });
  return {
    exchange: toPeerExchangeView(exchange, chain),
    message: message && toMessageView(message),
    exchangeId: chain.exchange_id,
    pausedRevision: chain.paused_revision,
    wakeCount: chain.wake_count,
    totalWakes: chain.total_wakes,
    wakeLimit: chain.wake_limit,
    wakeOutcome: exchange.wake_outcome,
    noticeError: exchange.wake_error,
  };
}
