import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { DispatchCoordinator, type DispatchSlot } from "../server/dispatch.ts";

const review = { reviewAuthor: "codex" as const, reviewImplementer: "author", idea: "idea", label: "review-pr-6", brief: "Review a pinned head" };
const usage = [{ provider: "claude" as const, headroom: 50, plan: null, windows: [], updatedAt: 0, stale: false, note: null }];
const start = { workstreamId: "W", now: 1, usage, request: review };
const idle: DispatchSlot = { pane: "author-pane", kind: "codex", state: "idle", idleSince: 0, turnEnded: true, agentId: "author" };
function harness() {
  const splitWorkerPane = vi.fn(async () => "new-pane");
  const startInPane = vi.fn(async () => {});
  const d = new DispatchCoordinator({ splitWorkerPane, startInPane, prompt: async () => {}, assign: async () => {} });
  return { d, splitWorkerPane, startInPane };
}

it.each([0, 3, 5])("uses one six-worker limit with %i implementers", async (implementers) => {
  const { d, splitWorkerPane } = harness();
  const busy = Array.from({ length: 5 }, (_, i) => ({
    ...idle, pane: "p" + i, agentId: "agent-" + i, state: "working", lastTask: { label: i < implementers ? "implementation" : "review-pr-" + i },
  }));
  await expect(d.dispatch({ ...start, slots: [...busy, idle] })).rejects.toMatchObject({ code: "review_deferred" });
  await expect(d.dispatch({ ...start, slots: busy })).resolves.toMatchObject({ decision: { action: "new-slot" } });
  // The sixth worker's reservation counts even before the next snapshot arrives.
  await expect(d.dispatch({ ...start, slots: busy })).rejects.toMatchObject({ code: "review_deferred" });
  expect(splitWorkerPane).toHaveBeenCalledTimes(1);
  expect(d.queue.size("W")).toBe(0);
});

it("opens a fresh pane when the only idle worker is the implementer", async () => {
  const { d, startInPane } = harness();
  await expect(d.dispatch({ ...start, slots: [idle] })).resolves.toMatchObject({ paneId: "new-pane", decision: { action: "new-slot" } });
  expect(startInPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: "new-pane", replaceExisting: false }));
});

it("leaves a review pending behind older implementation work when its pane allocation fails", async () => {
  const { d, splitWorkerPane } = harness();
  const older = { idea: "idea", label: "implementation", brief: "Implement the change" };
  d.queue.enqueue("W", older, 0);
  splitWorkerPane.mockRejectedValueOnce(Error("pane allocation failed"));
  await expect(d.dispatch({ ...start, slots: [] })).rejects.toMatchObject({ status: 409, code: "review_deferred" });
  expect(splitWorkerPane).toHaveBeenCalledTimes(1);
  expect(d.queue.size("W")).toBe(1);
  expect(d.queue.peek("W")?.request).toEqual(older);
});

it("keeps capacity deferrals retryable and rejects unexpected review decisions", async () => {
  await promisify(execFile)("python3", [resolve("test/pr_review_capacity.py")], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
});
