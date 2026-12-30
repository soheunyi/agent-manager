// Independent revocable phone credentials stored in registry.db (`phone_credentials`).
// Security invariants:
// - Stores ONLY SHA-256 hashes (`token_hash`) — NEVER plaintext tokens.
// - Completely separate from AM's desktop bearer token (`~/.config/agent-manager/token`).
// - `allow_sensitive_details` defaults to 0 (false); explicit opt-in required.
// - Revocation marks `revoked_at` immediately so future requests fail and active SSE streams close.

import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { PhoneCredentialView } from "../shared/types.ts";
import { RegistryError } from "./registryError.ts";

export const PHONE_TOKEN_PREFIX = "amp_";
export const MAX_PHONE_CREDENTIAL_LABEL = 80;

export interface PhoneCredentialRow {
  id: string;
  label: string;
  token_hash: string;
  created_at: number;
  revoked_at: number | null;
  last_used_at: number | null;
  allow_sensitive_details: number;
}

export function hashPhoneToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function rowToView(row: PhoneCredentialRow): PhoneCredentialView {
  return {
    id: row.id,
    label: row.label,
    createdAt: row.created_at,
    revokedAt: row.revoked_at ?? null,
    lastUsedAt: row.last_used_at ?? null,
    allowSensitiveDetails: row.allow_sensitive_details === 1,
  };
}

/** Additive migration for M4c revocable phone credentials inside registry.db. */
export function migratePhoneCredentialTables(db: DatabaseSync): void {
  db.exec(`
    create table if not exists phone_credentials (
      id                      text primary key,
      label                   text not null,
      token_hash              text not null unique,
      created_at              integer not null,
      revoked_at              integer,
      last_used_at            integer,
      allow_sensitive_details integer not null default 0 check (allow_sensitive_details in (0, 1))
    );
    create index if not exists phone_credentials_active
      on phone_credentials(revoked_at, created_at);
  `);
}

export class PhoneCredentialStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /**
   * Issues a new revocable phone credential.
   * Returns the plaintext token ONCE; only its SHA-256 hash is persisted in SQLite.
   */
  issue(
    input: { label?: unknown; allowSensitiveDetails?: unknown },
    now = Date.now(),
  ): { credential: PhoneCredentialView; token: string } {
    const rawLabel = input.label;
    if (typeof rawLabel !== "string") {
      throw new RegistryError(400, "label must be a non-empty string");
    }
    const label = rawLabel.trim();
    if (label.length === 0 || label.length > MAX_PHONE_CREDENTIAL_LABEL) {
      throw new RegistryError(400, `label must be 1 to ${MAX_PHONE_CREDENTIAL_LABEL} characters`);
    }

    let allowSensitive = 0;
    if (input.allowSensitiveDetails !== undefined) {
      if (typeof input.allowSensitiveDetails !== "boolean") {
        throw new RegistryError(400, "allowSensitiveDetails must be a boolean");
      }
      allowSensitive = input.allowSensitiveDetails ? 1 : 0;
    }

    const id = crypto.randomUUID();
    const token = `${PHONE_TOKEN_PREFIX}${crypto.randomBytes(32).toString("hex")}`;
    const tokenHash = hashPhoneToken(token);

    this.db
      .prepare(
        `insert into phone_credentials (
           id, label, token_hash, created_at, revoked_at, last_used_at, allow_sensitive_details
         ) values (?, ?, ?, ?, null, null, ?)`,
      )
      .run(id, label, tokenHash, now, allowSensitive);

    const row = this.db
      .prepare("select * from phone_credentials where id = ?")
      .get(id) as unknown as PhoneCredentialRow;
    return { credential: rowToView(row), token };
  }

  /** Lists all phone credentials (metadata only — never returns hashes or plaintext tokens). */
  list(): PhoneCredentialView[] {
    const rows = this.db
      .prepare("select * from phone_credentials order by created_at desc, id asc")
      .all() as unknown as PhoneCredentialRow[];
    return rows.map(rowToView);
  }

  /** Gets a single credential's metadata by ID, or null if not found. */
  get(id: string): PhoneCredentialView | null {
    const row = this.db
      .prepare("select * from phone_credentials where id = ?")
      .get(id) as unknown as PhoneCredentialRow | undefined;
    return row ? rowToView(row) : null;
  }

  /** Revokes a credential by ID. Idempotent if already revoked; throws 404 if unknown. */
  revoke(id: string, now = Date.now()): { credential: PhoneCredentialView; alreadyRevoked: boolean } {
    const existing = this.db
      .prepare("select * from phone_credentials where id = ?")
      .get(id) as unknown as PhoneCredentialRow | undefined;
    if (!existing) {
      throw new RegistryError(404, "unknown phone credential");
    }
    if (existing.revoked_at !== null) {
      return { credential: rowToView(existing), alreadyRevoked: true };
    }
    this.db
      .prepare("update phone_credentials set revoked_at = ? where id = ? and revoked_at is null")
      .run(now, id);
    const updated = this.db
      .prepare("select * from phone_credentials where id = ?")
      .get(id) as unknown as PhoneCredentialRow;
    return { credential: rowToView(updated), alreadyRevoked: false };
  }

  /**
   * Verifies a presented phone token against active SHA-256 hashes using constant-time comparison.
   * Updates `last_used_at` on success. Returns null if invalid, missing prefix, or revoked.
   */
  verify(rawToken: string | null | undefined, now = Date.now()): PhoneCredentialView | null {
    if (!rawToken || typeof rawToken !== "string") return null;
    const trimmed = rawToken.trim();
    if (!trimmed.startsWith(PHONE_TOKEN_PREFIX) || trimmed.length < PHONE_TOKEN_PREFIX.length + 32) {
      return null;
    }
    const givenHashHex = hashPhoneToken(trimmed);
    const row = this.db
      .prepare("select * from phone_credentials where token_hash = ?")
      .get(givenHashHex) as unknown as PhoneCredentialRow | undefined;
    if (!row || row.revoked_at !== null) return null;

    const expectedBuf = Buffer.from(row.token_hash, "hex");
    const givenBuf = Buffer.from(givenHashHex, "hex");
    if (expectedBuf.length !== givenBuf.length || !crypto.timingSafeEqual(expectedBuf, givenBuf)) {
      return null;
    }

    this.db.prepare("update phone_credentials set last_used_at = ? where id = ?").run(now, row.id);
    return rowToView({ ...row, last_used_at: now });
  }

  /** Returns true only while the credential exists and has not been revoked. */
  isActive(id: string): boolean {
    const row = this.db
      .prepare("select revoked_at from phone_credentials where id = ?")
      .get(id) as { revoked_at: number | null } | undefined;
    return Boolean(row && row.revoked_at === null);
  }
}
