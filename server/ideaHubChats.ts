// The chat of another machine that the user connected to an Idea. One additive table of registry.db, created with the
// first connection. It is kept apart from the chats of this computer on purpose: messages, workers, approvals and
// folder ownership all start from those, so a row here cannot give any of them.
//
// The name must not start with "hub_": a registry with such a table is read as one that belongs to a hub.

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { HubChatConnectRequest, HubChatRef } from "../shared/hubChats.ts";
import type { Registry } from "./registry.ts";
import { RegistryError } from "./registryError.ts";

export interface HubChatRow extends HubChatRef {
  ideaId: string;
  linkId: string;
  /** DNS name of the hub that listed it. */
  hub: string;
  title: string;
  linkedAt: number;
}

const FIELDS = "idea_id as ideaId, link_id as linkId, hub, machine, enrollment, provider, session, title, linked_at as linkedAt";

const hasTable = (db: DatabaseSync): boolean =>
  db.prepare("select 1 from sqlite_master where type = 'table' and name = 'idea_remote_chats'").get() !== undefined;

/** Also called inside the transactions of Registry that delete an Idea or give it a chat of this computer. */
export function deleteIdeaHubChat(db: DatabaseSync, ideaId: string): void {
  if (hasTable(db)) db.prepare("delete from idea_remote_chats where idea_id = ?").run(ideaId);
}

export class IdeaHubChatStore {
  private readonly db: DatabaseSync;
  private readonly registry: Pick<Registry, "getIdea" | "setAgentIdea">;

  constructor(db: DatabaseSync, registry: Pick<Registry, "getIdea" | "setAgentIdea">) {
    this.db = db;
    this.registry = registry;
  }

  list(): HubChatRow[] {
    // A release without this table can delete an Idea and leave its row here.
    return hasTable(this.db) ? (this.db.prepare(`select ${FIELDS} from idea_remote_chats where idea_id in (select id from ideas) order by linked_at desc`).all() as unknown as HubChatRow[]) : [];
  }

  private of(ideaId: string): HubChatRow | null {
    return this.list().find((r) => r.ideaId === ideaId) ?? null;
  }

  /** The caller has just seen this chat in the hub's list. A chat of this computer leaves the Idea, as when another one takes over. */
  connect(ideaId: string, hub: string, ref: HubChatRef, title: string, replaces: HubChatConnectRequest["replaces"], now = Date.now()): HubChatRow {
    this.db.exec("begin immediate");
    try {
      const idea = this.registry.getIdea(ideaId);
      if (!idea) throw new RegistryError(404, "unknown idea");
      if (idea.pending === "new") throw new RegistryError(409, "accept this Idea before you connect a chat to it");
      // A chat the user took out of the workstream can keep its row. The page may still show it, but it does not stop another chat.
      const rows = this.db
        .prepare(`select a.agent_id as id, a.by, t.agent_id is not null as member from agent_ideas a
                  left join workstream_threads t on t.agent_id = a.agent_id and t.workstream_id = ? where a.idea_id = ?`)
        .all(idea.workstream_id, ideaId);
      const mine = rows.filter((r) => r.by === "user");
      const own = mine.filter((r) => r.member).map((r) => String(r.id));
      const seen = replaces.agentId;
      if (seen !== null && rows.some((r) => r.id === seen && r.by !== "user")) throw new RegistryError(409, "an agent that you did not connect works on this Idea now. Try again when it is done");
      if (own.length > 1 || (own[0] ?? seen) !== seen || (seen !== null && !mine.some((r) => r.id === seen)) || (this.of(ideaId)?.linkId ?? null) !== replaces.linkId) {
        // An archived chat keeps its Idea, but the page cannot show it.
        throw new RegistryError(409, own[0] && seen === null
          ? "another chat of this computer has this Idea, and the page did not show it. If its app no longer lists it, remove it under Activity first"
          : "the chat of this Idea has changed since you opened the list. Nothing was changed");
      }
      const other = this.list().find((r) => r.ideaId !== ideaId && r.hub === hub && r.machine === ref.machine && r.provider === ref.provider && r.session === ref.session);
      if (other) throw new RegistryError(409, `this chat is connected to the Idea "${this.registry.getIdea(other.ideaId)?.name ?? other.ideaId}". Disconnect it there first`);
      if (own[0]) this.registry.setAgentIdea(own[0], null, "user", now);
      this.db.prepare("delete from agent_ideas where idea_id = ? and by = 'user'").run(ideaId);
      this.db.exec(`create table if not exists idea_remote_chats (
        idea_id    text primary key,
        link_id    text not null,
        hub        text not null,
        machine    text not null,
        enrollment text not null,
        provider   text not null,
        session    text not null,
        title      text not null,
        linked_at  integer not null,
        unique (hub, machine, provider, session)
      )`);
      this.db.prepare("delete from idea_remote_chats where idea_id = ? or idea_id not in (select id from ideas)").run(ideaId);
      this.db
        .prepare("insert into idea_remote_chats (idea_id, link_id, hub, machine, enrollment, provider, session, title, linked_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(ideaId, randomUUID(), hub, ref.machine, ref.enrollment, ref.provider, ref.session, title, now);
      const row = this.of(ideaId)!;
      this.db.exec("commit");
      return row;
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
  }

  /** Works without the hub. A second click, or one on a page that shows an earlier chat, changes nothing. */
  disconnect(ideaId: string, linkId: string): void {
    const gone = hasTable(this.db) && this.db.prepare("delete from idea_remote_chats where idea_id = ? and link_id = ?").run(ideaId, linkId).changes;
    if (!gone) throw new RegistryError(409, "this Idea no longer has that chat. Nothing was changed");
  }
}
