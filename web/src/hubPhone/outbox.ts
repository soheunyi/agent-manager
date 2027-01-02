// Drafts and messages on their way, by project. This stands outside of the tabs, so that going to another tab or
// project loses no words and sends nothing twice. With a place to save them, they also survive a reload.

import { readSaved, type RecoveryStore } from "./recovery.ts";

/** "refused": it surely did not arrive, and never will under this ID. "unknown": nobody can tell. */
export type SendResult = "accepted" | "refused" | "unknown";
export interface Outgoing {
  projectId: string;
  /** Stays the same for each try of the same words, until they arrived. */
  id: string;
  text: string;
  /** This message starts the assistant. */
  first: boolean;
}
/** It has to end: after a while without an answer, the result is "unknown". */
export type Send = (message: Outgoing) => Promise<SendResult>;
export interface Box {
  draft: string;
  sending: boolean;
  note: string | null;
  /** A message may have arrived without the page knowing. It stays so until the conversation shows. */
  unclear: boolean;
  /** The words of a message that may have arrived, when they are not the ones in the draft. */
  earlier?: string;
  /** "loading" and "failed": what was saved is not known, so nothing can be written or sent. */
  saved?: "loading" | "failed";
  /** A reload would lose the draft. */
  unsaved?: boolean;
}
interface Message extends Outgoing {
  unclear: boolean;
  sending: boolean;
}
const EMPTY: Box = { draft: "", sending: false, note: null, unclear: false };
const LOADING: Box = { ...EMPTY, saved: "loading" };
const REFUSED = "Not sent. Your words are still here.";
const UNKNOWN = "It is not known whether this arrived. Sending the same words again cannot deliver them twice.";
const UNSAVED = "Not sent, because it could not be saved first. Your words are still here.";

export function createOutbox(send: Send, newId: () => string = () => crypto.randomUUID(), recovery?: { ownerId: string; store: RecoveryStore }) {
  const boxes = new Map<string, Box>();
  const unsettled = new Map<string, Message[]>();
  /** The IDs that the conversation has shown. */
  const shown = new Map<string, readonly string[]>();
  const opened = new Set<string>();
  const saves = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();
  const of = (projectId: string): Box => boxes.get(projectId) ?? (recovery ? LOADING : EMPTY);
  const messagesOf = (projectId: string): Message[] => unsettled.get(projectId) ?? [];
  const drop = (projectId: string, message: Message) => unsettled.set(projectId, messagesOf(projectId).filter((m) => m !== message));
  const change = (projectId: string, next: Partial<Box>) => {
    const box = { ...of(projectId), ...next };
    box.earlier = messagesOf(projectId).find((m) => m.unclear && m.text !== box.draft.trim())?.text;
    boxes.set(projectId, box);
    for (const l of listeners) l();
  };
  /** One after the other, so that an older draft never lands on a newer one. */
  const save = (projectId: string): Promise<void> => {
    if (!recovery) return Promise.resolve();
    const scope = { ownerId: recovery.ownerId, projectId };
    const draft = of(projectId).draft;
    // A message on its way counts as one that may have arrived. After a reload, nobody knows more.
    const messages = messagesOf(projectId).filter((m) => m.unclear || m.sending).map(({ id, text, first }) => ({ id, text, first }));
    const saved = draft || messages.length > 0 ? { ...scope, draft, messages } : null;
    const done = (saves.get(projectId) ?? Promise.resolve()).catch(() => {}).then(() => recovery.store.save(scope, saved));
    saves.set(projectId, done);
    const tell = (unsaved: boolean) => {
      if (saves.get(projectId) === done && (of(projectId).unsaved ?? false) !== unsaved) change(projectId, { unsaved });
    };
    done.then(() => tell(false), () => tell(true));
    return done;
  };
  const arrive = (projectId: string, message: Message) => {
    drop(projectId, message);
    const { draft } = of(projectId);
    return { draft: draft.trim() === message.text ? "" : draft, note: null, unclear: messagesOf(projectId).some((m) => m.unclear) };
  };
  const deliver = async (projectId: string, message: Message) => {
    message.sending = true;
    change(projectId, { sending: true, note: null });
    if (recovery) {
      try {
        await save(projectId);
      } catch {
        message.sending = false;
        if (!message.unclear) drop(projectId, message);
        change(projectId, { sending: false, note: UNSAVED });
        return;
      }
    }
    const { id, text, first } = message;
    const result = await send({ projectId, id, text, first }).catch((): SendResult => "unknown");
    message.sending = false;
    // The conversation can have shown the message before this answer came.
    if (result === "accepted" || !messagesOf(projectId).includes(message)) {
      change(projectId, { ...arrive(projectId, message), sending: false });
    } else {
      message.unclear ||= result === "unknown";
      change(projectId, { sending: false, note: message.unclear ? UNKNOWN : REFUSED, unclear: of(projectId).unclear || message.unclear });
    }
    void save(projectId).catch(() => {});
  };
  const settle = (projectId: string) => {
    const found = messagesOf(projectId).filter((m) => shown.get(projectId)?.includes(m.id));
    for (const message of found) change(projectId, arrive(projectId, message));
    if (found.length > 0) void save(projectId).catch(() => {});
  };
  const busy = (projectId: string): boolean => of(projectId).sending || of(projectId).saved !== undefined;
  return {
    of,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Brings back what was saved. It sends nothing. After a failure, it can be called again. */
    async open(projectId: string) {
      if (!recovery || opened.has(projectId)) return;
      opened.add(projectId);
      change(projectId, { saved: "loading" });
      const scope = { ownerId: recovery.ownerId, projectId };
      try {
        const saved = readSaved(await recovery.store.load(scope), scope);
        unsettled.set(projectId, (saved?.messages ?? []).map((m) => ({ ...m, projectId, unclear: true, sending: false })));
        const draft = saved?.draft ?? "", messages = messagesOf(projectId);
        change(projectId, { draft, saved: undefined, unclear: messages.length > 0, note: messages.some((m) => m.text === draft.trim()) ? UNKNOWN : null });
        settle(projectId);
      } catch {
        opened.delete(projectId);
        change(projectId, { saved: "failed" });
      }
    },
    write(projectId: string, draft: string) {
      if (busy(projectId)) return;
      change(projectId, { draft, note: null });
      void save(projectId).catch(() => {});
    },
    /** This and `retry` are the only ways out of this page. Only the user calls them. */
    async submit(projectId: string, first: boolean) {
      const text = of(projectId).draft.trim();
      if (!text || busy(projectId)) return;
      const known = messagesOf(projectId).find((m) => m.text === text);
      // Other words could start a second assistant beside one that nobody knows of.
      if (recovery && first && !known && of(projectId).earlier !== undefined) return;
      const message = known ?? { projectId, id: newId(), text, first, unclear: false, sending: false };
      if (!known) unsettled.set(projectId, [...messagesOf(projectId), message]);
      await deliver(projectId, message);
    },
    /** Sends the earlier message again, as the same one. The draft stays. */
    async retry(projectId: string) {
      const message = messagesOf(projectId).find((m) => m.unclear && m.text === of(projectId).earlier);
      if (message && !busy(projectId)) await deliver(projectId, message);
    },
    /** The conversation shows these messages, so they arrived, whatever the answer was. */
    arrived(projectId: string, ids: readonly string[]) {
      shown.set(projectId, ids);
      if (of(projectId).unclear) change(projectId, { unclear: false });
      settle(projectId);
    },
  };
}
export type Outbox = ReturnType<typeof createOutbox>;
