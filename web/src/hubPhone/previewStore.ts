// For the preview with invented data only. The storage of a tab is plain text, so private words do not belong in it.

import type { RecoveryStore, Scope } from "./recovery.ts";

const PREFIX = "atlas-phone-preview";

/** Keeps drafts until the tab closes. `part` keeps the scenes of the preview apart. */
export function createPreviewStore(tab: Pick<Storage, "getItem" | "setItem" | "removeItem">, part: string): RecoveryStore {
  const key = (s: Scope) => JSON.stringify([PREFIX, part, s.ownerId, s.projectId]);
  return {
    load: async (scope) => JSON.parse(tab.getItem(key(scope)) ?? "null") as unknown,
    save: async (scope, saved) => (saved ? tab.setItem(key(scope), JSON.stringify(saved)) : tab.removeItem(key(scope))),
  };
}
