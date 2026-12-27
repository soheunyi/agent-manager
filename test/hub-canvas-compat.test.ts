import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectHubIdentity } from "../server/offlineHubIdentity.ts";
import { setupPeerRelayDelivery } from "../server/peerMailbox.ts";
import { Registry } from "../server/registry.ts";

// Synthetic hub images only. Offline pairing must accept a hub last opened before the free-form map,
// and must not relax any other check.
describe.skipIf(!DatabaseSync.prototype.serialize || !DatabaseSync.prototype.deserialize)("hub images and the map canvas", () => {
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "am-hub-canvas-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function image(change = ""): Buffer {
    const registry = new Registry(":memory:", { cacheFile: ":memory:" });
    try {
      const db = registry.getDatabase();
      setupPeerRelayDelivery(db);
      db.exec(`INSERT INTO agents(id,source,kind,external_id,created_at,last_seen_at) VALUES('desk','codex-app','codex','one',1,2)`);
      if (change) db.exec(change);
      const file = join(dir, "hub.db");
      db.prepare("VACUUM INTO ?").run(file);
      return readFileSync(file);
    } finally { registry.close(); }
  }

  function agentIds(bytes: Uint8Array): unknown[] {
    const db = new DatabaseSync(":memory:");
    try {
      db.deserialize(bytes);
      return db.prepare("SELECT id FROM agents").all().map((row) => row.id);
    } finally { db.close(); }
  }

  it("accepts a hub from before the canvas and one with an empty canvas", () => {
    expect(agentIds(projectHubIdentity(image("DROP TABLE idea_canvas")))).toEqual(["desk"]);
    rmSync(join(dir, "hub.db"));
    expect(agentIds(projectHubIdentity(image()))).toEqual(["desk"]);
  });

  it.each([
    ["a populated canvas", "INSERT INTO idea_canvas VALUES('w',1,'{}',1)", /independent workflow/],
    ["a canvas with another definition", "DROP TABLE idea_canvas; CREATE TABLE idea_canvas(workstream_id text primary key, canvas text)", /schema mismatch/],
    ["a canvas without its key", "DROP TABLE idea_canvas; CREATE TABLE idea_canvas(workstream_id text)", /schema mismatch/],
    ["an extra canvas index", "CREATE INDEX extra ON idea_canvas(revision)", /Unexpected hub schema/],
    ["another table's object under the canvas name", "DROP TABLE idea_canvas; CREATE INDEX idea_canvas ON agents(kind)", /schema mismatch/],
    ["an old hub that lacks another table", "DROP TABLE idea_canvas; DROP TABLE status_events", /Incomplete/],
  ])("refuses %s", (_, change, message) => {
    expect(() => projectHubIdentity(image(change))).toThrow(message);
  });
});
