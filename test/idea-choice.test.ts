import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { IdeaRequests, type RequestHost } from "../server/ideaRequests.ts";
import { ExecutionStore, ideaScope } from "../server/executionStore.ts";
import { initializeDecisions, workerDecisions, type DecisionHost, type WorkerDecision } from "../server/workerDecisions.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  vi.useRealTimers();
});
const query = { op: "status", key: "fixture" };
async function setup() {
  vi.useFakeTimers();
  const live = { threadId: "thread", workstream: "ws", agent: "owner", idea: "a", generation: 1 };
  const db = new DatabaseSync(":memory:");
  initializeDecisions(db);
  const store = new ExecutionStore(":memory:", { deliveryTarget: () => ({ ...live, scope: ideaScope(live.idea) }) });
  cleanup.push(() => { store.close(); db.close(); });
  const turn = { id: "t", status: "inProgress", items: [] as unknown[] };
  const replies: object[] = [];
  const host: RequestHost = {
    lookup: () => live, store, issue: vi.fn(), schedule: vi.fn(),
    reply: async (_intent, output) => { replies.push(output); return true; },
    local: {
      submit(owner, key) {
        const { task } = store.submitLocalTask(owner, key, { completion: "record-only" });
        const attempt = store.queueAttempt({ taskId: task.taskId, attemptKey: "initial" });
        if (attempt.kind !== "queued") throw Error();
        return attempt.attempt;
      },
      cancel() { throw Error(); },
    },
  };
  const api = new IdeaRequests(host, async () => turn);
  async function call(input: object) {
    const raw = JSON.stringify(input);
    const answer = await api.receive("test", "Bearer test", { thread: "thread", raw });
    if (answer.status !== 202) return { http: answer.status };
    const cmd = "python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '" + raw + "'";
    turn.items = [{ type: "commandExecution", id: "item", source: "unifiedExecStartup",
      command: "/bin/zsh -lc " + JSON.stringify(cmd), aggregatedOutput: answer.marker + "\n",
      status: "completed", exitCode: 0, startedAtMs: Date.now() - 5000, completedAtMs: Date.now() }];
    await vi.advanceTimersByTimeAsync(105);
    await answer.settled;
    return replies.shift() as { decision?: { fingerprint: string }; outcome?: string };
  }
  await call({ ...query, op: "dispatch", label: "test", brief: "check" });
  const attemptId = store.openAttempts("ws")[0]!.attemptId;
  const start = store.beginStart({ attemptId, worker: { worker: "worker", session: "session" },
    placement: { machine: "here", pane: "p", provider: "agy", accountKey: null } });
  if (start.kind !== "started") throw Error();
  const worker = start.attempt.worker!;
  store.markRunning({ attemptId, worker });
  const request: WorkerDecision = { attemptId, worker, kind: "question", requestId: "one",
    prompt: "Select fixture", options: [{ id: "private-id", label: "Synthetic" }], actionDigest: "a".repeat(64) };
  const answer = vi.fn<DecisionHost["answerIfPending"]>(async (_r, _o, guard) => guard() ? "accepted" : "superseded");
  const classifier = vi.fn<DecisionHost["classify"]>(() => "in-scope-choice");
  host.decisions = workerDecisions(store, db, { permits: o => o.generation === live.generation,
    pending: () => request, classify: classifier, answerIfPending: answer });
  async function choice() {
    const result = await call(query);
    if (!("decision" in result) || !result.decision) throw Error("no choice");
    expect(JSON.stringify(result)).not.toContain("private-id");
    return { ...query, op: "answer", fingerprint: result.decision.fingerprint, choice: 1 };
  }
  return { host, live, request, answer, classifier, call, choice };
}

it.each(["question", "approval"] as const)("round trips one %s through native proof for a quiet task", async kind => {
  const h = await setup();
  h.request.kind = kind;
  if (kind === "approval") h.classifier.mockReturnValue("delegated-read-once");
  const selected = await h.choice();
  expect(await h.call(selected)).toMatchObject({ outcome: "accepted" });
  expect(await h.call(query)).toMatchObject({ decisionState: "accepted" });
  expect(await h.call(selected)).toHaveProperty("error");
  expect(h.answer).toHaveBeenCalledExactlyOnceWith(h.request, "private-id", expect.any(Function));
  expect(h.host.schedule).toHaveBeenCalledOnce();
});

it.each(["replacement","directive","options","sensitive","disabled"])("refuses a prior choice after %s", async change => {
  const h = await setup();
  const selected = await h.choice();
  if (change === "replacement") h.live.generation++;
  if (change === "directive") h.request.actionDigest = "b".repeat(64);
  if (change === "options") h.request.options[0]!.id = "new";
  if (change === "sensitive") h.classifier.mockReturnValue("user");
  if (change === "disabled") delete h.host.decisions;
  expect(await h.call(selected)).toHaveProperty("error");
  expect(h.answer).not.toHaveBeenCalled();
  if (["disabled","sensitive","replacement"].includes(change))
    expect(await h.call(query)).not.toHaveProperty("decision");
});

it("forbids unlisted choices, terminal input and authority selectors", async () => {
  const h = await setup();
  const selected = await h.choice();
  for (const change of [{ choice: "1" }, { choice: 0 }, { text: "yes" }, { agent: "a" }, { fingerprint: "test" }])
    expect(await h.call({ ...selected, ...change })).toEqual({ http: 403 });
  expect(await h.call({ ...selected, choice: 2 })).toHaveProperty("error");
  expect(h.answer).not.toHaveBeenCalled();
});

it("never retries uncertain answers or reverses a user response", async () => {
  for (const response of ["unknown","superseded"] as const) {
    const h = await setup();
    h.answer.mockResolvedValueOnce(response);
    const selected = await h.choice();
    expect(await h.call(selected)).toMatchObject({ outcome: response });
    expect(await h.call(query)).toMatchObject({ decisionState: response });
    expect(await h.call(selected)).toHaveProperty("error");
    expect(h.answer).toHaveBeenCalledOnce();
  }
});
