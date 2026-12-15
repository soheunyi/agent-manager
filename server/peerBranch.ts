// Offline only. Rebuild the selected canonical path in an empty registry.
// Never clone a source DB and then delete rows: old pages can still contain
// messages, credentials and other workstreams.
import { DatabaseSync } from "node:sqlite";
import { uniqueId } from "../shared/hubProtocol.ts";
import { Registry } from "./registry.ts";
import { readOfflineImage, verifyBackup, verifyRegistryIntegrity, writePeerImage } from "./registryBackup.ts";

export function preparePeerBranch(backupDir: string, sha256: string, workstream: string, idea: string, destination: string) {
  if (!uniqueId.test(workstream) || !uniqueId.test(idea) || workstream === idea)
    throw new Error("Expected distinct workstream and idea UUIDs");
  const receipt = verifyBackup(backupDir, { expectedSha256: sha256 });
  const source = new DatabaseSync(":memory:");
  try {
    if (typeof source.deserialize !== "function" || typeof source.serialize !== "function")
      throw new Error("Registry preparation requires node:sqlite serialize and deserialize");
    source.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY");
    source.deserialize(readOfflineImage(receipt.backupFile, sha256));
    source.exec("PRAGMA query_only=ON");
    if (source.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('view','trigger')").get())
      throw new Error("Unexpected view or trigger on source");
    const root = source.prepare("SELECT 1 FROM workstreams WHERE id=?");
    // SQLite TEXT may contain a NUL. Check exact bytes before decoding parent
    // IDs so a truncated value cannot manufacture a different canonical edge.
    const node = source.prepare(`SELECT workstream_id,parent_id,status,pending,
      instr(workstream_id,char(0)) OR instr(coalesce(parent_id,''),char(0))
        OR instr(status,char(0)) AS invalid FROM ideas WHERE id=?`);
    if (!root.get(workstream) || node.get(workstream)) throw new Error("Missing or ambiguous workstream");
    // A selective copy cannot reset an existing pause, idempotency key or wake budget.
    for (const table of ["peer_exchanges", "peer_wake_chains", "peer_edge_cursors"]) {
      if (source.prepare("SELECT 1 FROM " + table + " WHERE workstream_id=?").get(workstream))
        throw new Error("Existing peer history requires a full migration");
    }
    const path = new Map<string, { parent: string | null; status: string }>();
    let current: string | null = idea;
    while (current !== null) {
      if (!uniqueId.test(current) || path.has(current) || root.get(current))
        throw new Error("Invalid or ambiguous parent chain");
      const row: ReturnType<typeof node.get> = node.get(current);
      if (!row || row.invalid !== 0 || row.workstream_id !== workstream ||
          (row.parent_id !== null && typeof row.parent_id !== "string"))
        throw new Error("Missing or mismatched idea");
      if (row.pending !== null || (row.status !== "active" && row.status !== "open"))
        throw new Error("Expected approved open or active ideas without pending changes");
      path.set(current, { parent: row.parent_id, status: row.status });
      current = row.parent_id;
    }

    const fresh = new Registry(":memory:", { cacheFile: ":memory:" });
    try {
      const db = fresh.getDatabase();
      // UUID labels avoid transferring even user-entered names. No agents,
      // memberships, coordinator, grants, collab edges or bindings are inferred.
      db.prepare("INSERT INTO workstreams(id,name,created_at) VALUES(?,?,0)").run(workstream, workstream);
      const add = db.prepare(`INSERT INTO ideas(id,workstream_id,parent_id,name,status,created_at,updated_at)
        VALUES(?,?,?,?,?,0,0)`);
      for (const [id, row] of [...path].reverse()) add.run(id, workstream, row.parent, id, row.status);
      verifyRegistryIntegrity(db);
      const copy = writePeerImage(receipt.backupFile, sha256, destination, Buffer.from(db.serialize()));
      return { ...copy, workstream, idea, ideas: path.size, sourceSha256: sha256 };
    } finally { fresh.close(); }
  } finally { source.close(); }
}
