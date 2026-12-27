// One conversation from two sources: the chat's own transcript, and what was sent to it from here. Pure, so it is unit-tested.

import type { MessageView, TranscriptHistoryResponse, TranscriptMessageView } from "../../../shared/types.ts";

export interface Entry {
  key: string;
  /** "you", the chat itself, or another agent that wrote to it. */
  from: "you" | "chat" | "agent";
  who: string;
  text: string;
  at: number;
  /** Set while a message is not known to have arrived. */
  state: string | null;
}

const same = (text: string) => text.replace(/\s+/g, " ").trim();
/** A message can reach the transcript a while after it was sent, when the chat was busy. */
const ARRIVES_WITHIN_MS = 24 * 60 * 60_000;
const CLOCK_SLACK_MS = 5_000;

/**
 * Some chats record a sent message in their transcript and some never do (they read it from the inbox), so both
 * lists are needed, and a message found in both is shown once, under the name of its sender.
 */
export function mergeConversation(
  transcript: readonly TranscriptMessageView[],
  log: readonly MessageView[],
  options: { chat: string; nameOf: (agentId: string) => string; hasMore: boolean },
): Entry[] {
  const recorded = new Map<string, TranscriptMessageView[]>();
  for (const m of transcript) {
    if (m.role === "user") recorded.set(same(m.body), [...(recorded.get(same(m.body)) ?? []), m]);
  }
  const shownOnce = new Set<TranscriptMessageView>();
  // Older sent messages wait for the older part of the transcript, or they would pile up at the top.
  const from = options.hasMore ? transcript[0]?.at ?? 0 : 0;
  const sent = log
    .filter((m) => m.fromAgentId !== null || m.via === "web")
    .sort((a, b) => a.sentAt - b.sentAt)
    .flatMap((m): Entry[] => {
      const twin = recorded.get(same(m.text))?.find((t) =>
        !shownOnce.has(t) && t.at >= m.sentAt - CLOCK_SLACK_MS && t.at - m.sentAt < ARRIVES_WITHIN_MS);
      if (twin) shownOnce.add(twin);
      if (!twin && m.sentAt < from) return [];
      return [{
        key: `sent:${m.id}`,
        from: m.fromAgentId ? "agent" : "you",
        who: m.fromAgentId ? options.nameOf(m.fromAgentId) : "You",
        text: m.text,
        at: m.sentAt,
        state: twin ? null : m.outcome === "error" ? "Not confirmed" : m.outcome === "queued" && m.readAt === null ? "Not read yet" : null,
      }];
    });
  const said = transcript.filter((m) => !shownOnce.has(m)).map((m): Entry => ({
    key: m.messageUid ?? `seq:${m.seq}`,
    from: m.role === "user" ? "you" : "chat",
    who: m.role === "user" ? "You" : options.chat,
    text: m.body,
    at: m.at,
    state: null,
  }));
  return [...said, ...sent].sort((a, b) => a.at - b.at);
}

/** Adds the newest page to the older ones already loaded. A rebuilt index numbers messages anew, and then only the page counts. */
export function withLatest(known: TranscriptHistoryResponse | null, latest: TranscriptHistoryResponse): TranscriptHistoryResponse {
  const first = latest.messages[0];
  if (!known || !first || known.sessionId !== latest.sessionId) return latest;
  const joins = known.messages.some((m) => m.seq === first.seq && m.messageUid === first.messageUid);
  if (!joins) return latest;
  return { ...latest, messages: [...known.messages.filter((m) => m.seq < first.seq), ...latest.messages], hasMore: known.hasMore };
}

export function withEarlier(known: TranscriptHistoryResponse, earlier: TranscriptHistoryResponse): TranscriptHistoryResponse {
  const first = known.messages[0]?.seq ?? Infinity;
  return { ...known, messages: [...earlier.messages.filter((m) => m.seq < first), ...known.messages], hasMore: earlier.hasMore };
}
