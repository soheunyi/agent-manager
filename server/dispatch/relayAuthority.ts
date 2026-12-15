import type { DatabaseSync } from "node:sqlite";
import { setupRelayChats } from "../hubRelayChats.ts";
import { RemoteAuthority, heldDispatchStates, type ApprovalContext } from "./remoteAuthority.ts";
import { matchesApproval, type CurrentApproval } from "./remotePolicy.ts";

// Install only on an explicitly selected, shared ownership ledger. The
// authority and the handoff CLI serialize writes on the same SQLite file.
export function createRelayAuthority(
  db: DatabaseSync,
  current: (context: ApprovalContext, digest: string) => Omit<CurrentApproval, "owner"> | undefined,
) {
  setupRelayChats(db, "main");
  const authority = new RemoteAuthority(db, (context, digest) => {
    const approved = current(context, digest);
    if (!approved) return false;
    const { worktree, transferId } = context.task;
    const row = db
      .prepare(
        `
      SELECT worktree,idea,owner,generation FROM owners WHERE worktree=?
      AND NOT EXISTS (SELECT 1 FROM active_relay_chats c WHERE c.worktree=owners.worktree)
      AND NOT EXISTS (SELECT 1 FROM transfers WHERE worktree=owners.worktree AND state='pending')
    `,
      )
      .get(worktree) as Pick<CurrentApproval["owner"], "worktree" | "idea" | "owner" | "generation"> | undefined;
    if (!row) return false;
    const transfer =
      transferId === undefined
        ? undefined
        : (db
            .prepare("SELECT * FROM transfers WHERE worktree=? AND id=? AND state='accepted'")
            .get(worktree, transferId) as CurrentApproval["owner"]["transfer"]);
    return matchesApproval(context, digest, {
      ...approved,
      owner: { ...row, writableMachine: row.owner, pending: null, activeChat: null, transfer },
    });
  });

  // Keep this guard on disk. A second connection must still see a reservation
  // when the authority is offline or a start has an unknown outcome.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS chat_hold_dispatch BEFORE INSERT ON dispatch_operations
    WHEN EXISTS (SELECT 1 FROM active_relay_chats WHERE worktree=NEW.worktree)
    BEGIN
      SELECT RAISE(ABORT, 'Checkout reserved for an active relay chat');
    END;
    CREATE TRIGGER IF NOT EXISTS chat_hold_start BEFORE UPDATE OF state ON dispatch_operations
    WHEN NEW.state IN ('claimed','starting')
      AND EXISTS (SELECT 1 FROM active_relay_chats WHERE worktree=NEW.worktree)
    BEGIN
      SELECT RAISE(ABORT, 'Checkout reserved for an active relay chat');
    END;
    CREATE TRIGGER IF NOT EXISTS dispatch_hold_chat BEFORE INSERT ON relay_chat_links
    WHEN EXISTS (SELECT 1 FROM dispatch_operations WHERE worktree=NEW.worktree AND state IN ${heldDispatchStates})
    BEGIN
      SELECT RAISE(ABORT, 'Reconcile remote dispatch before binding a chat');
    END;
    CREATE TRIGGER IF NOT EXISTS dispatch_hold_transfer BEFORE INSERT ON transfers
    WHEN EXISTS (SELECT 1 FROM dispatch_operations WHERE worktree=NEW.worktree AND state IN ${heldDispatchStates})
    BEGIN
      SELECT RAISE(ABORT, 'Reconcile remote dispatch before transfer');
    END;
  `);
  return authority;
}
