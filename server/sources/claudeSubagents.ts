// Reads Claude Code subagents of Claude sessions that are already in the snapshot
// (Claude app sessions and Claude agents in herdr panes).
// Layout (private, undocumented): ~/.claude/projects/<cwd-slug>/<session-id>/subagents/
//   agent-<id>.jsonl      transcript; its mtime is the last activity
//   agent-<id>.meta.json  {"agentType","description","model","finished",...}

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentView } from "../../shared/types.ts";
import { appStatus } from "./status.ts";
import { VIEW_DEFAULTS } from "../snapshot.ts";

export const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), ".claude", "projects");

export interface SubagentMeta {
  agentType?: string;
  description?: string;
  model?: string;
  finished?: boolean;
}

/** Claude Code names a project folder after the cwd with every non-alphanumeric character as "-". */
export function projectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

/** The Claude Code session ID behind a view, if it is a Claude session. */
export function claudeSessionOf(v: AgentView): string | null {
  if (v.source === "claude-app") return v.app?.cliSessionId ?? null;
  if (v.source === "herdr" && v.kind === "claude") return v.herdr?.agentSession ?? null;
  return null;
}

export function subagentToView(
  parent: AgentView,
  sessionId: string,
  agentId: string,
  meta: SubagentMeta,
  mtimeMs: number,
  now: number,
): AgentView {
  return {
    ...VIEW_DEFAULTS,
    key: `claude-subagent:${sessionId}:${agentId}`,
    session: { product: "claude-subagent", id: `${sessionId}:${agentId}` },
    source: "claude-subagent",
    kind: "claude",
    title: meta.description || meta.agentType || agentId,
    status: meta.finished ? "done" : appStatus(mtimeMs, now),
    projects: parent.projects,
    lastActivityAt: mtimeMs,
    parentKey: parent.key,
    parentSource: "claude-subagent",
    nativeRole: meta.agentType ?? null,
    app: { id: agentId, model: meta.model ?? null },
  };
}

/** Claude Code session IDs of subagents that are workstream threads (their native ID is `<session id>:<agent id>`). */
export function subagentSessionIds(followed: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const id of followed) {
    const i = id.indexOf(":");
    if (i > 0) out.add(id.slice(0, i));
  }
  return out;
}

async function findSessionDir(sessionId: string, cwd: string | undefined, projectsDir: string): Promise<string | null> {
  const candidates: string[] = [];
  if (cwd) candidates.push(path.join(projectsDir, projectSlug(cwd), sessionId));
  for (const dir of candidates) {
    try {
      await fs.access(dir);
      return dir;
    } catch {
      // Try the next candidate.
    }
  }
  // Fallback: the slug rule can differ (for example a worktree cwd). Scan project folders once.
  try {
    for (const project of await fs.readdir(projectsDir)) {
      const dir = path.join(projectsDir, project, sessionId);
      try {
        await fs.access(dir);
        return dir;
      } catch {
        // Not in this project.
      }
    }
  } catch {
    // No projects folder.
  }
  return null;
}

const dirCache = new Map<string, string | null>();
const MAX_META_CACHE_ENTRIES = 2000;
const metaCache = new Map<string, { sig: string; meta: SubagentMeta }>();

function statSig(st: import("node:fs").Stats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

export async function readClaudeSubagents(
  parents: AgentView[],
  now: number,
  maxAgeMs: number,
  /** Subagents that are workstream threads, as `<session id>:<agent id>`. They are read even when older than maxAgeMs. */
  keep: ReadonlySet<string> = new Set(),
  projectsDir = CLAUDE_PROJECTS_DIR,
): Promise<AgentView[]> {
  const views: AgentView[] = [];
  for (const parent of parents) {
    const sessionId = claudeSessionOf(parent);
    if (!sessionId) continue;
    const cacheKey = `${projectsDir}\0${sessionId}`;
    let dir = dirCache.get(cacheKey);
    if (dir === undefined) {
      dir = await findSessionDir(sessionId, parent.projects[0], projectsDir);
      // Cache misses too, but only briefly: a session gets its folder when it first writes.
      dirCache.set(cacheKey, dir);
      if (dir === null) setTimeout(() => dirCache.delete(cacheKey), 60_000).unref();
    }
    if (!dir) continue;
    const subDir = path.join(dir, "subagents");
    let names: string[];
    try {
      names = await fs.readdir(subDir);
    } catch {
      continue;
    }
    for (const name of names) {
      const m = name.match(/^agent-(.+)\.meta\.json$/);
      if (!m) continue;
      const agentId = m[1]!;
      const metaPath = path.join(subDir, name);
      try {
        const metaStat = await fs.stat(metaPath);
        const metaSig = statSig(metaStat);
        const cached = metaCache.get(metaPath);
        let meta: SubagentMeta;
        if (cached && cached.sig === metaSig) {
          meta = cached.meta;
        } else {
          meta = JSON.parse(await fs.readFile(metaPath, "utf8")) as SubagentMeta;
          const metaStatAfter = await fs.stat(metaPath).catch(() => null);
          if (metaStatAfter && statSig(metaStatAfter) === metaSig) {
            if (metaCache.has(metaPath)) metaCache.delete(metaPath);
            metaCache.set(metaPath, { sig: metaSig, meta });
            if (metaCache.size > MAX_META_CACHE_ENTRIES) {
              const oldest = metaCache.keys().next().value;
              if (oldest !== undefined) metaCache.delete(oldest);
            }
          }
        }
        const transcript = path.join(subDir, `agent-${agentId}.jsonl`);
        const mtimeMs = (await fs.stat(transcript).catch(() => metaStat)).mtimeMs;
        // Older Claude Code versions do not write "finished", so a quiet transcript older than
        // the age window counts as stale whether or not it is marked finished.
        if (now - mtimeMs > maxAgeMs && !keep.has(`${sessionId}:${agentId}`)) continue;
        views.push(subagentToView(parent, sessionId, agentId, meta, mtimeMs, now));
      } catch {
        // Partly written files; the next scan picks them up.
      }
    }
  }
  return views;
}
