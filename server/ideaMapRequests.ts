// The verified binding determines both the node and the author. A child
// proposal never creates a chat, grants authority or bypasses map approval.
import { createHash } from "node:crypto";
import { MAX_FINDING, MAX_IDEA_NAME, MAX_RATIONALE, type Registry } from "./registry.ts";
import type { DatabaseSync } from "node:sqlite";
import type { VerifiedIntent } from "./ideaCaller.ts";
import { ideaScope, type ExecutionStore } from "./executionStore.ts";
import type { ideaOwners } from "./ideaOwnership.ts";

type Proposal = { op: "propose-child"; key: string; name: string; description: string; why: string };
type Finding = { op: "record-finding"; key: string; text: string };
type Closure = { op: "propose-status"; key: string; status: "done" | "dropped"; why: string };
export type MapCommand = Proposal | Finding | Closure;

function check(value: unknown): asserts value {
  if (!value) throw Error("Unconfirmed map request");
}
const text = (s: unknown, limit: number) => typeof s === "string" && !!s.trim() &&
  s.length <= limit && !/[\x00-\x1f\x7f]/.test(s);

export function mapCommand(raw: string): MapCommand {
  const r = JSON.parse(raw);
  check(r && typeof r === "object" && !Array.isArray(r) && typeof r.key === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(r.key));
  const n = Object.keys(r).length;
  switch (r.op) {
    case "propose-child":
      check(n === 5 && text(r.name, MAX_IDEA_NAME) && text(r.description, 4000) && text(r.why, MAX_RATIONALE));
      break;
    case "record-finding": check(n === 3 && text(r.text, MAX_FINDING)); break;
    case "propose-status":
      check(n === 4 && ["done","dropped"].includes(r.status) && text(r.why, MAX_RATIONALE));
      break;
    default: throw Error("Unknown map request");
  }
  return r;
}

export function initializeMapReceipts(db: DatabaseSync) {
  db.exec(`CREATE TABLE local_map_receipts (
    workstream TEXT NOT NULL, idea TEXT NOT NULL, key TEXT NOT NULL,
    generation INTEGER NOT NULL, digest TEXT NOT NULL, receipt TEXT NOT NULL,
    PRIMARY KEY(workstream,idea,key)) STRICT`);
}

const hash = (raw: string) => createHash("sha256").update(raw).digest("hex");
export function ideaMapRequests(registry: Registry, store: ExecutionStore, owners: ReturnType<typeof ideaOwners>) {
  const db = registry.getDatabase();
  const receipt = db.prepare("SELECT generation,digest,receipt FROM local_map_receipts WHERE workstream=? AND idea=? AND key=?");
  function record({ binding: b, raw }: VerifiedIntent) {
    const r = mapCommand(raw);
    const { idea, agent, generation, workstream } = b;
    const scope = ideaScope(idea);
    const digest = hash(raw);
    db.exec("BEGIN IMMEDIATE");
    try {
      check(owners.permits({ workstream, scope, agent, generation }) && owners.byThread(b.threadId)?.agent === agent);
      const prior = receipt.get(workstream, idea, r.key);
      if (prior) {
        check(prior.generation === generation && prior.digest === digest);
        db.exec("COMMIT");
        return { ...JSON.parse(String(prior.receipt)), replayed: true };
      }
      const current = registry.getIdea(idea);
      check(current && current.workstream_id === workstream && current.pending === null);
      let id: string | number;
      if (r.op === "propose-child")
        id = registry.addIdea(idea, r.name, r.description, agent, true, Date.now(), { rationale: r.why }).id;
      else if (r.op === "record-finding") id = registry.addFinding(idea, r.text, agent).id;
      else {
        // A pending closure suspends the normal pin until the user decides.
        check(!store.openAttempts(workstream).some(a => store.getTask(a.taskId)?.scope === scope));
        id = registry.proposeIdeaStatus(idea, r.status, agent, Date.now(), r.why).id;
      }
      const reply = { op: r.op, key: r.key, id, recorded: r.op === "record-finding" ? "finding" : "proposal" };
      db.prepare("INSERT INTO local_map_receipts VALUES(?,?,?,?,?,?)")
        .run(workstream, idea, r.key, generation, digest, JSON.stringify(reply));
      db.exec("COMMIT");
      return reply;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }
  // The sole exception to active lookup is returning this exact command's
  // acknowledgment to the same pinned chat while its own proposal is pending.
  function pendingReceipt({ binding: b, raw }: VerifiedIntent) {
    const r = JSON.parse(raw);
    if (r.op !== "propose-status") return false;
    const prior = receipt.get(b.workstream, b.idea, r.key);
    return !!prior && prior.digest === hash(raw) && prior.generation === b.generation &&
      owners.pendingClosure(b, r.status);
  }
  return { record, pendingReceipt };
}
