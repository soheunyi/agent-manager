// Local change signals only. A ticket orders local attempts, never versions of a Hub copy.
import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type ReadProblem = "partial" | "incomplete" | "read";
export type Observation = { kind: "change"; revision: string } | { kind: ReadProblem; revision: null };
export type LocalWork = Readonly<{
  projectId: string;
  generation: string;
  ticket: number;
  observedAt: number;
} & (Observation | { kind: "revoke"; revision: null })>;

interface Binding {
  projectId: string;
  fingerprint: string | null;
  enabled: number;
  generation: string;
}

const schema = `
  CREATE TABLE inventory (id INTEGER PRIMARY KEY CHECK(id = 1), source INTEGER NOT NULL, digest TEXT NOT NULL) STRICT;
  CREATE TABLE bindings (
    projectId TEXT PRIMARY KEY, fingerprint TEXT, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), generation TEXT NOT NULL
  ) STRICT;
  CREATE TABLE pending (
    ticket INTEGER PRIMARY KEY AUTOINCREMENT, projectId TEXT NOT NULL REFERENCES bindings(projectId),
    generation TEXT NOT NULL, observedAt INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('change','partial','incomplete','read','revoke')),
    revision TEXT, CHECK((kind='change') = (revision IS NOT NULL))
  ) STRICT;
  CREATE UNIQUE INDEX one_per_kind ON pending(projectId, kind='revoke');
  PRAGMA application_id=0x52535131;
  PRAGMA user_version=1;
`;

function checkPrivate(file: string, folder = false) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if ((folder ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Unsafe research queue");
  return true;
}

// The caller supplies a dedicated local directory for one laptop profile. No registry connection.
function openPrivate(directory: string) {
  const file = path.join(directory, "research-sync.db");
  let db: DatabaseSync | undefined;
  try {
    if (!path.isAbsolute(directory) || realpathSync.native(directory) !== directory || !checkPrivate(directory, true)) {
      throw new Error();
    }
    for (const suffix of ["-journal", "-wal", "-shm"]) checkPrivate(file + suffix);
    const present = checkPrivate(file);
    if (!present) closeSync(openSync(file, "wx", 0o600));
    db = new DatabaseSync(file);
    // Only one watcher service may own these bindings, including across processes.
    db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE");
    if (!present) db.exec(schema);
    if (db.prepare("PRAGMA application_id").get()?.application_id !== 0x52535131 ||
        db.prepare("PRAGMA user_version").get()?.user_version !== 1) throw new Error();
    db.exec("COMMIT");
    return db;
  } catch {
    db?.close();
    throw new Error("Cannot open private research queue");
  }
}

/** Internal store. Persist preferences, retirements and the binding change in one transaction. */
export class ResearchQueue {
  private readonly db: DatabaseSync;

  constructor(directory: string) {
    this.db = openPrivate(directory);
  }

  close() { this.db.close(); }

  get sourceGeneration() {
    return Number(this.db.prepare("SELECT source FROM inventory WHERE id=1").get()?.source ?? 0);
  }

  private write<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  bindings() {
    return this.db.prepare("SELECT * FROM bindings").all() as unknown as Binding[];
  }

  private bind(projectId: string, old: Binding | undefined, fingerprint: string | null, enabled: number) {
    if (old && old.fingerprint === fingerprint && old.enabled === enabled) return;
    if (old) {
      this.db.prepare("DELETE FROM pending WHERE projectId=? AND kind!='revoke'").run(projectId);
      // A new binding cannot get past an unacknowledged revoke. Further offline transitions
      // need no second revoke because no intervening change could have been delivered.
      if (old.enabled && old.fingerprint !== null) {
        this.db.prepare(`INSERT INTO pending(projectId,generation,observedAt,kind)
          VALUES(?,?,?,'revoke') ON CONFLICT DO NOTHING`).run(projectId, old.generation, Date.now());
      }
    }
    this.db.prepare(`INSERT INTO bindings VALUES(?,?,?,?) ON CONFLICT(projectId) DO UPDATE SET
      fingerprint=excluded.fingerprint, enabled=excluded.enabled, generation=excluded.generation`)
      .run(projectId, fingerprint, enabled, randomUUID());
  }

  reconcile(source: number, digest: string, fingerprints: Map<string, string>) {
    return this.write(() => {
      const last = this.db.prepare("SELECT source,digest FROM inventory").get();
      if (last && (Number(last.source) > source || (last.source === source && last.digest !== digest))) return false;
      if (last?.source === source) return true;
      const previous = new Map(this.bindings().map(row => [row.projectId, row]));
      for (const [id, fingerprint] of fingerprints) {
        const old = previous.get(id);
        this.bind(id, old, fingerprint, old?.enabled ?? 1);
        previous.delete(id);
      }
      for (const [id, old] of previous) this.bind(id, old, null, old.enabled);
      this.db.prepare("INSERT OR REPLACE INTO inventory VALUES(1,?,?)").run(source, digest);
      return true;
    });
  }

  setEnabled(projectId: string, enabled: boolean) {
    this.write(() => {
      const old = this.db.prepare("SELECT * FROM bindings WHERE projectId=?").get(projectId) as unknown as Binding | undefined;
      if (!old) throw new Error("Unknown research project");
      this.bind(projectId, old, old.fingerprint, enabled ? 1 : 0);
    });
  }

  enqueue(projectId: string, generation: string, observation: Observation, observedAt: number) {
    // A replay after a lost reply must keep the same ticket. Changed work gets a new one,
    // even when it returns to an earlier revision after an intervening read failure.
    return this.write(() => {
      if (!this.db.prepare("SELECT 1 FROM bindings WHERE projectId=? AND generation=? AND enabled=1 AND fingerprint IS NOT NULL")
        .get(projectId, generation)) return false;
      const prior = this.db.prepare("SELECT kind,revision FROM pending WHERE projectId=? AND kind!='revoke'").get(projectId);
      if (prior?.kind === observation.kind && prior.revision === observation.revision) return false;
      this.db.prepare(`INSERT OR REPLACE INTO pending(projectId,generation,observedAt,kind,revision)
        VALUES(?,?,?,?,?)`).run(projectId, generation, observedAt, observation.kind, observation.revision);
      return true;
    });
  }

  pending() {
    return this.db.prepare("SELECT * FROM pending ORDER BY ticket").all() as unknown as LocalWork[];
  }

  acknowledge(ticket: number, currentGeneration: string) {
    return this.db.prepare(`DELETE FROM pending WHERE ticket=? AND EXISTS
      (SELECT 1 FROM bindings b WHERE b.projectId=pending.projectId AND b.generation=?)`)
      .run(ticket, currentGeneration).changes === 1;
  }
}
