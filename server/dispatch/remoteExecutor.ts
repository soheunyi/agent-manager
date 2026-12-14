// The transport and runner are injected. No daemon, shell or Herdr launch
// adapter is installed by this module.
import type { DatabaseSync } from "node:sqlite";
import { uniqueId } from "../../shared/hubProtocol.ts";
import { remoteSessionKey, runnerKey, type RemoteSession } from "../../shared/herdrDispatchProtocol.ts";
import { dispatchDigest, type Grant, type Outcome, type Scope } from "./remoteAuthority.ts";

type Call = (body: Record<string, unknown>) => Promise<{
  seq: number;
  offer?: { id: string; digest: string } | null;
  grant?: Grant | null;
  ack?: string;
  begin?: string | null;
}>;
type Effects = {
  // Must verify the locally bound checkout and current grant. Only a clean
  // refusal here can report rejection without holding an uncertain effect.
  prepare: (grant: Grant) => Promise<boolean>;
  start: (grant: Grant) => Promise<RemoteSession>;
};

export class RemoteExecutor {
  private readonly db: DatabaseSync;
  private readonly scope: Scope;
  private readonly key: string;
  private busy = false;

  constructor(db: DatabaseSync, scope: Scope) {
    this.db = db;
    this.scope = structuredClone(scope);
    this.key = runnerKey(scope.runner);
    db.exec(`
      CREATE TABLE IF NOT EXISTS dispatch_sequence(runner TEXT PRIMARY KEY,seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS dispatch_journal(
        runner TEXT NOT NULL,id TEXT NOT NULL,digest TEXT NOT NULL,outcome TEXT NOT NULL,
        confirmed INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(runner,id));
    `);
  }

  async step(call: Call, effects: Effects) {
    if (this.busy || this.db.isTransaction) throw new Error("Dispatch already in progress");
    this.busy = true;
    try {
      const { runner } = this.scope;
      const send = async (fields: Record<string, unknown>) => {
        const seq = this.db
          .prepare(
            `INSERT INTO dispatch_sequence VALUES(?,1)
          ON CONFLICT(runner) DO UPDATE SET seq=seq+1 RETURNING seq`,
          )
          .get(this.key)?.seq;
        if (typeof seq !== "number" || !Number.isSafeInteger(seq)) throw new Error("Sequence exhausted");
        const response = await call({ ...fields, runner: { ...runner }, seq });
        if (response.seq !== seq) throw new Error("Mismatched runner reply");
        return response;
      };
      const report = async () => {
        const row = this.db
          .prepare(
            "SELECT id,digest,outcome FROM dispatch_journal WHERE runner=? AND confirmed=0 ORDER BY rowid LIMIT 1",
          )
          .get(this.key);
        if (!row) return false;
        const { ack } = await send({
          op: "report",
          id: row.id,
          digest: row.digest,
          outcome: JSON.parse(String(row.outcome)),
        });
        if (ack !== row.id) throw new Error("Mismatched dispatch receipt");
        this.db
          .prepare("UPDATE dispatch_journal SET confirmed=1 WHERE runner=? AND id=? AND outcome=?")
          .run(this.key, row.id!, row.outcome!);
        return true;
      };
      if (await report()) return "reported";
      const { offer } = await send({ op: "poll" });
      if (offer === null) return "idle";
      if (
        !offer ||
        typeof offer.id !== "string" ||
        !uniqueId.test(offer.id) ||
        typeof offer.digest !== "string" ||
        !/^[a-f0-9]{64}$/.test(offer.digest)
      )
        throw new Error("Invalid offer");
      const { id, digest } = offer;
      if (this.db.prepare("SELECT 1 FROM dispatch_journal WHERE runner=? AND id=?").get(this.key, id)) {
        throw new Error("Replayed operation");
      }
      const { grant } = await send({ op: "claim", id, digest });
      if (grant === null) return "cancelled";
      if (
        !grant ||
        dispatchDigest(grant) !== digest ||
        grant.task.id !== id ||
        runnerKey(grant.runner) !== this.key ||
        grant.workstream !== this.scope.workstream ||
        grant.role !== this.scope.role
      )
        throw new Error("Mismatched dispatch grant");

      let ready = false;
      try {
        ready = (await effects.prepare(structuredClone(grant))) === true;
      } catch {
        /* No external effect has been attempted. */
      }
      // A laptop can sleep with a begin reply in flight. Check both clocks
      // because elapsed process time may exclude sleep or wall time may jump.
      const gateStart = performance.now();
      const gateWall = Date.now();
      if (ready) {
        const { begin } = await send({ op: "begin", id, digest });
        if (begin === null) return "cancelled";
        if (begin !== id) throw new Error("Missing start authorization");
      }
      // Commit intent before the one possible start. A crash or ambiguous
      // response leaves a durable uncertain receipt and never prompts a retry.
      let result: Outcome = { result: ready ? "uncertain" : "rejected" };
      if (this.db.isTransaction) throw new Error("Dispatch journal must commit independently");
      this.db
        .prepare("INSERT INTO dispatch_journal(runner,id,digest,outcome) VALUES(?,?,?,?)")
        .run(this.key, id, digest, JSON.stringify(result));
      const wallElapsed = Date.now() - gateWall;
      if (ready && wallElapsed >= 0 && wallElapsed < 45000 && performance.now() - gateStart < 45000) {
        try {
          const session = await effects.start(structuredClone(grant));
          remoteSessionKey(session);
          if (runnerKey(session) === this.key && session.provider === grant.task.provider) {
            result = {
              result: "started",
              session: { ...runner, pane: session.pane, provider: session.provider, session: session.session },
            };
          }
        } catch {
          /* No proof that a worker did or did not start. */
        }
        this.db
          .prepare("UPDATE dispatch_journal SET outcome=? WHERE runner=? AND id=?")
          .run(JSON.stringify(result), this.key, id);
      }
      await report();
      return result.result;
    } finally {
      this.busy = false;
    }
  }
}
