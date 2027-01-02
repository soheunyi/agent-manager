// Hashes of the Hub pilot (shared/hubPilot.ts), and the record IDs made from them. Separate because the page cannot load node:crypto.

import { createHash } from "node:crypto";
import { canonical, type ContextSnapshot } from "../shared/hubPilot.ts";

/** Of a projected text in UTF-8. The digest of a source file never leaves the laptop. */
export const textDigest = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** The identity of a copy: all its content, in any order. Not its time or its place in the sequence. */
export function contextDigest({ title, items, edges, leftOut }: Pick<ContextSnapshot, "title" | "items" | "edges" | "leftOut">): string {
  const sorted = (list: readonly unknown[]) => list.map(canonical).sort();
  return textDigest(canonical({ title, items: sorted(items), edges: sorted(edges), leftOut: sorted(leftOut) }));
}

/**
 * Finds a record of this copy by its file name, for projectText(). `ids` are the History items that the copy has, so
 * a record that the user left out is not found. A record keeps its ID when it is marked as superseded.
 */
export function recordResolver(ids: Iterable<string>): (name: string) => string | null {
  const known = new Set(ids);
  return (name) => {
    // The rule of server/researchSource.ts.
    const id = `record-${textDigest(name.replace("[superseded]_", "").replace("[superseded]", ""))}`;
    return known.has(id) ? id : null;
  };
}
