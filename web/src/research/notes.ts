// Plain rules about notes, records and links, without any page around them.

import type { AtlasMap, AtlasNote, AtlasRecord } from "../../../shared/projectAtlas.ts";
import { plainText } from "../overview/prose.ts";

/** The width Research Manager gives a note that was never resized. */
export const NOTE_WIDTH = 288;
/** What stands in a note when it is written here. */
export const newNote = (id: string, x: number, y: number): AtlasNote =>
  ({ id, text: "", x: Math.round(x), y: Math.round(y), color: "", group: null, files: [], history: [] });

const BLOCK = /^\s*(?:[-*+]\s|\d{1,4}[.)]\s|>|\||\$\$|`{3}|~{3})/;

/** A note reads as a first line and the rest. One that starts with a list, a table or a formula has no such line. */
export function noteParts(text: string): { title: string | null; large: boolean; rest: string } {
  const [first = "", ...rest] = text.replace(/^\s*\n/, "").split("\n");
  if (BLOCK.test(first)) return { title: null, large: false, rest: text };
  const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(first);
  return { title: heading?.[1] ?? first.trim(), large: heading !== null, rest: rest.join("\n").replace(/^\s*\n/, "").trimEnd() };
}

/** One line that names a note in a list or for a screen reader. */
export function noteName(note: Pick<AtlasNote, "text">): string {
  const line = note.text.split("\n").map((l) => l.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d{1,4}[.)]\s+|>\s?)/, "").trim()).find(Boolean);
  return line ? plainText(line) : "Empty note";
}

/** The note as a passage in front of what is already being written. The user reads and changes it before sending. */
export function withNote(draft: string, note: Pick<AtlasNote, "text">): string {
  const quote = note.text.trim().split("\n").map((l) => (l.trim() ? `> ${l}` : ">")).join("\n");
  // Whole passages only: a short note can also be the beginning of a longer one.
  if (draft.match(/(?:^>.*\n?)+/gm)?.some((passage) => passage.trimEnd() === quote)) return draft;
  return draft.trim() ? `${draft.trimEnd()}\n\n${quote}\n\n` : `${quote}\n\n`;
}

const pair = (a: string, b: string): string => (a < b ? `${a}\n${b}` : `${b}\n${a}`);

export const connected = (map: AtlasMap, a: string, b: string): boolean =>
  map.edges.some((e) => pair(e.from, e.to) === pair(a, b));

export function withoutNote(map: AtlasMap, id: string): AtlasMap {
  return { ...map, notes: map.notes.filter((n) => n.id !== id), edges: map.edges.filter((e) => e.from !== id && e.to !== id) };
}

/** Moves a note. The rest of its group goes the same way. */
export function movedNote(map: AtlasMap, id: string, x: number, y: number): AtlasMap {
  const note = map.notes.find((n) => n.id === id);
  if (!note) return map;
  const [dx, dy] = [Math.round(x) - note.x, Math.round(y) - note.y];
  if (dx === 0 && dy === 0) return map;
  return { ...map, notes: map.notes.map((n) => (n.id === id || (note.group !== null && n.group === note.group) ? { ...n, x: n.x + dx, y: n.y + dy } : n)) };
}

const parts = (path: string): string[] => path.split("/").filter((p) => p && p !== ".");

/** A path written in `folder`, as a path inside the project. Null when it leads out of it. */
export function insideProject(root: string, folder: string, written: string): string | null {
  const home = /^\/(?:Users|home)\/[^/]+/.exec(root)?.[0];
  let path = written;
  if (path.startsWith("~/") && home) path = `${home}${path.slice(1)}`;
  if (path.startsWith("/")) {
    if (!path.startsWith(`${root}/`)) return null;
    path = path.slice(root.length + 1);
  } else if (path.startsWith("~")) return null;
  else path = `${folder}/${path}`;
  const out: string[] = [];
  for (const part of parts(path)) {
    if (part !== "..") out.push(part);
    else if (out.pop() === undefined) return null;
  }
  return out.length > 0 ? out.join("/") : null;
}

export const HISTORY = "project-history";

/** The record a path inside the project stands for. A record renamed to say it is superseded still answers to its old name. */
export function recordAt(records: readonly AtlasRecord[], path: string): AtlasRecord | undefined {
  const name = path.split("/").at(-1)!;
  if (!/^\d{4}-\d\d-\d\d_.+\.md$/.test(name)) return undefined;
  const plain = (n: string) => n.replace("[superseded]_", "").replace("[superseded]", "");
  return records.find((r) => r.name === name) ?? records.find((r) => plain(r.name) === plain(name));
}

/** One sentence for a history that cannot be read as a whole. A reason that is not known here stays in the words of the server. */
export function historyAwayText(reason: string): string {
  const why = /symbolic link/i.test(reason) ? `${HISTORY} is a link or not a folder`
    : /reserved/i.test(reason) ? `the folder ${HISTORY} holds a skill, not records`
    : reason.trim().replace(/\.$/, "");
  return `The History of this project cannot be read here: ${why}. Notes are not affected.`;
}

/** The records a record names and those that name it, each once. */
export function relatedTo(records: readonly AtlasRecord[], record: AtlasRecord): AtlasRecord[] {
  const named = record.related.flatMap((r) => recordAt(records, r) ?? []);
  const naming = records.filter((r) => r.related.some((x) => recordAt(records, x) === record));
  return [...new Set([...named, ...naming])].filter((r) => r !== record);
}

/** What the page can show itself. Anything else opens in its own app. */
export const READABLE = "md txt tex bib csv tsv json yaml yml toml log png jpg jpeg gif webp".split(" ");
export const canRead = (path: string): boolean => READABLE.includes((/\.([^./]+)$/.exec(path)?.[1] ?? "").toLowerCase());

/** The date of a record, which has no time of day. */
export function dayOf(date: string, now: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const at = y && m && d ? new Date(y, m - 1, d) : null;
  if (!at || Number.isNaN(at.getTime())) return date;
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - at.getTime()) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return at.toLocaleDateString("en-GB", { day: "numeric", month: "long", ...(at.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }) });
}

export const LEVELS = ["major", "standard", "minor"] as const;
export type Level = (typeof LEVELS)[number];
type Leveled = { significance: AtlasRecord["significance"] | null };
/** Where a record is found. One from before there were labels counts as standard, and still shows that it has none. */
export const atLevel = (r: Leveled): Level => r.significance || "standard";
export function countLevels(records: readonly Leveled[]): Record<Level, number> {
  const counts = { major: 0, standard: 0, minor: 0 };
  for (const r of records) counts[atLevel(r)]++;
  return counts;
}

/** The cells of a CSV or TSV file, for a table on the page. */
export function tableOf(text: string, separator: "," | "\t"): string[][] {
  const rows: string[][] = [[]];
  let cell = "";
  let quoted = false;
  const source = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (source[i + 1] === '"') cell += source[++i]!;
      else quoted = false;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === separator || c === "\n") {
      rows.at(-1)!.push(cell);
      cell = "";
      if (c === "\n") rows.push([]);
    } else cell += c;
  }
  rows.at(-1)!.push(cell);
  return rows;
}

const shapeOf = ({ notes, edges }: AtlasMap): string =>
  JSON.stringify([notes.map((n) => [n.id, n.text, n.x, n.y, n.width, n.height, n.color, n.group, n.files, n.history]), edges.map((e) => [e.from, e.to])]);
/** Every note as plain text, to keep before the notes on the page are dropped. */
export const allText = (map: AtlasMap): string => map.notes.map((n) => n.text.trim()).join("\n\n---\n\n");
/** The browser gives no UUID outside a secure page. */
export const newId = (): string =>
  typeof crypto.randomUUID === "function" ? crypto.randomUUID() : [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The same notes and lines, whatever order the fields are in. */
export const sameMap = (a: AtlasMap, b: AtlasMap): boolean => shapeOf(a) === shapeOf(b);
