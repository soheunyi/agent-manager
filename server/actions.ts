// Agent actions recorded by the manager: current task, messages, and handoffs of workers.
// Delivery reuses herdr (agent.prompt), one attempt, no other route. The tree changes only on an
// explicit, delivered handoff; a failed delivery is logged and the old parent stays.

import { ideaWake } from "./ideaWake.ts";
import type { AgyNoticeStatus } from "./agyWake.ts";
import { noticeInProgress, offerAgyNotice, sendHeldCodexNotice, trackUnwritten, unwrittenNotices } from "./claudeReconnect.ts";
import type { AgentView, HandoffRequest, IdeaView, ProviderUsage, SendRequest, TaskRequest, WorkstreamView } from "../shared/types.ts";
import { dropSuperseded, nearestWorkstream } from "../shared/following.ts";
import { placeIndex } from "../shared/places.ts";
import { CODEX_THREAD_PREFIX, resolveCodexThread } from "./codexThreads.ts";
import {
  DispatchError,
  WORKER_KINDS,
  type WorkerKind,
  dispatchRegistryOf,
  type DispatchActionOutput,
  type DispatchFollowUp,
  type DispatchRequest,
} from "./dispatch.ts";
import { healthReport } from "./health.ts";
import { HerdrError } from "./herdr.ts";
import { MAX_TASK, RegistryError, type MessageRow, type ParentChangeRow, type Registry, type TaskRow } from "./registry.ts";
import { livePaneOf, locationOf, STOPPED_KEY } from "./snapshot.ts";
import { isReviewProject } from "./reviewProject.ts";

export const MAX_MESSAGE = 20_000;

export interface ActionContext {
  localTrial?: { workstream:string; members?:readonly {workstream:string}[] };
  workerRouting?(ws: WorkstreamView): WorkstreamView["workerRouting"];
  registry: Registry;
  /** Agents in the current snapshot (with registry IDs). */
  agents: AgentView[];
  /** Agent id -> effective parent id, for cycle checks. */
  parentOf: Map<string, string | null>;
  /** Sends text to a herdr pane (herdr agent.prompt). */
  prompt: (paneId: string, text: string) => Promise<void>;
  sendCodexDirect?: (threadId: string, text: string) => Promise<boolean>;
  queueCodexNotice?: (threadId: string, messageId: number) => Promise<void>;
  /** Runs a queued notice in a closed Codex Desktop chat (see wakeForUser). True when Codex was asked to. */
  wakeClosedCodexChat?: (threadId: string, messageId: number) => Promise<boolean>;
  /** Fresh transcript evidence for this Codex chat, read again while waiting for inbox pickup. */
  isCodexTurnInProgress?: (threadId: string) => boolean;
  /** Resolves with the receiving Claude CLI session ID when it knows it. */
  sendClaudeNotice?: (hostId: string, cliId: string | null, messageId: number) => Promise<string | void>;
  /** True when the notice shows up in the receiver's transcript (see desktopNotice.ts). */
  confirmClaudeNotice?: (cliSessionId: string, messageId: number) => Promise<boolean>;
  /** Offers a pointer wake to the opt-in Antigravity Desktop sidecar when one is connected. */
  sendAgyNotice?: (conversationId: string, messageId: number) => Promise<AgyNoticeStatus>;
  now: () => number;
  /** Subscription usage per provider (server/usage.ts); passed through by op:"health". */
  usage?: ProviderUsage[];
  /**
   * The agent kind herdr lists in a pane right now, or null when it lists none (for example an agent that
   * crashed to a bare shell). Checked just before typing, so text never lands in a shell. Optional in tests.
   */
  liveAgentKind?: (paneId: string) => Promise<string | null>;
  /**
   * The live agent session ID herdr lists in a pane right now, or null when herdr lists none.
   * Checked alongside liveAgentKind before router delivery so a same-kind pane replacement after snapshot
   * cannot receive a message meant for a different session. Optional in tests.
   */
  liveAgentSession?: (paneId: string) => Promise<string | null>;
  /** Workstreams in the current snapshot (for the idea map). */
  workstreams?: WorkstreamView[];
  /** Live-snapshot-scoped pane ID -> launch argv/command map for op:"health" resume matching. */
  launchArgsByPane?: ReadonlyMap<string, string | readonly string[]>;
  /**
   * True when config/worker-defaults.json sets executor models. A requested `model` is then ignored
   * and the tier's model is used, keeping worker selection current.
   */
  tierDefaultsConfigured?: boolean;
  /** Server dispatch handler for `ideaAction(..., { op: "dispatch" })`. */
  dispatchWorker?: (input: {
    actor: AgentView;
    workstream: WorkstreamView;
    nodeId: string;
    request: DispatchRequest;
  }) => Promise<DispatchActionOutput>;
  /** Queued work for reconciliation before issuing an independent review's fix request. */
  queuedReviewWork?: (workstream: string) => readonly { label: string; brief: string; at: number }[];
  /** Dispatches still waiting in the workstream's queue (for op:"health"). */
  dispatchQueue?: (workstream: string) => readonly { id: string; label: string; idea: string; enqueuedAt: number; reason: string | null }[];
  /** Removes a queued dispatch by ID; throws DispatchError when it is unknown or already started. */
  cancelQueuedDispatch?: (workstream: string, id: string) => { id: string; label: string; idea: string };
  /** True when `agentId` is an active server-dispatched worker. */
  isDispatchedWorker?: (agentId: string) => boolean;
  /** Called when `op:"assign"` links a worker that server dispatch did not start (to alert Main once). */
  onHandStartedAssign?: (input: {
    ws: WorkstreamView;
    actor: AgentView;
    agent: AgentView;
    ideaId: string;
    label: string | null;
    now: number;
  }) => void;
  /**
   * When set, a message to a desktop thread sends no wake notice if an earlier wake to that thread, sent at
   * most this many ms ago, succeeded and its message is still unread: that wake's inbox read also delivers
   * this message. The live server sets it; unset (as in most tests), every message sends its own wake.
   */
  wakeCoalesceMs?: number;
}

/** Finds an agent by manager ID, snapshot key (`<product>:<session>`, `pane:<id>`, app key), herdr pane ID, or `codex-thread:<Codex thread ID>`. */
export function resolveAgentRef(ref: unknown, agents: AgentView[]): AgentView | null {
  if (typeof ref !== "string" || !ref) return null;
  if (ref.startsWith(CODEX_THREAD_PREFIX)) {
    const m = resolveCodexThread(ref.slice(CODEX_THREAD_PREFIX.length), agents);
    return "agent" in m ? m.agent : null;
  }
  return (
    agents.find((a) => a.id === ref) ??
    agents.find((a) => a.key === ref) ??
    // `wake` lists a stopped record as `herdr-stopped:<record id>`, even when its snapshot key is `<product>:<session>`.
    (ref.length > STOPPED_KEY.length && ref.startsWith(STOPPED_KEY) ? agents.find((a) => a.stopped && a.id === ref.slice(STOPPED_KEY.length)) : undefined) ??
    agents.find((a) => livePaneOf(a) === ref) ??
    (ref.startsWith("pane:") ? agents.find((a) => livePaneOf(a) === ref.slice("pane:".length)) : undefined) ??
    null
  );
}

function stoppedByPane(pane: string, agents: AgentView[]): AgentView | undefined {
  const m = agents.filter((a) => a.id && a.stopped?.paneId === pane);
  return m.length === 1 ? m[0] : undefined;
}

function need(ref: unknown, agents: AgentView[], what: string, fallback?: typeof stoppedByPane): AgentView {
  const a = resolveAgentRef(ref, agents) ?? (typeof ref === "string" && ref ? fallback?.(ref, agents) : undefined);
  if (!a || !a.id) {
    if (typeof ref === "string" && ref.startsWith(CODEX_THREAD_PREFIX)) {
      const m = resolveCodexThread(ref.slice(CODEX_THREAD_PREFIX.length), agents);
      if ("error" in m) throw new RegistryError(404, `${what}: ${m.error}`);
    }
    throw new RegistryError(404, `${what} is not in the current snapshot: ${String(ref)}`);
  }
  return a;
}

function deliveryError(err: unknown): string {
  const code = err instanceof HerdrError ? err.code : "";
  if (code === "agent_blocked") return "the recipient is waiting at an approval or question";
  if (code === "timeout") return "herdr timed out; the text may still have been delivered";
  return err instanceof Error ? err.message : String(err);
}

/** Records an agent's current task. */
export function setTask(ctx: ActionContext, body: Partial<TaskRequest>): TaskRow {
  const agent = need(body.agent, ctx.agents, "agent");
  if (typeof body.task !== "string") throw new RegistryError(400, "task must be a string");
  if (body.task.trim().length > MAX_TASK) throw new RegistryError(400, `task must be at most ${MAX_TASK} characters`);
  return ctx.registry.setTask(agent.id, body.task, agent.id, ctx.now());
}

function serverManaged(ctx:ActionContext, ws:string|undefined) {
  return !!ws && (ctx.localTrial?.workstream===ws || ctx.localTrial?.members?.some(m=>m.workstream===ws));
}

function parked(ctx:ActionContext, agent:string|undefined) {
  return !!agent && !!ctx.workstreams?.some(w=>w.coordinatorId===agent && serverManaged(ctx,w.id));
}

/** One delivery attempt routed by location, logged with sender, recipient, time, text and outcome. */
async function deliver(ctx: ActionContext, from: AgentView | null, to: AgentView, text: string): Promise<MessageRow> {
  if (parked(ctx,to.id))
    throw new RegistryError(409,"This retired session is parked and cannot receive work.");
  const base = { from_agent_id: from?.id ?? null, to_agent_id: to.id, text, via: "am" as const };
  const loc = locationOf(to);
  if (loc.kind === "app") {
    if (loc.source === "codex-app" && to.app && ctx.sendCodexDirect) {
      const sender = from ? `Agent Manager message from ${from.key}` : "Agent Manager";
      let submitted: boolean;
      try {
        submitted = await ctx.sendCodexDirect(to.app.id, `[${sender}]\n${text}`);
      } catch (err) {
        return ctx.registry.logMessage({ ...base, sent_at: ctx.now(), outcome: "error", error: deliveryError(err) });
      }
      if (submitted) return ctx.registry.logMessage({ ...base, sent_at: ctx.now(), outcome: "submitted", error: null });
    }
    // Desktop-app threads: queue it. The thread picks it up the next time it runs (its prompt hook adds
    // it to the agent's context, or the skill's inbox call).
    return ctx.registry.logMessage({
      ...base,
      sent_at: ctx.now(),
      outcome: "queued",
      error: null,
    });
  }
  if (loc.kind !== "herdr") {
    return ctx.registry.logMessage({
      ...base,
      sent_at: ctx.now(),
      outcome: "error",
      error: to.stopped
        ? "the recipient has stopped (herdr no longer lists it); resume it with Open first"
        : "no herdr route to this agent",
    });
  }
  if (to.status === "stopped") {
    return ctx.registry.logMessage({
      ...base, sent_at: ctx.now(), outcome: "error",
      error: "the pane is read-only",
    });
  }
  const paneId = loc.paneId;
  if (ctx.liveAgentKind) {
    const kind = await ctx.liveAgentKind(paneId).catch(() => null);
    if (kind === null || kind === "unknown" || kind !== to.kind) {
      return ctx.registry.logMessage({
        ...base,
        sent_at: ctx.now(),
        outcome: "error",
        error:
          kind === null || kind === "unknown"
            ? `no running agent in ${paneId} (herdr lists none; it may have crashed to a shell); nothing was sent`
            : `${paneId} now runs a different agent (${kind}); nothing was sent`,
      });
    }
  }
  try {
    await ctx.prompt(paneId, text);
    return ctx.registry.logMessage({ ...base, sent_at: ctx.now(), outcome: "submitted", error: null });
  } catch (err) {
    return ctx.registry.logMessage({ ...base, sent_at: ctx.now(), outcome: "error", error: deliveryError(err) });
  }
}

type SendResult = MessageRow & {
  codexNotice?: "queued" | "unconfirmed";
  /** "delivered": seen in the receiver's transcript; "written": sent, no check made; "unconfirmed": not seen. */
  claudeNotice?: "written" | "delivered" | "unconfirmed";
  /** "sent": sidecar reported exit code 0; "unconfirmed": failed or lost result; "unavailable": no open sidecar or ineligible. */
  agyNotice?: AgyNoticeStatus;
  noticeError?: string;
  /** No wake notice was sent: the wake for this earlier message ID is still pending and also delivers this one. */
  wakeCoalescedWith?: number;
};

/** Recipient agent ID -> the last successful wake notice (message ID, time), per registry. */
const pendingWakes = new WeakMap<Registry, Map<string, { messageId: number; at: number }>>();

function wakesOf(registry: Registry): Map<string, { messageId: number; at: number }> {
  let m = pendingWakes.get(registry);
  if (!m) pendingWakes.set(registry, (m = new Map()));
  return m;
}

/** The message ID whose wake notice is still pending for `toId`, or null (see ActionContext.wakeCoalesceMs). */
function pendingWakeFor(ctx: ActionContext, toId: string, now: number): number | null {
  if (!ctx.wakeCoalesceMs) return null;
  const w = wakesOf(ctx.registry).get(toId);
  if (!w || now - w.at > ctx.wakeCoalesceMs) return null;
  // Read means the woken turn already took its inbox; a new message then needs its own wake.
  return ctx.registry.inbox(toId).some((m) => m.id === w.messageId) ? w.messageId : null;
}

/** Persist the payload before notifying the app. Only the manager inbox contains the payload,
 * so a delayed notice and a user prompt cannot deliver the same message twice. */
export async function sendMessage(ctx: ActionContext, body: Partial<SendRequest>): Promise<SendResult> {
  const from = need(body.from, ctx.agents, "sender");
  const to = need(body.to, ctx.agents, "recipient");
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text || text.length > MAX_MESSAGE) throw new RegistryError(400, `text must be 1 to ${MAX_MESSAGE} characters`);
  const message = await deliver(ctx, from, to, text);
  if(message.outcome==="queued" && to.source==="codex-app" && to.app){
    const queue=ideaWake(ctx,from.id,to.id,to.app.id);
    if(queue)return wakeAfterQueue({...ctx,queueCodexNotice:queue},to,message);
  }
  return wakeAfterQueue(ctx, to, message, true);
}

/**
 * Sends one notice to each chat that is reachable again and still has unread messages whose notice was never
 * sent. The notice names the newest one; the chat then reads its whole inbox. `idle` answers for Claude and
 * `agyIdle` for Antigravity. A Codex chat waits here only when the server stopped before it queued the notice.
 */
export async function noticeReturnedClaudeChats(
  ctx: ActionContext,
  idle: (hostId: string, cliId: string) => Promise<boolean>,
  agyIdle: (conversationId: string) => boolean = () => false,
): Promise<void> {
  const waiting = unwrittenNotices(ctx.registry);
  const newestUnread = (agentId: string) =>
    ctx.registry.inbox(agentId).filter((m) => waiting.get(agentId)?.has(m.id)).at(-1);
  for (const agentId of [...waiting.keys()]) {
    if (!newestUnread(agentId)) {
      waiting.delete(agentId);
      continue;
    }
    const to = ctx.agents.find((a) => a.id === agentId);
    if (!to?.app || to.stopped) continue;
    const { id: chat, cliSessionId } = to.app;
    const reachable = to.source === "claude-app" ? !!cliSessionId && await idle(chat, cliSessionId)
      : to.source === "agy-app" ? agyIdle(chat)
      : to.source === "codex-app";
    if (!reachable) continue;
    // Check again after the await: another notice may be in progress, or the user may have prompted the
    // chat, which delivers the inbox.
    if (noticeInProgress(ctx.registry, agentId)) continue;
    const message = newestUnread(agentId);
    if (message) await wakeAfterQueue(ctx, to, message, true);
  }
}

/**
 * A message from the Agent Manager itself (from = null, via "am"), for alerts to a workstream's Main
 * thread: a worker needs the user. Queued and woken like any message to a thread.
 */
export async function managerMessage(ctx: ActionContext, to: AgentView, text: string): Promise<SendResult> {
  return wakeAfterQueue(ctx, to, await deliver(ctx, null, to, text));
}

/** After a message is queued for a desktop-app thread, sends the app's wake notice (pointer only).
 * `rememberUnwritten` lets noticeReturnedClaudeChats try again if this notice is never written. */
export async function wakeAfterQueue(ctx: ActionContext, to: AgentView, message: MessageRow, rememberUnwritten = false): Promise<SendResult> {
  const loc = locationOf(to);
  if (message.outcome !== "queued" || loc.kind !== "app" || !to.app) return message;
  const claude = loc.source === "claude-app" && ctx.sendClaudeNotice;
  const codex = loc.source === "codex-app" && ctx.queueCodexNotice;
  const agy = loc.source === "agy-app" && ctx.sendAgyNotice;
  if (!claude && !codex && !agy) return message;
  const now = ctx.now();
  const pending = pendingWakeFor(ctx, message.to_agent_id, now);
  if (pending !== null) return { ...message, wakeCoalescedWith: pending };
  // Claim the wake before the await, so a message sent meanwhile coalesces into it; release it on failure.
  const wakes = wakesOf(ctx.registry);
  const claim = { messageId: message.id, at: now };
  if (ctx.wakeCoalesceMs) wakes.set(message.to_agent_id, claim);
  const result = await sendWake(ctx, to.app, claude ? "claude" : codex ? "codex" : "agy", message, rememberUnwritten);
  const failed =
    result.claudeNotice === "unconfirmed" ||
    result.codexNotice === "unconfirmed" ||
    result.agyNotice === "unconfirmed" ||
    result.agyNotice === "unavailable";
  if (failed && wakes.get(message.to_agent_id) === claim) wakes.delete(message.to_agent_id);
  return result;
}

const CODEX_INBOX_GRACE_MS = 15_000;
const CODEX_INBOX_RECHECK_MS = 500;

/** True if a fallback wake was submitted. An active chat can take the inbox at its next tool hook. */
export async function wakeCodexInbox(ctx: ActionContext, threadId: string, messageId: number, rememberUnwritten: boolean): Promise<boolean> {
  const pickedUp = () => ctx.registry.message(messageId)?.read_at != null;
  const wait = async () => {
    const deadline = performance.now() + CODEX_INBOX_GRACE_MS;
    let remaining = CODEX_INBOX_GRACE_MS;
    while (remaining > 0 && ctx.isCodexTurnInProgress?.(threadId) && !pickedUp()) {
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(remaining, CODEX_INBOX_RECHECK_MS)));
      remaining = deadline - performance.now();
    }
    // Once Codex accepts a queue prompt it may appear after the chat reads the inbox.
    return !pickedUp();
  };
  const send = async () => { await ctx.queueCodexNotice!(threadId, messageId); };
  const agentId = ctx.registry.message(messageId)?.to_agent_id;
  if (agentId) return sendHeldCodexNotice(ctx.registry, agentId, messageId, wait, send, rememberUnwritten);
  if (!await wait()) return false;
  await send();
  return true;
}

async function sendWake(ctx: ActionContext, app: NonNullable<AgentView["app"]>, kind: "claude" | "codex" | "agy", message: MessageRow, rememberUnwritten: boolean): Promise<SendResult> {
  if (kind === "agy") {
    if (ctx.registry.message(message.id)?.read_at != null) {
      return ctx.registry.message(message.id) ?? message;
    }
    try {
      const status = await offerAgyNotice(ctx.registry, message.to_agent_id, message.id, () => ctx.sendAgyNotice!(app.id, message.id), rememberUnwritten);
      if (status === "sent") return { ...message, agyNotice: "sent" };
      if (status === "unconfirmed") {
        return { ...message, agyNotice: "unconfirmed", noticeError: "the Antigravity wake sidecar did not confirm delivery; the message waits in its inbox" };
      }
      return { ...message, agyNotice: "unavailable" };
    } catch (err) {
      return { ...message, agyNotice: "unconfirmed", noticeError: deliveryError(err) };
    }
  }
  if (kind === "claude") {
    try {
      const send = trackUnwritten(ctx.registry, message.to_agent_id, ctx.sendClaudeNotice!, rememberUnwritten);
      const sid = await send(app.id, app.cliSessionId ?? null, message.id);
      if (!ctx.confirmClaudeNotice || !sid) return { ...message, claudeNotice: "written" };
      return (await ctx.confirmClaudeNotice(sid, message.id))
        ? { ...message, claudeNotice: "delivered" }
        : { ...message, claudeNotice: "unconfirmed", noticeError: "the notice did not show up in the receiving session within 5 s; the message waits in its inbox" };
    } catch (err) {
      return { ...message, claudeNotice: "unconfirmed", noticeError: deliveryError(err) };
    }
  }
  try {
    if (await wakeCodexInbox(ctx, app.id, message.id, rememberUnwritten)) return { ...message, codexNotice: "queued" };
    return ctx.registry.message(message.id) ?? message;
  } catch (err) {
    return { ...message, codexNotice: "unconfirmed", noticeError: deliveryError(err) };
  }
}

export interface HandoffResult {
  change: ParentChangeRow;
  message: MessageRow | null;
}

/**
 * The worker's current parent hands it to another agent. No acceptance step: one herdr delivery
 * attempt to the new parent; on success the parent changes, on failure the old parent stays.
 * Every attempt is recorded (actor, worker, old and new parent, time, outcome).
 */
export async function handoff(ctx: ActionContext, body: Partial<HandoffRequest>): Promise<HandoffResult> {
  const actor = need(body.actor, ctx.agents, "actor");
  const worker = need(body.worker, ctx.agents, "worker");
  const to = need(body.to, ctx.agents, "new parent");
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 2000) : "";
  const oldParent = ctx.parentOf.get(worker.id) ?? null;
  const record = (outcome: ParentChangeRow["outcome"], error: string | null, message: MessageRow | null) =>
    ctx.registry.recordParentChange({
      agent_id: worker.id,
      old_parent_id: oldParent,
      new_parent_id: to.id,
      actor: actor.id,
      kind: "handoff",
      at: ctx.now(),
      outcome,
      error,
      message_id: message?.id ?? null,
    });

  // Only the current parent may hand off its worker.
  if (oldParent !== actor.id) {
    return { change: record("rejected", "the actor is not the worker's current parent", null), message: null };
  }
  try {
    ctx.registry.checkParent(worker.id, to.id, ctx.parentOf);
  } catch (err) {
    return { change: record("rejected", err instanceof Error ? err.message : String(err), null), message: null };
  }

  if (locationOf(to).kind !== "herdr") return { change: record("delivery_failed", "handoffs require a running herdr recipient", null), message: null };

  const workerPane = livePaneOf(worker);
  const where = workerPane ? `herdr pane ${workerPane}` : worker.key;
  const text =
    `[agent-manager] Handoff from "${actor.title}": the worker "${worker.title}" (${where}) now reports to you.` +
    (note ? ` Note: ${note}` : "");
  const message = await deliver(ctx, actor, to, text);
  if (message.outcome !== "submitted") return { change: record("delivery_failed", message.error, message), message };

  ctx.registry.update(worker.id, { parentId: to.id }, ctx.parentOf, { actor: actor.id, kind: "handoff", messageId: message.id }, ctx.now());
  return { change: ctx.registry.parentChanges(worker.id, 1)[0]!, message };
}

interface ReviewRequest {
  idea?: string;
  agent?: string;
  text?: string;
  reviewKey?: string;
  reviewUrl?: string;
  reconciledThrough?: number;
  probe?: boolean;
}

/** Desktop receivers have a durable inbox. A native notice can start a turn in a loaded chat. */
export type Reach =
  | { via: "herdr"; pane: string }
  | { via: "queue"; to: string; pickup: "next-prompt" | "inbox-check"; claudeSession?: string; notice?: "codex-queue" | "claude-socket" }
  | { via: "none"; why: string };

export function reachOf(a: AgentView): Reach {
  const loc = locationOf(a);
  if (loc.kind === "none") return { via: "none", why: a.stopped ? "stopped" : "no route" };
  if (loc.kind === "herdr") {
    return a.status === "stopped" ? { via: "none", why: "read-only" } : { via: "herdr", pane: loc.paneId };
  }
  switch (loc.source) {
    case "claude-app":
      return { via: "queue", to: a.key, pickup: "next-prompt", claudeSession: a.title, notice: "claude-socket" };
    case "codex-app":
      return { via: "queue", to: a.key, pickup: "next-prompt", notice: "codex-queue" };
    case "agy-app":
      return { via: "queue", to: a.key, pickup: "inbox-check" };
  }
}

/** Places for the action context (ideas read from the registry). */
function contextPlaces(ctx: ActionContext) {
  const ideas = ctx.registry.listIdeas().map((i) => ({ id: i.id, workstreamId: i.workstream_id, name: i.name }) as IdeaView);
  return placeIndex(ctx.agents, ctx.workstreams ?? [], ideas);
}

/** The existing scoped review board, without needing a synthetic agent. */
export function workstreamBoard(ctx: ActionContext, ws: WorkstreamView) {
  const ideas = ctx.registry.listIdeas().filter((i) => i.workstream_id === ws.id);
  const idx = contextPlaces(ctx);
  // Hide stopped rows that a newer agent replaced (same pane), as the page does.
  const shown = new Set(dropSuperseded(ctx.agents, new Set(ws.threadIds)).map((a) => a.key));
  return {
    workstream: { id: ws.id, name: ws.name },
    ideas: ideas.map((i) => ({ id: i.id, parent: i.parent_id ?? "root", name: i.name, status: i.status, pending: i.pending })),
    // Every agent of the workstream with its place (4.15); workers show the idea and label you gave them.
    agents: idx
      .members(ws.id)
      .filter((a) => shown.has(a.key))
      .map((a) => {
        const p = idx.of(a);
        return {
          pane: livePaneOf(a) ?? a.stopped?.paneId ?? null,
          id: a.id,
          kind: a.kind,
          key: a.key,
          title: a.title,
          status: a.status,
          place: p.kind,
          idea: a.ideaId && a.ideaId !== ws.id ? a.ideaId : null,
          label: a.ideaLabel ?? null,
          reach: reachOf(a),
        };
      }),
  };
}

type ReviewSender = (target: AgentView, text: string) => Promise<"delivered" | "held" | "unknown">;

/** A review pass holds the local ledger lock. A lost response is probed against the
 * message log (including picked-up inbox entries) before another prompt can be sent. */
export async function reviewDelivery(ctx: ActionContext, ws: WorkstreamView, actor: AgentView | ReviewSender,
    req: ReviewRequest) {
  const key = req.reviewKey ?? "";
  const match = /^(notice|fix)-pr-([1-9]\d*)-([0-9a-f]{40})(?:-(\d+))?$/.exec(key);
  if (!isReviewProject(ws.name) || !match || !req.idea)
    throw new RegistryError(400, "review delivery needs a valid key and originating idea");
  const prefix = `[${key}]\n`;
  const prior = ctx.registry.getDatabase().prepare(
    "select to_agent_id, outcome, from_agent_id, text from messages where via='am' and substr(text,1,?)=? and outcome in ('submitted','queued') order by id limit 1",
  ).get(prefix.length, prefix);
  if (prior && typeof actor === "function" && (prior.from_agent_id !== null || prior.text !== prefix + req.text))
    return { status: "pending", reason: "reconcile earlier delivery before changing writers" };
  if (prior) return prior.to_agent_id === req.agent ? { status: "delivered" } : { status: "held", reason: "prior recipient differs" };

  const idx = contextPlaces(ctx);
  const isRoot = req.idea === ws.id;
  const wsMembers = idx.members(ws.id);
  const members = isRoot
    ? wsMembers.filter(a => {
        const kind = idx.of(a).kind;
        return kind === "main" || (kind === "worker" && a.ideaId === ws.id);
      })
    : wsMembers.filter(a => a.ideaId === req.idea);
  const target = members.find(a => a.id === req.agent);
  const linked = isRoot
    ? wsMembers.filter(a => idx.of(a).kind === "main" && a.id === ws.mainId)
    : members.filter(a => idx.of(a).kind === "idea");
  const fix = match[1] === "fix";
  if (!target || target.stopped || reachOf(target).via === "none")
    return { status: "held", reason: "intended recipient has no live assignment on this idea" };
  const place = idx.of(target).kind;
  if (fix) {
    if (!(isRoot ? place === "main" || place === "worker" : place === "idea" || place === "worker") || target.ideaLabel?.startsWith("review-pr-"))
      return { status: "held", reason: "verify the implementation assignment" };
    const tagged = (label: string | null, task: string | null) => label === key || Boolean(task?.startsWith(prefix));
    // An older brief may reference the same public review without a machine key. Its intent
    // needs confirmation, even if it was queued or assigned to a different idea.
    const url = req.reviewUrl;
    const checked = req.reconciledThrough ?? 0;
    const mentions = (text: string | null, at: number) => Boolean(url && at > checked && text?.includes(url));
    const queue = ctx.queuedReviewWork?.(ws.id) ?? [];
    if (queue.some(w => tagged(w.label, w.brief) || mentions(w.brief, w.at)))
      return { status: "pending", reason: "related work in dispatch queue; reconcile its assignment" };
    const workers = ctx.registry.dispatchedWorkers(ws.id);
    const owners = workers.filter(w => tagged(w.label, w.task));
    if (workers.some(w => !tagged(w.label, w.task) && mentions(w.task, w.last_task_at)))
      return { status: "pending", reason: "an existing worker brief references this review; reconcile its work" };
    if (owners.length && typeof actor === "function")
      return { status: "pending", reason: "reconcile existing assignment and complete report receipt" };
    if (owners.length) return owners.length === 1 && owners[0]?.agent_id === target.id
      ? { status: "delivered" } : { status: "pending", reason: "existing fix assignment differs" };
    if (url) {
      const related = ctx.registry.getDatabase().prepare(
        "select id,to_agent_id from messages where via='am' and outcome in ('submitted','queued') and instr(text,?)>0 and sent_at>? and text not glob '[[]notice-pr-*'",
      ).all(url, checked);
      const allowed = isRoot ? ["main", "idea", "worker"] : ["idea", "worker"];
      const recipients = new Set(wsMembers.filter(a => allowed.includes(idx.of(a).kind)).map(a => a.id));
      const message = related.find(row => recipients.has(String(row.to_agent_id)));
      if (message)
        return { status: "pending", reason: `reconcile message #${message.id} with recipient ${message.to_agent_id}` };
    }
  } else if (linked.length !== 1 || linked[0]?.id !== target.id) {
    return { status: "held", reason: isRoot ? "verify the workstream Main thread" : "verify the dedicated idea thread" };
  }
  if (req.probe) return { status: "unknown", reason: "no receipt yet; reconcile with the recipient before retrying" };
  const pane = livePaneOf(target);
  if (pane) {
    if (target.status === "blocked") return { status: "held", reason: "recipient awaits user input" };
    const session = target.sessionUnknown ? null : target.session?.id ?? target.herdr?.agentSession;
    if (!session || await ctx.liveAgentSession?.(pane).catch(() => null) !== session)
      return { status: "held", reason: "worker session changed or cannot be verified" };
  }
  if (typeof actor === "function") return { status: await actor(target, prefix + req.text) };
  const message = await sendMessage(ctx, { from: actor.id, to: target.id, text: prefix + (req.text ?? "") });
  return message.outcome === "error" ? { status: "unknown", reason: message.error } : { status: "delivered" };
}

export function whoAmI(ctx: ActionContext, ref: unknown): unknown {
  const me = need(ref, ctx.agents, "agent");
  const all = ctx.workstreams ?? [];
  const place = contextPlaces(ctx).of(me);
  const ws = place.kind === "unlinked" ? nearestWorkstream(me, ctx.agents, all) : place.ws;
  // A promoted Main can retain its former child link in the registry.
  const linkedIdea = place.kind !== "main" && me.ideaId ? ctx.registry.getIdea(me.ideaId) : undefined;
  // A thread moved to another workstream may still carry its previous idea link.
  const isThread = place.kind === "main" || place.kind === "idea";
  const ideaRow = isThread && linkedIdea?.workstream_id !== ws?.id ? undefined : linkedIdea;
  const isMain = !!ws && ws.mainId === me.id;
  const isRootWorker = place.kind === "worker" && !!ws && me.ideaId === ws.id;
  return {
    agent: { id: me.id, title: me.title, place: place.kind },
    workstream: ws ? { id: ws.id, name: ws.name } : null,
    idea: ideaRow
      ? { id: ideaRow.id, name: ideaRow.name, status: ideaRow.status, description: ideaRow.description }
      : (isMain || isRootWorker) && ws
        ? { id: ws.id, name: `${ws.name} (root: the whole workstream)`, status: "root", description: "" }
        : null,
    isMain,
    ...(ws && ctx.workerRouting && {workerRouting:ctx.workerRouting(ws)}),
  };
}
