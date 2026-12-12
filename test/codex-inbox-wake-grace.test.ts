import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { managerMessage, type ActionContext } from "../server/actions.ts";
import { Registry } from "../server/registry.ts";
import { sendRouterMessage } from "../server/routerActions.ts";
import { view } from "./helpers.ts";

const NOW = 1_800_000_000_000;
const THREAD = "target";
const KEY = `codex-app:${THREAD}`;

let registry: Registry;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(NOW);
  registry = new Registry(":memory:");
});

afterEach(() => {
  registry.close();
  vi.useRealTimers();
});

function setup(working = true) {
  const desktop = view({ key: KEY, source: "codex-app", kind: "codex", app: { id: THREAD, model: null } });
  const row = registry.reconcile([desktop], NOW, true).get(KEY)!;
  const target = { ...desktop, id: row.id };
  const queueCodexNotice = vi.fn(async () => {});
  const running = vi.fn((threadId: string) => threadId === THREAD && working);
  const ctx: ActionContext = {
    registry,
    agents: [target],
    parentOf: new Map(),
    prompt: async () => {},
    queueCodexNotice,
    isCodexTurnInProgress: running,
    now: Date.now,
    wakeCoalesceMs: 600_000,
  };
  return { ctx, target, queueCodexNotice, running };
}

it("skips the stale wake when the running chat picks up a burst through its hook", async () => {
  const { ctx, target, queueCodexNotice } = setup();
  const first = managerMessage(ctx, target, "first review");
  const second = managerMessage(ctx, target, "second review");
  await vi.advanceTimersByTimeAsync(7_191);
  const pending = registry.inbox(target.id);

  expect(queueCodexNotice).not.toHaveBeenCalled();
  expect(pending.map(row => row.text)).toEqual(["first review", "second review"]);
  registry.markRead(pending.map(row => row.id));
  await vi.advanceTimersByTimeAsync(500);

  expect(await second).toMatchObject({ wakeCoalescedWith: pending[0]!.id });
  expect(await first).toMatchObject({ read_at: NOW + 7_191, outcome: "queued" });
  expect(queueCodexNotice).not.toHaveBeenCalled();
  expect(registry.inbox(target.id)).toEqual([]);
});

it("wakes once at the deadline if the running chat has not picked up the burst", async () => {
  const { ctx, target, queueCodexNotice } = setup();
  const first = managerMessage(ctx, target, "first");
  const second = managerMessage(ctx, target, "second");
  await vi.advanceTimersByTimeAsync(14_999);
  expect(queueCodexNotice).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);
  const result = await first;
  expect(result.codexNotice).toBe("queued");
  expect(await second).toMatchObject({ wakeCoalescedWith: result.id });
  expect(queueCodexNotice).toHaveBeenCalledExactlyOnceWith(THREAD, result.id);
  expect(registry.inbox(target.id)).toHaveLength(2);
});

it("wakes an unread chat when its turn ends during the grace period", async () => {
  const { ctx, target, queueCodexNotice, running } = setup();
  const sent = managerMessage(ctx, target, "review");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(queueCodexNotice).not.toHaveBeenCalled();

  running.mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(500);
  expect(queueCodexNotice).toHaveBeenCalledExactlyOnceWith(THREAD, (await sent).id);
});

it("wakes an idle or unverified Codex chat without a grace period", async () => {
  const { ctx, target, queueCodexNotice } = setup(false);
  const sent = await managerMessage(ctx, target, "review");
  expect(queueCodexNotice).toHaveBeenCalledExactlyOnceWith(THREAD, sent.id);
});

it("returns picked-up status from the web router without queuing an obsolete wake", async () => {
  const { ctx, target, queueCodexNotice } = setup();
  const workstream = { id: "ws", name: "Example project", mainId: target.id, threadIds: [target.id], coordinatorId: null };
  const sent = sendRouterMessage({ ...ctx, workstreams: [workstream], ideas: [] }, {
    draftId: "busy-chat",
    targetAgentId: target.id,
    expectedWorkstreamId: workstream.id,
    expectedIdeaId: null,
    expectedProvider: "codex-app",
    expectedKind: "codex",
    expectedSessionId: THREAD,
    text: "Review this",
    mode: "send",
    confirmed: true,
  });
  await vi.advanceTimersByTimeAsync(740);
  const pending = registry.inbox(target.id);
  expect(pending).toHaveLength(1);
  registry.markRead([pending[0]!.id]);
  await vi.advanceTimersByTimeAsync(500);

  expect(await sent).toMatchObject({ deliveryState: "picked_up", messageId: pending[0]!.id });
  expect(queueCodexNotice).not.toHaveBeenCalled();
});
