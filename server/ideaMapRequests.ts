// The verified binding determines both the node and the author. A child
// proposal never creates a chat, grants authority or bypasses map approval.
// The current Main has no Idea of its own. Its binding names the workstream root.
import { createHash } from "node:crypto";
import { MAX_FINDING, MAX_IDEA_NAME, MAX_RATIONALE, type Registry } from "./registry.ts";
import type { DatabaseSync } from "node:sqlite";
import type { IdeaBinding, VerifiedIntent } from "./ideaCaller.ts";
import { ideaScope, type DeliveryTarget, type ExecutionStore } from "./executionStore.ts";

export interface MapOwnerAuthority {
  permits(owner: DeliveryTarget): boolean;
  byThread(threadId: string): IdeaBinding | null;
  pendingClosure(b: IdeaBinding, status: "done" | "dropped"): boolean;
}

export interface IdeaMapOptions {
  /** Lazily create local_map_receipts only when a verified map write runs. */
  lazyTable?: boolean;
  /** Bind Idea-chat receipts by author + command when generation is in-memory/temp across restarts. */
  ephemeralIdeaGeneration?: boolean;
  /** Optional hook invoked after a new map change commits (never on idempotent replay). */
  onChange?(): void;
}

type Proposal = { op: "propose-child"; key: string; name: string; description: string; why: string };
type Finding = { op: "record-finding"; key: string; text: string };
type Closure = { op: "propose-status"; key: string; status: "done" | "dropped"; why: string };
type RootProposal = { op: "propose-idea"; key: string; name: string; description: string; why: string };
type Move = { op: "move-proposal"; key: string; id: string };
type MainCommand = RootProposal | Move;
export type MapCommand = Proposal | Finding | Closure | MainCommand;

const forMain = (r: MapCommand): r is MainCommand => r.op === "propose-idea" || r.op === "move-proposal";
export const boundToRoot = (b: Pick<IdeaBinding, "idea" | "workstream">) => b.idea === b.workstream;
/** Main and an Idea chat never share a map operation. */
export const mapAllowed = (raw: string, b: Pick<IdeaBinding, "idea" | "workstream">) =>
  forMain(mapCommand(raw)) === boundToRoot(b);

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
    case "propose-idea":
      check(n === 5 && text(r.name, MAX_IDEA_NAME) && text(r.description, 4000) && text(r.why, MAX_RATIONALE));
      break;
    case "move-proposal":
      check(n === 3 && typeof r.id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(r.id));
      break;
    case "record-finding": check(n === 3 && text(r.text, MAX_FINDING)); break;
    case "propose-status":
      check(n === 4 && ["done","dropped"].includes(r.status) && text(r.why, MAX_RATIONALE));
      break;
    default: throw Error("Unknown map request");
  }
  return r;
}

const RECEIPTS_TABLE_DDL = `CREATE TABLE IF NOT EXISTS local_map_receipts (
    workstream TEXT NOT NULL, idea TEXT NOT NULL, key TEXT NOT NULL,
    generation INTEGER NOT NULL, digest TEXT NOT NULL, receipt TEXT NOT NULL,
    PRIMARY KEY(workstream,idea,key)) STRICT`;

export function initializeMapReceipts(db: DatabaseSync) {
  db.exec(`CREATE TABLE local_map_receipts (
    workstream TEXT NOT NULL, idea TEXT NOT NULL, key TEXT NOT NULL,
    generation INTEGER NOT NULL, digest TEXT NOT NULL, receipt TEXT NOT NULL,
    PRIMARY KEY(workstream,idea,key)) STRICT`);
}

const hash = (raw: string) => createHash("sha256").update(raw).digest("hex");
export function ideaMapRequests(
    registry: Registry,
    storeOrOpenWork: ExecutionStore | ((workstream: string, idea: string) => boolean),
    owners: MapOwnerAuthority,
    main: (thread: string) => IdeaBinding | null = () => null,
    options: IdeaMapOptions = {}) {
  const db = registry.getDatabase();
  const hasOpenWork = typeof storeOrOpenWork === "function"
    ? storeOrOpenWork
    : (workstream: string, idea: string) => {
        const scope = ideaScope(idea);
        return storeOrOpenWork.openAttempts(workstream).some(a => storeOrOpenWork.getTask(a.taskId)?.scope === scope);
      };
  const tableExists = () =>
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_map_receipts'").get();
  let preparedReceipt = options.lazyTable
    ? null
    : db.prepare("SELECT generation,digest,receipt FROM local_map_receipts WHERE workstream=? AND idea=? AND key=?");
  const receiptStmt = () => {
    if (!preparedReceipt) {
      db.exec(RECEIPTS_TABLE_DDL);
      preparedReceipt = db.prepare("SELECT generation,digest,receipt FROM local_map_receipts WHERE workstream=? AND idea=? AND key=?");
    }
    return preparedReceipt;
  };
  function recordMain({ binding: b, raw }: VerifiedIntent, r: MainCommand) {
    const { agent, generation, workstream } = b;
    // Ask before the transaction. The watch can note a newer Main, and a rollback must not undo that.
    const live = main(b.threadId);
    check(live && live.agent === agent && live.workstream === workstream && live.generation === generation);
    // The generation restarts with the server, so a retry is matched by its author and exact command instead.
    const digest = hash(agent + "\n" + raw);
    const state = (id: string) => {
      const row = registry.getIdea(id);
      return !row || row.workstream_id !== workstream ? "not-on-map" : row.pending === "new" ? "waiting" : "decided";
    };
    const receipt = receiptStmt();
    db.exec("BEGIN IMMEDIATE");
    try {
      check(registry.getWorkstream(workstream)?.main_agent_id === agent && registry.workstreamOf(agent) === workstream);
      const prior = receipt.get(workstream, workstream, r.key);
      if (prior) {
        check(prior.digest === digest);
        db.exec("COMMIT");
        // Never add a proposal again, even if the user has rejected it since.
        const reply = JSON.parse(String(prior.receipt));
        return { ...reply, state: state(reply.id), replayed: true };
      }
      let id: string;
      if (r.op === "propose-idea")
        id = registry.addIdea(workstream, r.name, r.description, agent, true, Date.now(), { rationale: r.why }).id;
      else {
        id = r.id;
        const now = state(id);
        const reason = now !== "waiting" ? now : registry.getIdea(id)!.parent_id === null ? "already-top-level" : null;
        if (reason) {
          db.exec("COMMIT");
          return { op: r.op, key: r.key, id, moved: false, reason };
        }
        registry.moveProposalToRoot(id);
      }
      const reply = { op: r.op, key: r.key, id, recorded: r.op === "propose-idea" ? "proposal" : "move" };
      db.prepare("INSERT INTO local_map_receipts VALUES(?,?,?,?,?,?)")
        .run(workstream, workstream, r.key, generation, digest, JSON.stringify(reply));
      db.exec("COMMIT");
      options.onChange?.();
      return { ...reply, state: "waiting" };
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }
  function record(intent: VerifiedIntent) {
    const { binding: b, raw } = intent;
    const r = mapCommand(raw);
    check(forMain(r) === boundToRoot(b));
    if (forMain(r)) return recordMain(intent, r);
    const { idea, agent, generation, workstream } = b;
    const scope = ideaScope(idea);
    check(owners.permits({ workstream, scope, agent, generation }) && owners.byThread(b.threadId)?.agent === agent);
    const digest = options.ephemeralIdeaGeneration ? hash(agent + "\n" + raw) : hash(raw);
    const receipt = receiptStmt();
    db.exec("BEGIN IMMEDIATE");
    try {
      check(owners.permits({ workstream, scope, agent, generation }) && owners.byThread(b.threadId)?.agent === agent);
      const prior = receipt.get(workstream, idea, r.key);
      if (prior) {
        check(prior.digest === digest && (options.ephemeralIdeaGeneration || prior.generation === generation));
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
        check(!hasOpenWork(workstream, idea));
        id = registry.proposeIdeaStatus(idea, r.status, agent, Date.now(), r.why).id;
      }
      const reply = { op: r.op, key: r.key, id, recorded: r.op === "record-finding" ? "finding" : "proposal" };
      db.prepare("INSERT INTO local_map_receipts VALUES(?,?,?,?,?,?)")
        .run(workstream, idea, r.key, generation, digest, JSON.stringify(reply));
      db.exec("COMMIT");
      options.onChange?.();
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
    if (options.lazyTable && !preparedReceipt && !tableExists()) return false;
    const prior = receiptStmt().get(b.workstream, b.idea, r.key);
    const digest = options.ephemeralIdeaGeneration ? hash(b.agent + "\n" + raw) : hash(raw);
    return !!prior && prior.digest === digest && prior.generation === b.generation &&
      owners.pendingClosure(b, r.status);
  }
  return { record, pendingReceipt };
}
