import { heldDispatchStates } from "./dispatch/remoteAuthority.ts";
import type { DatabaseSync } from "node:sqlite";
import { currentDirectoryAgent, directoryPin } from "./machineDirectory.ts";
import { enrollmentKey } from "./machineRegistry.ts";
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

// New idea mail follows the enrollment that accepted the Codex checkpoint.
// Initial bindings and transfers without checkpoints retain their old routing.
// Read the active link first. The enrollment record is committed with it.
export function relayEnrollmentFilter(db: DatabaseSync, schema: "relay" | "peer_owners", digest: string, confirmedBefore?: number) {
  const tables = new Set(db.prepare(`SELECT name FROM ${schema}.sqlite_schema
    WHERE type='table' AND name IN ('relay_checkpoints','relay_confirmation_devices')`).all().map(row => row.name));
  const pin = tables.has("relay_confirmation_devices") ?
    db.prepare(`SELECT enrollment FROM ${schema}.relay_confirmation_devices WHERE transfer_id=?`) : undefined;
  const checkpoint = tables.has("relay_checkpoints") ?
    db.prepare(`SELECT * FROM ${schema}.relay_checkpoints WHERE transfer_id=?`) : undefined;
  const enrollment = enrollmentKey(digest);
  return ({ binding, pane }: Pick<RelayChat, "binding" | "pane">) => {
    if (!pane.startsWith("codex-app:") || binding.startsWith("initial-")) return true;
    const expected = pin?.get(binding);
    if (expected) {
      if (expected.enrollment !== enrollment) return false;
      if (confirmedBefore === undefined) return true;
      // A legacy binding can lack the entire checkpoint schema. A pinned
      // sender, however, must have a matching confirmed checkpoint.
      const at = checkpoint?.get(binding)?.confirmed_at;
      return typeof at === "number" && Number.isSafeInteger(at) && at > 0 && at < confirmedBefore;
    }
    return !checkpoint?.get(binding);
  };
}

// Legacy ledgers can have both a reservation and an active chat. Build
// the predicate per poll so a later authority install is visible immediately.
// Never install runner state when a reporter opens a normal relay ledger.
export function pausedChats(db: DatabaseSync, schema: "relay" | "peer_owners") {
  const pending = "SELECT machine,pane FROM " + schema + ".paused_relay_chats";
  if (!db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type='table' AND name='dispatch_operations'`).get())
    return pending;
  return pending + ` UNION ALL SELECT c.machine,c.pane FROM ${schema}.active_relay_chats c
    JOIN ${schema}.dispatch_operations d ON d.worktree=c.worktree WHERE d.state IN ${heldDispatchStates}`;
}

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
