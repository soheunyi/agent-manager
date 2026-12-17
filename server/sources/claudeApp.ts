// Reads Claude desktop app (Code tab) sessions from the app's local records.
// The format is private and undocumented; keep all knowledge of it in this file.
// Layout: ~/Library/Application Support/Claude/claude-code-sessions/<account>/<org>/local_<id>.json

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentView } from "../../shared/types.ts";
import { appStatus } from "./status.ts";
import { VIEW_DEFAULTS } from "../snapshot.ts";

export const CLAUDE_SESSIONS_DIR = path.join(
  os.homedir(),
  "Library",
  "Application Support",
  "Claude",
  "claude-code-sessions",
);

/** Fields of a session record that the manager uses. All optional: the format can change. */
export interface ClaudeSessionRecord {
  sessionId?: string;
  cliSessionId?: string;
  cwd?: string;
  title?: string;
  model?: string;
  isArchived?: boolean;
  createdAt?: number;
  lastActivityAt?: number;
  lastFocusedAt?: number;
  lastTurnEdgeAt?: number;
}

export function claudeRecordToView(rec: ClaudeSessionRecord, now: number): AgentView | null {
  if (!rec.sessionId || rec.isArchived) return null;
  const last = rec.lastActivityAt ?? rec.createdAt ?? null;
  const lastFocusedAt = typeof rec.lastFocusedAt === "number" && Number.isFinite(rec.lastFocusedAt) ? rec.lastFocusedAt : null;
  const lastTurnEdgeAt = typeof rec.lastTurnEdgeAt === "number" && Number.isFinite(rec.lastTurnEdgeAt) ? rec.lastTurnEdgeAt : null;
  return {
    ...VIEW_DEFAULTS,
    key: `claude-app:${rec.sessionId}`,
    session: { product: "claude-app", id: rec.sessionId },
    source: "claude-app",
    kind: "claude",
    title: rec.title || "(untitled)",
    status: appStatus(last, now),
    projects: rec.cwd ? [rec.cwd] : [],
    lastActivityAt: last,
    app: {
      id: rec.sessionId,
      model: rec.model ?? null,
      cliSessionId: rec.cliSessionId ?? null,
      ...(lastFocusedAt !== null ? { lastFocusedAt } : {}),
      ...(lastTurnEdgeAt !== null ? { lastTurnEdgeAt } : {}),
    },
  };
}

async function listJsonFiles(dir: string, depth: number): Promise<string[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth > 0) out.push(...(await listJsonFiles(p, depth - 1)));
    else if (e.isFile() && e.name.startsWith("local_") && e.name.endsWith(".json")) out.push(p);
  }
  return out;
}

interface CachedClaudeSessionFile {
  sig: string;
  rec: ClaudeSessionRecord;
}

const MAX_DIR_CACHES = 16;
const claudeFileCachesByDir = new Map<string, Map<string, CachedClaudeSessionFile>>();

function fileStatSig(st: import("node:fs").Stats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

function getDirCache(dir: string): Map<string, CachedClaudeSessionFile> {
  let cache = claudeFileCachesByDir.get(dir);
  if (cache) return cache;
  cache = new Map();
  claudeFileCachesByDir.set(dir, cache);
  if (claudeFileCachesByDir.size > MAX_DIR_CACHES) {
    const oldest = claudeFileCachesByDir.keys().next().value;
    if (oldest !== undefined) claudeFileCachesByDir.delete(oldest);
  }
  return cache;
}

export async function readClaudeAppSessions(
  now: number,
  maxAgeMs: number,
  dir = CLAUDE_SESSIONS_DIR,
  /** Native IDs of workstream threads. They are read even when older than maxAgeMs. Archived sessions stay hidden. */
  keep: ReadonlySet<string> = new Set(),
  /**
   * Claude Code session IDs (cliSessionId) to keep past maxAgeMs: parents of subagents that are workstream threads,
   * so the subagent can be read and opened through its parent. Archived sessions stay hidden.
   */
  keepCliSessions: ReadonlySet<string> = new Set(),
): Promise<AgentView[]> {
  const files = await listJsonFiles(dir, 2);
  const fileCache = getDirCache(dir);
  const present = new Set(files);
  for (const cachedFile of fileCache.keys()) {
    if (!present.has(cachedFile)) fileCache.delete(cachedFile);
  }

  const views: AgentView[] = [];
  for (const file of files) {
    try {
      const stBefore = await fs.stat(file);
      const sigBefore = fileStatSig(stBefore);
      const cached = fileCache.get(file);
      let rec: ClaudeSessionRecord;
      if (cached && cached.sig === sigBefore) {
        rec = cached.rec;
      } else {
        rec = JSON.parse(await fs.readFile(file, "utf8")) as ClaudeSessionRecord;
        const stAfter = await fs.stat(file).catch(() => null);
        if (stAfter && fileStatSig(stAfter) === sigBefore) {
          fileCache.set(file, { sig: sigBefore, rec });
        } else {
          fileCache.delete(file);
        }
      }
      const view = claudeRecordToView(rec, now);
      if (!view) continue;
      const fresh = view.lastActivityAt !== null && now - view.lastActivityAt <= maxAgeMs;
      const cli = view.app!.cliSessionId;
      if (fresh || keep.has(view.app!.id) || (cli && keepCliSessions.has(cli))) views.push(view);
    } catch {
      // A file can be mid-write when we read it. Skip it; the next scan picks it up.
    }
  }
  return views;
}
