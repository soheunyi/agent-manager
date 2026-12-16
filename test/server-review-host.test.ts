import { afterEach, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { serverReviewHost, type ReviewEffects } from "../server/serverReviewHost.ts";
import { herdrView } from "./helpers.ts";

const stores: Registry[] = [];
afterEach(() => { for (const db of stores.splice(0)) db.close(); });
function setup() {
  const registry = new Registry(":memory:");
  stores.push(registry);
  const ws = registry.createWorkstream("Agent Manager");
  const idea = registry.addIdea(ws.id, "design", "", "user", false).id;
  const worker = { ...herdrView("pane", "agy", "session"), id: "worker", ideaId: idea, ideaLabel: "design" };
  const ctx = { registry, agents: [worker], parentOf: new Map(), now: Date.now, prompt: vi.fn(),
    queuedReviewWork: () => [] as { label: string; brief: string; at: number }[],
    liveAgentSession: vi.fn(async () => "session"), workstreams: [{ id: ws.id, name: ws.name, mainId: null, threadIds: [] as string[] }] };
  const binding = { instance: "local", workstream: ws.id, generation: 1 };
  const live = { ...binding };
  const dispatch = vi.fn<ReviewEffects["dispatch"]>(async () => ({ decision: "fresh-session", agent: "independent" }));
  const send = vi.fn<ReviewEffects["send"]>(async () => "delivered");
  const host = serverReviewHost(binding, { current: () => live, context: () => ctx, dispatch, send });
  const key = "c".repeat(16);
  const sha = "a".repeat(40);
  const job = { idea, label: "review-pr-1-" + key, reviewAuthor: "agy", reviewImplementer: "worker", tier: "light",
    brief: "PR #1, head " + sha + ", base " + "b".repeat(40) + ". Review depth full.\n begin " + key +
      "; save finish " + key + " --body-file FILE" };
  const fix = { idea, agent: worker.id, reviewKey: "fix-pr-1-" + sha,
    reviewReport: "[P2] example", reviewUrl: "fixture", text: "Address findings", probe: false, reconciledThrough: 0 };
  const controller = new AbortController();
  return { ctx, binding, live, dispatch, send, job, fix, controller, signal: controller.signal, host };
}

it("never treats a stale writer or cancelled operation as a capacity refusal", async () => {
  const { controller, dispatch, host, job, signal } = setup();
  dispatch.mockImplementationOnce(async (_ws, _job, guard) => {
    controller.abort();
    guard();
    return { status: "deferred" };
  });
  await expect(host.dispatch(job, signal)).rejects.toThrow("stale");
  await expect(host.health(signal)).rejects.toThrow("stale");
});

it("only accepts automatic provider selection, matching tickets and fresh independent receipts", async () => {
  const { host, job, signal, dispatch } = setup();
  for (const change of [{ kind: "agy" }, { followUp: "worker" }, { label: "review-pr-1-" + "0".repeat(16) },
    { brief: job.brief.replace("PR #1", "PR #2") }, { tier: "heavy" }, { actor: "other" }]) {
    await expect(host.dispatch({ ...job, ...change }, signal)).rejects.toThrow();
  }
  expect(dispatch).not.toHaveBeenCalled();
  dispatch.mockResolvedValueOnce({ decision: "new-slot", agent: "worker" });
  await expect(host.dispatch(job, signal)).rejects.toThrow();
  dispatch.mockResolvedValueOnce({ status: "deferred" });
  expect(await host.dispatch(job, signal)).toEqual({ status: "deferred" });
});

it("does not deliver incomplete evidence, probe again by sending or trust an unrelated message", async () => {
  const { host, ctx, send, fix, signal } = setup();
  await expect(host.deliver({ ...fix, reviewReport: "" }, signal)).rejects.toThrow();
  expect(await host.deliver({ ...fix, probe: true }, signal)).toMatchObject({ status: "unknown" });
  ctx.registry.logMessage({ from_agent_id: "other", to_agent_id: "worker", text: "[" + fix.reviewKey + "]\npartial",
    via: "am", sent_at: 1, outcome: "submitted", error: null });
  expect(await host.deliver(fix, signal)).toMatchObject({ status: "pending" });
  expect(send).not.toHaveBeenCalled();
});

it("rechecks authority, role and worker session before the final send", async () => {
  const { host, ctx, fix, signal, live, send } = setup();
  ctx.liveAgentSession.mockResolvedValueOnce("replacement");
  expect(await host.deliver(fix, signal)).toMatchObject({ status: "held" });
  send.mockImplementationOnce(async (_ws, _target, _text, guard) => {
    ctx.agents[0] = { ...ctx.agents[0]!, ideaLabel: "review-pr-1-other" };
    guard();
    return "delivered";
  });
  await expect(host.deliver(fix, signal)).rejects.toThrow("stale");
  expect(await host.deliver(fix, signal)).toMatchObject({ status: "held" });
  live.generation++;
  await expect(host.deliver(fix, signal)).rejects.toThrow("stale");
  expect(send).toHaveBeenCalledOnce();
});

it("blocks a fix newly queued during final recipient verification", async () => {
  const { ctx, host, fix, signal, send } = setup();
  ctx.liveAgentSession.mockImplementationOnce(async () => {
    ctx.queuedReviewWork = () => [{ label: fix.reviewKey, brief: "assigned", at: 1 }];
    return "session";
  });
  await expect(host.deliver(fix, signal)).rejects.toThrow("stale");
  expect(send).not.toHaveBeenCalled();
});

it("acknowledges a matching durable report after a lost response without sending twice", async () => {
  const { ctx, host, fix, signal, send } = setup();
  send.mockImplementationOnce(async (_, recipient, text, guard) => {
    guard();
    ctx.registry.logMessage({ from_agent_id: null, to_agent_id: recipient.id, sent_at: 1,
      text, via: "am", outcome: "submitted", error: null });
    throw Error("lost");
  });
  await expect(host.deliver(fix, signal)).rejects.toThrow("lost");
  expect(await host.deliver({ ...fix, probe: true }, signal)).toMatchObject({ status: "delivered" });
  expect(await host.deliver({ ...fix, probe: true, reviewReport: "different" }, signal)).toMatchObject({ status: "pending" });
  expect(send).toHaveBeenCalledOnce();
});
