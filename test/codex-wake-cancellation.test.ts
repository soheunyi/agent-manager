import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { deleteWakes, PendingWakes, wakeReceipt, type WakeReceipt } from "../server/codexWake.ts";

const threadId = "01a2724f-d74b-7d40-a8b4-3d2ea9218841";
const first = { threadId, queuedSubmissionId: "01a2724f-d77f-73c0-8b6a-4f4391f8d960" };
const second = { threadId, queuedSubmissionId: "01a27250-b9d1-7851-837f-8aa2da49f28e" };

it("only accepts an exact queue receipt for the requested thread", () => {
  const output = `Queued message ${first.queuedSubmissionId} for thread ${threadId}.\n`;
  expect(wakeReceipt(threadId, output)).toEqual(first);
  expect(wakeReceipt(second.queuedSubmissionId, output)).toBeNull();
  expect(wakeReceipt(threadId, output + output)).toBeNull();
  expect(wakeReceipt(threadId, "queued")).toBeNull();
});

it("cancels each picked up ID once while retaining unread notices", async () => {
  const wakes = new PendingWakes();
  const cancel = vi.fn(async () => {});
  await wakes.track(1, Promise.resolve(first));
  await wakes.track(2, Promise.resolve(second));
  await wakes.track(3, Promise.resolve(null));
  await wakes.pickedUp([3, 4], cancel);
  expect(cancel).not.toHaveBeenCalled();
  await wakes.pickedUp([1, 1], cancel);
  await wakes.pickedUp([1], cancel);
  expect(cancel).toHaveBeenCalledExactlyOnceWith([first]);
  await wakes.pickedUp([2], cancel);
  expect(cancel).toHaveBeenLastCalledWith([second]);
});

it("handles pickup before the queue command exits, even if another command fails", async () => {
  const wakes = new PendingWakes();
  const cancel = vi.fn(async () => {});
  let resolve!: (r: WakeReceipt) => void;
  const submitted = wakes.track(1, new Promise<WakeReceipt>(done => { resolve = done; }));
  const failed = wakes.track(2, Promise.reject(new Error("offline")));
  const pickup = wakes.pickedUp([1, 2], cancel);
  resolve(first);
  await expect(failed).rejects.toThrow("offline");
  await Promise.all([submitted, pickup]);
  expect(cancel).toHaveBeenCalledExactlyOnceWith([first]);
});

it("sends only exact queue deletes and accepts an already-consumed wake", async () => {
  const dir = await mkdtemp(join(tmpdir(), "am-wake-"));
  try {
    await writeFile(join(dir, "codex"), `#!${process.execPath}
const lines = require("node:readline").createInterface({ input: process.stdin });
lines.on("line", line => {
  const request = JSON.parse(line);
  require("node:fs").appendFileSync(${JSON.stringify(join(dir, "requests"))}, line + "\\n");
  if (request.id) console.log(JSON.stringify({ id: request.id, result: { deleted: request.id === 2 } }));
});
`, { mode: 0o700 });
    vi.stubEnv("PATH", dir);
    await deleteWakes([first, second]);
    const requests = (await readFile(join(dir, "requests"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(requests.map(r => r.method)).toEqual(["initialize", "initialized", "thread/queue/delete", "thread/queue/delete"]);
    expect(requests[0].params.capabilities.experimentalApi).toBe(true);
    expect(requests.slice(2).map(r => r.params)).toEqual([first, second]);
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
