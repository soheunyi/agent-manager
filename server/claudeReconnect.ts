import type { DatabaseSync } from "node:sqlite";
import type { AgyNoticeStatus } from "./agyWake.ts";
import type { Registry } from "./registry.ts";

/**
 * A Claude notice failed after its connection opened, so the chat may have it. Every other failure of a
 * send happens before any byte is written, and only those may be followed by a later notice.
 */
export class ClaudeWriteUncertain extends Error {}

interface ReconnectState {
  /** Recipient agent ID -> chat messages whose notice was never written. */
  waiting: Map<string, Set<number>>;
  /** Recipient agent ID -> number of notices that were or may have been written. */
  writes: Map<string, number>;
  /** Recipient agent ID -> number of sends that have not ended. One of them may already be writing. */
  active: Map<string, number>;
}

/**
 * The waiting list, also kept in registry.db. An entry is removed before its notice is sent, so one that a
 * restart finds was certainly never sent.
 */
class WaitingNotices extends Map<string, Set<number>> {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    super();
    this.db = db;
    db.exec("create table if not exists unsent_notices (message_id integer primary key, agent_id text not null)");
    db.exec("delete from unsent_notices where message_id not in (select id from messages where read_at is null)");
    for (const row of db.prepare("select agent_id, message_id from unsent_notices order by message_id").all()) {
      const agentId = String(row.agent_id);
      super.set(agentId, (this.get(agentId) ?? new Set<number>()).add(Number(row.message_id)));
    }
  }

  override set(agentId: string, messages: Set<number>): this {
    this.db.prepare("delete from unsent_notices where agent_id = ?").run(agentId);
    const add = this.db.prepare("insert or replace into unsent_notices (message_id, agent_id) values (?, ?)");
    for (const id of messages) add.run(id, agentId);
    return super.set(agentId, messages);
  }

  override delete(agentId: string): boolean {
    if (this.has(agentId)) this.db.prepare("delete from unsent_notices where agent_id = ?").run(agentId);
    return super.delete(agentId);
  }
}

const states = new WeakMap<Registry, ReconnectState>();

function stateOf(registry: Registry): ReconnectState {
  let s = states.get(registry);
  if (!s) states.set(registry, (s = { waiting: new Map(), writes: new Map(), active: new Map() }));
  return s;
}

/** Loads the waiting list that the last server left and keeps it in registry.db from now on. Call once at startup. */
export function keepUnsentNotices(registry: Registry): void {
  stateOf(registry).waiting = new WaitingNotices(registry.getDatabase());
}

export function unwrittenNotices(registry: Registry): Map<string, Set<number>> {
  return stateOf(registry).waiting;
}

/** True while any notice to this chat is being sent. Its result decides whether waiting mail still needs one. */
export function noticeInProgress(registry: Registry, agentId: string): boolean {
  return (stateOf(registry).active.get(agentId) ?? 0) > 0;
}

type SendClaudeNotice = (hostId: string, cliId: string | null, messageId: number) => Promise<string | void>;

/**
 * Keeps the chat's waiting list in step with every notice sent to it. A notice that was or may have been
 * written clears the list, because one notice makes the chat read its whole inbox. A failure before the
 * write keeps the list, and adds this message when `remember` is set. Senders with their own retry leave
 * `remember` off.
 */
export function trackUnwritten(registry: Registry, agentId: string, send: SendClaudeNotice, remember: boolean): SendClaudeNotice {
  return async (hostId, cliId, messageId) => {
    const { waiting, writes, active } = stateOf(registry);
    const earlier = waiting.get(agentId) ?? [];
    const writesBefore = writes.get(agentId) ?? 0;
    // Sends to one chat can overlap, so clear the list again when this write ends.
    const written = () => {
      waiting.delete(agentId);
      writes.set(agentId, (writes.get(agentId) ?? 0) + 1);
    };
    // Clear before the await, so an overlapping refresh cannot send a second notice.
    waiting.delete(agentId);
    active.set(agentId, (active.get(agentId) ?? 0) + 1);
    try {
      const result = await send(hostId, cliId, messageId);
      written();
      return result;
    } catch (err) {
      if (err instanceof ClaudeWriteUncertain) {
        written();
      } else if ((writes.get(agentId) ?? 0) === writesBefore) {
        const kept = new Set([...(waiting.get(agentId) ?? []), ...earlier, ...(remember ? [messageId] : [])]);
        if (kept.size) waiting.set(agentId, kept);
      }
      throw err;
    } finally {
      active.set(agentId, active.get(agentId)! - 1);
    }
  };
}

/**
 * Offers the wake to the Antigravity sidecar. No offer is made while the sidecar is away or the conversation is not
 * idle. The message then waits for a later notice when `remember` is set, as in trackUnwritten. An offer whose
 * result is unknown is never repeated. A guard that refuses before the offer must throw, not return a rejection.
 */
export async function offerAgyNotice(registry: Registry, agentId: string, messageId: number, offer: () => Promise<AgyNoticeStatus>, remember: boolean): Promise<AgyNoticeStatus> {
  const refused = new Error("no offer was made");
  const send = trackUnwritten(registry, agentId, async () => {
    const status = await offer().catch((err: unknown) => { throw new ClaudeWriteUncertain(err instanceof Error ? err.message : String(err)); });
    if (status === "unavailable") throw refused;
    return status;
  }, remember);
  try {
    return await send("", null, messageId) as AgyNoticeStatus;
  } catch (err) {
    if (err === refused) return "unavailable";
    throw err;
  }
}

/**
 * Sends one Codex notice after `wait` says that the chat still needs it. With `remember` the message stays on the
 * waiting list during the wait, so a restart in that time does not lose the notice. Senders with a guard or their own
 * retry leave it off, because the later notice would skip their check. The notice covers the whole inbox, so its start
 * clears the list, and the chat counts as being notified until the send ends.
 */
export async function sendHeldCodexNotice(registry: Registry, agentId: string, messageId: number, wait: () => Promise<boolean>, send: () => Promise<void>, remember: boolean): Promise<boolean> {
  const { waiting, writes, active } = stateOf(registry);
  if (remember) waiting.set(agentId, new Set([...(waiting.get(agentId) ?? []), messageId]));
  active.set(agentId, (active.get(agentId) ?? 0) + 1);
  try {
    if (await wait()) {
      waiting.delete(agentId);
      writes.set(agentId, (writes.get(agentId) ?? 0) + 1);
      await send();
      return true;
    }
    const rest = new Set(waiting.get(agentId) ?? []);
    rest.delete(messageId);
    if (rest.size) waiting.set(agentId, rest); else waiting.delete(agentId);
    return false;
  } finally {
    active.set(agentId, active.get(agentId)! - 1);
  }
}
