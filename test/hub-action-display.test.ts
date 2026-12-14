import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HubActions } from "../server/hubActions.ts";

const calls = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile(file: string, args: string[], _opts: unknown, cb: (err: null, result: {stdout: string}) => void) {
    calls(file, args);
    cb(null, { stdout: "open\n" });
  },
}));

const url = "https://example.invalid/team/overview";
const hash = "3".repeat(64);
let dir: string, db: DatabaseSync, actions: HubActions;
beforeEach(() => {
  calls.mockClear();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-display-"));
  const config = path.join(dir, "actions.json");
  fs.writeFileSync(config, JSON.stringify([
    {machine:"cpu", name:"browse", kind:"browser.open", url},
    {machine:"cpu", name:"lookup", kind:"github.pr", repo:"org/example", number:14},
    {machine:"cpu", name:"job", kind:"slurm.submit", alias:"cluster", script:"/jobs/task.sbatch",
      sha256: hash, fingerprint:"SHA256:" + "a".repeat(43)},
  ]), {mode:0o600});
  db = new DatabaseSync(":memory:");
  actions = new HubActions(db, config);
});
afterEach(() => { db.close(); fs.rmSync(dir, {recursive:true, force:true}); });

it("previews the exact page and script identity, invoking only the pinned browser and PR commands", async () => {
  for (const [name, target] of [["browse", url], ["lookup", "org/example#14"], ["job", "cluster · task.sbatch · SHA-256 " + hash]] as const) {
    const id = randomUUID();
    expect(actions.request("cpu", name, id, 1)).not.toHaveProperty("target");
    expect(actions.forPhone("cpu", 2)).toContainEqual(expect.objectContaining({id, target}));
    if (name !== "job") expect((await actions.decide("cpu", id, "phone", true, 3)).state).toBe("completed");
  }
  expect(calls.mock.calls).toEqual([
    ["/usr/bin/open", [url]],
    ["gh", ["api", "--hostname", "github.com", "repos/org/example/pulls/14", "--jq", expect.stringContaining(".merged")]],
  ]);
});

it("projects timeouts without any writes or agent actions during status reads", () => {
  const id = randomUUID(), pending = randomUUID();
  actions.request("cpu", "browse", id, 1);
  actions.claim("cpu", id, "phone", true, 2);
  actions.request("cpu", "job", pending, 3);
  db.exec("PRAGMA query_only=ON");
  expect(actions.forPhone("cpu", 60001)).toContainEqual(expect.objectContaining({id, state:"running"}));
  expect(actions.forPhone("cpu", 60002)).toContainEqual(expect.objectContaining({id, state:"uncertain"}));
  expect(actions.forPhone("cpu", 300003)).toContainEqual(expect.objectContaining({id:pending, state:"expired"}));
  expect(calls).not.toHaveBeenCalled();
  db.exec("PRAGMA query_only=OFF");
  expect(actions.request("cpu", "browse", id, 300004).state).toBe("uncertain");
});

it("caps pending and stored IDs while still answering retries", () => {
  const id = randomUUID();
  actions.request("cpu", "lookup", id, 1);
  for (let i = 1; i < 8; i++) actions.request("cpu", "lookup", randomUUID(), 1);
  expect(() => actions.request("cpu", "lookup", randomUUID(), 2)).toThrow(/Too many pending/);
  db.exec(`WITH RECURSIVE nums(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM nums WHERE x<9992)
    INSERT INTO action_requests SELECT x,'cpu','lookup','github.pr','hash','denied',0,NULL,0,NULL FROM nums`);
  expect(() => actions.request("cpu", "lookup", randomUUID(), 300001)).toThrow(/capacity/);
  expect(actions.request("cpu", "lookup", id, 300001).state).toBe("expired");
  expect(calls).not.toHaveBeenCalled();
});
