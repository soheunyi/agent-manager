// Drafts and messages on their way, by project. This stands outside of the tabs, so that going to another tab or
// project loses no words and sends nothing twice.

/** "refused": it surely did not arrive. "unknown": nobody can tell. */
export type SendResult = "accepted" | "refused" | "unknown";
export interface Outgoing {
  projectId: string;
  /** Stays the same for each try of the same words, until they arrived. */
  id: string;
  text: string;
  /** This message starts the assistant. */
  first: boolean;
}
export type Send = (message: Outgoing) => Promise<SendResult>;
export interface Box {
  draft: string;
  sending: boolean;
  note: string | null;
  /** A message may have arrived without the page knowing. It stays so until the conversation shows. */
  unclear: boolean;
}
const EMPTY: Box = { draft: "", sending: false, note: null, unclear: false };
const REFUSED = "Not sent. Your words are still here.";
const UNKNOWN = "It is not known whether this arrived. Sending the same words again cannot deliver them twice.";

export function createOutbox(send: Send, newId: () => string = () => crypto.randomUUID()) {
  const boxes = new Map<string, Box>();
  const unsettled = new Map<string, { id: string; unclear: boolean }>();
  const listeners = new Set<() => void>();
  const key = (projectId: string, text: string) => JSON.stringify([projectId, text]);
  const of = (projectId: string): Box => boxes.get(projectId) ?? EMPTY;
  const change = (projectId: string, next: Partial<Box>) => {
    boxes.set(projectId, { ...of(projectId), ...next });
    for (const l of listeners) l();
  };
  return {
    of,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    write(projectId: string, draft: string) {
      if (!of(projectId).sending) change(projectId, { draft, note: null });
    },
    /** The only way out of this page. */
    async submit(projectId: string, first: boolean) {
      const text = of(projectId).draft.trim();
      if (!text || of(projectId).sending) return;
      const message = unsettled.get(key(projectId, text)) ?? { id: newId(), unclear: false };
      unsettled.set(key(projectId, text), message);
      change(projectId, { sending: true, note: null });
      const result = await send({ projectId, id: message.id, text, first }).catch((): SendResult => "unknown");
      if (result === "accepted") {
        unsettled.delete(key(projectId, text));
        change(projectId, EMPTY);
        return;
      }
      message.unclear ||= result === "unknown";
      // The conversation can have shown the message before this answer came.
      if (!unsettled.has(key(projectId, text))) change(projectId, EMPTY);
      else change(projectId, { sending: false, note: message.unclear ? UNKNOWN : REFUSED, unclear: of(projectId).unclear || message.unclear });
    },
    /** The conversation shows these messages, so they arrived, whatever the answer was. */
    arrived(projectId: string, ids: readonly string[]) {
      if (of(projectId).unclear) change(projectId, { unclear: false });
      for (const [k, message] of unsettled) {
        if (!ids.includes(message.id)) continue;
        unsettled.delete(k);
        const box = of(projectId);
        if (!box.sending && k === key(projectId, box.draft.trim())) change(projectId, EMPTY);
      }
    },
  };
}
export type Outbox = ReturnType<typeof createOutbox>;
