// One conversation from two sources: the chat's own transcript, and what was sent to it from here. Pure, so it is unit-tested.

import type { MessageView, TranscriptHistoryResponse, TranscriptMessageView } from "../../../shared/types.ts";

export interface Entry {
  key: string;
  /** "you", the chat itself, or another agent that wrote to it. */
  from: "you" | "chat" | "agent";
  who: string;
  /** The other agent that wrote it, by ID. */
  by?: string;
  text: string;
  at: number;
  /** Set while a message is not known to have arrived. */
  state: string | null;
  /** What a message sent from here still waits for: the chat has not picked it up, or it has and nothing was said since. */
  waits?: "pickup" | "reply";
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
        ...(m.fromAgentId ? { by: m.fromAgentId } : {}),
        text: m.text,
        at: m.sentAt,
        ...(!twin && m.outcome === "queued" && m.readAt === null ? { waits: "pickup" as const } : {}),
        state: twin ? null : m.outcome === "error" ? "Not confirmed" : m.outcome === "queued" && m.readAt === null ? "Not read yet" : null,
      }];
    });
  // Claude records the end of a background task as if the user had said it.
  const notice = (m: TranscriptMessageView) => m.role === "user" && /^\s*<task-notification>/.test(m.body);
  const said = transcript.filter((m) => !shownOnce.has(m) && !notice(m)).map((m): Entry => ({
    key: m.messageUid ?? `seq:${m.seq}`,
    from: m.role === "user" ? "you" : "chat",
    who: m.role === "user" ? "You" : options.chat,
    text: m.body,
    at: m.at,
    state: null,
  }));
  const all = [...said, ...sent].sort((a, b) => a.at - b.at);
  const asked = all.findLast((e) => e.from !== "agent");
  if (asked?.from === "you" && asked.state === null) asked.waits = "reply";
  return all;
}

/** A chat that is open takes a message within seconds. After this it may well be closed, and the user should know. */
const PICKUP_MS = 60_000;

/** What to say under a message the user sent, and whether opening the chat is the next step. */
export function sentState(entry: Entry, app: string, working: boolean, now: number): { text: string; open: boolean } | null {
  if (entry.waits === "reply") return { text: working ? `${app} is working on it` : "Received, no reply yet", open: false };
  if (entry.waits !== "pickup") return entry.state === null ? null : { text: entry.state, open: false };
  if (working) return { text: `${app} is busy and has not read this yet`, open: false };
  return now - entry.at < PICKUP_MS
    ? { text: `Waiting for ${app} to read it`, open: false }
    : { text: `${app} has not read this. Its chat may be closed.`, open: true };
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

/** The message at the top of a conversation that was left before its end, and how far it was scrolled past. */
export interface ReadingPlace {
  entry: string;
  at: number;
  past: number;
}

/**
 * Where the message is now. It can be missing, when earlier messages were loaded or a sent one now stands in the
 * transcript. Then the next one in time stands for it. Null when nothing that late is left.
 */
export function findPlace(entries: readonly Pick<Entry, "key" | "at">[], left: ReadingPlace): { index: number; past: number } | null {
  const same = entries.findIndex((e) => e.key === left.entry);
  if (same >= 0) return { index: same, past: left.past };
  const next = entries.findIndex((e) => e.at >= left.at);
  return next >= 0 ? { index: next, past: 0 } : null;
}

/**
 * How far down a conversation opens: at the message that was being read when it was left, or else at the newest one,
 * also when there is something new since the last look. `topOf` is where a message starts, `end` the full height.
 */
export function openingTop(entries: readonly Pick<Entry, "key" | "at">[], left: ReadingPlace | undefined, topOf: (index: number) => number | undefined, end: number): number {
  const found = left && findPlace(entries, left);
  const top = found ? topOf(found.index) : undefined;
  return found && top !== undefined ? top + found.past : end;
}

/** Whether the newest message was really seen, so that a reply no longer counts as new. */
export function sawNewest({ atEnd, shown, waiting }: {
  atEnd: boolean;
  /** The window and the conversation in it are on screen, and not behind the map. */
  shown: boolean;
  /** It stands at the end only until the messages that did not load bring back the place that was being read. */
  waiting: boolean;
}): boolean {
  return atEnd && shown && !waiting;
}
