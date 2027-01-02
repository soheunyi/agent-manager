// Hashes of the Hub pilot (shared/hubPilot.ts). Separate because the page cannot load node:crypto.

import { createHash } from "node:crypto";
import { canonical, type ContextSnapshot } from "../shared/hubPilot.ts";

/**
 * Of the UTF-8 bytes. Read a file with `new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })`, so that the
 * text gives back the same bytes, and a map keeps its revision.
 */
export const textDigest = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** The identity of a copy: its title, files and omissions, in any order. Not its time or its place in the sequence. */
export function contextDigest({ title, files, omitted }: Pick<ContextSnapshot, "title" | "files" | "omitted">): string {
  const sorted = <T extends { name: string }>(items: readonly T[]) => [...items].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return textDigest(canonical({ title, files: sorted(files), omitted: sorted(omitted) }));
}
