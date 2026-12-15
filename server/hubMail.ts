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

export function pickupMail(app: string, session: string, file = mailFile) {
  if (!existsSync(file)) return "";
  const db = openMail(file);
  try {
    db.exec("PRAGMA busy_timeout=250; BEGIN IMMEDIATE");
    const entries = db.prepare("SELECT * FROM mail WHERE app=? AND session=? AND expires>? ORDER BY seq LIMIT 10")
      .all(app, session, Date.now());
    for (const row of entries) db.prepare("DELETE FROM mail WHERE seq=?").run(row.seq!);
    db.exec("COMMIT");
    return entries.map(row => String(row.command).startsWith("peer:") ? String(row.text) : "[Agent Manager] Phone instruction: " + row.text).join("\n\n");
  } finally { db.close(); }
}

function openMail(file: string) {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const parent = lstatSync(dir);
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || parent.mode & 0o077) {
    throw new Error("Private mail directory required");
  }
  if (existsSync(file)) {
    const st = lstatSync(file);
    if (!st.isFile() || st.uid !== process.getuid?.() || st.nlink !== 1) throw new Error("Invalid mail file");
  }
  const db = new DatabaseSync(file);
  try { chmodSync(file, 0o600); }
  catch (error) { db.close(); throw error; }
  return db;
}
