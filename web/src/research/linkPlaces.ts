// Where a note can be linked to, and what the menu for it offers.

import type { IdeaView } from "../../../shared/types.ts";

export interface LinkPlace {
  id: string;
  name: string;
  /** Set when the work there is over. Such a place takes no new link and is only there to take an old one away. */
  closed?: "done" | "dropped";
}

/** Main and the persistent agents of one project. One that is only proposed is left out. */
export function linkPlaces(mainId: string, ideas: readonly Pick<IdeaView, "id" | "name" | "status" | "pending">[]): LinkPlace[] {
  return [
    { id: mainId, name: "Main" },
    ...ideas.filter((i) => i.pending !== "new").map(({ id, name, status }): LinkPlace =>
      status === "done" || status === "dropped" ? { id, name, closed: status } : { id, name }),
  ];
}

/** The groups of the menu for one note: every open place, then the closed ones that this note is still linked to. */
export function linkGroups(places: readonly LinkPlace[], linked: readonly string[]): { id: string; label: string; linked: boolean }[][] {
  const row = (p: LinkPlace) => ({ id: p.id, label: p.closed ? `${p.name} (${p.closed})` : p.name, linked: linked.includes(p.id) });
  return [places.filter((p) => !p.closed), places.filter((p) => p.closed && linked.includes(p.id))].map((group) => group.map(row));
}
