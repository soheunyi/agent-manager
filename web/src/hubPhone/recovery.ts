// What must survive when the phone reloads the page: the draft, and each message that may have arrived.
//
// The real place for this is the Hub, behind the sign-in, because these are the user's private words. A browser must
// not keep them in plain text for good. `previewStore.ts` is for invented data only.

/** Whose words these are. Both IDs come from the signed-in session, never from an address or from what was saved. */
export interface Scope {
  ownerId: string;
  projectId: string;
}
/** A message that may have arrived. Another try sends exactly this. */
export interface SavedMessage {
  id: string;
  text: string;
  first: boolean;
}
export interface Saved extends Scope {
  draft: string;
  messages: SavedMessage[];
}
export interface RecoveryStore {
  /** null: nothing was saved. It fails when it cannot know. */
  load(scope: Scope): Promise<unknown>;
  /** Done only when it would survive a reload. null removes what was saved. */
  save(scope: Scope, saved: Saved | null): Promise<void>;
}

const isFields = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isMessage = (v: unknown): v is SavedMessage =>
  isFields(v) && typeof v.id === "string" && v.id !== "" && typeof v.text === "string" && v.text !== "" && typeof v.first === "boolean";

/** Fails for words of another owner or project, and for what cannot be read, so that neither is ever shown. */
export function readSaved(raw: unknown, scope: Scope): Saved | null {
  if (raw === null) return null;
  if (!isFields(raw) || raw.ownerId !== scope.ownerId || raw.projectId !== scope.projectId) throw new Error("saved for another owner or project");
  if (typeof raw.draft !== "string" || !Array.isArray(raw.messages) || !raw.messages.every(isMessage)) throw new Error("what was saved cannot be read");
  return { ...scope, draft: raw.draft, messages: raw.messages.map(({ id, text, first }) => ({ id, text, first })) };
}
