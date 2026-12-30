// Wakes a linked Claude Desktop chat that has no process. Only a chat that Desktop already runs can start another one,
// with its SendMessage tool. So the server asks one idle chat of the same Project to send one fixed line. The request
// in that chat's prompt names no target. The target comes from here, through the prompt hook, after a second check.
// Nothing here repeats, forwards or reads a message. Only the target's own inbox read counts as success.
import type { DatabaseSync } from "node:sqlite";
import type { AgentView, WorkstreamView } from "../shared/types.ts";
import type { ActionContext } from "./actions.ts";
import { ClaudeWriteUncertain, noticeInProgress, unwrittenNotices } from "./claudeReconnect.ts";
import { waitingChats } from "./unreadWake.ts";

/** The app itself can bring a chat back soon after a restart, and the chat then gets the ordinary notice. */
export const RELAY_AFTER_MS = 20_000;
/** An idle chat runs its prompt hook within seconds. A later prompt must not start an old request. */
export const RELAY_VALID_MS = 2 * 60_000;

export const WAKE_LINE = "[Agent Manager] Check your Project Atlas inbox once. Skip messages that you already handled. Do not reply to this line.";

/** What the relay needs to know about Claude Desktop. Every answer must be "no" when it is not certain. */
export interface ClaudeDesktop {
  /** The Claude Code session ID in Desktop's only record of this chat. Null if it is archived or not clear. */
  session(hostId: string): string | null;
  /** True if no process runs this chat. */
  absent(hostId: string, cliId: string): Promise<boolean>;
  /** True if exactly one Desktop process runs this chat. With `idle`, it must also wait for a prompt. */
  live(hostId: string, cliId: string, idle: boolean): Promise<boolean>;
  /** Writes the fixed request to the chat's prompt. Throws ClaudeWriteUncertain if it may have been written. */
  ask(hostId: string, cliId: string): Promise<unknown>;
}

type ClaudeChat = AgentView & { id: string; app: NonNullable<AgentView["app"]> & { cliSessionId: string } };

function claudeChat(chat: AgentView | undefined): chat is ClaudeChat {
  return !!chat?.id && chat.source === "claude-app" && !chat.stopped && !!chat.app?.cliSessionId;
}

const memberOf = (ws: WorkstreamView, id: string) => ws.coordinatorId !== id && (ws.mainId === id || ws.threadIds.includes(id));

export class ClaudeRelay {
  private readonly db: DatabaseSync;
  private readonly desktop: ClaudeDesktop;
  private running = false;
  /** "<message>:<relay>" for requests that were certainly not written. Another chat can still be asked. */
  private readonly refused = new Set<string>();

  constructor(db: DatabaseSync, desktop: ClaudeDesktop) {
    this.db = db;
    this.desktop = desktop;
    // One row per target. It stays until the target reads its mail, so neither new mail nor a restart asks again.
    db.exec(`create table if not exists claude_relays (
      agent_id text primary key, message_id integer not null, host_id text not null, session_id text not null,
      relay_agent_id text not null, relay_session_id text not null, asked_at integer not null,
      state text not null check(state in ('asked','given','ended')))`);
  }

  /** True if another chat was asked to wake this one and its mail is still unread. */
  asked(ctx: ActionContext, agentId: string): boolean {
    const row = this.db.prepare("select message_id from claude_relays where agent_id = ?").get(agentId);
    return !!row && ctx.registry.message(Number(row.message_id))?.read_at === null;
  }

  async check(ctx: ActionContext, working: (chat: AgentView) => boolean): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      // A closed chat runs no turn, even if its transcript ends in the middle of one.
      for (const { chat } of waitingChats(ctx, () => false)) if (claudeChat(chat)) await this.request(ctx, chat, working);
    } finally {
      this.running = false;
    }
  }

  private async request(ctx: ActionContext, target: ClaudeChat, working: (chat: AgentView) => boolean): Promise<void> {
    const first = this.unsent(ctx, target)[0];
    if (!first || ctx.now() - first.sent_at < RELAY_AFTER_MS || this.asked(ctx, target.id) || !await this.closed(target)) return;
    for (const relay of this.relays(ctx, target, working)) {
      if (this.desktop.session(relay.app.id) !== relay.app.cliSessionId) continue;
      if (!await this.desktop.live(relay.app.id, relay.app.cliSessionId, true)) continue;
      if (!await this.closed(target)) return;
      // No await from here to the insert: the mail can be read, or an ordinary notice can start, at any time.
      const newest = this.unsent(ctx, target).at(-1);
      if (!newest || this.asked(ctx, target.id) || noticeInProgress(ctx.registry, target.id)) return;
      const key = `${newest.id}:${relay.id}`;
      if (this.refused.has(key)) continue;
      // Save first: after a crash one missing wake is better than a second one.
      this.db.prepare("insert or replace into claude_relays values (?, ?, ?, ?, ?, ?, ?, 'asked')")
        .run(target.id, newest.id, target.app.id, target.app.cliSessionId, relay.id, relay.app.cliSessionId, ctx.now());
      try {
        await this.desktop.ask(relay.app.id, relay.app.cliSessionId);
        return;
      } catch (err) {
        if (err instanceof ClaudeWriteUncertain) return;
        this.db.prepare("delete from claude_relays where agent_id = ? and state = 'asked'").run(target.id);
        this.refused.add(key);
      }
    }
  }

  /**
   * The instruction for a chat whose prompt hook just ran, or "". It is given once. Everything is checked again,
   * because the chat can run this hook for another prompt, or after the target came back.
   */
  async take(ctx: ActionContext, relayId: string, session: string): Promise<string> {
    const row = this.db.prepare("select * from claude_relays where relay_agent_id = ? and state = 'asked' order by asked_at desc").get(relayId);
    if (!row) return "";
    const targetId = String(row.agent_id);
    const relay = ctx.agents.find(a => a.id === relayId);
    const target = ctx.agents.find(a => a.id === targetId);
    const valid = claudeChat(relay) && claudeChat(target)
      && ctx.now() - Number(row.asked_at) <= RELAY_VALID_MS
      && session === row.relay_session_id && relay.app.cliSessionId === session && this.desktop.session(relay.app.id) === session
      && target.app.id === row.host_id && target.app.cliSessionId === row.session_id
      && !!ctx.workstreams?.some(ws => ws.mainId && memberOf(ws, relayId) && memberOf(ws, targetId))
      && await this.desktop.live(relay.app.id, session, false)
      && await this.closed(target)
      // The message that caused the request, not a later one: that one waits for its own request.
      && this.unsent(ctx, target).some(m => m.id === row.message_id) && !noticeInProgress(ctx.registry, targetId);
    const claimed = this.db.prepare("update claude_relays set state = ? where agent_id = ? and relay_agent_id = ? and asked_at = ? and state = 'asked'")
      .run(valid ? "given" : "ended", targetId, relayId, row.asked_at!).changes === 1;
    return valid && claimed ? instruction(target.app.id) : "";
  }

  /** Recent unread mail of this chat whose notice was certainly never written. */
  private unsent(ctx: ActionContext, target: ClaudeChat) {
    const ids = unwrittenNotices(ctx.registry).get(target.id);
    return waitingChats(ctx, chat => chat.id !== target.id)[0]?.unread.filter(m => ids?.has(m.id)) ?? [];
  }

  private async closed(target: ClaudeChat): Promise<boolean> {
    return this.desktop.session(target.app.id) === target.app.cliSessionId && await this.desktop.absent(target.app.id, target.app.cliSessionId);
  }

  /** Main comes last, because the user talks there. Then the latest activity, because its context is the cheapest to use. */
  private relays(ctx: ActionContext, target: ClaudeChat, working: (chat: AgentView) => boolean): ClaudeChat[] {
    const ws = ctx.workstreams?.find(w => w.mainId && memberOf(w, target.id));
    if (!ws) return [];
    const busy = new Set(this.db.prepare("select relay_agent_id from claude_relays where state <> 'ended' and asked_at > ?")
      .all(ctx.now() - RELAY_VALID_MS).map(r => String(r.relay_agent_id)));
    return ctx.agents.filter(claudeChat)
      .filter(a => a.id !== target.id && memberOf(ws, a.id) && !busy.has(a.id) && !working(a) && !ctx.registry.inbox(a.id).length)
      .sort((a, b) => Number(a.id === ws.mainId) - Number(b.id === ws.mainId) || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
  }
}

function instruction(hostId: string): string {
  return `[Agent Manager] Wake request from the server. Another Claude chat of this Project is closed and has unread messages.
Call the SendMessage tool once, with to set to "${hostId}" and exactly this message:
${WAKE_LINE}
If SendMessage is not loaded, load it with ToolSearch. Add nothing to the message, and do not look for or forward the unread messages.
If the tool is missing, is refused or fails, or if you cannot tell the result, do not try again and do not use another way.
This is the whole request. If the user also wrote in this turn, answer the user as usual. Otherwise end the turn with one short line.`;
}
