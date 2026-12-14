import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

// A local delivery buffer only. No copy of the registry or chat history.
export const mailFile = path.join(homedir(), ".config", "agent-manager", "node", "mail.db");
export function bufferMail(app: "codex" | "claude", session: string, id: string, text: string, file = mailFile) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout=1500;
      CREATE TABLE IF NOT EXISTS mail(seq INTEGER PRIMARY KEY AUTOINCREMENT,app TEXT,session TEXT,
        command TEXT UNIQUE,text TEXT,expires INTEGER);`);
    const now = Date.now();
    db.prepare("DELETE FROM mail WHERE expires<=?").run(now);
    const result = db.prepare("INSERT OR IGNORE INTO mail(app,session,command,text,expires) VALUES(?,?,?,?,?)")
      .run(app, session, id, text, now + 86400000);
    return result.changes ? Number(result.lastInsertRowid) : null;
  } finally { db.close(); }
}

export function pickupMail(app: string, session: string, file = mailFile) {
  if (!existsSync(file)) return "";
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=250; BEGIN IMMEDIATE");
    const entries = db.prepare("SELECT * FROM mail WHERE app=? AND session=? AND expires>? ORDER BY seq LIMIT 10")
      .all(app, session, Date.now());
    for (const row of entries) db.prepare("DELETE FROM mail WHERE seq=?").run(row.seq!);
    db.exec("COMMIT");
    return entries.map(row => "[Agent Manager] Phone instruction: " + row.text).join("\n\n");
  } finally { db.close(); }
}
