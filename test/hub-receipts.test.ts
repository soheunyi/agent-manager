import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ReceiptBuffer } from "../server/hubReceipts.ts";
import { HubStore } from "../server/hubStore.ts";
import { randomUUID } from "node:crypto";

it("keeps acknowledgments across a crash, scopes them to the enrollment, and never repeats a claim", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-receipts-"));
  const open = (host = "host", token = "fixture") => new ReceiptBuffer(host, "laptop", token, dir);
  const id = randomUUID();
  try {
    const original = open();
    expect(original.reserve(id)).toBe(true);
    original.close();
    const other = open("host", "different");
    expect(other.pending()).toEqual([]);
    other.close();
    const restarted = open();
    expect(restarted.reserve(id)).toBe(false);
    const stale = restarted.pending();
    expect(stale).toEqual([{ id, result: "uncertain" }]);
    restarted.record({ id, result: "submitted" });
    restarted.confirm(stale);
    expect(restarted.pending()).toEqual([{ id, result: "submitted" }]);
    restarted.confirm(restarted.pending());
    expect(restarted.pending()).toEqual([]);
    expect(restarted.reserve(id)).toBe(false);
    restarted.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it("uses stable machine keys across pane moves without collapsing two identical sessions", () => {
  const store = new HubStore(":memory:");
  try {
    const phone = randomUUID();
    const agent = { pane: "w1:p1", provider: "codex", session: "same", revision: "1", status: "working" as const };
    for (const machine of ["cpu", "laptop"]) {
      const token = store.enroll(machine);
      store.grant(phone, machine);
      store.poll(token, [agent], [], () => true);
      store.poll(token, [{ ...agent, pane: "w2:p3", revision: "2" }], [], () => true);
    }
    expect(store.view(phone).map(d => d.agents[0]?.key)).toEqual(["machine:cpu:codex:same","machine:laptop:codex:same"]);
  } finally { store.close(); }
});
