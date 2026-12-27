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

/** Kept in memory: after a server restart nothing proves that no write happened, so waiting messages
 * stay in the inbox until the next prompt. */
const states = new WeakMap<Registry, ReconnectState>();

function stateOf(registry: Registry): ReconnectState {
  let s = states.get(registry);
  if (!s) states.set(registry, (s = { waiting: new Map(), writes: new Map(), active: new Map() }));
  return s;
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
