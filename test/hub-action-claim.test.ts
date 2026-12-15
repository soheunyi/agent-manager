import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { HubActions } from "../server/hubActions.ts";
import { HubStore } from "../server/hubStore.ts";

it("keeps enrollment and grants locked through the claim and commits before completion", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-action-claims-"));
  const file = path.join(dir, "devices.db"), config = path.join(dir, "config.json");
  const action = { machine: "cpu", name: "status", kind: "github.pr", repo: "org/project", number: 5 };
  fs.writeFileSync(config, JSON.stringify([action]), { mode: 0o600 });
  const store = new HubStore(file, config);
  const other = new DatabaseSync(file);
  try {
    const device = store.enroll("cpu"), phone = randomUUID(), id = randomUUID();
    store.grant(phone, "cpu");
    const original = HubActions.prototype.claim;
    const claim = vi.spyOn(HubActions.prototype, "claim").mockImplementation(function (this: HubActions, ...args) {
      expect(() => other.exec("BEGIN IMMEDIATE")).toThrow(/locked/);
      const finish = original.apply(this, args);
      return async () => {
        expect(other.prepare("SELECT state FROM action_requests WHERE id=?").get(id)?.state).toBe("denied");
        other.exec("BEGIN IMMEDIATE; ROLLBACK");
        return finish();
      };
    });
    store.requestAction(device, "cpu", action.name, id);
    expect((await store.decideAction(phone, "cpu", id, false))?.state).toBe("denied");
    other.prepare("DELETE FROM grants WHERE phone=?").run(phone);
    const next = randomUUID();
    store.requestAction(device, "cpu", action.name, next);
    expect(() => store.decideAction(phone, "cpu", next, true)).toThrow(/No access/);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(store.requestAction(device, "cpu", action.name, next)?.state).toBe("pending");
  } finally {
    vi.restoreAllMocks();
    other.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
