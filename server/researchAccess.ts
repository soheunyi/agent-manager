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
import { uniqueId } from "../shared/hubProtocol.ts";
import type { PhoneCredentialStore } from "./phoneCredentials.ts";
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

/** An async function would go on after the permission was last checked. Store the work here, then start it with resume(). */
type Sync<T> = T extends PromiseLike<unknown> ? never : T;

/** All that the phone side gets. */
export interface ResearchGate {
  /** Checks one request and runs `act` under the permission. A revocation comes before the check or after `act`. */
  enter<T>(call: ResearchCall, need: { project: string; scope: ResearchScope }, act: (permit: ResearchPermit) => Sync<T>): ResearchResult<T>;
  /** Checks again for work that an accepted request left behind: before an assistant turn, and before each event of a stream. */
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
}

const isScope = (value: unknown): value is ResearchScope => value === "read" || value === "assistant";
const covers = (has: ResearchScope, need: ResearchScope) => has === need || (has === "assistant" && need === "read");

// "ARGr" in the file header. It keeps this store from opening any other database, such as the registry.
const APPLICATION = 0x41524772;
const SCHEMA = `
CREATE TABLE research_grants(
  phone TEXT NOT NULL, project TEXT NOT NULL,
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
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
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

  put(phone: string, project: string, scope: ResearchScope, now: number): ResearchGrant {
    return this.locked(() => {
      const old = this.find(phone, project);
      if (old?.scope === scope) return old;
      const grant: ResearchGrant = { id: randomUUID(), phone, project, scope, grantedAt: now };
      this.db.prepare("INSERT OR REPLACE INTO research_grants(phone,project,id,scope,granted_at) VALUES(?,?,?,?,?)")
        .run(phone, project, grant.id, scope, now);
      return grant;
    });
  }

  remove(phone: string, project?: string): number {
    const result = project === undefined
      ? this.db.prepare("DELETE FROM research_grants WHERE phone=?").run(phone)
      : this.db.prepare("DELETE FROM research_grants WHERE phone=? AND project=?").run(phone, project);
    return Number(result.changes);
  }
}

function toGrant(row: Record<string, unknown>): ResearchGrant {
  if (!isScope(row.scope)) throw new Error("Unexpected scope of a research grant");
  return { id: String(row.id), phone: String(row.phone), project: String(row.project), scope: row.scope, grantedAt: Number(row.granted_at) };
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

/**
 * The owner side. Use it only behind the desktop control token or in a command of the local account.
 * `hasProject` says if the Hub knows this project, so that a wrong ID gets no grant.
 */
export function researchOwner(
  grants: ResearchGrants,
  phones: Pick<PhoneCredentialStore, "isActive">,
  hasProject: (project: string) => boolean,
  now: () => number = Date.now,
): ResearchOwner {
  return {
    grant(phone, project, scope) {
      if (!uniqueId.test(phone) || !phones.isActive(phone)) throw new Error("Unknown or revoked phone credential");
      if (!uniqueId.test(project) || !hasProject(project)) throw new Error("Unknown project");
      if (!isScope(scope)) throw new Error("Expected the scope read or assistant");
      return grants.put(phone, project, scope, now());
    },
    revoke: (phone, project) => grants.remove(phone, project),
    list: () => grants.list(),
  };
}

const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * The phone side. `grants` is null while the feature is off, and then every answer is no.
 * `origin` is the private HTTPS address of the page, such as https://hub.example.ts.net:8443.
 */
export function researchGate(
  config: PhoneProjectionConfig,
  origin: string,
  phones: Pick<PhoneCredentialStore, "verify" | "isActive">,
  grants: ResearchGrants | null,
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

  /** The ID of the phone credential, or why there is none. */
  function identify({ headers, remoteAddress }: ResearchCall, writes: boolean): { phone: string } | ResearchRefusal {
    const login = headers["tailscale-user-login"];
    if (!loopback.has(remoteAddress ?? "") || headers.host?.toLowerCase() !== page.host ||
        typeof login !== "string" || login.trim().toLowerCase() !== owner) return "proxy";
    // Another port of this host shares the cookie, so a write must prove that it comes from this page.
    if (headers.origin === undefined ? writes : headers.origin !== origin) return "origin";
    if (writes && headers["x-am-research"] !== "1") return "origin";
    const phone = phones.verify(extractPhoneTokenFromHeaders(headers));
    return phone ? { phone: phone.id } : "credential";
  }

  function run<T>(store: ResearchGrants, allowed: () => ResearchPermit | null, act: (permit: ResearchPermit) => T): ResearchResult<T> {
    return store.locked(() => {
      const permit = allowed();
      if (!permit) return no("grant");
      const value = act(permit);
      if (typeof (value as { then?: unknown } | null | undefined)?.then === "function") throw new Error("Work under a research grant cannot be async");
      return { ok: true, value };
    });
  }

  return {
    enter(call, { project, scope }, act) {
      if (!grants) return no("off");
      if (!isScope(scope)) throw new Error("Expected the scope read or assistant");
      const caller = identify(call, scope === "assistant");
      if (typeof caller === "string") return no(caller);
      return run(grants, () => {
        const grant = grants.find(caller.phone, project);
        return grant && covers(grant.scope, scope) ? { grant: grant.id, phone: caller.phone, project, scope } : null;
      }, act);
    },
    resume(permit, act) {
      if (!grants) return no("off");
      return run(grants, () => {
        const grant = grants.find(permit.phone, permit.project);
        return grant?.id === permit.grant && covers(grant.scope, permit.scope) && phones.isActive(permit.phone) ? permit : null;
      }, act);
    },
    projects(call) {
      if (!grants) return no("off");
      const caller = identify(call, false);
      return typeof caller === "string" ? no(caller) : { ok: true, value: grants.list(caller.phone).map((grant) => grant.project) };
    },
  };
}
