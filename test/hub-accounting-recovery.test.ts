import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { hubRuntime } from "../server/hubAlerts.ts";
import { SlurmWatcher } from "../server/slurmWatcher.ts";

const cluster = { alias: "test", fingerprint: "SHA256:" + "A".repeat(43) };
const finished = { id: "42", state: "COMPLETED", end: "2026-12-14T12:00:00", receivedAt: 10 };

it("rejects malformed history before it can generate alerts or break refresh", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-history-"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const history = path.join(dir, "slurm");
    fs.mkdirSync(history);
    fs.writeFileSync(path.join(dir, "hub-alerts.json"), JSON.stringify({ clusters: [cluster] }), { mode: 0o600 });
    const env = { AM_HUB_MODE: "1", AM_PHONE_ALLOWED_HOSTS: "hub.tail.ts.net" };
    const save = (queue: unknown[], entries: unknown[]) => fs.writeFileSync(path.join(history, "test.json"),
      JSON.stringify({ lastPoll: 10, queue, finished: entries }));
    save([{ id: "51", state: "RUNNING" }], [finished]);
    expect(hubRuntime(env, dir)?.watcher?.alerts(11)).toHaveLength(1);
    for (const invalid of [null, {}, { ...finished, receivedAt: "10" }, { ...finished, receivedAt: -1 },
      { ...finished, id: 42 }, { ...finished, state: "PENDING" }, { ...finished, end: "Unknown" }]) {
      save([], [finished, invalid]);
      expect(hubRuntime(env, dir)?.watcher).toBeUndefined();
    }
    save([null], [finished]);
    expect(hubRuntime(env, dir)?.watcher).toBeUndefined();
  } finally {
    warn.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("retains valid outcomes around truncated accounting rows and logs a count without raw data", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-mixed-"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const output = [
      "AM_ACCOUNTING", "42|COMPLETED|2026-12-14T12:00:00",
      "1".repeat(63) + "+|PENDING|Unknown", "43|CANCELLED+|2026-12-14T12:01:00",
      "44|FAILED|2026-12-14T12:02:00", "AM_DONE",
    ].join("\n");
    const watcher = new SlurmWatcher([cluster], dir, async () => output);
    await watcher.refresh();
    expect(warn.mock.calls).toEqual([["Skipped malformed Slurm accounting rows:", 2]]);
    expect(watcher.alerts().map(a => a.category)).toEqual(["Job completed", "Job ended: FAILED"]);
    expect(new SlurmWatcher([cluster], dir).alerts()).toEqual(watcher.alerts());
  } finally {
    warn.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
