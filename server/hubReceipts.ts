import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { HubReceipt } from "../shared/hubProtocol.ts";

// Persist acknowledgments, never the commands. A crash after reserving an
// action leaves an uncertain receipt instead of replaying terminal input.
export class ReceiptBuffer {
  private readonly db: DatabaseSync;
  private readonly peer: string;

  constructor(host: string, machine: string, token: string, dir = path.join(homedir(), ".config", "agent-manager", "node")) {
    fs.mkdirSync(dir, { mode: 0o700, recursive: true });
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid?.() || st.mode & 0o077) {
      throw new Error("Private device directory required");
    }
    this.peer = createHash("sha256").update(JSON.stringify([host, machine, token])).digest("hex");
    this.db = new DatabaseSync(path.join(dir, "receipts.db"));
    this.db.exec(`PRAGMA busy_timeout=2000;
      CREATE TABLE IF NOT EXISTS receipts(peer TEXT, id TEXT, result TEXT, confirmed INTEGER, updated INTEGER,
      PRIMARY KEY(peer,id));`);
    this.db.prepare("DELETE FROM receipts WHERE confirmed=1 AND updated<?").run(Date.now() - 86400000);
  }

  reserve(id: string) {
    return this.db.prepare("INSERT OR IGNORE INTO receipts VALUES(?,?,'uncertain',0,?)")
      .run(this.peer, id, Date.now()).changes === 1;
  }

  record(receipt: HubReceipt) {
    this.db.prepare("UPDATE receipts SET result=?,confirmed=0,updated=? WHERE peer=? AND id=?")
      .run(receipt.result, Date.now(), this.peer, receipt.id);
  }

  pending(): HubReceipt[] {
    return this.db.prepare("SELECT id,result FROM receipts WHERE peer=? AND confirmed=0 ORDER BY updated,id LIMIT 256")
      .all(this.peer) as unknown as HubReceipt[];
  }

  confirm(receipts: HubReceipt[]) {
    const ack = this.db.prepare("UPDATE receipts SET confirmed=1 WHERE peer=? AND id=? AND result=?");
    for (const row of receipts) ack.run(this.peer, row.id, row.result);
  }

  close() { this.db.close(); }
}
