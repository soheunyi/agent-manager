// Finds the agent behind a Codex thread ID (`codex-thread:<id>`).
//
// Why: Codex CLI agents in herdr run their shell commands in one shared Codex app-server daemon. That
// daemon keeps the environment of the pane that started it, so `$HERDR_PANE_ID` in every Codex shell
// names that first pane, not the agent's own pane (seen 2026-12-03: w8:p1 sent as w6:p2). herdr's own
// Codex hook has the same problem, so herdr's agent_session for Codex panes cannot be trusted either.
// `$CODEX_THREAD_ID` is correct per thread. Codex writes each thread's name to session_index.jsonl and
// shows it as the pane's terminal title ("<thread name> | <folder>"), so the name links the two.

import { pinnedCodexSession } from "./dispatch/codexLaunch.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentView } from "../shared/types.ts";

export function localCodexSession(agent: AgentView) {
  return pinnedCodexSession(agent) ?? verifiedHerdrCodexSession(agent);
}

export const CODEX_THREAD_PREFIX = "codex-thread:";
const INDEX_FILE = path.join(os.homedir(), ".codex", "session_index.jsonl");

interface IndexLine {
  id?: string;
  thread_name?: string;
}

let cache: { file: string; mtimeMs: number; names: Map<string, string> } | null = null;

/** Thread ID -> latest thread name, from Codex's session index (re-read only when the file changes). */
export function codexThreadNames(file = INDEX_FILE): Map<string, string> {
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return new Map();
  }
  if (cache && cache.file === file && cache.mtimeMs === mtimeMs) return cache.names;
  const names = new Map<string, string>();
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as IndexLine;
      if (row.id && row.thread_name) names.set(row.id, row.thread_name); // Later lines are renames.
    } catch {
      // A line being written right now; skip it.
    }
  }
  cache = { file, mtimeMs, names };
  return names;
}

/** The pane title without the " | <folder>" suffix that Codex adds. */
export function titleName(title: string): string {
  const cut = title.lastIndexOf(" | ");
  return cut >= 0 ? title.slice(0, cut) : title;
}

function paneThreadName(agent: AgentView): string {
  return titleName(agent.herdr?.terminalTitle || agent.title).trim();
}

export type CodexThreadMatch = { agent: AgentView } | { error: string };

/**
 * A Codex desktop thread with that ID, else the one running herdr Codex pane whose title is the
 * thread's name. Two panes with the same name, or none, is an error: guessing would send as someone else.
 */
export function resolveCodexThread(threadId: string, agents: AgentView[], names = codexThreadNames()): CodexThreadMatch {
  const app = agents.find((a) => a.source === "codex-app" && a.app?.id === threadId);
  if (app) return { agent: app };
  const name = names.get(threadId);
  if (!name) return { error: `Codex thread ${threadId} has no name in ${INDEX_FILE} yet; use your herdr pane ID from your first prompt as ME` };
  const panes = agents.filter((a) => a.herdr && !a.stopped && a.kind === "codex" && paneThreadName(a) === name);
  if (panes.length === 1) return { agent: panes[0]! };
  return {
    error: panes.length
      ? `${panes.length} herdr Codex panes are named "${name}" (${panes.map((p) => p.herdr!.paneId).join(", ")}); use your herdr pane ID from your first prompt as ME`
      : `no running herdr Codex pane is named "${name}" (Codex thread ${threadId}); use your herdr pane ID from your first prompt as ME`,
  };
}

export type CodexPaneSessionMatch =
  | { status: "matched"; sessionId: string; title: string }
  | { status: "ambiguous"; reason: string }
  | { status: "mismatch"; reportedId: string; reportedName: string }
  | { status: "none" };

/** Groups Codex thread IDs by their trimmed thread_name in session_index.jsonl. */
export function codexThreadIdsByName(names: ReadonlyMap<string, string>): Map<string, string[]> {
  const byName = new Map<string, string[]>();
  for (const [id, rawName] of names) {
    const clean = rawName.trim();
    if (!clean) continue;
    const list = byName.get(clean);
    if (list) list.push(id);
    else byName.set(clean, [id]);
  }
  return byName;
}

/**
 * Extracts a positively verified Codex session ID reported by Herdr's own Codex integration
 * (`source === "herdr:codex"`). Rejects missing, wrong-source, wrong-agent, or non-id values
 * (such as shared-daemon leaks or rollout paths).
 */
export function verifiedHerdrCodexSession(agent: Pick<AgentView, "herdr">): string | null {
  const h = agent.herdr;
  if (!h) return null;
  const sid = typeof h.agentSession === "string" ? h.agentSession.trim() : "";
  if (!sid) return null;
  if (h.agentSessionSource !== "herdr:codex") return null;
  if (h.agentSessionAgent !== undefined && h.agentSessionAgent !== null && h.agentSessionAgent !== "codex") {
    return null;
  }
  if (h.agentSessionKind !== undefined && h.agentSessionKind !== null && h.agentSessionKind !== "id") {
    return null;
  }
  return sid;
}

/**
 * Matches a live herdr Codex pane to a session_index.jsonl thread ID via its pane title
 * when unique and unambiguous across both the index and live Codex panes.
 * When multiple indexed threads share the pane's title, accepts a positively verified
 * `herdr:codex` session ID only if it matches one of those same-title candidates and no
 * other live pane conflicts with that claim or shares the title without its own verified ID.
 */
export function codexPaneSession(
  agent: AgentView,
  agents: readonly AgentView[],
  names: ReadonlyMap<string, string> = codexThreadNames(),
): CodexPaneSessionMatch {
  if (agent.source !== "herdr" || agent.stopped || agent.kind !== "codex" || !agent.herdr) {
    return { status: "none" };
  }
  // A prepared resume owns its rollout before Codex sets the terminal title.
  // Require the live process pin even when the primary index names this ID.
  if (agent.herdr.agentSessionSource === "local:codex-launch") {
    const sessionId = pinnedCodexSession(agent);
    if (!sessionId || agents.some(a => !a.stopped && a.kind === "codex" &&
        a.herdr && a.herdr.paneId !== agent.herdr!.paneId && a.herdr.agentSession === sessionId))
      return { status: "ambiguous", reason: "Unverified or duplicate local Codex launch" };
    return { status: "matched", sessionId, title: names.get(sessionId) ?? agent.title };
  }
  const paneId = agent.herdr.paneId;
  const reported = agent.herdr.agentSession?.trim() || null;
  const herdrCodex = verifiedHerdrCodexSession(agent);
  const name = paneThreadName(agent);
  const isPlaceholder = !name || agent.title === paneId || agent.title === `herdr:${paneId}`;

  if (!isPlaceholder) {
    const ids = codexThreadIdsByName(names).get(name) ?? [];
    const matchingPanes = agents.filter(
      (a) =>
        a.source === "herdr" &&
        !a.stopped &&
        a.kind === "codex" &&
        a.herdr &&
        paneThreadName(a) === name,
    );
    if (ids.length === 1) {
      if (matchingPanes.length > 1) {
        return {
          status: "ambiguous",
          reason: `${matchingPanes.length} live herdr Codex panes share title "${name}"`,
        };
      }
      return { status: "matched", sessionId: ids[0]!, title: name };
    }
    if (ids.length > 1) {
      if (herdrCodex && ids.includes(herdrCodex)) {
        const samePane = (a: AgentView) => a === agent || (Boolean(paneId) && a.herdr!.paneId === paneId);
        const otherClaim = agents.some(
          (a) =>
            a.source === "herdr" &&
            !a.stopped &&
            a.kind === "codex" &&
            a.herdr &&
            !samePane(a) &&
            verifiedHerdrCodexSession(a) === herdrCodex,
        );
        const unresolvedTwin = matchingPanes.some((a) => {
          if (samePane(a)) return false;
          const otherId = verifiedHerdrCodexSession(a);
          return !otherId || !ids.includes(otherId) || otherId === herdrCodex;
        });
        if (!otherClaim && !unresolvedTwin) {
          return { status: "matched", sessionId: herdrCodex, title: name };
        }
      }
      if (herdrCodex && names.has(herdrCodex) && !ids.includes(herdrCodex)) {
        return { status: "mismatch", reportedId: herdrCodex, reportedName: names.get(herdrCodex)! };
      }
      return { status: "ambiguous", reason: `${ids.length} Codex threads share title "${name}"` };
    }
  }

  if (reported && names.has(reported)) {
    return { status: "mismatch", reportedId: reported, reportedName: names.get(reported)! };
  }
  return { status: "none" };
}
