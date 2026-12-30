// The last step for a message that a linked chat does not pick up: resume a closed Codex chat again, a limited
// number of times, and then tell Main once. Nothing here opens a window, repeats a message or marks one as read.
import type { DatabaseSync } from "node:sqlite";
import type { AgentView } from "../shared/types.ts";
import { managerMessage, type ActionContext } from "./actions.ts";
import { unwrittenNotices } from "./claudeReconnect.ts";
import type { MessageRow } from "./registry.ts";

/** The sender's own wake gets this long before the first resume here. */
const FIRST_RESUME_MS = 20_000;
const RESUME_EVERY_MS = 2 * 60_000;
const MAX_RESUMES = 3;
export const UNREAD_ALERT_MS = 10 * 60_000;
/** Older mail was missed long ago, for example before this check existed. A wake or an alert would not help now. */
const MAX_AGE_MS = 24 * 60 * 60_000;

interface Waiting {
  chat: AgentView & { id: string; app: NonNullable<AgentView["app"]> };
  main: string;
  unread: MessageRow[];
}

/**
 * True while a chat runs a turn or waits for the user. The transcript shows this for Codex and Claude. It is not
 * read for Antigravity, whose own status says the same.
 */
export function atWork(chat: AgentView, turnInProgress: boolean | undefined): boolean {
  return chat.source === "agy-app" ? chat.status === "working" || chat.status === "blocked" : turnInProgress === true;
}

/** Linked desktop chats with recent unread mail that are not at work. A running turn picks its mail up or gets the notice at its end. */
export function waitingChats(ctx: ActionContext, working: (chat: AgentView) => boolean): Waiting[] {
  const oldest = ctx.registry.oldestQueued();
  return ctx.agents.flatMap(chat => {
    if (!chat.id || !chat.app || chat.stopped || !oldest.has(chat.id) || working(chat)) return [];
    const ws = ctx.workstreams?.find(w => w.mainId === chat.id || w.threadIds.includes(chat.id!));
    if (!ws?.mainId) return [];
    // An old message must not hide the newer ones behind it.
    const unread = ctx.registry.inbox(chat.id).filter(m => m.via !== "peer-mailbox" && ctx.now() - m.sent_at < MAX_AGE_MS);
    return unread.length ? [{ chat: chat as Waiting["chat"], main: ws.mainId, unread }] : [];
  });
}

function reason(ctx: ActionContext, { chat, unread }: Waiting, relayed: boolean): string {
  const unsent = unwrittenNotices(ctx.registry).get(chat.id);
  const neverSent = unread.some(m => unsent?.has(m.id));
  if (chat.source === "claude-app") {
    if (relayed && neverSent) return "Claude has no running process for this chat. Another Claude chat of this Project was asked once to wake it, but the messages are still unread. The user can open that chat once.";
    return neverSent
      ? "Claude has no running process for this chat, and Agent Manager cannot start one in the background. The user can open that chat once."
      : "The notice was handed over, but the chat did not read its inbox. The user can check that chat.";
  }
  if (chat.source === "agy-app") {
    return neverSent
      ? "Antigravity could not be woken: the wake sidecar is not connected, or a turn still runs or waits for the user. The user can send any prompt there."
      : "The wake was offered, but the chat did not read its inbox. The user can check that chat.";
  }
  if (neverSent) return "The notice was not sent to Codex yet. The user can open that chat.";
  return "The notice went to Codex, but the chat did not read its inbox. The Codex app may be closed, its last turn may have been stopped, or other input may wait there. The user can open that chat.";
}

export class UnreadWatch {
  // Resuming runs only the notice that already waits in Codex, so a restart may start this count again.
  private readonly resumes = new Map<string, { oldest: number; count: number; at: number }>();
  private readonly db: DatabaseSync;
  private running = false;

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec("create table if not exists unread_alerts (agent_id text primary key, message_id integer not null)");
  }

  /** `relayed` tells whether another Claude chat was asked to wake this one (claudeRelay.ts). */
  async check(ctx: ActionContext, working: (chat: AgentView) => boolean, relayed: (agentId: string) => boolean = () => false): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const waiting = waitingChats(ctx, working);
      for (const id of this.resumes.keys()) if (!waiting.some(w => w.chat.id === id)) this.resumes.delete(id);
      for (const w of waiting) if (w.chat.source === "codex-app") await this.resume(ctx, w);
      await this.alert(ctx, waiting, relayed);
    } finally {
      this.running = false;
    }
  }

  private async resume(ctx: ActionContext, { chat, unread }: Waiting): Promise<void> {
    const oldest = unread[0]!.id;
    const newest = unread.at(-1)!;
    const now = ctx.now();
    const last = this.resumes.get(chat.id);
    const count = last?.oldest === oldest ? last.count : 0;
    if (count >= MAX_RESUMES || now - (count ? last!.at : newest.sent_at) < (count ? RESUME_EVERY_MS : FIRST_RESUME_MS)) return;
    if (await ctx.wakeClosedCodexChat?.(chat.app.id, newest.id)) this.resumes.set(chat.id, { oldest, count: count + 1, at: now });
  }

  /** One message to Main for all chats that are due. A chat is due again only after it picked up its mail. */
  private async alert(ctx: ActionContext, waiting: Waiting[], relayed: (agentId: string) => boolean): Promise<void> {
    const now = ctx.now();
    const due = waiting.filter(({ chat, main, unread }) => {
      // Main cannot be told about its own unread mail, and an alert about an alert would never end.
      if (chat.id === main || now - unread[0]!.sent_at < UNREAD_ALERT_MS) return false;
      const told = this.db.prepare("select message_id from unread_alerts where agent_id = ?").get(chat.id)?.message_id;
      return told === undefined || ctx.registry.message(Number(told))?.read_at != null;
    });
    for (const main of new Set(due.map(w => w.main))) {
      const to = ctx.agents.find(a => a.id === main);
      if (!to || to.stopped) continue;
      const mine = due.filter(w => w.main === main);
      // Record first: after a crash one missing alert is better than a second one.
      for (const { chat, unread } of mine) {
        this.db.prepare("insert or replace into unread_alerts (agent_id, message_id) values (?, ?)").run(chat.id, unread[0]!.id);
      }
      const lines = mine.map(w => `- "${w.chat.title}", message #${w.unread[0]!.id}${w.unread.length > 1 ? ` and ${w.unread.length - 1} more` : ""}: ${reason(ctx, w, relayed(w.chat.id))}`);
      await managerMessage(ctx, to, `[Agent Manager] Messages were not picked up within ${UNREAD_ALERT_MS / 60_000} minutes. They stay in the inbox. ` +
        `Do not send them again. Tell the user once, and do not reply to this notice.\n${lines.join("\n")}`);
    }
  }
}
