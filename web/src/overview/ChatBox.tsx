// The message box in the details of a session. The details can close while a message is on its way, so what is known
// about it stays here, outside of them: a second try never delivers it twice, and its result is always told once.

import { useEffect, useState } from "react";
import type { EligibleDestination } from "../../../shared/router.ts";
import type { RouterSendRequest } from "../../../shared/types.ts";
import { sendRouterMessage } from "../api.ts";
import { MessageBox, targetName, type BoxNote, type Change, type Outgoing } from "./MessageBox.tsx";
import type { Flash } from "./WorkstreamPage.tsx";

/** A message that is not known to have arrived. */
interface Unsettled {
  id: string;
  /** A try failed in a way that does not say whether the message arrived. */
  unclear: boolean;
}
interface Chat {
  sending: boolean;
  note: BoxNote | null;
  /** The boxes on the page that write to this chat. */
  open: Set<() => void>;
}
const chats = new Map<string, Chat>();
/** By chat and text, so that the same words to the same chat keep their ID until they arrived. */
const unsettled = new Map<string, Unsettled>();

const chatOf = (agentId: string): Chat => {
  const known = chats.get(agentId);
  if (known) return known;
  const made: Chat = { sending: false, note: null, open: new Set() };
  chats.set(agentId, made);
  return made;
};
const change = (chat: Chat, next: Partial<Pick<Chat, "sending" | "note">>) => {
  Object.assign(chat, next);
  for (const draw of chat.open) draw();
};

/** The draft without what was sent. Other words, or a longer word that only begins alike, stay as they are. */
const restOf = (now: string, sent: string): string => {
  const rest = now.startsWith(sent) ? now.slice(sent.length) : null;
  return rest === null || (rest !== "" && !/^\s/.test(rest) && !/\s$/.test(sent)) ? now : rest.trimStart();
};
/** The server refused it, so it was not delivered. After no answer, or a failure of the server, that is not known. */
const wasRefused = (err: unknown): boolean => {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500;
};
const unclearNote = (why: string) => `It is not known whether this arrived: ${why.replace(/\.$/, "")}. Sending the same words again from here cannot deliver them twice.`;

async function send(target: EligibleDestination, request: Omit<RouterSendRequest, "draftId">, draft: string, onDraft: (text: Change<string>) => void, flash: Flash) {
  const chat = chatOf(target.agent.id);
  if (chat.sending) return;
  const what = JSON.stringify([target.agent.id, request.text]);
  const message = unsettled.get(what) ?? { id: crypto.randomUUID(), unclear: false };
  unsettled.set(what, message);
  const unclear = (why: string): BoxNote => {
    message.unclear = true;
    return { text: unclearNote(why), bad: true };
  };
  change(chat, { sending: true, note: null });
  let note: BoxNote;
  try {
    const sent = await sendRouterMessage({ ...request, draftId: message.id });
    if (sent.deliveryState === "uncertain") note = unclear(sent.deliveryNote);
    else {
      unsettled.delete(what);
      onDraft((now) => restOf(now, draft));
      note = { text: ["submitted", "picked_up"].includes(sent.deliveryState) ? `Sent to ${targetName(target)}.` : `Sent to ${targetName(target)}, which had not read it yet.`, bad: false };
    }
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    note = message.unclear || !wasRefused(err) ? unclear(why) : { text: `Not sent. ${why}`, bad: true };
  }
  const seen = chat.open.size > 0;
  change(chat, { sending: false, note: seen ? note : null });
  if (!seen) flash(`Your message to “${target.agent.title || targetName(target)}”: ${note.text}`, note.bad);
}

export function ChatBox({ target, draft, onDraft, flash }: {
  target: EligibleDestination;
  draft: string;
  onDraft: (text: Change<string>) => void;
  /** Says how a message fared when no box for its chat is open by then. */
  flash: Flash;
}) {
  const [, draw] = useState(0);
  const chat = chatOf(target.agent.id);
  useEffect(() => {
    const again = () => draw((n) => n + 1);
    chat.open.add(again);
    // A message can have settled between the first drawing and now.
    again();
    return () => {
      chat.open.delete(again);
      if (chat.open.size === 0) chat.note = null;
    };
  }, [chat]);
  const outgoing: Outgoing = {
    busy: chat.sending,
    note: chat.note,
    onNote: (note) => change(chat, { note }),
    send: (request) => send(target, request, draft, onDraft, flash),
  };
  return <MessageBox targets={[target]} only={target} selectedIdeaId={target.ideaId} draft={draft} onDraft={onDraft} onSent={() => {}} outgoing={outgoing} />;
}
