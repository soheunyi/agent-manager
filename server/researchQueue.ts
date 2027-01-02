// Local change signals only. A ticket orders local attempts, never versions of a Hub copy.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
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
  identity: string | null;
  enabled: number;
  generation: string;
}

const schema = `
  CREATE TABLE store (id INTEGER PRIMARY KEY CHECK(id = 1), instance TEXT NOT NULL) STRICT;
  CREATE TABLE inventory (id INTEGER PRIMARY KEY CHECK(id = 1), source INTEGER NOT NULL, digest TEXT NOT NULL) STRICT;
  CREATE TABLE bindings (
    projectId TEXT PRIMARY KEY, fingerprint TEXT, identity TEXT, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), generation TEXT NOT NULL
  ) STRICT;
  CREATE TABLE pending (
    ticket INTEGER PRIMARY KEY AUTOINCREMENT, projectId TEXT NOT NULL REFERENCES bindings(projectId),
    generation TEXT NOT NULL, observedAt INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('change','partial','incomplete','read','revoke')),
    revision TEXT, CHECK((kind='change') = (revision IS NOT NULL))
  ) STRICT;
  CREATE UNIQUE INDEX one_per_kind ON pending(projectId, kind='revoke');
  PRAGMA application_id=0x52535131;
  PRAGMA user_version=2;
`;

function checkPrivate(file: string, folder = false) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if ((folder ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Unsafe research queue");
  return true;
}

// Provisioning is explicit. A restart can never silently recreate a lost
// preference database, adopt a neighbor's queue or follow a replaced file.
function openPrivate(home: string, directory: string, expected: string | null) {
  const file = path.join(directory, "research-sync.db");
  let db: DatabaseSync | undefined;
  try {
    if (realpathSync.native(home) !== home || realpathSync.native(directory) !== directory ||
        !checkPrivate(directory, true)) throw new Error();
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      if (checkPrivate(file + suffix) && expected === null) throw new Error();
    }
    if (expected === null) closeSync(openSync(file, "wx", 0o600));
    if (!checkPrivate(file)) throw new Error();
    const stamp = () => {
      const st = lstatSync(file, { bigint: true });
      if (st.ino <= 0n || st.birthtimeNs <= 0n) throw new Error();
      return [st.dev, st.ino, st.birthtimeNs].join(":");
    };
    const identity = stamp();
    db = new DatabaseSync(pathToFileURL(file).href + "?mode=rw");
    db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE");
    if (expected === null) {
      db.exec(schema);
      db.prepare("INSERT INTO store VALUES(1,?)").run(randomUUID());
    }
    const instance = db.prepare("SELECT instance FROM store WHERE id=1").get()?.instance;
    if (db.location() !== file || typeof instance !== "string" ||
        db.prepare("PRAGMA application_id").get()?.application_id !== 0x52535131 ||
        db.prepare("PRAGMA user_version").get()?.user_version !== 2) throw new Error();
    const pin = createHash("sha256").update(JSON.stringify([home, directory, identity, instance])).digest("hex");
    if (expected !== null && pin !== expected) throw new Error();
    let lost = false;
    function check() {
      try {
        if (lost || !checkPrivate(directory, true) || realpathSync.native(directory) !== directory ||
            !checkPrivate(file) || stamp() !== identity) throw new Error();
      } catch {
        lost = true;
        throw new Error("Private research queue changed");
      }
    }
    check();
    db.exec("COMMIT");
    return { db, pin, check };
  } catch {
    db?.close();
    throw new Error("Cannot open private research queue");
  }
}

/** Once per new profile. Keep the returned pin independently of this directory. */
export function provisionResearchQueue({ home, directory }: { home: string; directory: string }) {
  const { db, pin } = openPrivate(home, directory, null);
  db.close();
  return pin;
}

/** Internal store. Persist preferences, retirements and the binding change in one transaction. */
export class ResearchQueue {
  private readonly db: DatabaseSync;

  readonly check: () => void;

  constructor(home: string, directory: string, storePin: string) {
    if (typeof storePin !== "string" || !/^[a-f0-9]{64}$/.test(storePin)) throw new Error("Missing private store pin");
    const store = openPrivate(home, directory, storePin);
    this.db = store.db;
    this.check = store.check;
  }

  close() { this.db.close(); }

  get sourceGeneration() {
    return Number(this.db.prepare("SELECT source FROM inventory WHERE id=1").get()?.source ?? 0);
  }

  private write<T>(fn: () => T): T {
    this.check();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.check();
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

  private bind(projectId: string, old: Binding | undefined, fingerprint: string | null, enabled: number,
    identity: string | null) {
    if (old && old.fingerprint === fingerprint && old.identity === identity && old.enabled === enabled) return;
    if (old) {
      this.db.prepare("DELETE FROM pending WHERE projectId=? AND kind!='revoke'").run(projectId);
      // A new binding cannot get past an unacknowledged revoke. Further offline transitions
      // need no second revoke because no intervening change could have been delivered.
      if (old.enabled && old.fingerprint !== null) {
        this.db.prepare(`INSERT INTO pending(projectId,generation,observedAt,kind)
          VALUES(?,?,?,'revoke') ON CONFLICT DO NOTHING`).run(projectId, old.generation, Date.now());
      }
    }
    this.db.prepare(`INSERT INTO bindings VALUES(?,?,?,?,?) ON CONFLICT(projectId) DO UPDATE SET
      fingerprint=excluded.fingerprint, identity=excluded.identity, enabled=excluded.enabled, generation=excluded.generation`)
      .run(projectId, fingerprint, identity, enabled, randomUUID());
  }

  // An observed commit can prove one choice or detach while the rest of
  // the inventory is unusable. Never enumerate or retire other projects here.
  selection(projectId: string, fingerprint: string | null, identity: string | null, deferred: boolean) {
    return this.write(() => {
      const old = this.db.prepare("SELECT * FROM bindings WHERE projectId=?").get(projectId) as unknown as Binding | undefined;
      if (!old && fingerprint === null) return false;
      if (old?.fingerprint === fingerprint && (deferred || old.identity === identity)) return false;
      this.bind(projectId, old, fingerprint, old?.enabled ?? 1, identity);
      return true;
    });
  }

  reconcile(source: number, digest: string, fingerprints: Map<string, string>, identify: (id: string) => string | null) {
    return this.write(() => {
      const last = this.db.prepare("SELECT source,digest FROM inventory").get();
      if (last && (Number(last.source) > source || (last.source === source && last.digest !== digest))) return false;
      if (last?.source === source) return true;
      const previous = new Map(this.bindings().map(row => [row.projectId, row]));
      for (const [id, fingerprint] of fingerprints) {
        const old = previous.get(id);
        // A new boot or an enable toggle is not an explicit folder choice.
        const identity = old?.fingerprint === fingerprint ? old.identity : identify(id);
        this.bind(id, old, fingerprint, old?.enabled ?? 1, identity);
        previous.delete(id);
      }
      for (const [id, old] of previous) this.bind(id, old, null, old.enabled, null);
      this.db.prepare("INSERT OR REPLACE INTO inventory VALUES(1,?,?)").run(source, digest);
      return true;
    });
  }

  setEnabled(projectId: string, enabled: boolean) {
    this.write(() => {
      const old = this.db.prepare("SELECT * FROM bindings WHERE projectId=?").get(projectId) as unknown as Binding | undefined;
      if (!old) throw new Error("Unknown research project");
      this.bind(projectId, old, old.fingerprint, enabled ? 1 : 0, old.identity);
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
    this.check();
    return this.db.prepare(`DELETE FROM pending WHERE ticket=? AND EXISTS
      (SELECT 1 FROM bindings b WHERE b.projectId=pending.projectId AND b.generation=?)`)
      .run(ticket, currentGeneration).changes === 1;
  }
}
