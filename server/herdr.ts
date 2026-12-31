// Client for the herdr socket API.
// Protocol (herdr 0.9.5, protocol 22): newline-delimited JSON over a Unix socket.
// Request: {"id","method","params"}. Response: {"id","result"} or {"id","error"}.

import { withAgyLaunch } from "./dispatch/agySession.ts";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

export const DEFAULT_SOCKET = path.join(os.homedir(), ".config", "herdr", "herdr.sock");

/** Session metadata reported by Herdr (`AgentSessionInfo`). */
export interface HerdrAgentSession {
  value: string;
  source?: string;
  agent?: string;
  kind?: string;
}

/** Fields of herdr's AgentInfo that the manager uses. */
export interface HerdrAgent {
  pane_id: string;
  workspace_id: string;
  tab_id: string;
  agent: string | null;
  agent_status: "idle" | "working" | "blocked" | "done" | "unknown";
  interactive_ready?: boolean;
  launch_pending?: boolean;
  completion_seq?: number | null;
  state_change_seq?: number;
  cwd?: string | null;
  foreground_cwd?: string | null;
  focused: boolean;
  name?: string | null;
  terminal_title_stripped?: string | null;
  agent_session?: HerdrAgentSession | null;
  /** Display tokens on the pane, merged over all metadata sources (last write wins). */
  tokens?: Record<string, string>;
}

/** Fields of herdr's TabInfo (protocol 22). */
export interface HerdrTab {
  tab_id: string;
  workspace_id: string;
  number: number;
  label: string;
  focused: boolean;
  pane_count: number;
  agent_status: "idle" | "working" | "blocked" | "done" | "unknown";
}

/** Fields of herdr's PaneInfo (protocol 22). */
export interface HerdrPane {
  pane_id: string;
  terminal_id: string;
  workspace_id: string;
  tab_id: string;
  focused: boolean;
  agent: string | null;
  agent_status: "idle" | "working" | "blocked" | "done" | "unknown";
  cwd?: string | null;
  foreground_cwd?: string | null;
  label?: string | null;
  title?: string | null;
  terminal_title_stripped?: string | null;
  agent_session?: HerdrAgentSession | null;
  tokens?: Record<string, string>;
}

/** Foreground process entry returned by `herdr pane.process_info`. */
export interface HerdrForegroundProcess {
  pid: number;
  name: string;
  argv?: string[];
  cmdline?: string;
  cwd?: string;
}

/** Fields of herdr's `pane.process_info` result. */
export interface HerdrProcessInfo {
  pane_id: string;
  shell_pid?: number;
  foreground_processes?: HerdrForegroundProcess[];
}

export class HerdrError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

/** Splits a byte stream into complete lines. Keeps a partial last line for the next chunk. */
export class LineSplitter {
  private buffer = "";
  push(chunk: string): string[] {
    this.buffer += chunk;
    const parts = this.buffer.split("\n");
    this.buffer = parts.pop() ?? "";
    return parts.filter((line) => line.length > 0);
  }
}

type HerdrMessage = { id?: string; result?: unknown; error?: { code: string; message: string } };

/** One line from the socket. Throws a HerdrError, never a SyntaxError or TypeError, for a line that is not a message. */
function parseMessage(line: string, source: string): HerdrMessage {
  let msg: HerdrMessage | undefined;
  try {
    msg = JSON.parse(line) as HerdrMessage;
  } catch {
    // Reported below. The line itself can hold terminal text, so it is not repeated.
  }
  if (typeof msg !== "object" || msg === null || Array.isArray(msg) || (msg.error && typeof msg.error.code !== "string")) {
    throw invalidReply(source);
  }
  return msg;
}

/** The request may have been carried out, so nothing may repeat it because of this error. */
function invalidReply(source: string): HerdrError {
  return new HerdrError("invalid_reply", `herdr sent an answer to ${source} that cannot be read, so its outcome is unknown`);
}

/** A list from a result. A missing list is a failed read, not an empty one. */
function listOf<T>(rows: T[] | undefined, method: string): T[] {
  if (!Array.isArray(rows)) throw invalidReply(method);
  return rows;
}

let nextId = 0;

/** One request on a short-lived connection. */
export function herdrRequest<T>(
  method: string,
  params: Record<string, unknown> = {},
  socketPath = DEFAULT_SOCKET,
  timeoutMs = 5000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = `am-${++nextId}`;
    const sock = net.createConnection(socketPath);
    const splitter = new LineSplitter();
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new HerdrError("timeout", `${method} took more than ${timeoutMs} ms`));
    }, timeoutMs);
    const finish = (fn: () => void) => {
      clearTimeout(timer);
      sock.destroy();
      fn();
    };
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify({ id, method, params }) + "\n"));
    sock.on("data", (chunk: string) => {
      for (const line of splitter.push(chunk)) {
        // An exception in this handler would end the whole server.
        try {
          const msg = parseMessage(line, method);
          if (msg.id !== id) continue;
          if (msg.error) throw new HerdrError(msg.error.code, msg.error.message);
          if (msg.result === undefined) throw invalidReply(method);
          finish(() => resolve(msg.result as T));
        } catch (err) {
          finish(() => reject(err));
        }
        return;
      }
    });
    sock.on("error", (err) => finish(() => reject(err)));
  });
}

function launchIdentity(row: HerdrAgent, socketPath: string) {
  const inspect=()=>getPaneProcessInfo(row.pane_id,socketPath);
  return withAgyLaunch(row,inspect);
}

export async function listAgents(socketPath = DEFAULT_SOCKET): Promise<HerdrAgent[]> {
  const result = await herdrRequest<{ agents: HerdrAgent[] }>("agent.list", {}, socketPath);
  return Promise.all(listOf(result.agents, "agent.list").map(row=>launchIdentity(row,socketPath)));
}

/**
 * Fetches one agent by pane ID or unique agent name (herdr agent.get).
 * Returns null when herdr reports the agent target is not found yet.
 */
export async function getAgent(
  target: string,
  socketPath = DEFAULT_SOCKET,
  timeoutMs = 5000,
): Promise<HerdrAgent | null> {
  try {
    const result = await herdrRequest<{ agent?: HerdrAgent }>("agent.get", { target }, socketPath, timeoutMs);
    return result.agent ? launchIdentity(result.agent,socketPath) : null;
  } catch (err) {
    if (err instanceof HerdrError && (err.code === "agent_not_found" || err.code === "pane_not_found" || err.code === "not_found")) {
      return null;
    }
    throw err;
  }
}

/**
 * Submits a prompt to the agent in a pane (text plus Enter as one ordered submission).
 * herdr refuses with code "agent_blocked" when the agent shows an approval or question dialog.
 * Success means the text was written, not that the agent started a turn.
 */
export async function promptAgent(paneId: string, text: string, socketPath = DEFAULT_SOCKET): Promise<void> {
  await herdrRequest("agent.prompt", { target: paneId, text }, socketPath, 10_000);
}

/** Pane IDs that exist now. */
export async function listPaneIds(socketPath = DEFAULT_SOCKET): Promise<Set<string>> {
  const result = await herdrRequest<{ panes: { pane_id: string }[] }>("pane.list", {}, socketPath);
  return new Set(listOf(result.panes, "pane.list").map((p) => p.pane_id));
}

/** Full pane info list, optionally scoped to one workspace (herdr pane.list). */
export async function listPanes(workspaceId: string | null = null, socketPath = DEFAULT_SOCKET): Promise<HerdrPane[]> {
  const params = workspaceId ? { workspace_id: workspaceId } : {};
  const result = await herdrRequest<{ panes: HerdrPane[] }>("pane.list", params, socketPath);
  return listOf(result.panes, "pane.list");
}

/** Fetches one pane by ID (herdr pane.get). Returns null when not found. */
export async function getPane(paneId: string, socketPath = DEFAULT_SOCKET, timeoutMs = 5000): Promise<HerdrPane | null> {
  try {
    const result = await herdrRequest<{ pane?: HerdrPane }>("pane.get", { pane_id: paneId }, socketPath, timeoutMs);
    return result.pane ?? null;
  } catch (err) {
    if (err instanceof HerdrError && (err.code === "pane_not_found" || err.code === "not_found")) {
      return null;
    }
    throw err;
  }
}

/** Fetches foreground process argv/cmdline for a pane (herdr pane.process_info). Returns null when unavailable. */
export async function getPaneProcessInfo(
  paneId: string,
  socketPath = DEFAULT_SOCKET,
  timeoutMs = 5000,
): Promise<HerdrProcessInfo | null> {
  try {
    const result = await herdrRequest<{ process_info?: HerdrProcessInfo }>(
      "pane.process_info",
      { pane_id: paneId },
      socketPath,
      timeoutMs,
    );
    return result.process_info ?? null;
  } catch (err) {
    if (err instanceof HerdrError && (err.code === "pane_not_found" || err.code === "not_found")) {
      return null;
    }
    throw err;
  }
}

/** Sends literal text to a pane (herdr pane.send_text). */
export async function sendPaneText(paneId: string, text: string, socketPath = DEFAULT_SOCKET): Promise<void> {
  await herdrRequest("pane.send_text", { pane_id: paneId, text }, socketPath);
}

/** Sends key presses to a pane (herdr pane.send_keys). */
export async function sendPaneKeys(paneId: string, keys: string[], socketPath = DEFAULT_SOCKET): Promise<void> {
  await herdrRequest("pane.send_keys", { pane_id: paneId, keys }, socketPath);
}

/** Lists tabs, optionally scoped to one workspace (herdr tab.list). */
export async function listTabs(workspaceId: string | null = null, socketPath = DEFAULT_SOCKET): Promise<HerdrTab[]> {
  const params = workspaceId ? { workspace_id: workspaceId } : {};
  const result = await herdrRequest<{ tabs: HerdrTab[] }>("tab.list", params, socketPath);
  return listOf(result.tabs, "tab.list");
}

/** Creates a tab in a workspace without stealing focus by default (herdr tab.create). `env` is set for its first pane's shell. */
export async function createTab(
  workspaceId: string | null,
  label: string | null = null,
  cwd: string | null = null,
  focus = false,
  socketPath = DEFAULT_SOCKET,
  env: Record<string, string> = {},
): Promise<{ tab: HerdrTab; root_pane: HerdrPane }> {
  return await herdrRequest<{ tab: HerdrTab; root_pane: HerdrPane }>(
    "tab.create",
    { workspace_id: workspaceId, label, cwd, focus, ...envField(env) },
    socketPath,
  );
}

/** Makes a pane the focused pane in herdr (it need not run an agent). */
export async function focusPane(paneId: string, socketPath = DEFAULT_SOCKET): Promise<void> {
  await herdrRequest("pane.focus", { pane_id: paneId }, socketPath);
}

/** Creates a workspace (returning workspace, tab, and root_pane), optionally unfocused (herdr workspace.create). */
export async function createWorkspace(
  cwd: string | null,
  label: string | null = null,
  focus = false,
  socketPath = DEFAULT_SOCKET,
): Promise<{ workspace: { workspace_id: string; label?: string | null }; tab: HerdrTab; root_pane: HerdrPane }> {
  return await herdrRequest<{ workspace: { workspace_id: string; label?: string | null }; tab: HerdrTab; root_pane: HerdrPane }>(
    "workspace.create",
    { cwd, label, focus },
    socketPath,
  );
}

/** Renames an existing tab (herdr tab.rename). */
export async function renameTab(
  tabId: string,
  label: string,
  socketPath = DEFAULT_SOCKET,
): Promise<void> {
  await herdrRequest("tab.rename", { tab_id: tabId, label }, socketPath);
}

/** Creates a workspace in cwd and returns its first pane. Focuses it by default. */
/** `env` is set for the pane's shell, so an agent started in it inherits it. Empty env sends no field. */
/** When `tabLabel` is provided, labels the workspace's initial tab (or creates a named tab if no tab ID was returned). */
export async function createWorkspacePane(
  cwd: string | null,
  label: string | null = null,
  socketPath = DEFAULT_SOCKET,
  env: Record<string, string> = {},
  tabLabel: string | null = null,
  focus = true,
): Promise<string> {
  const result = await herdrRequest<{
    workspace?: { workspace_id: string };
    tab?: { tab_id: string };
    root_pane: { pane_id: string };
  }>(
    "workspace.create",
    { cwd, label, focus, ...envField(env) },
    socketPath,
  );
  if (tabLabel) {
    if (result.tab?.tab_id) {
      await renameTab(result.tab.tab_id, tabLabel, socketPath);
    } else if (result.workspace?.workspace_id) {
      const created = await createTab(result.workspace.workspace_id, tabLabel, cwd, focus, socketPath, env);
      return created.root_pane.pane_id;
    } else {
      throw new HerdrError("missing_tab", `herdr workspace.create did not return a tab or workspace to label "${tabLabel}"`);
    }
  }
  return result.root_pane.pane_id;
}

export async function listWorkspaces(socketPath = DEFAULT_SOCKET): Promise<{ workspace_id: string; label?: string | null }[]> {
  const result = await herdrRequest<{ workspaces: { workspace_id: string; label?: string | null }[] }>("workspace.list", {}, socketPath);
  return listOf(result.workspaces, "workspace.list");
}

/** Splits a specific target pane (preserving focus when focus=false) and returns the new pane (herdr pane.split). */
export async function splitTargetPane(
  paneId: string,
  cwd: string | null = null,
  direction: "right" | "down" = "right",
  focus = false,
  socketPath = DEFAULT_SOCKET,
  env: Record<string, string> = {},
): Promise<HerdrPane> {
  const result = await herdrRequest<{ pane?: HerdrPane; pane_id?: string }>(
    "pane.split",
    { target_pane_id: paneId, direction, cwd, focus, ...envField(env) },
    socketPath,
  );
  const pane = result.pane ?? (result.pane_id ? ({ pane_id: result.pane_id } as HerdrPane) : undefined);
  if (!pane?.pane_id) throw new Error("herdr pane.split returned no pane ID");
  return pane;
}

export interface HerdrRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HerdrPaneLayout {
  area: HerdrRect;
  panes: { pane_id: string; rect: HerdrRect }[];
  splits: { id: string; direction: "right" | "down"; ratio: number; rect: HerdrRect }[];
}

/** Returns the split layout of the tab that holds paneId (herdr pane.layout). */
export async function paneLayout(paneId: string, socketPath = DEFAULT_SOCKET): Promise<HerdrPaneLayout> {
  const result = await herdrRequest<{ layout: HerdrPaneLayout }>("pane.layout", { pane_id: paneId }, socketPath);
  return result.layout;
}

/** Moves the split edge next to paneId by amount (a ratio delta) in direction (herdr pane.resize). */
export async function resizePane(
  paneId: string,
  direction: "left" | "right" | "up" | "down",
  amount: number,
  socketPath = DEFAULT_SOCKET,
): Promise<void> {
  await herdrRequest("pane.resize", { pane_id: paneId, direction, amount }, socketPath);
}

function envField(env: Record<string, string>): { env?: Record<string, string> } {
  return Object.keys(env).length > 0 ? { env } : {};
}

/** Splits a new focused pane in a workspace, in cwd, and returns its ID. `env` is set for the pane's shell. */
export async function splitPaneIn(
  workspaceId: string,
  cwd: string | null,
  socketPath = DEFAULT_SOCKET,
  env: Record<string, string> = {},
): Promise<string> {
  const result = await herdrRequest<{ pane?: { pane_id: string }; pane_id?: string }>(
    "pane.split",
    { workspace_id: workspaceId, direction: "right", cwd, focus: true, ...envField(env) },
    socketPath,
  );
  const id = result.pane?.pane_id ?? result.pane_id;
  if (!id) throw new Error("herdr pane.split returned no pane ID");
  return id;
}

export const READY_TIMEOUT_MS = 60_000;
export const READY_POLL_MS = 250;

export interface WaitReadyOptions {
  expectedKind: string;
  expectedName?: string;
  socketPath?: string;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  getAgent?: (target: string, socketPath: string, timeoutMs?: number) => Promise<HerdrAgent | null>;
}

/**
 * Polls `herdr agent.get` until the intended pane/agent reports `interactive_ready: true`
 * (and is not `launch_pending`), or throws a clear HerdrError on mismatch or timeout.
 */
export async function waitForAgentReady(paneId: string, opts: WaitReadyOptions): Promise<HerdrAgent> {
  const timeoutMs = opts.timeoutMs ?? READY_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? READY_POLL_MS;
  const now = opts.now ?? Date.now;
  const wait = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const fetchAgent = opts.getAgent ?? getAgent;
  const socket = opts.socketPath ?? DEFAULT_SOCKET;
  const deadline = now() + timeoutMs;

  while (true) {
    const remaining = Math.max(1, deadline - now());
    let agent: HerdrAgent | null = null;
    try {
      agent = await fetchAgent(paneId, socket, Math.min(5000, remaining));
    } catch (err) {
      if (!(err instanceof HerdrError && err.code === "timeout") || now() >= deadline) {
        throw err;
      }
    }

    if (agent && agent.pane_id === paneId) {
      if (agent.launch_pending !== true && agent.agent && agent.agent !== opts.expectedKind) {
        throw new HerdrError("unexpected_agent", `pane ${paneId} runs ${agent.agent} instead of ${opts.expectedKind}`);
      }
      if (agent.launch_pending !== true && opts.expectedName && agent.name && agent.name !== opts.expectedName) {
        throw new HerdrError("unexpected_agent", `pane ${paneId} runs agent "${agent.name}" instead of "${opts.expectedName}"`);
      }
      if (agent.agent === opts.expectedKind && agent.interactive_ready === true && agent.launch_pending !== true) {
        return agent;
      }
    }

    if (now() >= deadline) {
      const state = agent
        ? `agent=${agent.agent ?? "none"}, status=${agent.agent_status}, interactive_ready=${String(agent.interactive_ready)}, launch_pending=${String(agent.launch_pending)}`
        : "no agent found";
      throw new HerdrError(
        "timeout",
        `agent ${opts.expectedName ?? opts.expectedKind} in ${paneId} did not become interactive_ready within ${timeoutMs} ms (${state})`,
      );
    }

    await wait(Math.min(pollMs, Math.max(1, deadline - now())));
  }
}

/** A herdr launch name is lowercase ASCII; the workstream keeps its display name. */
export function roleAgentName(role: "coord", label: string): string {
  const slug = label.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  return `${role}-${slug || "ws"}`;
}

/**
 * Starts a supported agent in a pane that is at its shell prompt (herdr agent.start), with extra
 * agent arguments, and waits until herdr detects it ready.
 */
export async function startAgent(
  paneId: string,
  name: string,
  kind: string,
  args: string[],
  socketPath = DEFAULT_SOCKET,
): Promise<void> {
  await herdrRequest("agent.start", { name, kind, pane_id: paneId, args, timeout_ms: 30_000 }, socketPath, 35_000);
}

/** A newly allocated pane can still be initializing its shell. Herdr rejects agent.start before
 * launching in that case. Any other failure, including a timeout after launch, must propagate. */
export async function startInFreshShell(launch: () => Promise<void>): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      await launch();
      return;
    } catch (err) {
      if (!(err instanceof HerdrError) || err.code !== "agent_pane_busy" || Date.now() >= deadline) throw err;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
}

const SHELL_PROGRAMS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "ash", "nu", "elvish", "xonsh", "pwsh"]);

function isShellProgram(program: string): boolean {
  const base = (program.split("/").pop() ?? program).replace(/^-+/, "").toLowerCase();
  return SHELL_PROGRAMS.has(base);
}

/** True only when foreground process info was readable AND only idle shell(s) occupy the foreground. Fails closed on null or busy commands (e.g. editors). */
export function isKnownBareShell(programs: string[] | null): boolean {
  return programs !== null && programs.length > 0 && programs.every((p) => isShellProgram(p));
}

export function foregroundProgramNames(info: HerdrProcessInfo | null): string[] | null {
  return info?.foreground_processes?.map((p) => p.argv?.[0] ?? p.name) ?? null;
}

export interface ResetPaneOptions {
  gracefulOnly?: boolean;
  /** Verify provider-specific identity immediately before sending input. */
  verifyOccupant?: (pane: HerdrPane, agent: HerdrAgent | null) => Promise<void>;
  onExitAttempt?: () => void | Promise<void>;
  socketPath?: string;
  timeoutMs?: number;
  pollMs?: number;
  expectedKind?: string | null;
  expectedSessionId?: string | null;
  expectedName?: string | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  getPane?: (paneId: string, socketPath: string, timeoutMs?: number) => Promise<HerdrPane | null>;
  getAgent?: (target: string, socketPath: string, timeoutMs?: number) => Promise<HerdrAgent | null>;
  getPaneProcessInfo?: (paneId: string, socketPath: string, timeoutMs?: number) => Promise<HerdrProcessInfo | null>;
  sendPaneText?: (paneId: string, text: string, socketPath: string) => Promise<void>;
  sendPaneKeys?: (paneId: string, keys: string[], socketPath: string) => Promise<void>;
}

function agentProgramKind(program: string): string | null {
  const base = program.split("/").pop()?.toLowerCase();
  if (base === "agy-cli" || base === "antigravity") return "agy";
  return base === "agy" || base === "claude" || base === "codex" ? base : null;
}

/** A missing process sample or a mix of the exiting CLI and shells can settle on the next poll. */
export function canWaitForAgentExit(programs: string[] | null, kind: string): boolean {
  return !programs || programs.every((p) => isShellProgram(p) || agentProgramKind(p) === kind);
}

function isAgentProcess(p: HerdrForegroundProcess): boolean {
  return agentProgramKind(p.argv?.[0] ?? p.name) !== null;
}

/** Exit the verified agent, then wait for the terminal to return to its shell. */
export async function resetPaneToShell(paneId: string, opts: ResetPaneOptions = {}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const pollMs = opts.pollMs ?? 200;
  const now = opts.now ?? Date.now;
  const wait = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const fetchPane = opts.getPane ?? getPane;
  const fetchAgent = opts.getAgent;
  const fetchProc = opts.getPaneProcessInfo;
  const sendText = opts.sendPaneText ?? sendPaneText;
  const sendKeys = opts.sendPaneKeys ?? sendPaneKeys;
  const socket = opts.socketPath ?? DEFAULT_SOCKET;

  let lockedKind = opts.expectedKind ?? null;
  let lockedSession = opts.expectedSessionId ?? null;
  let lockedName = opts.expectedName ?? null;
  let lockedPids: Set<number> | null = null;

  const inspectAndVerify = async (isInitial: boolean): Promise<"agent" | "exiting" | "unknown" | "shell"> => {
    const pane = await fetchPane(paneId, socket, 5000);
    if (!pane) throw new HerdrError("pane_not_found", `pane ${paneId} ${isInitial ? "does not exist" : "closed while resetting"}`);

    let liveAgent: HerdrAgent | null = null;
    try {
      if (fetchAgent) liveAgent = await fetchAgent(paneId, socket, 5000);
    } catch (err) {
      if (opts.verifyOccupant) {
        if (isInitial) throw err;
        return "unknown"; // Retry the full inspection before sending another key.
      }
    }
    const activeKind = liveAgent?.agent ?? pane.agent;

    const status = liveAgent?.agent_status ?? pane.agent_status;
    if (activeKind && status === "blocked") {
      throw new HerdrError("agent_blocked", `pane ${paneId} is blocked at an approval or question; refusing to type keys`);
    }
    if (activeKind && isInitial && status !== "idle" && status !== "done") {
      throw new HerdrError("agent_busy", `pane ${paneId} is ${status}, not available to reset`);
    }

    if (lockedKind && activeKind && activeKind !== lockedKind) {
      throw new HerdrError("occupant_changed", `pane ${paneId} occupant changed from ${lockedKind} to ${activeKind}`);
    }
    const liveSession = liveAgent?.agent_session?.value ?? pane.agent_session?.value ?? null;
    if (activeKind && lockedSession && liveSession && liveSession !== lockedSession) {
      throw new HerdrError("occupant_changed", `pane ${paneId} session changed from ${lockedSession} to ${liveSession}`);
    }
    const liveName = liveAgent?.name ?? null;
    if (lockedName && liveName && liveName !== lockedName) {
      throw new HerdrError("occupant_changed", `pane ${paneId} agent name changed from ${lockedName} to ${liveName}`);
    }

    const unlisted = opts.verifyOccupant && ((fetchAgent && !liveAgent?.agent) || !pane.agent);
    if (!activeKind || unlisted) {
      if (opts.verifyOccupant && isInitial) throw new HerdrError("occupant_changed", `no coordinator in ${paneId}`);
      const info = fetchProc ? await fetchProc(paneId, socket, 5000).catch(() => null) : null;
      const remaining = info?.foreground_processes?.filter(isAgentProcess) ?? [];
      if (opts.verifyOccupant) {
        // Herdr may unlist the CLI before it releases the terminal. A shell PID shared by both
        // samples does not identify the CLI. Check every remaining agent PID against the original.
        if (remaining.some((p) => !lockedPids?.has(p.pid))) {
          throw new HerdrError("occupant_changed", `pane ${paneId} foreground agent changed during exit`);
        }
        const programs = foregroundProgramNames(info);
        if (isKnownBareShell(programs)) return "shell";
        if (!lockedKind || !canWaitForAgentExit(programs, lockedKind)) {
          throw new HerdrError("agent_pane_busy", `cannot confirm an idle shell in ${paneId}`);
        }
        return "exiting";
      }
      return remaining.length ? "agent" : "shell";
    }

    if (fetchProc) {
      const info = await fetchProc(paneId, socket, 5000).catch(() => null);
      const procs = info?.foreground_processes ?? [];
      const agentProcesses = procs.filter(isAgentProcess);
      // Pane metadata can lag behind a provider switch, even when the CLI keeps its PID.
      if (opts.verifyOccupant && agentProcesses.some((p) => agentProgramKind(p.argv?.[0] ?? p.name) !== activeKind)) {
        throw new HerdrError("occupant_changed", `foreground agent in ${paneId} does not match ${activeKind}`);
      }
      if (opts.verifyOccupant && isInitial && !agentProcesses.length) {
        throw new HerdrError("occupant_changed", `no coordinator process in the foreground of ${paneId}`);
      }
      // After /exit the agent quits to the shell while herdr may still report the agent for a moment.
      // A foreground with only non-agent processes (the shell) means the reset worked, not a new occupant.
      if (!isInitial && procs.length > 0 && !agentProcesses.length) {
        if (opts.verifyOccupant && !isKnownBareShell(foregroundProgramNames(info))) {
          throw new HerdrError("agent_pane_busy", `foreground in ${paneId} is not an idle shell`);
        }
        return "shell";
      }
      if (opts.verifyOccupant && !procs.length) return "unknown";
      const tracked = opts.verifyOccupant ? agentProcesses : procs;
      const pids = new Set(tracked.map((p) => p.pid));
      if (isInitial && pids.size > 0) {
        lockedPids = pids;
      } else if (!isInitial && lockedPids && lockedPids.size > 0 && pids.size > 0) {
        const sameProcess = opts.verifyOccupant
          ? [...pids].every((pid) => lockedPids!.has(pid))
          : [...pids].some((pid) => lockedPids!.has(pid));
        if (!sameProcess) {
          throw new HerdrError("occupant_changed", `pane ${paneId} foreground process changed during reset`);
        }
      }
    }

    await opts.verifyOccupant?.(pane, liveAgent);
    if (isInitial) {
      lockedKind = lockedKind ?? activeKind;
      if (!opts.verifyOccupant) lockedSession = lockedSession ?? liveSession;
      lockedName = lockedName ?? liveName;
    }

    return "agent";
  };

  const initial = await inspectAndVerify(true);
  if (initial === "shell") return;

  await opts.onExitAttempt?.();
  await sendText(paneId, "/exit", socket);
  // Codex coalesces an immediate Enter with the pasted text.
  if (opts.gracefulOnly && lockedKind==="codex") await wait(600);
  const deadline = now() + timeoutMs;
  let enteredAt: number | null = null;
  let sentCtrlC = false;
  let sentCtrlD = false;

  while (true) {
    const check = await inspectAndVerify(false);
    if (check === "shell") return;
    if (now() >= deadline) {
      throw new HerdrError(
        "timeout",
        `pane ${paneId} has not returned to its shell after ${timeoutMs} ms; could not reset to shell`,
      );
    }

    if (check === "agent" && enteredAt === null) {
      await sendKeys(paneId, ["enter"], socket);
      enteredAt = now();
      continue;
    }

    const elapsed = enteredAt === null ? 0 : now() - enteredAt;
    if (!opts.gracefulOnly && check === "agent" && !sentCtrlC && elapsed >= Math.min(3000, timeoutMs / 3)) {
      sentCtrlC = true;
      await sendKeys(paneId, ["ctrl+c", "ctrl+c"], socket).catch(() => undefined);
    } else if (!opts.gracefulOnly && check === "agent" && !sentCtrlD && elapsed >= Math.min(6000, (timeoutMs * 2) / 3)) {
      sentCtrlD = true;
      await sendKeys(paneId, ["ctrl+d"], socket).catch(() => undefined);
    }

    await wait(Math.min(pollMs, Math.max(1, deadline - now())));
  }
}

/** Makes the agent's pane the focused pane in herdr. */
export async function focusAgent(paneId: string, socketPath = DEFAULT_SOCKET): Promise<void> {
  await herdrRequest("agent.focus", { target: paneId }, socketPath);
}

/** Recent terminal output of an agent, with soft wraps joined and ANSI codes removed. */
export async function readAgent(paneId: string, lines: number, socketPath = DEFAULT_SOCKET): Promise<string> {
  const result = await herdrRequest<{ read?: { text?: string }; text?: string }>(
    "agent.read",
    // The socket API spells it recent_unwrapped; the CLI flag is --source recent-unwrapped.
    { target: paneId, source: "recent_unwrapped", lines, strip_ansi: true },
    socketPath,
  );
  return result.read?.text ?? result.text ?? "";
}

/** The current viewport, including the composer's contents. Excludes old prompts in scrollback. */
export async function readWorkerScreen(paneId: string, socketPath = DEFAULT_SOCKET): Promise<string> {
  const result = await herdrRequest<{ read?: { text?: string }; text?: string }>(
    "agent.read", { target: paneId, source: "visible", strip_ansi: true }, socketPath,
  );
  return result.read?.text ?? result.text ?? "";
}

/** The current viewport with ANSI styling kept, so a dim suggestion can be told apart from a typed draft. */
export async function readWorkerScreenAnsi(paneId: string, socketPath = DEFAULT_SOCKET): Promise<string> {
  const result = await herdrRequest<{ read?: { text?: string }; text?: string }>(
    "agent.read", { target: paneId, source: "visible", format: "ansi" }, socketPath,
  );
  return result.read?.text ?? result.text ?? "";
}

/** Metadata source name for tokens the manager writes on herdr panes. */
export const METADATA_SOURCE = "agent-manager";

/**
 * Writes display tokens on a pane (shown in the herdr TUI). A null value removes that token.
 * Token names must match [A-Za-z0-9_-]{1,32}; at most 16 per report.
 */
export async function reportPaneTokens(
  paneId: string,
  tokens: Record<string, string | null>,
  socketPath = DEFAULT_SOCKET,
): Promise<void> {
  await herdrRequest("pane.report_metadata", { pane_id: paneId, source: METADATA_SOURCE, tokens }, socketPath);
}

// Global pane events. pane.agent_status_changed needs a pane_id, so it is added per pane.
const GLOBAL_SUBSCRIPTIONS = [
  "pane.created",
  "pane.closed",
  "pane.updated",
  "pane.exited",
  "pane.moved",
  "pane.agent_detected",
] as const;

/**
 * Keeps one subscription connection open and emits "change" when herdr reports
 * any pane event. Call setPanes() when the set of agent panes changes, so that
 * per-pane status events are included. Reconnects with backoff.
 */
export class HerdrWatcher extends EventEmitter {
  private sock: net.Socket | null = null;
  private panes: string[] = [];
  private retryMs = 500;
  private stopped = false;
  private readonly socketPath: string;

  constructor(socketPath = DEFAULT_SOCKET) {
    super();
    this.socketPath = socketPath;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.sock?.destroy();
    this.sock = null;
  }

  setPanes(paneIds: string[]): void {
    const sorted = [...paneIds].sort();
    if (sorted.join(",") === this.panes.join(",")) return;
    this.panes = sorted;
    // Resubscribe with the new pane list.
    this.sock?.destroy();
  }

  private connect(): void {
    if (this.stopped) return;
    const sock = net.createConnection(this.socketPath);
    this.sock = sock;
    const splitter = new LineSplitter();
    sock.setEncoding("utf8");
    sock.on("connect", () => {
      const subscriptions = [
        ...GLOBAL_SUBSCRIPTIONS.map((type) => ({ type })),
        ...this.panes.map((pane_id) => ({ type: "pane.agent_status_changed", pane_id })),
      ];
      sock.write(JSON.stringify({ id: "am-watch", method: "events.subscribe", params: { subscriptions } }) + "\n");
    });
    sock.on("data", (chunk: string) => {
      for (const line of splitter.push(chunk)) {
        let msg: HerdrMessage;
        try {
          msg = parseMessage(line, "events.subscribe");
        } catch (err) {
          // Events can be lost now. Drop the connection, and "close" subscribes again with the usual delay.
          this.emit("error", err);
          sock.destroy();
          return;
        }
        if (msg.id === "am-watch") {
          if (msg.error) this.emit("error", new Error(msg.error.message));
          else this.retryMs = 500;
          continue;
        }
        this.emit("change");
      }
    });
    sock.on("error", (err) => this.emit("error", err));
    sock.on("close", () => {
      if (this.sock === sock) this.sock = null;
      if (this.stopped) return;
      const delay = this.retryMs;
      this.retryMs = Math.min(this.retryMs * 2, 10_000);
      setTimeout(() => this.connect(), delay);
    });
  }
}
