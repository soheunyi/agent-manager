import type { DatabaseSync } from "node:sqlite";

export const relayChatPane = /^(?:codex-app|claude-app):[a-zA-Z0-9_-]{1,120}$/;
export type RelayChat = { idea: string; worktree: string; machine: string; pane: string; binding: string };

export function setupRelayChats(db: DatabaseSync, schema: "main" | "relay" | "peer_owners") {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${schema}.relay_chat_links (
      seq INTEGER PRIMARY KEY, idea TEXT NOT NULL, worktree TEXT NOT NULL,
      machine TEXT NOT NULL, pane TEXT NOT NULL, binding TEXT NOT NULL UNIQUE
    );
    CREATE INDEX IF NOT EXISTS ${schema}.relay_chat_by_idea ON relay_chat_links(idea,seq);
    CREATE VIEW IF NOT EXISTS ${schema}.active_relay_chats AS
      SELECT idea,worktree,machine,pane,binding FROM relay_chat_links AS link
      WHERE seq=(SELECT MAX(seq) FROM relay_chat_links WHERE idea=link.idea);
  `);
}

// Called inside the same writer transaction that accepts ownership.
export function recordRelayChat(db: DatabaseSync, chat: RelayChat) {
  if (!relayChatPane.test(chat.pane)) throw new Error("Expected a Codex or Claude desktop chat ID.");
  const other = db.prepare("SELECT 1 FROM active_relay_chats WHERE machine=? AND pane=? AND idea<>?")
    .get(chat.machine, chat.pane, chat.idea);
  if (other) throw new Error("Chat is active for another idea.");
  db.prepare("INSERT INTO relay_chat_links(idea,worktree,machine,pane,binding) VALUES(?,?,?,?,?)")
    .run(chat.idea, chat.worktree, chat.machine, chat.pane, chat.binding);
}
