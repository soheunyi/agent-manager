// Reads and saves the map file of the Research Manager app, and reads a project's history and files.
//
// The app can be open on the same map, so this file follows its rules exactly: the same place, the same
// format, the same lock file and the same revision (a hash of the bytes). There is no second copy of a map.

import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { NEW_MAP, type AtlasMap, type AtlasRecord, type AtlasSource } from "../shared/projectAtlas.ts";
import { RegistryError } from "./registry.ts";

export const MAX_MAP_BYTES = 12 * 1024 * 1024;
const MAX_RECORD_BYTES = 2_000_000;
const MAX_TEXT_BYTES = 1_000_000;
const MAX_IMAGE_BYTES = 10_000_000;
const HEADER = "# Research map\n\n";
const MARK = "<!-- rm:";
/** open(2) on macOS takes this flag to lock the file as flock(2) does, which is what the app uses. Node has no name for it. */
const O_EXLOCK = 0x20;

type Fields = Record<string, unknown>;
interface MapFile extends Fields {
  notes: Fields[];
  edges: Fields[];
  view: Fields;
}

const isFields = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);
const isNumber = (v: unknown): v is number => typeof v === "number" && Math.abs(v) <= 1e10;
const isStrings = (v: unknown): boolean => Array.isArray(v) && v.every((s) => typeof s === "string");

function valid(state: unknown): MapFile {
  const need = (ok: boolean): void => {
    if (!ok) throw new Error("the map has content that is not valid");
  };
  need(isFields(state) && Array.isArray(state.notes) && Array.isArray(state.edges) && isFields(state.view));
  const { notes, edges, view } = state as MapFile;
  need([view.x, view.y, view.zoom].every(isNumber) && (view.zoom as number) > 0);
  const ids = new Set<unknown>();
  for (const n of notes) {
    need(isFields(n) && typeof n.id === "string" && n.id !== "" && !ids.has(n.id));
    ids.add(n.id);
    need(typeof n.text === "string" && isNumber(n.x) && isNumber(n.y) && typeof n.color === "string");
    need((n.group === null || typeof n.group === "string") && isStrings(n.files) && isStrings(n.history));
    for (const size of ["width", "height"]) need(!(size in n) || (isNumber(n[size]) && n[size] > 0));
  }
  for (const e of edges) need(isFields(e) && ids.has(e.from) && ids.has(e.to));
  return state as MapFile;
}

const comment = (value: unknown): string => `${MARK}${JSON.stringify(value).replaceAll("--", "\\u002d\\u002d")} -->\n`;

export function encodeMap(state: MapFile): Buffer {
  const { notes, ...rest } = valid(state);
  const parts = [HEADER, comment(rest)];
  for (const { text, ...note } of notes) {
    // A marker that the user typed into a note must survive a round trip.
    parts.push("\n", comment(note), (text as string).replaceAll("<!--", "<!---"), "\n");
  }
  return Buffer.from(parts.join(""), "utf8");
}

export function decodeMap(raw: Uint8Array): MapFile {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw).replaceAll("\r\n", "\n");
  if (!text.startsWith(HEADER + MARK)) throw new Error("the map file is not in a known format");
  const blocks = text.slice(HEADER.length).split(MARK).slice(1).map((block) => {
    const end = block.indexOf(" -->\n");
    const meta: unknown = end < 0 ? null : JSON.parse(block.slice(0, end));
    if (!isFields(meta)) throw new Error("the map file is incomplete");
    return { meta, body: block.slice(end + 5) };
  });
  const [head, ...notes] = blocks as [(typeof blocks)[number], ...typeof blocks];
  if (head.body.trim()) throw new Error("the map file has text before its first note");
  return valid({
    ...head.meta,
    notes: notes.map(({ meta, body }, i) => {
      const tail = i < notes.length - 1 ? "\n\n" : "\n";
      return { ...meta, text: (body.endsWith(tail) ? body.slice(0, -tail.length) : body).replaceAll("<!---", "<!--") };
    }),
  });
}

/** The page's notes and lines over what is in the file. What the page does not know, such as the app's own view, stays. */
function merge(old: MapFile | null, map: unknown): MapFile {
  if (!isFields(map) || !Array.isArray(map.notes) || !Array.isArray(map.edges) || ![...map.notes, ...map.edges].every(isFields)) {
    throw new Error("the map needs a list of notes and a list of edges");
  }
  const line = (e: Fields) => JSON.stringify([e.from, e.to]);
  const oldNotes = new Map(old?.notes.map(({ width: _w, height: _h, ...n }) => [n.id, n]));
  const oldEdges = new Map(old?.edges.map((e) => [line(e), e]));
  return valid({
    ...(old ?? { edges: [], view: { x: 0, y: 0, zoom: 1 } }),
    edges: (map.edges as Fields[]).map((e) => ({ ...oldEdges.get(line(e)), ...e })),
    notes: (map.notes as Fields[]).map((n) => ({
      ...oldNotes.get(n.id),
      ...n,
      ...(typeof n.text === "string" && { text: n.text.replaceAll("\r\n", "\n") }),
    })),
  });
}

const codeOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;
const isMissing = (err: unknown): boolean => codeOf(err) === "ENOENT" || codeOf(err) === "ENOTDIR";

/** Where the Research Manager app keeps the map of a project folder. `root` must be a real path. */
export function mapPath(root: string, home: string): string {
  const key = createHash("sha256").update(root).digest("hex").slice(0, 16);
  return path.join(home, ".local/share/research-manager", key, "map.md");
}

async function readMapBytes(file: string): Promise<Buffer | null> {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if (isMissing(err)) return null;
    if (codeOf(err) === "ELOOP") throw new Error("the map file is a symbolic link");
    throw err;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_MAP_BYTES) throw new Error("the map file is too large, or is not a file");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

const revisionOf = (raw: Uint8Array | null): string => (raw ? createHash("sha256").update(raw).digest("hex") : NEW_MAP);

export async function loadMap(file: string): Promise<{ revision: string; map: AtlasMap }> {
  const raw = await readMapBytes(file);
  const { notes, edges } = raw ? decodeMap(raw) : { notes: [], edges: [] };
  return { revision: revisionOf(raw), map: { notes, edges } as unknown as AtlasMap };
}

/** Holds the app's lock file. Never waits inside a system call, which would stop the whole server. */
async function locked<T>(file: string, waitMs: number, run: () => Promise<T>): Promise<T> {
  const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | constants.O_NOFOLLOW | O_EXLOCK;
  const until = Date.now() + waitMs;
  for (;;) {
    let handle;
    try {
      handle = await fs.open(`${file}.lock`, flags, 0o600);
    } catch (err) {
      if (codeOf(err) !== "EAGAIN") throw err;
      if (Date.now() >= until) throw new RegistryError(503, "another app is saving this map. Nothing was saved. Try again");
      await new Promise((resolve) => setTimeout(resolve, 40));
      continue;
    }
    try {
      return await run();
    } finally {
      await handle.close();
    }
  }
}

const changedElsewhere = () => new RegistryError(409, "the map changed elsewhere. Nothing was saved");

export async function saveMap(file: string, revision: unknown, map: unknown, waitMs = 3000): Promise<{ revision: string }> {
  return saveMapGuarded(file, revision, map, waitMs);
}

export async function saveMapGuarded(
  file: string, revision: unknown, map: unknown, waitMs = 3000,
  guard?: { before?: () => void | Promise<void>; replace?: (temp: string, target: string) => void },
): Promise<{ revision: string }> {
  if (process.platform !== "darwin") throw new RegistryError(501, "a map can be saved only when the Agent Manager runs on a Mac");
  if (typeof revision !== "string") throw new RegistryError(400, "revision must be a string");
  // Only the first save of a project may create its folder.
  if (revision !== NEW_MAP && !(await readMapBytes(file))) throw changedElsewhere();
  if (guard?.before) await guard.before();
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  return locked(file, waitMs, async () => {
    if (guard?.before) await guard.before();
    const before = await readMapBytes(file);
    if (revision !== revisionOf(before)) throw changedElsewhere();
    const old = before && decodeMap(before);
    let next: Buffer;
    try {
      const state = merge(old, map);
      next = encodeMap(state);
      if (!isDeepStrictEqual(decodeMap(next), JSON.parse(JSON.stringify(state)))) throw new Error("the map has text that cannot be saved");
    } catch (err) {
      throw new RegistryError(400, err instanceof Error ? err.message : "the map is not valid");
    }
    if (next.length > MAX_MAP_BYTES) throw new RegistryError(413, "the map is over 12 MB");
    if (before?.equals(next)) return { revision };
    const temp = path.join(path.dirname(file), `.map-${randomUUID()}.tmp`);
    try {
      const out = await fs.open(temp, "wx", 0o600);
      try {
        await out.writeFile(next);
        await out.sync();
      } finally {
        await out.close();
      }
      if (guard?.replace) guard.replace(temp, file);
      else await fs.rename(temp, file);
    } finally {
      await fs.rm(temp, { force: true });
    }
    return { revision: revisionOf(next) };
  });
}

// ---- Project folder -------------------------------------------------------------------------------------

const isDirectory = (file: string): Promise<boolean> => fs.stat(file).then((s) => s.isDirectory(), () => false);
const isInside = (file: string, folder: string): boolean => file.startsWith(folder + path.sep);

/** The real path of a folder that can stand for one project. The home folder and everything above it cannot. */
export async function projectRoot(written: unknown, home: string): Promise<string> {
  if (typeof written !== "string" || !path.isAbsolute(written) || written.includes("\0")) {
    throw new RegistryError(400, "the project folder must be a full path");
  }
  let root: string;
  try {
    root = await fs.realpath(written);
  } catch (err) {
    if (isMissing(err)) throw new RegistryError(404, "that folder does not exist");
    throw new RegistryError(403, "this computer does not let the Agent Manager read that folder");
  }
  if (!(await isDirectory(root))) throw new RegistryError(400, "that is not a folder");
  const realHome = await fs.realpath(home);
  if (root === realHome || root === path.sep || isInside(realHome, root)) {
    throw new RegistryError(400, "choose the folder of one project, not a folder that holds everything");
  }
  return root;
}

/** For a git worktree, the main checkout: worktrees come and go, and the map belongs to the project. */
async function mainCheckout(folder: string): Promise<string> {
  const pointer = await fs.readFile(path.join(folder, ".git"), "utf8").catch(() => "");
  const main = /^gitdir: (.+)\/\.git\/worktrees\/[^/\n]+\n?$/.exec(pointer)?.[1];
  // Git can write this path from the worktree (worktree.useRelativePaths).
  return main ? path.resolve(folder, main) : folder;
}

/** The Project History folder of a project, or null. A folder of this name with a SKILL.md is the skill itself. */
export function historyFolder(root: string): string | null {
  const folder = path.join(root, "project-history");
  try {
    return realpathSync.native(root) === root && statSync(folder).isDirectory() && !existsSync(path.join(folder, "SKILL.md")) ? folder : null;
  } catch {
    return null;
  }
}

/** The folders among `folders` that could be chosen. Looks only at whether files exist. */
export async function projectChoices(folders: Iterable<string>, home: string): Promise<{ root: string; map: boolean; history: boolean }[]> {
  const roots = new Set<string>();
  for (const folder of folders) {
    const root = await projectRoot(await mainCheckout(folder), home).catch(() => null);
    if (root) roots.add(root);
  }
  const choices = await Promise.all([...roots].map(async (root) => ({
    root,
    map: await fs.stat(mapPath(root, home)).then((s) => s.isFile(), () => false),
    history: historyFolder(root) !== null,
  })));
  return choices.sort((a, b) => Number(b.map) - Number(a.map) || Number(b.history) - Number(a.history) || a.root.localeCompare(b.root));
}

export function readRecord(name: string, raw: string): AtlasRecord {
  const text = raw.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const block = /^---\n(.*?)\n---(?:\n|$)/s.exec(text);
  const meta = block?.[1] ?? "";
  const body = block ? text.slice(block[0].length) : text;
  const bare = (s: string) => s.replace(/^[ '"]+|[ '"]+$/g, "");
  const value = (key: string) => bare(new RegExp(`^${key}:[ \\t]*(.+)$`, "m").exec(meta)?.[1] ?? "");
  const related: string[] = [];
  for (const line of (/^related:(.*)$/ms.exec(meta)?.[1] ?? "").trim().split("\n")) {
    const item = /^\s*- (.+)$/.exec(line)?.[1];
    if (!item) break;
    related.push(bare(item.trim()));
  }
  const level = value("significance");
  return {
    name,
    title: /^#\s+(.+)$/m.exec(body)?.[1]?.trim() ?? name.slice(11, -3).replaceAll("-", " "),
    date: value("date") || name.slice(0, 10),
    significance: level === "major" || level === "standard" || level === "minor" ? level : "",
    superseded: name.includes("[superseded]"),
    related,
    body,
  };
}

export async function loadRecords(root: string): Promise<{ records: AtlasRecord[]; skipped: string[] }> {
  const folder = historyFolder(root);
  const names = folder ? await fs.readdir(folder) : [];
  const records: AtlasRecord[] = [];
  const skipped: string[] = [];
  await Promise.all(names.filter((name) => /^\d{4}-\d\d-\d\d_.*\.md$/.test(name)).map(async (name) => {
    try {
      const file = path.join(folder!, name);
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) skipped.push(name);
      else records.push(readRecord(name, new TextDecoder("utf-8", { fatal: true }).decode(await fs.readFile(file))));
    } catch {
      skipped.push(name);
    }
  }));
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const newest = (a: AtlasRecord, b: AtlasRecord) => compare(b.date, a.date) || compare(b.name, a.name);
  return { records: records.sort(newest), skipped: skipped.sort() };
}

const IMAGES = new Map([["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["gif", "image/gif"], ["webp", "image/webp"]]);
/** The kinds of file that the Research Manager app opens. A file without one of these, such as .env, stays closed. */
const TEXTS = new Set("md txt tex csv tsv json yaml yml py r ipynb jl js ts rs cpp sql toml log bib css go java".split(" "));
const OTHERS = new Set("pdf docx pptx xlsx parquet".split(" "));
const extensionOf = (file: string): string => path.extname(file).slice(1).toLowerCase();

/** The real path of a source. It must be a file of a known kind inside the project, also after its links are followed. */
export async function sourcePath(root: string, written: unknown, from: unknown): Promise<string> {
  if (typeof written !== "string" || !written.trim() || written.includes("\0")) throw new RegistryError(400, "path must be a file path");
  if (from !== undefined && from !== null && from !== "record") throw new RegistryError(400, 'from must be "record" or absent');
  let real: string;
  try {
    // A linked history folder keeps its own surroundings, so its records are read from where they really are.
    const base = from === "record" ? await fs.realpath(path.join(root, "project-history")) : root;
    real = await fs.realpath(path.resolve(base, written));
  } catch (err) {
    if (isMissing(err)) throw new RegistryError(404, "that file does not exist");
    throw new RegistryError(403, "this computer does not let the Agent Manager read that file");
  }
  if (!isInside(real, root)) throw new RegistryError(403, "only files inside the project can be opened here");
  if (!(await fs.stat(real)).isFile()) throw new RegistryError(400, "that is not a file");
  const ext = extensionOf(real);
  if (!IMAGES.has(ext) && !TEXTS.has(ext) && !OTHERS.has(ext)) throw new RegistryError(415, "this kind of file cannot be shown");
  return real;
}

export async function readSource(root: string, real: string): Promise<AtlasSource> {
  const ext = extensionOf(real);
  const handle = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    const source: AtlasSource = { path: path.relative(root, real), title: path.basename(real), modifiedAt: Math.round(stat.mtimeMs), kind: "other" };
    if (IMAGES.has(ext) && stat.size <= MAX_IMAGE_BYTES) {
      return { ...source, kind: "image", dataUrl: `data:${IMAGES.get(ext)};base64,${(await handle.readFile()).toString("base64")}` };
    }
    if (!TEXTS.has(ext)) return source;
    const buffer = Buffer.alloc(Math.min(stat.size, MAX_TEXT_BYTES));
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    const truncated = stat.size > MAX_TEXT_BYTES;
    // With `stream`, a character that the limit cut in half is left out.
    const text = new TextDecoder().decode(buffer.subarray(0, size), { stream: truncated });
    if (text.includes("\0")) return source;
    const heading = ext === "md" ? /^#\s+(.+)$/m.exec(text)?.[1]?.trim() : undefined;
    return { ...source, title: heading ?? source.title, kind: "text", text, ...(truncated && { truncated }) };
  } finally {
    await handle.close();
  }
}
