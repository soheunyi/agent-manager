import type { Registry } from "./registry.ts";

/**
 * A Claude notice failed after its connection opened, so the chat may have it. Every other failure of a
 * send happens before any byte is written, and only those may be followed by a later notice.
 */
export class ClaudeWriteUncertain extends Error {}

/** Recipient agent ID -> chat messages whose notice was never written, per registry. Kept in memory: after a
 * server restart nothing proves that no write happened, so those messages wait for the next prompt. */
const unwritten = new WeakMap<Registry, Map<string, Set<number>>>();

export function unwrittenNotices(registry: Registry): Map<string, Set<number>> {
  let m = unwritten.get(registry);
  if (!m) unwritten.set(registry, (m = new Map()));
  return m;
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
    const waiting = unwrittenNotices(registry);
    const earlier = waiting.get(agentId) ?? [];
    // Clear before the await, so an overlapping refresh cannot send a second notice.
    waiting.delete(agentId);
    try {
      return await send(hostId, cliId, messageId);
    } catch (err) {
      if (!(err instanceof ClaudeWriteUncertain)) {
        const kept = new Set([...(waiting.get(agentId) ?? []), ...earlier, ...(remember ? [messageId] : [])]);
        if (kept.size) waiting.set(agentId, kept);
      }
      throw err;
    }
  };
}
