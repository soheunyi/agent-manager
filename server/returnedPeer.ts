// An explicit, machine-level grant for one reporter. A bearer identifies the
// machine, never an individual human or thread. Never return the desktop
// bearer, raw exchange rows, or unread mail to the previous recipient.
import { createHash } from "node:crypto";
import { uniqueId, validText } from "../shared/hubProtocol.ts";
import { enrollmentKey } from "./machineRegistry.ts";
import { peerFields } from "./peerMailboxActions.ts";
import { writePaired, type MountedMailbox } from "./pairedSend.ts";

function uuid(value: unknown) {
  if (typeof value !== "string" || !uniqueId.test(value)) throw new Error("Invalid return identifier");
  return value;
}

export function returnedPeer(mounted: MountedMailbox, enrollment: string) {
  if (!/^[a-f0-9]{64}$/.test(enrollment)) throw new Error("Invalid return enrollment");
  const { graph, relay } = mounted;
  return (token: string, input: unknown) => {
    if (
      !/^amd_[a-f0-9]{64}$/.test(token) ||
      enrollmentKey(createHash("sha256").update(token).digest("hex")) !== enrollment ||
      !input ||
      typeof input !== "object" ||
      Array.isArray(input)
    )
      throw new Error("Return unavailable");
    const r = input as Record<string, unknown>;
    const idea = uuid(r.idea),
      transfer = uuid(r.transfer),
      pane = "codex-app:" + uuid(r.thread);
    const fields = [
      "idea",
      "transfer",
      "thread",
      "op",
      ...(r.op === "history" ? ["before"] : ["id", "toIdea", "text", "wake", "noReply"]),
    ];
    if (Object.keys(r).some((k) => !fields.includes(k))) throw new Error("Unexpected return field");
    const authorize = () => {
      const sender = relay.returningSender(pane, transfer);
      if (sender.idea !== idea) throw new Error("Wrong idea");
      return sender;
    };
    if (r.op === "history") {
      const before = r.before === undefined ? null : uuid(r.before);
      graph.exec("BEGIN IMMEDIATE");
      try {
        const { tree } = authorize();
        // Use the actual historical endpoint and handoff, even after the same
        // native session reappears. Never turn a history read into a pickup.
        const rows = graph
          .prepare(
            `WITH history AS (
     SELECT e.id,e.from_idea_id AS source,e.to_idea_id AS target,e.text,m.sent_at AS sentAt,
            m.read_at AS pickedUpAt,e.no_reply AS noReply,e.wake,q.state AS delivery
     FROM main.peer_exchanges e JOIN main.hub_relay_origins h ON h.exchange=e.id
     JOIN main.messages m ON m.id=h.message JOIN main.relay_peer_delivery q ON q.id=e.id
     LEFT JOIN main.hub_relay_senders s ON s.exchange=e.id
     JOIN peer_owners.relay_chat_links c ON c.binding=CASE WHEN e.from_idea_id=? THEN s.binding ELSE h.binding END
     WHERE c.worktree=? AND c.idea=? AND e.status IN ('delivered','released')
       AND (e.from_idea_id=c.idea OR (e.to_idea_id=c.idea AND q.state='picked-up' AND m.read_at IS NOT NULL))
    ) SELECT * FROM history WHERE ? IS NULL OR (sentAt,id)<(SELECT sentAt,id FROM history WHERE id=?)
        ORDER BY sentAt DESC,id DESC LIMIT 11`,
          )
          .all(idea, tree, idea, before, before);
        return { idea, transfer, messages: rows.slice(0, 10), next: rows.length > 10 ? rows[9]!.id : null };
      } finally {
        // The sender check may have staged the new directory identity. Only
        // an actual exchange can retain it in the authoritative graph.
        graph.exec("ROLLBACK");
      }
    }
    if (r.op !== "send" || !validText(r.text) || typeof r.wake !== "boolean" || typeof r.noReply !== "boolean")
      throw new Error("Invalid send");
    const key = "return:" + transfer + ":" + uuid(r.id);
    const body = {
      actor: pane,
      fromIdea: idea,
      toIdea: uuid(r.toIdea),
      text: r.text,
      wake: r.wake,
      noReply: r.noReply,
      idempotencyKey: key,
    };
    const result = writePaired(
      mounted,
      peerFields(body),
      body,
      () => {
        const sender = authorize();
        const existing = graph
          .prepare(
            `SELECT e.no_reply,s.binding FROM main.peer_exchanges e
    LEFT JOIN main.hub_relay_senders s ON s.exchange=e.id
    WHERE e.from_idea_id=? AND e.idempotency_key=?`,
          )
          .get(idea, key);
        if (existing && (existing.no_reply !== Number(body.noReply) || existing.binding !== transfer))
          throw new Error("Different retry");
        return sender;
      },
      Date.now,
    );
    return {
      idea,
      transfer,
      id: r.id,
      exchange: result.exchange.id,
      held: result.held ?? false,
      wakeCount: result.wakeCount ?? null,
    };
  };
}
