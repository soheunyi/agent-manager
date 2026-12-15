// Open action: brings an agent to the front in the tool that runs it.
// herdr agents: focus the pane in herdr, then raise the terminal app that shows herdr (if one is open).
// Desktop chats use native links or the Antigravity sidebar conversation link.

import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { placeIndex, type PlaceIndex } from "../shared/places.ts";
import type { AgentView, Snapshot } from "../shared/types.ts";
import { compactArgs, resolveWorkerContextArgs, roleContextArgs, type ResolveWorkerContextOptions } from "./roleDefaults.ts";
import { createWorkspacePane, focusAgent, focusPane, listAgents, listPaneIds, listWorkspaces, splitPaneIn, startAgent } from "./herdr.ts";
import { locationOf } from "./snapshot.ts";

const run = promisify(execFile);

export type OpenTarget =
  | { kind: "herdr"; paneId: string }
  /** A stopped herdr agent: resume its session (args from resumeArgs), else focus its old pane. */
  | { kind: "resume"; agentKind: string; args: string[] | null; session: string | null; paneId: string | null; cwd: string | null; name: string }
  | { kind: "agy-chat"; id: string; projectUrl?: string }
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
  return resolveOpenTarget(agent, byKey);
}

/** A stopped worker keeps its workstream placement after its dispatch record has closed. */
export function snapshotOpenTarget(agent: AgentView, snapshot: Snapshot): OpenTarget | null {
  const byKey = new Map(snapshot.agents.map(a => [a.key, a]));
  const places = placeIndex(snapshot.agents, snapshot.workstreams ?? [], snapshot.ideas ?? []);
  return resolveOpenTarget(agent, byKey, places);
}

function resolveOpenTarget(agent: AgentView, byKey: Map<string, AgentView>, places?: PlaceIndex): OpenTarget | null {
  const seen = new Set<string>();
  let a: AgentView | undefined = agent;
  while (a && a.source === "claude-subagent" && !seen.has(a.key)) {
    seen.add(a.key);
    a = a.parentKey ? byKey.get(a.parentKey) : undefined;
  }
  if (!a) return null;
  const loc = locationOf(a);
  switch (loc.kind) {
    case "herdr":
      return { kind: "herdr", paneId: loc.paneId };
    case "none":
      if (a.source === "herdr" && a.stopped) {
        const session = a.stopped.agentSession;
        const args = session ? resumeArgs(a.kind, session) : null;
        const role = places?.of(a).kind;
        if (args && (role === "worker" || role === "coordinator")) args.push(...roleContextArgs(a.kind, role));
        return {
          kind: "resume",
          agentKind: a.kind,
          args,
          session,
          paneId: a.stopped.paneId,
          cwd: a.projects[0] ?? null,
          name: `${a.kind}-${(session ?? a.id).slice(0, 8)}`.toLowerCase(),
        };
      }
      return null;
    case "app":
      switch (loc.source) {
        case "claude-app":
          return a.app && CLAUDE_SESSION.test(a.app.id)
            ? { kind: "url", url: `claude://code/continue?session=${a.app.id}` }
            : { kind: "app", app: "Claude" };
        case "codex-app":
          return a.app && UUID.test(a.app.id) ? { kind: "url", url: `codex://threads/${a.app.id}` } : { kind: "app", app: "ChatGPT" };
        case "agy-app": {
          const project = a.app?.projectId;
          const projectUrl = project && AGY_PROJECT.test(project) ? `antigravity://open?project=${project}` : undefined;
          if (a.app && UUID.test(a.app.id)) return { kind: "agy-chat", id: a.app.id, projectUrl };
          return projectUrl ? { kind: "url", url: projectUrl } : { kind: "app", app: "Antigravity" };
        }
      }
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

/** Automatic revive keeps the session's model and effort and reapplies the configured compact limit. */
export function coordinatorReviveArgs(kind: string, session: string, compactAt?: number): string[] | null {
  const args = resumeArgs(kind, session);
  return args && [...args, ...compactArgs(kind, compactAt), ...roleContextArgs(kind, "coordinator")];
}

/** Replaces trailing worker context args on a UI reopen resume target with provider-trimmed worker args. */
export async function trimWorkerOpenTarget(
  target: OpenTarget,
  placeKind: string | undefined,
  opts: ResolveWorkerContextOptions = {},
): Promise<OpenTarget> {
  if (!opts.trim || target.kind !== "resume" || placeKind !== "worker" || !target.args || !target.session) {
    return target;
  }
  const baseContext = roleContextArgs(target.agentKind, "worker");
  const hasBaseSuffix =
    baseContext.length <= target.args.length &&
    baseContext.every((tok, idx) => target.args![target.args!.length - baseContext.length + idx] === tok);
  const prefix = hasBaseSuffix ? target.args.slice(0, target.args.length - baseContext.length) : target.args;
  const trimmedContext = await resolveWorkerContextArgs(target.agentKind, {
    ...opts,
    cwd: target.cwd ?? opts.cwd,
    profileArgs: prefix,
  });
  return { ...target, args: [...prefix, ...trimmedContext] };
}

/** Opens a link or an app with macOS `open`. Arguments go to execFile, never through a shell. */
export async function openOnMac(target: Extract<OpenTarget, { kind: "url" | "app" }>): Promise<void> {
  await run("open", target.kind === "url" ? [target.url] : ["-a", target.app]);
}

/** A chat's native /c/<id> link may already be visible, even in a different project's sidebar. */
export async function openAgyChat(target: Extract<OpenTarget, { kind: "agy-chat" }>, title: string): Promise<string> {
  const script = fileURLToPath(new URL("../scripts/open-agy-chat.swift", import.meta.url));
  const select = async () => {
    try {
      const { stdout } = await run("/usr/bin/swift", [script, target.id], { timeout: 30000 });
      return stdout.trim();
    } catch {
      return "unavailable";
    }
  };
  await openOnMac({ kind: "app", app: "Antigravity" });
  let result = await select();
  if (result !== "opened" && target.projectUrl) {
    await openOnMac({ kind: "url", url: target.projectUrl });
    if (result === "missing") result = await select();
  }
  if (result === "opened") return `Antigravity chat “${title}”`;
  const fallback = `Antigravity ${target.projectUrl ? "project" : "app"}. Select “${title}” in the sidebar.`;
  if (result === "permission") return fallback + " For direct opening, enable Accessibility for the terminal running Agent Manager in System Settings.";
  return fallback;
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
 * The herdr workspace ("window") of a workstream: the one where most of its live herdr agents run,
 * else one labelled with the workstream's name. Null fields: the agent is in no workstream.
 */
export interface WorkstreamPlace {
  name: string | null;
  workspaceId: string | null;
}

/** Most common workspace among live herdr agents, or null. */
export function mainWorkspace(agents: AgentView[]): string | null {
  const counts = new Map<string, number>();
  for (const a of agents) if (locationOf(a).kind === "herdr" && a.herdr) counts.set(a.herdr.workspaceId, (counts.get(a.herdr.workspaceId) ?? 0) + 1);
  let best: string | null = null;
  for (const [id, n] of counts) if (best === null || n > counts.get(best)!) best = id;
  return best;
}

/**
 * A new pane for an agent: split into the workstream's workspace when it exists (found by ID, else by
 * label), else a new workspace labelled with the workstream's name (no label when there is no workstream).
 */
export async function paneInPlace(
  place: WorkstreamPlace,
  cwd: string | null,
  socket: string,
  env: Record<string, string> = {},
): Promise<{ pane: string; where: string }> {
  const spaces = await listWorkspaces(socket);
  const found =
    spaces.find((w) => place.workspaceId && w.workspace_id === place.workspaceId) ??
    spaces.find((w) => place.name && w.label === place.name);
  if (found) return { pane: await splitPaneIn(found.workspace_id, cwd, socket, env), where: `a new pane in workspace ${found.label || found.workspace_id}` };
  const pane = await createWorkspacePane(cwd, place.name, socket, env);
  return { pane, where: place.name ? `a new workspace "${place.name}"` : "a new workspace" };
}

/**
 * Opens a stopped herdr agent. With resume arguments: starts the agent again in its old pane when that pane
 * exists and runs no agent, else in a new workspace in the agent's folder, then focuses it. If the old pane
 * is not at a shell prompt, herdr refuses the start and the error is returned. Without them
 * (no session ID, or an agent whose resume flag is unknown): focuses the old pane. Returns a message;
 * throws when there is nothing to do.
 */
/** `focus: false` for an automatic revive (the server must not move the user's focus). `env` goes on a new pane only. */
export async function resumeStopped(
  t: Extract<OpenTarget, { kind: "resume" }>,
  place: WorkstreamPlace,
  socket: string,
  focus = true,
  env: Record<string, string> = {},
): Promise<string> {
  if (!t.args) {
    // No session ID: nothing to resume, and the old pane may now hold another agent. Open a shell in the
    // agent's folder in the workstream's window instead; no agent is started.
    const { pane, where } = await paneInPlace(place, t.cwd, socket);
    await focusPane(pane, socket);
    return `opened a shell in ${where} (${pane}) in its folder; this ${t.agentKind} agent cannot be resumed because herdr has no session ID for it`;
  }
  const panes = await listPaneIds(socket);
  const live = await listAgents(socket);
  // The session may already run again elsewhere (a stale stopped row): focus it, never start it twice.
  const running = t.session ? live.find((a) => a.agent_session?.value === t.session) : undefined;
  if (running) {
    await focusAgent(running.pane_id, socket);
    return `this ${t.agentKind} session already runs in ${running.pane_id}; focused it`;
  }
  const busy = new Set(live.map((a) => a.pane_id));
  // The old pane when it still exists and runs no agent, else a new pane in the workstream's window.
  // One start only: a failed start is reported, not retried elsewhere, so a session never runs twice.
  const free = t.paneId && panes.has(t.paneId) && !busy.has(t.paneId) ? t.paneId : null;
  const { pane, where } = free ? { pane: free, where: `its old pane` } : await paneInPlace(place, t.cwd, socket, env);
  await startAgent(pane, t.name, t.agentKind, t.args, socket);
  if (focus) await focusAgent(pane, socket);
  return `resumed the ${t.agentKind} session in ${where} (${pane})`;
}

/** Raises the terminal app that shows herdr. Returns its bundle path, or null if no herdr window is open. */
export async function raiseHerdrTerminal(): Promise<string | null> {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,args="], { maxBuffer: 16 * 1024 * 1024 });
  const app = herdrTerminalApp(stdout);
  if (app) await run("open", ["-a", app]);
  return app;
}
