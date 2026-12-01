// Open action: brings an agent to the front in the tool that runs it.
// herdr agents: focus the pane in herdr, then raise the terminal app that shows herdr (if one is open).
// App agents: each app's own link scheme where one opens a single session, else the app itself.
// Links were found in the app bundles (2026-11-28): Claude app `claude://code/continue?session=local_<id>`,
// ChatGPT app `codex://threads/<uuid>`. Antigravity (v2.36) has no link to one conversation: its link
// handler accepts only `antigravity://open?project=<id>` (and prompts, sign-in, plugins), so Open shows
// the conversation's project and the page tells the user which chat to click.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentView } from "../shared/types.ts";
import { createWorkspacePane, focusAgent, focusPane, listAgents, listPaneIds, startAgent } from "./herdr.ts";

const run = promisify(execFile);

export type OpenTarget =
  | { kind: "herdr"; paneId: string }
  /** A stopped herdr agent: resume its session (args from resumeArgs), else focus its old pane. */
  | { kind: "resume"; agentKind: string; args: string[] | null; paneId: string | null; cwd: string | null; name: string }
  | { kind: "url"; url: string }
  | { kind: "app"; app: string };

const CLAUDE_SESSION = /^local_[A-Za-z0-9-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGY_PROJECT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Where to open an agent. A Claude subagent opens its parent session (it has no window of its own).
 * Returns null when nothing can be opened.
 */
export function openTarget(agent: AgentView, byKey: Map<string, AgentView>): OpenTarget | null {
  const seen = new Set<string>();
  let a: AgentView | undefined = agent;
  while (a && a.source === "claude-subagent" && !seen.has(a.key)) {
    seen.add(a.key);
    a = a.parentKey ? byKey.get(a.parentKey) : undefined;
  }
  if (!a) return null;
  switch (a.source) {
    case "herdr":
      if (a.herdr) return { kind: "herdr", paneId: a.herdr.paneId };
      if (a.stopped) {
        const session = a.stopped.agentSession;
        return {
          kind: "resume",
          agentKind: a.kind,
          args: session ? resumeArgs(a.kind, session) : null,
          paneId: a.stopped.paneId,
          cwd: a.projects[0] ?? null,
          name: `${a.kind}-${(session ?? a.id).slice(0, 8)}`,
        };
      }
      return null;
    case "claude-app":
      return a.app && CLAUDE_SESSION.test(a.app.id)
        ? { kind: "url", url: `claude://code/continue?session=${a.app.id}` }
        : { kind: "app", app: "Claude" };
    case "codex-app":
      return a.app && UUID.test(a.app.id) ? { kind: "url", url: `codex://threads/${a.app.id}` } : { kind: "app", app: "ChatGPT" };
    case "agy-app":
      return a.app?.projectId && AGY_PROJECT.test(a.app.projectId)
        ? { kind: "url", url: `antigravity://open?project=${a.app.projectId}` }
        : { kind: "app", app: "Antigravity" };
    default:
      return null;
  }
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Agent arguments that resume a session, for the agents whose resume flag is known; else null. */
export function resumeArgs(kind: string, session: string): string[] | null {
  if (!SESSION_ID.test(session)) return null;
  switch (kind) {
    case "claude":
      return ["--resume", session];
    case "codex":
      return ["resume", session];
    case "agy":
      return ["--conversation", session];
    default:
      return null;
  }
}

/** Opens a link or an app with macOS `open`. Arguments go to execFile, never through a shell. */
export async function openOnMac(target: Extract<OpenTarget, { kind: "url" | "app" }>): Promise<void> {
  await run("open", target.kind === "url" ? [target.url] : ["-a", target.app]);
}

interface Proc {
  ppid: number;
  args: string;
}

/**
 * The .app bundle of the terminal that runs a herdr client window, or null when no herdr window is open.
 * Walks up from each herdr client process (not `herdr server`) to the first ancestor inside an .app bundle.
 */
export function herdrTerminalApp(ps: string): string | null {
  const procs = new Map<number, Proc>();
  for (const line of ps.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), args: m[3]! });
  }
  for (const [pid, p] of procs) {
    const exe = p.args.split(" ")[0] ?? "";
    if (!/(^|\/)herdr$/.test(exe) || /\sserver(\s|$)/.test(p.args)) continue;
    const seen = new Set<number>();
    for (let cur = procs.get(pid)?.ppid; cur && cur > 1 && !seen.has(cur); cur = procs.get(cur)?.ppid) {
      seen.add(cur);
      const bundle = procs.get(cur)?.args.match(/^(\/.+?\.app)\/Contents\/MacOS\//)?.[1];
      if (bundle) return bundle;
    }
  }
  return null;
}

/**
 * Opens a stopped herdr agent. With resume arguments: starts the agent again in its old pane when that pane
 * exists and runs no agent, else in a new workspace in the agent's folder, then focuses it. If the old pane
 * is not at a shell prompt, herdr refuses the start and the error is returned. Without them
 * (no session ID, or an agent whose resume flag is unknown): focuses the old pane. Returns a message;
 * throws when there is nothing to do.
 */
export async function resumeStopped(t: Extract<OpenTarget, { kind: "resume" }>, socket: string): Promise<string> {
  const panes = await listPaneIds(socket);
  const oldPane = t.paneId && panes.has(t.paneId) ? t.paneId : null;
  if (!t.args) {
    if (!oldPane) throw new Error("this agent cannot be resumed (herdr has no session ID for it) and its pane is closed");
    await focusPane(oldPane, socket);
    return `focused its old pane ${oldPane}; it cannot be resumed because herdr has no session ID for it`;
  }
  const busy = new Set((await listAgents(socket)).map((a) => a.pane_id));
  // The old pane when it still exists and runs no agent, else a new workspace in the agent's folder.
  // One start only: a failed start is reported, not retried elsewhere, so a session never runs twice.
  const pane = oldPane && !busy.has(oldPane) ? oldPane : await createWorkspacePane(t.cwd, socket);
  await startAgent(pane, t.name, t.agentKind, t.args, socket);
  await focusAgent(pane, socket);
  return `resumed the ${t.agentKind} session in ${pane}`;
}

/** Raises the terminal app that shows herdr. Returns its bundle path, or null if no herdr window is open. */
export async function raiseHerdrTerminal(): Promise<string | null> {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,args="], { maxBuffer: 16 * 1024 * 1024 });
  const app = herdrTerminalApp(stdout);
  if (app) await run("open", ["-a", app]);
  return app;
}
