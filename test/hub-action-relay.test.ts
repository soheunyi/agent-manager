import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { HubStore } from "../server/hubStore.ts";

it("keeps the read-only action catalog separate from writable ownership and delivers both after restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "hub-action-relay-"));
  const relayFile = join(root, "ownership"), actionConfig = join(root, "catalog");
  const db = new DatabaseSync(relayFile);
  const file = join(root, "devices.db");
  const machine = "laptop", phone = randomUUID(), tree = randomUUID(), idea = randomUUID();
  const pane = "codex-app:example", id = randomUUID();
  const catalog = JSON.stringify([{machine, name:"lookup", kind:"github.pr", repo:"org/example", number:1}]);
  writeFileSync(actionConfig, catalog, { mode:0o600 });
  let store = new HubStore(file, { relayFile, actionConfig });
  try {
    const token = store.enroll(machine);
    store.grant(phone, machine);
    relayOwnerCommand(db, ["register", tree, idea, machine]);
    relayOwnerCommand(db, ["bind", tree, "0", machine, pane]);
    store.requestAction(token, machine, "lookup", id);
    const mail = store.queueIdea(phone, idea, randomUUID(), "Check the original report.");
    store.close();
    store = new HubStore(file, { relayFile, actionConfig });
    expect(store.view(phone)[0]).toMatchObject({
      ideas:[{ idea, pane }], actions:[{id, target:"org/example#1", state:"pending"}],
    });
    expect((await store.decideAction(phone, machine, id, false)).state).toBe("denied");
    const result = store.poll(token, [{pane, provider:"codex-app", session:"example", revision:"abc", status:"active"}], [], () => true);
    expect(result.commands.map(command => command.id)).toEqual([mail]);
    expect(readFileSync(actionConfig, "utf8")).toBe(catalog);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='action_requests'").get()).toBeUndefined();
  } finally {
    store.close();
    db.close();
    rmSync(root, { recursive:true, force:true });
  }
});
