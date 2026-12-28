// The server creates its notice tables at startup. A hub image that has them empty must still pair.
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { keepUnsentNotices } from "../server/claudeReconnect.ts";
import { CodexWakeStore } from "../server/codexWake.ts";
import { projectHubIdentity } from "../server/offlineHubIdentity.ts";
import { setupPeerRelayDelivery } from "../server/peerMailbox.ts";
import { Registry } from "../server/registry.ts";
import { UnreadWatch } from "../server/unreadWake.ts";

function image(change = ""): Buffer {
  const registry = new Registry(":memory:", { cacheFile: ":memory:" });
  try {
    const db = registry.getDatabase();
    setupPeerRelayDelivery(db);
    new CodexWakeStore(db);
    keepUnsentNotices(registry);
    new UnreadWatch(db);
    if (change) db.exec(change);
    return Buffer.from(db.serialize());
  } finally {
    registry.close();
  }
}

const supported = !!DatabaseSync.prototype.serialize && !!DatabaseSync.prototype.deserialize;

it.skipIf(!supported)("accepts empty notice tables and does not copy them", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.deserialize(projectHubIdentity(image()));
    expect(db.prepare("select name from sqlite_schema where name in ('codex_wakes','unsent_notices','unread_alerts')").all()).toEqual([]);
  } finally { db.close(); }
});

it.skipIf(!supported).each([
  "insert into codex_wakes values (1, 'thread', 'submission')",
  "insert into unsent_notices values (1, 'agent')",
  "insert into unread_alerts values ('agent', 1)",
])("refuses a hub with notice state: %s", change => {
  expect(() => projectHubIdentity(image(change))).toThrow(/independent workflow or delivery state/);
});
