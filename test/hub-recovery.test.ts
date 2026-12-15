import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { HubStore } from "../server/hubStore.ts";

it("isolates damaged saved reports until a valid new poll arrives", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bad-report-"));
  const file = path.join(dir, "devices.db");
  const store = new HubStore(file);
  try {
    const laptop = store.enroll("laptop");
    const cpu = store.enroll("cpu");
    const blocked = { provider: "codex", session: "same", revision: "a", status: "blocked" as const, pane: "w1:p1" };
    store.poll(laptop, [blocked], [], () => true);
    store.poll(cpu, [blocked], [], () => true);
    const raw = new DatabaseSync(file);
    try {
      for (const malformed of ["[null]", "invalid", "{}", '[{"status":"blocked"}]']) {
        raw.prepare("UPDATE devices SET agents=? WHERE machine='cpu'").run(malformed);
        const events = store.attention(["cpu", "laptop"]);
        expect(events).toHaveLength(1);
        expect(events[0]?.key).toMatch(/^machine:laptop:/);
      }
    } finally { raw.close(); }
    store.poll(cpu, [blocked], [], () => true);
    expect(store.attention(["cpu", "laptop"])).toHaveLength(2);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
