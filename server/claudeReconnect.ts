import type { Registry } from "./registry.ts";

/**
 * A Claude notice failed before any byte was written, because the chat has no reachable inbox.
 * Only this failure is safe to follow with a later notice. After a write starts, the chat may have it.
 */
export class ClaudeInboxAbsent extends Error {}

/** Recipient agent ID -> messages whose notice was never written, per registry. Kept in memory: after a
 * server restart nothing proves that no write happened, so those messages wait for the next prompt. */
const unwritten = new WeakMap<Registry, Map<string, Set<number>>>();

export function unwrittenNotices(registry: Registry): Map<string, Set<number>> {
  let m = unwritten.get(registry);
  if (!m) unwritten.set(registry, (m = new Map()));
  return m;
}

type SendClaudeNotice = (hostId: string, cliId: string | null, messageId: number) => Promise<string | void>;

/**
 * Remembers the message when its notice could not be written. Any other result clears the chat's list:
 * one notice makes the chat read its whole inbox, and an uncertain write must not be repeated.
 */
export function trackUnwritten(registry: Registry, agentId: string, send: SendClaudeNotice): SendClaudeNotice {
  return async (hostId, cliId, messageId) => {
    const waiting = unwrittenNotices(registry);
    const earlier = waiting.get(agentId) ?? [];
    // Clear before the await, so an overlapping refresh cannot send a second notice.
    waiting.delete(agentId);
    try {
      return await send(hostId, cliId, messageId);
    } catch (err) {
      if (err instanceof ClaudeInboxAbsent) {
        waiting.set(agentId, new Set([...(waiting.get(agentId) ?? []), ...earlier, messageId]));
      }
      throw err;
    }
  };
}
