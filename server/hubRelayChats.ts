import type { DatabaseSync } from "node:sqlite";
import { currentDirectoryAgent, directoryPin } from "./machineDirectory.ts";
import { parseAgent } from "../shared/hubProtocol.ts";

export const relayChatPane = /^(?:codex-app|claude-app):[a-zA-Z0-9_-]{1,120}$/;
// Shared by the read-only preview and the operator CLI's final acceptance check.
export function receivingChatBlockers(db: DatabaseSync, machine: string, pane?: string): string[] {
  const report = db.prepare("SELECT received,agents FROM devices WHERE machine=?").get(machine);
  if (!report) return ["destination-not-enrolled"];
  const blockers: string[] = [];
  const age = typeof report.received === "number" ? Date.now() - report.received : Infinity;
  if (!Number.isSafeInteger(age) || age < 0 || age >= 45_000) blockers.push("destination-report-not-current");
  if (pane) {
    const agents = JSON.parse(String(report.agents));
    if (!Array.isArray(agents) || agents.length > 256) throw new Error("Invalid destination report");
    const matches = agents.map(parseAgent).filter(a => a.pane === pane);
    if (matches.length !== 1 || !["recent", "active", "working"].includes(matches[0]!.status)) {
      blockers.push("receiving-chat-not-confirmed");
    } else if (directoryPin(db) && !currentDirectoryAgent(db, machine, pane)) {
      blockers.push("receiving-chat-identity-not-confirmed");
    }
  }
  return blockers;
}

export type RelayChat = { idea: string; worktree: string; machine: string; pane: string; binding: string };

export function setupRelayChats(db: DatabaseSync, schema: "main" | "relay" | "peer_owners") {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${schema}.owners (
      worktree TEXT PRIMARY KEY, idea TEXT NOT NULL, owner TEXT NOT NULL, generation INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ${schema}.transfers (
      id TEXT PRIMARY KEY, worktree TEXT NOT NULL REFERENCES owners(worktree), generation INTEGER NOT NULL,
      source TEXT NOT NULL, destination TEXT NOT NULL, revision TEXT NOT NULL, relayRef TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','accepted','cancelled')), UNIQUE(worktree,generation)
    );
    CREATE TABLE IF NOT EXISTS ${schema}.relay_chat_links (
      seq INTEGER PRIMARY KEY, idea TEXT NOT NULL, worktree TEXT NOT NULL,
      machine TEXT NOT NULL, pane TEXT NOT NULL, binding TEXT NOT NULL UNIQUE
    );
    CREATE INDEX IF NOT EXISTS ${schema}.relay_chat_by_idea ON relay_chat_links(idea,seq);
    CREATE VIEW IF NOT EXISTS ${schema}.active_relay_chats AS
      SELECT idea,worktree,machine,pane,binding FROM relay_chat_links AS link
      WHERE seq=(SELECT MAX(seq) FROM relay_chat_links WHERE idea=link.idea);
    CREATE VIEW IF NOT EXISTS ${schema}.paused_relay_chats AS
      SELECT c.machine,c.pane FROM active_relay_chats c JOIN transfers t ON t.worktree=c.worktree
      WHERE t.state='pending' AND t.source=c.machine;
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
