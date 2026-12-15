import { uniqueId } from "../shared/hubProtocol.ts";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

// A local delivery buffer only. No copy of the registry or chat history.
export const mailFile = path.join(homedir(), ".config", "agent-manager", "node", "mail.db");
export const peerMailFile = path.join(path.dirname(mailFile), "peer-mail.db");
export class MailSetupError extends Error {}

export function bufferMail(app: "codex" | "claude", session: string, id: string, text: string, file = mailFile) {
  let db: DatabaseSync | undefined;
  let inserting = false;
  try {
    db = openMail(file);
    db.exec(`PRAGMA busy_timeout=1500;
      CREATE TABLE IF NOT EXISTS mail(seq INTEGER PRIMARY KEY AUTOINCREMENT,app TEXT,session TEXT,
        command TEXT UNIQUE,text TEXT,expires INTEGER);`);
    const now = Date.now();
    db.prepare("DELETE FROM mail WHERE expires<=?").run(now);
    const insert = db.prepare("INSERT OR IGNORE INTO mail(app,session,command,text,expires) VALUES(?,?,?,?,?)");
    inserting = true;
    const result = insert.run(app, session, id, text, id.startsWith("peer:") ? Number.MAX_SAFE_INTEGER : now + 86400000);
    return result.changes ? Number(result.lastInsertRowid) : null;
  } catch (error) {
    if (inserting) throw error;
    throw new MailSetupError(error instanceof Error ? error.message : "Mail setup failed", { cause: error });
  } finally { db?.close(); }
}

// A relayed exchange stays bound to the original hub and enrollment even
// if a different reporter uses this profile before the hook runs.
export function pickupScope({ host, machine, token }: { host: string; machine: string; token: string }) {
  return createHash("sha256").update(JSON.stringify(["peer-pickup", host, machine, token])).digest("hex");
}

export function pendingPickups(file: string, scope: string): string[] {
  if (!existsSync(file)) return [];
  const db = openMail(file, true);
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pickups'").get()) return [];
    const pending: string[] = [];
    for (const { id } of db.prepare("SELECT id FROM pickups WHERE scope=? ORDER BY attempts,rowid").iterate(scope)) {
      if (typeof id === "string" && uniqueId.test(id)) pending.push(id);
      if (pending.length === 64) break;
    }
    return pending;
  } finally { db.close(); }
}

export function confirmPickups(file: string, scope: string, sent: string[], response: unknown) {
  if (!sent.length || !Array.isArray(response) || response.length > sent.length ||
      new Set(response).size !== response.length || response.some(id => !sent.includes(id)) || !existsSync(file)) return;
  const db = openMail(file);
  try {
    db.exec("PRAGMA busy_timeout=250; BEGIN IMMEDIATE");
    const drop = db.prepare("DELETE FROM pickups WHERE scope=? AND id=?");
    // A missing exchange must not hide later receipts forever.
    const retry = db.prepare("UPDATE pickups SET attempts=attempts+1 WHERE scope=? AND id=?");
    for (const id of sent) (response.includes(id) ? drop : retry).run(scope, id);
    db.exec("COMMIT");
  } finally { db.close(); }
}

export function pickupMail(app: string, session: string, file = mailFile) {
  if (!existsSync(file)) return "";
  const db = openMail(file);
  try {
    db.exec("PRAGMA busy_timeout=250; BEGIN IMMEDIATE");
    const entries = db.prepare("SELECT * FROM mail WHERE app=? AND session=? AND expires>? ORDER BY seq LIMIT 10")
      .all(app, session, Date.now());
    for (const row of entries) {
      const match = /^peer:([a-f0-9]{64}):(.+)$/.exec(String(row.command));
      if (match && uniqueId.test(match[2]!)) {
        db.exec(`CREATE TABLE IF NOT EXISTS pickups(scope TEXT NOT NULL,id TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope,id)) STRICT`);
        db.prepare("INSERT OR IGNORE INTO pickups(scope,id) VALUES(?,?)").run(match[1]!, match[2]!);
      }
      db.prepare("DELETE FROM mail WHERE seq=?").run(row.seq!);
    }
    db.exec("COMMIT");
    return entries.map(row => String(row.command).startsWith("peer:") ? String(row.text) : "[Agent Manager] Phone instruction: " + row.text).join("\n\n");
  } finally { db.close(); }
}

function openMail(file: string, readOnly = false) {
  const dir = path.dirname(file);
  if (!readOnly) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const parent = lstatSync(dir);
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || parent.mode & 0o077) {
    throw new Error("Private mail directory required");
  }
  if (existsSync(file)) {
    const st = lstatSync(file);
    if (!st.isFile() || st.uid !== process.getuid?.() || st.nlink !== 1) throw new Error("Invalid mail file");
  }
  const db = new DatabaseSync(file, { readOnly });
  if (readOnly) return db;
  try { chmodSync(file, 0o600); }
  catch (error) { db.close(); throw error; }
  return db;
}
