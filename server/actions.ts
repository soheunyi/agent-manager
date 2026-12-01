// Agent actions recorded by the manager: current task, messages, and handoffs of workers.
// Delivery reuses herdr (agent.prompt), one attempt, no other route. The tree changes only on an
// explicit, delivered handoff; a failed delivery is logged and the old parent stays.

import type { AgentView, HandoffRequest, SendRequest, TaskRequest } from "../shared/types.ts";
import { HerdrError } from "./herdr.ts";
import { MAX_TASK, RegistryError, type MessageRow, type ParentChangeRow, type Registry, type TaskRow } from "./registry.ts";

export const MAX_MESSAGE = 20_000;

export interface ActionContext {
  registry: Registry;
  /** Agents in the current snapshot (with registry IDs). */
  agents: AgentView[];
  /** Agent id -> effective parent id, for cycle checks. */
  parentOf: Map<string, string | null>;
  /** Sends text to a herdr pane (herdr agent.prompt). */
  prompt: (paneId: string, text: string) => Promise<void>;
  now: () => number;
}

/** Finds an agent by manager ID, snapshot key, or herdr pane ID. */
export function resolveAgentRef(ref: unknown, agents: AgentView[]): AgentView | null {
  if (typeof ref !== "string" || !ref) return null;
  return agents.find((a) => a.id === ref) ?? agents.find((a) => a.key === ref) ?? agents.find((a) => a.herdr?.paneId === ref) ?? null;
}

function need(ref: unknown, agents: AgentView[], what: string): AgentView {
  const a = resolveAgentRef(ref, agents);
  if (!a || !a.id) throw new RegistryError(404, `${what} is not in the current snapshot: ${String(ref)}`);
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

/** One delivery attempt through herdr, logged with sender, recipient, time, text and outcome. */
async function deliver(ctx: ActionContext, from: AgentView | null, to: AgentView, text: string): Promise<MessageRow> {
  const base = { from_agent_id: from?.id ?? null, to_agent_id: to.id, text, via: "am" as const };
  if (to.source !== "herdr" || !to.herdr) {
    return ctx.registry.logMessage({
      ...base,
      sent_at: ctx.now(),
      outcome: "error",
      error: to.stopped
        ? "the recipient has stopped (herdr no longer lists it); resume it with Open first"
        : "no herdr route to this agent (it runs in a desktop app); other routes are not built",
    });
  }
  try {
    await ctx.prompt(to.herdr.paneId, text);
    return ctx.registry.logMessage({ ...base, sent_at: ctx.now(), outcome: "submitted", error: null });
  } catch (err) {
    return ctx.registry.logMessage({ ...base, sent_at: ctx.now(), outcome: "error", error: deliveryError(err) });
  }
}

/** Sends a message from one agent to another through herdr, and logs it. */
export async function sendMessage(ctx: ActionContext, body: Partial<SendRequest>): Promise<MessageRow> {
  const from = need(body.from, ctx.agents, "sender");
  const to = need(body.to, ctx.agents, "recipient");
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text || text.length > MAX_MESSAGE) throw new RegistryError(400, `text must be 1 to ${MAX_MESSAGE} characters`);
  return deliver(ctx, from, to, text);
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

  const where = worker.herdr ? `herdr pane ${worker.herdr.paneId}` : worker.key;
  const text =
    `[agent-manager] Handoff from "${actor.title}": the worker "${worker.title}" (${where}) now reports to you.` +
    (note ? ` Note: ${note}` : "");
  const message = await deliver(ctx, actor, to, text);
  if (message.outcome !== "submitted") return { change: record("delivery_failed", message.error, message), message };

  ctx.registry.update(worker.id, { parentId: to.id }, ctx.parentOf, { actor: actor.id, kind: "handoff", messageId: message.id }, ctx.now());
  return { change: ctx.registry.parentChanges(worker.id, 1)[0]!, message };
}
