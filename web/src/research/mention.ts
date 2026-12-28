// Notes that go along with a message. Each keeps the words it had when the user mentioned it, and nothing is sent before
// the user sends the message.

import type { AtlasNote } from "../../../shared/projectAtlas.ts";
import { plainText } from "../overview/prose.ts";
import { noteName } from "./notes.ts";

export interface Mention {
  /** The note on the map of the project at `root`. */
  id: string;
  root: string;
  title: string;
  text: string;
}
/** What became of the note since: null when its map is not on the page, so that nobody can tell. */
export type MentionState = "same" | "changed" | "gone" | null;

/** The longest message that the server takes. */
export const MAX_TEXT = 20_000;

const isSame = (a: Pick<Mention, "id" | "root">, b: Pick<Mention, "id" | "root">): boolean => a.id === b.id && a.root === b.root;
export const mentionOf = (note: Pick<AtlasNote, "id" | "text">, root: string): Mention => ({ id: note.id, root, title: noteName(note), text: note.text.trim() });

/** Adds a note once. One that is there already keeps its words, so that they never change without the user. */
export function withMention(mentions: readonly Mention[], added: Mention): readonly Mention[] {
  return !added.text || mentions.some((m) => isSame(m, added)) ? mentions : [...mentions, added];
}
export const withoutMention = (mentions: readonly Mention[], gone: Mention): readonly Mention[] => mentions.filter((m) => !isSame(m, gone));
/** Takes the words that the note has now. */
export const renewed = (mentions: readonly Mention[], fresh: Mention): readonly Mention[] => mentions.map((m) => (isSame(m, fresh) ? fresh : m));

export function stateOf(mention: Mention, root: string | null, notes: readonly Pick<AtlasNote, "id" | "text">[]): MentionState {
  if (mention.root !== root) return null;
  const note = notes.find((n) => n.id === mention.id);
  return !note ? "gone" : note.text.trim() === mention.text ? "same" : "changed";
}

/** What tells notes with one title apart: the line after it, or a number when that does not help. */
export function hintsOf(mentions: readonly Mention[]): (string | null)[] {
  const second = (m: Mention): string => {
    const line = plainText(m.text.split("\n").filter((l) => l.trim())[1] ?? "").trim();
    return line.length > 40 ? `${line.slice(0, 39).trimEnd()}…` : line;
  };
  return mentions.map((m) => {
    const twins = mentions.filter((x) => x.title === m.title);
    if (twins.length < 2) return null;
    const lines = twins.map(second);
    return lines.every(Boolean) && new Set(lines).size === lines.length ? second(m) : String(twins.indexOf(m) + 1);
  });
}

/** The message as it is sent: what the user wrote, then each note as a passage under its title. */
export function withNotes(text: string, mentions: readonly Mention[]): string {
  if (mentions.length === 0) return text;
  const hints = hintsOf(mentions);
  const quoted = mentions.map((m, i) => `@${m.title}${hints[i] ? ` (${hints[i]})` : ""}\n\n${m.text.split("\n").map((l) => (l.trim() ? `> ${l}` : ">")).join("\n")}`);
  return `${text}\n\n${mentions.length === 1 ? "Note" : "Notes"} from the research map, for reference:\n\n${quoted.join("\n\n")}`;
}
