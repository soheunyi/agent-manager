// The server creates claude_relays at startup. A hub image that has it empty must still pair.
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { ClaudeRelay } from "../server/claudeRelay.ts";
import { projectHubIdentity } from "../server/offlineHubIdentity.ts";
import { setupPeerRelayDelivery } from "../server/peerMailbox.ts";
import { Registry } from "../server/registry.ts";

function image(change = ""): Buffer {
  const registry = new Registry(":memory:", { cacheFile: ":memory:" });
  try {
    const db = registry.getDatabase();
    setupPeerRelayDelivery(db);
    new ClaudeRelay(db, { session: () => null, absent: async () => false, live: async () => false, ask: async () => undefined });
    if (change) db.exec(change);
    return Buffer.from(db.serialize());
  } finally {
    registry.close();
  }
}

const supported = !!DatabaseSync.prototype.serialize && !!DatabaseSync.prototype.deserialize;

it.skipIf(!supported)("accepts an empty relay table and does not copy it", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.deserialize(projectHubIdentity(image()));
    expect(db.prepare("select name from sqlite_schema where name = 'claude_relays'").all()).toEqual([]);
  } finally { db.close(); }
});

it.skipIf(!supported)("refuses a hub with a wake request", () => {
  expect(() => projectHubIdentity(image("insert into claude_relays values ('a', 1, 'h', 's', 'r', 'rs', 1, 'asked')")))
    .toThrow(/independent workflow or delivery state/);
});

it.skipIf(!supported)("still refuses a hub with an unexpected table", () => {
  expect(() => projectHubIdentity(image("create table claude_other (agent_id text)"))).toThrow("Unexpected hub schema");
});
