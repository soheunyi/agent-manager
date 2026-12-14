import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, lstatSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { validText, type HubAgent } from "../shared/hubProtocol.ts";

const defaultFile = path.join(homedir(), ".config", "agent-manager", "node", "results.db");
const maxAge = 24 * 3600000;

function open(file: string) {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const item of [dir, file]) {
    if (item === file && !existsSync(file)) continue;
    const stat = lstatSync(item);
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o077) || (item === file ? !stat.isFile() : !stat.isDirectory())) {
      throw new Error("Expected private node storage");
    }
  }
  const db = new DatabaseSync(file);
  try {
    chmodSync(file, 0o600);
    db.exec(`PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS results(provider TEXT,session TEXT,summary TEXT,expires INTEGER,
        PRIMARY KEY(provider, session))`);
    return db;
  } catch (err) { db.close(); throw err; }
}

// An explicit publication, never a scan of the terminal, history or experiment logs.
export function publishResult(provider: string, session: string, summary: string | null, file = defaultFile, now = Date.now()) {
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(provider) || !/^[a-zA-Z0-9_:.+-]{1,140}$/.test(session)) {
    throw new Error("Invalid provider or session");
  }
  if (summary !== null && (!validText(summary) || Buffer.byteLength(summary) > 2000 ||
      /(?:-----BEGIN [^-]*PRIVATE KEY|\b(?:amd_|amp_)[0-9a-f]{64}|\bBearer\s+\S+|[?&]token=|\b(?:password|secret|api[_-]?key)\s*[:=])/i.test(summary))) {
    throw new Error("Use a short nonsecret result of at most 2000 UTF-8 bytes");
  }
  const db = open(file);
  try {
    db.prepare("DELETE FROM results WHERE expires<=? OR (provider=? AND session=?)").run(now, provider, session);
    if (summary !== null) db.prepare("INSERT INTO results VALUES (?,?,?,?)").run(provider, session, summary, now + maxAge);
  } finally { db.close(); }
}

export function includeResults(agents: HubAgent[], file = defaultFile, now = Date.now()): HubAgent[] {
  if (!existsSync(file)) return agents;
  const db = open(file);
  try {
    db.prepare("DELETE FROM results WHERE expires<=?").run(now);
    const get = db.prepare("SELECT summary FROM results WHERE provider=? AND session=? AND expires>?");
    const counts = new Map<string, number>();
    for (const a of agents) {
      const id = a.provider + ":" + a.session;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return agents.map(a => {
      if (counts.get(a.provider + ":" + a.session) !== 1) return a;
      const summary = get.get(a.provider, a.session, now)?.summary;
      return typeof summary === "string" ? { ...a, summary } : a;
    });
  } finally { db.close(); }
}
