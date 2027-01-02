// Who may read a project's research on the Hub from a phone, and who may also ask its assistant for work.
//
// Nothing uses this yet: no route, setting or default file. docs/research-access.md tells how to connect it.
// - Without a grant for exactly this phone and project, the answer is no. A control grant for a machine
//   (server/hubStore.ts), a phone credential alone, and the desktop or a device token give nothing here.
// - The phone side gets a ResearchGate, which cannot grant. Only the owner side gets ResearchGrants.
// - Grants have a database file of their own. Later pairing refuses extra tables in the Hub registry.

import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { types } from "node:util";
import { uniqueId } from "../shared/hubProtocol.ts";
import { PhoneCredentialStore } from "./phoneCredentials.ts";
import { extractPhoneTokenFromHeaders, type PhoneProjectionConfig } from "./phoneServer.ts";

/** "assistant" includes "read", because an answer shows what the assistant read. It does not allow a compute job. */
export type ResearchScope = "read" | "assistant";

export interface ResearchGrant {
  /** New for each grant, so that work from before a revocation does not count under a later grant. */
  id: string;
  /** The ID of the phone credential, never its token. Each phone has its own. */
  phone: string;
  /** The workstream ID of the project. */
  project: string;
  /** What ResearchSources.projectEpoch() said when it was given. */
  epoch: string;
  scope: ResearchScope;
  grantedAt: number;
}

/** What one accepted request was allowed to do. Store it with work that runs later, and pass it to resume(). */
export interface ResearchPermit {
  grant: string;
  phone: string;
  project: string;
  scope: ResearchScope;
}

/** The facts of a request that the gate reads. It never looks at a body or an address. */
export interface ResearchCall {
  headers: IncomingHttpHeaders;
  /** Of the socket, not of a header. */
  remoteAddress: string | undefined;
}

/**
 * "proxy": not from the owner through the private address. "origin": not from the page itself.
 * "credential": no valid phone credential. "grant": also for a project that does not exist.
 */
export type ResearchRefusal = "off" | "proxy" | "origin" | "credential" | "grant";
export type ResearchResult<T> = { ok: true; value: T } | { ok: false; status: 401 | 403; reason: ResearchRefusal };

/**
 * Work under a permission only reads or stores, and ends before it returns. The caller must see to this: an async
 * function is refused, but a plain function that leaves something running is found too late to stop it, or not at all.
 */
type Sync<T> = T extends PromiseLike<unknown> ? never : T;

/** All that the phone side gets. */
export interface ResearchGate {
  /** Checks one request and runs `act` under the permission. A revocation of the grant or the phone comes before the check or after `act`. */
  enter<T>(call: ResearchCall, need: { project: string; scope: ResearchScope }, act: (permit: ResearchPermit) => Sync<T>): ResearchResult<T>;
  /**
   * Checks again for work that an accepted request left behind: before an assistant turn, and before each event of a
   * stream. Only mark the step here, and start it after this returns.
   */
  resume<T>(permit: ResearchPermit, act: () => Sync<T>): ResearchResult<T>;
  /** The projects that this phone may read. */
  projects(call: ResearchCall): ResearchResult<string[]>;
}

/** What the owner can do, from a place that no phone credential reaches. */
export interface ResearchOwner {
  /** The same grant again changes nothing. Another scope replaces the grant and ends what ran under it. */
  grant(phone: string, project: string, scope: ResearchScope): ResearchGrant;
  /** One project, or all projects of this phone. Returns how many grants ended. */
  revoke(phone: string, project?: string): number;
  list(): ResearchGrant[];
  /**
   * Runs a change of the phones or projects while no request is between its check and its work, then deletes the grants
   * that no longer fit. Needed if another process makes the change. `fn` cannot begin a transaction on the registry.
   * With an empty `fn` it only deletes those grants. Do that after each revocation of a phone or removal of a project.
   */
  change<T>(fn: () => Sync<T>): T;
}

/** What a grant depends on. Both sides get the same one. */
export interface ResearchSources {
  grants: ResearchGrants;
  /** The open registry with the phone credentials. Each check locks it, so that no process can revoke a phone during `act`. */
  registry: DatabaseSync;
  /**
   * Null if the Hub does not have this project now. Otherwise an ID that is new each time the project is added, also if
   * it was there before. Null deletes the grants, so throw if the answer is not known.
   */
  projectEpoch(project: string): string | null;
}

const isScope = (value: unknown): value is ResearchScope => value === "read" || value === "assistant";
const covers = (has: ResearchScope, need: ResearchScope) => has === need || (has === "assistant" && need === "read");

// "ARGr" in the file header. It keeps this store from opening any other database, such as the registry.
const APPLICATION = 0x41524772;
const SCHEMA = `
CREATE TABLE research_grants(
  phone TEXT NOT NULL, project TEXT NOT NULL, epoch TEXT NOT NULL,
  id TEXT NOT NULL UNIQUE, scope TEXT NOT NULL CHECK(scope IN ('read','assistant')), granted_at INTEGER NOT NULL,
  PRIMARY KEY(phone, project)
) STRICT;
PRAGMA application_id=${APPLICATION};
PRAGMA user_version=1;`;

/** The stored grants. Every read goes to the file, so a revocation by another process counts at once. */
export class ResearchGrants {
  private readonly db: DatabaseSync;

  /** `file` has no default. Its folder must exist and be private to this account. */
  constructor(file: string) {
    prepareFile(file);
    this.db = new DatabaseSync(file);
    try {
      this.db.exec("PRAGMA busy_timeout=1000");
      this.locked(() => {
        const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
        // An empty file: new, or its first opening was interrupted.
        if (version === 0 && !this.db.prepare("SELECT 1 FROM sqlite_schema").get()) this.db.exec(SCHEMA);
        else if (version !== 1) throw new Error("Unexpected version of the research grants");
      });
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  /** Runs `fn` while no other process can change a grant. It fails, and `fn` does not run, if the file stays busy. */
  locked<T>(fn: () => T): T {
    return inTransaction(this.db, fn);
  }

  find(phone: string, project: string): ResearchGrant | null {
    const row = this.db.prepare("SELECT * FROM research_grants WHERE phone=? AND project=?").get(phone, project);
    return row ? toGrant(row) : null;
  }

  list(phone?: string): ResearchGrant[] {
    const rows = phone === undefined
      ? this.db.prepare("SELECT * FROM research_grants ORDER BY phone, project").all()
      : this.db.prepare("SELECT * FROM research_grants WHERE phone=? ORDER BY project").all(phone);
    return rows.map(toGrant);
  }

  /** Call it inside locked(). */
  put(phone: string, project: string, epoch: string, scope: ResearchScope, now: number): ResearchGrant {
    const old = this.find(phone, project);
    if (old?.scope === scope && old.epoch === epoch) return old;
    const grant: ResearchGrant = { id: randomUUID(), phone, project, epoch, scope, grantedAt: now };
    this.db.prepare("INSERT OR REPLACE INTO research_grants(phone,project,epoch,id,scope,granted_at) VALUES(?,?,?,?,?,?)")
      .run(phone, project, epoch, grant.id, scope, now);
    return grant;
  }

  remove(phone: string, project?: string): number {
    const result = project === undefined
      ? this.db.prepare("DELETE FROM research_grants WHERE phone=?").run(phone)
      : this.db.prepare("DELETE FROM research_grants WHERE phone=? AND project=?").run(phone, project);
    return Number(result.changes);
  }
}

function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Runs `fn` while no phone credential and no grant can change, in this or another process. First it deletes each grant
 * whose phone was revoked or whose project was removed, so that neither comes back with its old access.
 * The registry is always locked first. Another order could make two processes wait for each other.
 */
function settled<T>({ grants, registry, projectEpoch }: ResearchSources, fn: (phones: PhoneCredentialStore) => T): T {
  const phones = new PhoneCredentialStore(registry);
  const prune = () => {
    for (const { phone, project, epoch } of grants.list()) {
      if (!phones.isActive(phone) || projectEpoch(project) !== epoch) grants.remove(phone, project);
    }
  };
  return inTransaction(registry, () => grants.locked(() => {
    prune();
    return fn(phones);
  }));
}

/** Refuses an async function before it starts. For a promise from any other function it is too late: that work goes on. */
function runSync<A extends unknown[], T>(fn: (...args: A) => T, ...args: A): T {
  if (types.isAsyncFunction(fn)) throw new Error("Work under a research grant cannot be async");
  const value = fn(...args);
  if (typeof (value as { then?: unknown } | null | undefined)?.then === "function") throw new Error("Work under a research grant was async and can still run");
  return value;
}

function toGrant(row: Record<string, unknown>): ResearchGrant {
  if (!isScope(row.scope)) throw new Error("Unexpected scope of a research grant");
  return { id: String(row.id), phone: String(row.phone), project: String(row.project), epoch: String(row.epoch), scope: row.scope, grantedAt: Number(row.granted_at) };
}

// Looks before SQLite opens the file, because opening a database can already change files next to it.
// Closing a file drops the SQLite locks of this process on it, so do not open the store again inside locked().
function prepareFile(file: string): void {
  if (!path.isAbsolute(file)) throw new Error("The research grants need an absolute path");
  if (!isPrivate(path.dirname(file), true)) throw new Error("The folder of the research grants does not exist");
  for (const suffix of ["-journal", "-wal", "-shm"]) isPrivate(file + suffix, false);
  const exists = isPrivate(file, false);
  const fd = openSync(file, exists ? "r" : "wx", 0o600);
  try {
    const header = Buffer.alloc(100);
    const length = exists ? readSync(fd, header, 0, 100, 0) : 0;
    // The SQLite file format keeps the application ID at byte 68.
    if (length !== 0 && (length !== 100 || header.toString("latin1", 0, 16) !== "SQLite format 3\0" || header.readUInt32BE(68) !== APPLICATION)) {
      throw new Error("This file does not hold research grants");
    }
  } finally {
    closeSync(fd);
  }
}
/** False if nothing is there. */
function isPrivate(file: string, folder: boolean): boolean {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return false;
  if ((folder ? !st.isDirectory() : !st.isFile() || st.nlink !== 1) || st.mode & 0o077 || st.uid !== process.getuid?.()) {
    throw new Error("The research grants need a private file and folder");
  }
  return true;
}

/** The owner side. Use it only behind the desktop control token or in a command of the local account. */
export function researchOwner(sources: ResearchSources, now: () => number = Date.now): ResearchOwner {
  const { grants, projectEpoch } = sources;
  return {
    grant(phone, project, scope) {
      if (!isScope(scope)) throw new Error("Expected the scope read or assistant");
      return settled(sources, (phones) => {
        if (!uniqueId.test(phone) || !phones.isActive(phone)) throw new Error("Unknown or revoked phone credential");
        const epoch = uniqueId.test(project) ? projectEpoch(project) : null;
        if (!epoch) throw new Error("Unknown project");
        return grants.put(phone, project, epoch, scope, now());
      });
    },
    // It needs no answer from the registry or the projects, so that it also works while one of them fails.
    revoke: (phone, project) => grants.remove(phone, project),
    list: () => settled(sources, () => grants.list()),
    change(fn) {
      const result = settled(sources, () => runSync(fn));
      settled(sources, () => undefined);
      return result;
    },
  };
}

const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * The phone side. `sources` is null while the feature is off, and then every answer is no.
 * `origin` is the private HTTPS address of the page, such as https://hub.example.ts.net:8443.
 */
export function researchGate(
  config: PhoneProjectionConfig,
  origin: string,
  sources: ResearchSources | null,
): ResearchGate {
  const page = new URL(origin);
  const owner = config.trustedTailscaleUsers[0]?.toLowerCase();
  // The conditions of server/hubControl.ts, but for one person: a grant names a phone, not who holds it.
  if (!config.ready || !config.browserSignIn || !config.requireTailscaleIdentity || !owner || config.trustedTailscaleUsers.length !== 1 ||
      config.allowedHosts.length !== 1 || !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(config.allowedHosts[0]!) ||
      page.protocol !== "https:" || page.hostname !== config.allowedHosts[0] || page.origin !== origin) {
    throw new Error("Research access needs the trusted phone proxy with one owner");
  }

  const no = (reason: ResearchRefusal): { ok: false; status: 401 | 403; reason: ResearchRefusal } =>
    ({ ok: false, status: reason === "credential" ? 401 : 403, reason });

  /** Null if the request comes from the page of the owner. The credential is checked later, under the lock. */
  function outside({ headers, remoteAddress }: ResearchCall, writes: boolean): ResearchRefusal | null {
    const login = headers["tailscale-user-login"];
    if (!loopback.has(remoteAddress ?? "") || headers.host?.toLowerCase() !== page.host ||
        typeof login !== "string" || login.trim().toLowerCase() !== owner) return "proxy";
    // Another port of this host shares the cookie, so a write must prove that it comes from this page.
    if (headers.origin === undefined ? writes : headers.origin !== origin) return "origin";
    return writes && headers["x-am-research"] !== "1" ? "origin" : null;
  }

  return {
    enter(call, { project, scope }, act) {
      if (!sources) return no("off");
      if (!isScope(scope)) throw new Error("Expected the scope read or assistant");
      const refusal = outside(call, scope === "assistant");
      if (refusal) return no(refusal);
      return settled(sources, (phones) => {
        const phone = phones.verify(extractPhoneTokenFromHeaders(call.headers));
        if (!phone) return no("credential");
        const grant = sources.grants.find(phone.id, project);
        if (!grant || !covers(grant.scope, scope)) return no("grant");
        return { ok: true, value: runSync(act, { grant: grant.id, phone: phone.id, project, scope }) };
      });
    },
    resume(permit, act) {
      if (!sources) return no("off");
      return settled(sources, () => {
        const grant = sources.grants.find(permit.phone, permit.project);
        if (grant?.id !== permit.grant || !covers(grant.scope, permit.scope)) return no("grant");
        return { ok: true, value: runSync(act) };
      });
    },
    projects(call) {
      if (!sources) return no("off");
      const refusal = outside(call, false);
      if (refusal) return no(refusal);
      return settled(sources, (phones) => {
        const phone = phones.verify(extractPhoneTokenFromHeaders(call.headers));
        return phone ? { ok: true, value: sources.grants.list(phone.id).map((grant) => grant.project) } : no("credential");
      });
    },
  };
}
