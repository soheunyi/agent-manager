import { afterEach, expect, it, vi } from "vitest";
import { ideaDelivery } from "../server/ideaDelivery.ts";
import { ExecutionStore, ideaScope } from "../server/executionStore.ts";
import { forwardResults, type Completion } from "../server/resultRouting.ts";

const owner = { workstream: "ws", scope: ideaScope("a"), agent: "first", generation: 1 };
const binding = { ...owner, threadId: "primary", idea: "a" };
const stores: ExecutionStore[] = [];
afterEach(() => { for (const db of stores.splice(0)) db.close(); });

function fixture(initial = "idle") {
  const db = new ExecutionStore(":memory:", { deliveryTarget: () => owner });
  stores.push(db);
  function finish(key: string, completion: Completion = "individual", failed = false) {
    const { task } = db.submitLocalTask(owner, key, { request: { idea: "a" }, completion });
    const a = db.queueAttempt({ taskId: task.taskId, attemptKey: "initial" });
    if (a.kind !== "queued") throw Error();
    const attemptId = a.attempt.attemptId;
    const start = db.beginStart({ attemptId, worker: { worker: "worker", session: "session" },
      placement: { machine: "here", pane: "p", provider: "agy", accountKey: null } });
    if (start.kind !== "started") throw Error();
    db.recordResult({ attemptId, worker: start.attempt.worker!,
      outcome: { status: failed ? "failed" : "succeeded", result: "private report " + key } });
  }
  const live = { ...binding };
  const control = { state: initial, flags: [] as string[], before: (_method: string) => {} };
  const observe = vi.fn();
  const current = vi.fn(() => live);
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const rpc = async <T>(method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    control.before(method);
    if (method === "thread/read") return { thread: { id: "primary",
      status: { type: control.state, activeFlags: control.flags } } } as T;
    if (method === "thread/inject_items") return {} as T;
    if (method === "turn/start") {
      control.state = "active";
      return { turn: { id: "new-turn", status: "inProgress" } } as T;
    }
    throw Error("unexpected RPC");
  };
  const host = ideaDelivery({ current, observe }, run => run(rpc));
  return { finish, calls, control, observe, current, live, run: () => forwardResults(db, "ws", host),
    writes: () => calls.filter(c => c.method !== "thread/read") };
}

it("places independent results in the active primary thread as untrusted tool data only", async () => {
  const h = fixture("active");
  h.finish("one");
  expect(await h.run()).toEqual({ accepted: 1, unknown: 0 });
  expect(h.writes().map(c => c.method)).toEqual(["thread/inject_items"]);
  const { threadId, items } = h.writes()[0]!.params;
  expect(threadId).toBe("primary");
  expect(items).toMatchObject([{ type: "function_call", name: "agent_manager_worker_results" },
    { type: "function_call_output" }]);
  const [call, reply] = items as { call_id: string; output: string }[];
  expect(call!.call_id).toBe(reply!.call_id);
  expect(JSON.parse(reply!.output).untrusted.results[0].result).toBe("private report one");
  expect(h.observe).toHaveBeenCalledTimes(1);
});

it("serializes idle checks and uses no user input or steer for concurrent pollers", async () => {
  const h = fixture();
  h.finish("a");
  h.finish("b");
  await Promise.all([h.run(), h.run()]);
  expect(h.writes().map(c => c.method)).toEqual(["thread/inject_items", "turn/start", "thread/inject_items"]);
  expect(h.writes()[1]!.params).toEqual({ threadId: "primary", input: [] });
  expect(h.observe.mock.calls.map(c => c[0])).toEqual(["context-accepted","wake-requested","turn-started","context-accepted"]);
});

it("never contacts record-only successes or partial batches and preserves failure notification", async () => {
  const h = fixture();
  const batch = { batch: "group", size: 2 };
  h.finish("quiet", "record-only");
  h.finish("first", batch);
  await h.run();
  expect(h.calls).toHaveLength(0);
  expect(h.current).not.toHaveBeenCalled();
  h.finish("last", batch);
  h.finish("failed", "record-only", true);
  expect(await h.run()).toEqual({ accepted: 2, unknown: 0 });
  const items = JSON.stringify(h.writes());
  expect(items).not.toContain("quiet");
  for (const key of ["first","last","failed"]) expect(items).toContain("private report " + key);
});

it.each(["notLoaded", "blocked", "changed", "offline", "mismatch"])("never writes on %s", async fault => {
  const h = fixture();
  h.control.before = () => {
    if (fault === "changed") h.live.generation++;
    if (fault === "blocked") h.control.flags.push("waitingOnApproval");
    if (fault === "notLoaded") h.control.state = "notLoaded";
    if (fault === "offline") throw Error();
    if (fault === "mismatch") h.live.threadId = "replacement";
  };
  h.finish("one");
  expect(await h.run()).toEqual({ accepted: 0, unknown: 1 });
  expect(h.writes()).toHaveLength(0);
});

it.each(["lost-injection", "lost-turn", "replaced"])("holds uncertain delivery without replay after %s", async fault => {
  const h = fixture();
  h.control.before = method => {
    if (method === "thread/inject_items" && fault === "lost-injection") throw Error();
    if (method === "turn/start" && fault === "lost-turn") throw Error();
    if (method === "thread/inject_items" && fault === "replaced") h.live.generation++;
  };
  h.finish("one");
  expect(await h.run()).toEqual({ accepted: 0, unknown: 1 });
  expect(await h.run()).toEqual({ accepted: 0, unknown: 0 });
  expect(h.writes()).toHaveLength(fault === "lost-turn" ? 2 : 1);
});
