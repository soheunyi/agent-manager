// Local capture for one laptop project. No registry lookup, watcher or transport.
import { createHash } from "node:crypto";
import { constants, lstatSync, realpathSync, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { decodeMap, mapPath, MAX_MAP_BYTES, projectRoot, readRecord } from "./researchMap.ts";

type Failure = "changed" | "unsafe" | "invalid" | "too-large" | "unreadable";
class Incomplete extends Error {
  readonly reason: Failure;
  constructor(reason: Failure) {
    super(reason);
    this.reason = reason;
  }
}

const dated = /^\d{4}-\d\d-\d\d_.*\.md$/s;
const current = "CURRENT.md";
const maxMarkdown = 2_000_000; // Same per-record limit as loadRecords.
const maxTotal = 128 * 1024 * 1024; // Bound retained bytes, never truncate to fit.
const maxFiles = 5_000;
const hash = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
/** Local change detection only. Watch and delivery must compare the same fields. */
export const researchRevision = (metadata: unknown) => hash(JSON.stringify(metadata));
// Keep the identity observed inside the read off serialized metadata. This
// also catches a replacement read bracketed by two checks of the original.
const captured = new WeakMap<object, string>();
function directoryId(st: BigIntStats) {
  if (!st.isDirectory() || st.ino <= 0n || st.birthtimeNs <= 0n) throw new Incomplete("unsafe");
  return hash([st.dev, st.ino, st.birthtimeNs].join(":"));
}

export function rootIdentity(root: string) {
  try {
    const st = lstatSync(root, { bigint: true });
    return realpathSync.native(root) === root ? directoryId(st) : null;
  } catch { return null; }
}

export function matchesRoot(root: string, pin: string | null, capture?: object) {
  return !!pin && rootIdentity(root) === pin && (!capture || captured.get(capture) === pin);
}

type Omission = "link" | "too-large" | "not-text";

async function optionalStat(file: string) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function stamp({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats) {
  return { dev, ino, size, mtimeNs, ctimeNs };
}

function source(file: string, info: BigIntStats, limit: number) {
  if (!info.isFile() && !info.isSymbolicLink()) throw new Incomplete("unsafe");
  const omit: Omission | null = info.isSymbolicLink() || info.nlink !== 1n ? "link" : info.size > limit ? "too-large" : null;
  return { file, stamp: stamp(info), omit };
}

// mapPath is the one permitted source outside the project. Reject redirected parent folders too.
async function mapSource(root: string, home: string) {
  const location = mapPath(root, home);
  let parent = home;
  for (const part of path.relative(home, path.dirname(location)).split(path.sep)) {
    parent = path.join(parent, part);
    const info = await optionalStat(parent);
    if (!info) return null;
    if (!info.isDirectory()) throw new Incomplete("unsafe");
  }
  const info = await optionalStat(location);
  return info && source(location, info, MAX_MAP_BYTES);
}

async function inventory(root: string, home: string) {
  const project = await fs.lstat(root, { bigint: true });
  if (!project.isDirectory() || (await fs.realpath(root)) !== root) throw new Incomplete("unsafe");

  const folder = path.join(root, "project-history");
  const dir = await optionalStat(folder);
  const files: ReturnType<typeof source>[] = [];
  let total = 0;
  if (dir) {
    // The local UI allows shared histories. A link does not authorize exporting another project.
    if (!dir.isDirectory()) throw new Incomplete("unsafe");
    const names = (await fs.readdir(folder, { encoding: "buffer" })).map((b) =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b));
    if (await optionalStat(path.join(folder, "SKILL.md"))) throw new Incomplete("unsafe");
    for (const name of names.filter((n) => n === current || dated.test(n)).sort()) {
      if (name.length > 255 || /[\\\x00-\x1f\x7f]/.test(name)) throw new Incomplete("unsafe");
      if (files.length >= maxFiles) throw new Incomplete("too-large");
      const file = path.join(folder, name);
      const item = source(file, await fs.lstat(file, { bigint: true }), maxMarkdown);
      if (!item.omit) total += Number(item.stamp.size);
      if (total > maxTotal) throw new Incomplete("too-large");
      files.push(item);
    }
  }

  const map = await mapSource(root, home);
  if (map && !map.omit) total += Number(map.stamp.size);
  if ((map && files.length >= maxFiles) || total > maxTotal) throw new Incomplete("too-large");
  return { project: directoryId(project), history: dir && stamp(dir), files, map };
}

// Pin the opened file to the inventory entry. A short read, replacement or concurrent write
// invalidates the attempt. Never follow a final symlink or block waiting for a pipe.
async function read(item: ReturnType<typeof source>) {
  const handle = await fs.open(item.file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const check = async () => {
      if (!isDeepStrictEqual(stamp(await handle.stat({ bigint: true })), item.stamp)) throw new Incomplete("changed");
    };
    await check();
    const bytes = Buffer.alloc(Number(item.stamp.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Incomplete("changed");
      offset += bytesRead;
    }
    await check();
    return bytes;
  } finally {
    await handle.close();
  }
}

// Match the Reader's rename convention, but never resolve an arbitrary path by its basename.
const plain = (name: string) => name.replace("[superseded]_", "").replace("[superseded]", "");
const noteId = (id: string) => "note-" + hash(JSON.stringify(id));

function record(name: string, text: string) {
  const parsed = readRecord(name, text);
  if (!/^\d{4}(-\d\d(-\d\d)?)?$/.test(parsed.date) || !parsed.body.trim()) throw new Incomplete("invalid");
  // readRecord treats an unfinished header as prose and ignores unsupported inline related lists.
  const normalized = text.replaceAll("\r\n", "\n");
  if (normalized.startsWith("---\n")) {
    const header = /^---\n(.*?)\n---(?:\n|$)/s.exec(normalized)?.[1];
    if (header === undefined) throw new Incomplete("invalid");
    // The normal Reader stops at the first unrecognized item. Refuse truncated link sets here.
    const lines = header.split("\n");
    const start = lines.findIndex((line) => line.startsWith("related:"));
    if (start >= 0) {
      const line = lines[start]!;
      if (!/^related:\s*(?:\[\])?$/.test(line)) throw new Incomplete("invalid");
      if (lines.some((s, i) => i > start && s.startsWith("related:"))) throw new Incomplete("invalid");
      let items = 0;
      for (const next of lines.slice(start + 1)) {
        if (/^[^\s-][^:]*:/.test(next)) break;
        if (!next.trim()) continue;
        if (!/^\s*- .+/.test(next)) throw new Incomplete("invalid");
        items++;
      }
      if (items !== parsed.related.length || (items && line.includes("[]"))) throw new Incomplete("invalid");
    }
  }
  return parsed;
}

async function collect(before: Awaited<ReturnType<typeof inventory>>) {
  const local = new Map<string, Buffer | Omission>();
  const omissions: Omission[] = [];
  const load = async (item: ReturnType<typeof source>) => {
    const name = path.basename(item.file);
    const skip = (reason: Omission) => {
      local.set(name, reason);
      omissions.push(reason);
      return null;
    };
    if (item.omit) return skip(item.omit);
    const raw = await read(item);
    if (raw.includes(0)) return skip("not-text");
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch {
      return skip("not-text");
    }
    if (!text.trim()) throw new Incomplete("invalid");
    local.set(name, raw);
    return { text, raw, digest: hash(raw) };
  };

  const texts = new Map<string, string>();
  const names = new Map<string, string>();
  const records: (ReturnType<typeof readRecord> & { digest: string })[] = [];
  let summary: { text: string; digest: string } | null = null;
  for (const item of before.files) {
    const name = path.basename(item.file);
    const data = await load(item);
    if (!data) continue;
    if (name === current) {
      summary = data;
      texts.set("current", data.text);
    } else {
      const key = plain(name);
      if (names.has(key)) throw new Incomplete("invalid");
      names.set(key, "record-" + hash(key));
      records.push({ ...record(name, data.text), digest: data.digest });
    }
  }
  const links = (references: string[]) => {
    const ids = new Set<string>();
    let unresolved = 0;
    for (const ref of references) {
      const name = ref.replace(/^(?:\.\/)?(?:project-history\/)?/, "");
      const id = !/[/\\]/.test(name) && names.get(plain(name));
      if (id) ids.add(id);
      else unresolved++;
    }
    return { ids: [...ids], unresolved };
  };
  // A correction notice or CURRENT can link to a record even without a related list.
  // Recognize simple inline record links only. Never follow them or infer a correction.
  const mentions = (body: string) => links(Array.from(
    body.matchAll(/\]\((?:\.\/)?(\d{4}-\d\d-\d\d_[^/\\#()\r\n]+?\.md)(?:#[^\s)]*)?\)/g), (m) => m[1]!,
  ));
  const desc = (a: string, b: string) => a === b ? 0 : a < b ? 1 : -1;
  records.sort((a, b) => desc(a.date, b.date) || desc(a.name, b.name));
  const history = records.map(({ name, date, significance, superseded, body, related, digest }) => {
    const id = names.get(plain(name))!;
    texts.set(id, body);
    return { id, date, significance, superseded, related: links(related), mentions: mentions(body), digest };
  });

  const mapFile = before.map && await load(before.map);
  const map = mapFile && decodeMap(mapFile.raw);
  const notes = map?.notes.map((note) => {
    // decodeMap validates IDs, text, history and both ends of each edge. Never spread map fields.
    const id = noteId(note.id as string);
    const text = note.text as string;
    texts.set(id, text);
    return { id, tentative: true as const, history: links(note.history as string[]), digest: hash(text) };
  });
  const edges = map?.edges.map((e) => ({ from: noteId(e.from as string), to: noteId(e.to as string) }));
  return {
    state: omissions.length ? "partial" as const : "complete" as const,
    omissions,
    metadata: {
      history: before.history ? history : null,
      current: summary && { id: "current", digest: summary.digest, mentions: mentions(summary.text) },
      mapDigest: mapFile?.digest ?? null,
      notes: notes ?? null,
      edges: edges ?? null,
    },
    // Only the caller on this laptop may inspect raw prose. Even a heading can contain secrets
    // or a private path. No text, title, filename or attachment field goes into metadata.
    localText: (id: string) => texts.get(id),
    // The next laptop-side step needs exact input bytes without reopening files. These
    // copies (including private map fields) require a separate privacy decision before sync.
    *localFiles() {
      for (const [name, value] of local) {
        if (typeof value === "string") yield { name, omitted: value };
        else yield { name, bytes: Buffer.from(value) };
      }
    },
  };
}

/**
 * Read one canonical project folder. IDs are stable within the project. Absent optional sources
 * are null, distinct from an empty collection. Stable file exclusions give a partial result.
 * A failed or inconsistent read returns no data. Neither should replace the last complete copy.
 * This detects changes over the read interval, not an atomic transaction with external editors.
 */
export async function readResearchSource(root: string, home: string) {
  try {
    const base = await fs.realpath(home);
    if (await projectRoot(root, base) !== root) throw new Incomplete("unsafe");
    const before = await inventory(root, base);
    const result = await collect(before);
    if (!isDeepStrictEqual(before, await inventory(root, base))) throw new Incomplete("changed");
    captured.set(result, before.project);
    return result;
  } catch (error) {
    // Filesystem errors and parsing diagnostics can include paths and fragments of private data.
    const reason: Failure = error instanceof Incomplete ? error.reason
      : error instanceof Error && "code" in error ? "unreadable" : "invalid";
    return { state: "incomplete" as const, reason };
  }
}
