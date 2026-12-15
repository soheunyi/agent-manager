// Trusted hub operator only. No decision can be made over a device or phone route.
import type { DatabaseSync } from "node:sqlite";
import { uniqueId } from "../../shared/hubProtocol.ts";
import { dispatchDigest, type ApprovalContext, type Grant } from "./remoteAuthority.ts";
import { createSharedDispatchPool } from "./sharedCapacity.ts";

const windowMs = 5 * 60_000;
const digestFormat = /^[0-9a-f]{64}$/;
type Decision = { source: "user"; digest: string; approvedAt: number };
type Seat = {
  workstream: string;
  coordinator: string;
  generation: number;
  providerAllowed: boolean;
  observedAt: number;
};
type Inventory = Parameters<typeof createSharedDispatchPool>[2];

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid, stale or conflicting dispatch decision");
}

export function createApprovedDispatchPool(
  db: DatabaseSync,
  current: (context: ApprovalContext) => Seat | undefined,
  inventory: Inventory,
) {
  db.exec(`CREATE TABLE IF NOT EXISTS dispatch_approvals (
    task TEXT PRIMARY KEY NOT NULL, digest TEXT NOT NULL, approved_at INTEGER NOT NULL,
    withdrawn_at INTEGER, CHECK (length(digest)=64)
  ) STRICT`);
  const read = db.prepare("SELECT digest, approved_at, withdrawn_at FROM dispatch_approvals WHERE task=?");

  // Called within the authority's existing writer transaction at reserve, claim and begin.
  // Never treat approval as a cached coordinator seat, provider grant or capacity observation.
  const pool = createSharedDispatchPool(db, (context, digest) => {
    const seat = current(context);
    const row = read.get(context.task.id);
    const now = Date.now();
    if (!seat || seat.workstream !== context.workstream || !Number.isSafeInteger(seat.observedAt) ||
        now < seat.observedAt || now - seat.observedAt >= 45_000 ||
        row?.digest !== digest || row.withdrawn_at !== null || typeof row.approved_at !== "number" ||
        now < row.approved_at || now - row.approved_at >= windowMs) return;
    return {
      role: context.role, runner: context.runner, workstream: seat.workstream,
      source: "user", digest, coordinator: seat.coordinator,
      coordinatorGeneration: seat.generation, providerAllowed: seat.providerAllowed,
    };
  }, inventory);

  function write<T>(fn: () => T) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function approve(grant: Grant, decision: Decision) {
    const digest = dispatchDigest(grant);
    const id = grant.task.id;
    requireValid(decision.source === "user" && digest === decision.digest);
    const at = decision.approvedAt;
    return write(() => {
      const now = Date.now();
      requireValid(Number.isSafeInteger(at) && at > 0 && now >= at && now - at < windowMs);
      const existing = read.get(id);
      if (existing) {
        // Replaying a receipt cannot extend its lifetime, change the brief or undo withdrawal.
        requireValid(existing.digest === digest && existing.approved_at === at && existing.withdrawn_at === null);
      } else {
        // No retroactive approval for a task issued by a different authority.
        requireValid(!db.prepare("SELECT 1 FROM dispatch_operations WHERE id=?").get(id));
        db.prepare("INSERT INTO dispatch_approvals VALUES(?,?,?,NULL)").run(id, digest, at);
      }
      return { id, digest, approvedAt: at, expiresAt: at + windowMs };
    });
  }

  function withdraw(id: string, digest: string) {
    requireValid(typeof id === "string" && uniqueId.test(id) && typeof digest === "string" && digestFormat.test(digest));
    return write(() => {
      const row = read.get(id);
      requireValid(row && row.digest === digest);
      const op = db.prepare("SELECT digest,state FROM dispatch_operations WHERE id=?").get(id);
      requireValid(!op || op.digest === digest);
      const now = Date.now();
      db.prepare("UPDATE dispatch_approvals SET withdrawn_at=coalesce(withdrawn_at,?) WHERE task=?").run(now, id);
      // Before claim the brief is still private. At every later stage preserve the operation
      // and its slot until the runner is refused at begin or a trusted operator reconciles it.
      if (op?.state === "reserved") {
        db.prepare("UPDATE dispatch_operations SET state='cancelled', grant_json=NULL, updated=? WHERE id=?").run(now, id);
      }
      return { id, state: op?.state === "reserved" ? "cancelled" : op?.state ?? "not-reserved" };
    });
  }

  return { ...pool, approve, withdraw };
}
