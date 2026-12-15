import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { dispatchDigest, RemoteAuthority, type Grant, type Scope } from "../server/dispatch/remoteAuthority.ts";
import { RemoteExecutor } from "../server/dispatch/remoteExecutor.ts";

const connections: DatabaseSync[] = [];
afterEach(() => {
  for (const db of connections.splice(0)) db.close();
});

function fixture() {
  const hub = new DatabaseSync(":memory:"),
    journal = new DatabaseSync(":memory:");
  connections.push(hub, journal);
  const runner = { machine: "cpu", enrollment: randomUUID(), executor: randomUUID(), herdr: randomUUID() };
  const scope: Scope = { runner, workstream: randomUUID(), role: "cpu" };
  const task: Grant["task"] = {
    id: randomUUID(),
    idea: randomUUID(),
    worktree: randomUUID(),
    revision: "c".repeat(40),
    generation: 0,
    coordinator: randomUUID(),
    coordinatorGeneration: 1,
    purpose: "cpu-task",
    provider: "codex",
    brief: "Fixture",
  };
  const grant = { ...scope, task };
  const digest = dispatchDigest(grant);
  const authority = new RemoteAuthority(hub, (_, d) => d === digest);
  const token = authority.enroll(scope);
  const exchange = (body: Record<string, unknown>) =>
    authority.exchange(token, body) as Awaited<ReturnType<Parameters<RemoteExecutor["step"]>[0]>>;
  const executor = new RemoteExecutor(journal, scope);
  const session = { ...runner, provider: task.provider, pane: "w1:p1", session: "fixture" };
  const effects = { prepare: vi.fn(async () => true), start: vi.fn(async () => session) };
  const step = (hook?: (body: Record<string, unknown>) => void) =>
    executor.step(async (body) => {
      hook?.(body);
      return exchange(body);
    }, effects);
  return { hub, journal, scope, grant, authority, token, exchange, step, effects, session, digest };
}

it.each(["started", "uncertain", "rejected"] as const)(
  "drains a late %s receipt after operator reconciliation without reopening the checkout",
  async (result) => {
    const { hub, journal, scope, grant, authority, token, exchange, step, effects, session, digest } = fixture();
    const { id } = grant.task;
    await step();
    authority.reserve(grant);
    if (result === "rejected") effects.prepare.mockResolvedValueOnce(false);
    if (result === "uncertain") effects.start.mockRejectedValueOnce(Error("no proof"));
    await expect(
      step((body) => {
        if (body.op === "report") throw Error("offline");
      }),
    ).rejects.toThrow("offline");
    authority.resolve(id, digest, "confirmed-stopped");
    const released = authority.status(id);
    expect(released?.state).toBe("released");
    const restored = new RemoteAuthority(hub, () => false);
    const runner = new RemoteExecutor(journal, scope);
    const send = async (body: Record<string, unknown>) => restored.exchange(token, body) as ReturnType<typeof exchange>;
    await expect(
      runner.step(async (body) => {
        const reply = await send(body);
        if (body.op === "report") throw Error("lost late ack");
        return reply;
      }, effects),
    ).rejects.toThrow("lost late ack");
    expect(await runner.step(send, effects)).toBe("reported");
    expect(await runner.step(send, effects)).toBe("idle");
    expect(restored.status(id)).toEqual(released);
    expect(effects.start).toHaveBeenCalledTimes(result === "rejected" ? 0 : 1);
    const conflict =
      result === "started" ? { result, session: { ...session, pane: "w9:p9" } } : { result: "started", session };
    expect(() => exchange({ op: "report", id, digest, runner: scope.runner, seq: 100, outcome: conflict })).toThrow();
  },
);

it("can replay a lost acknowledgment even after a confirmed session has been released", async () => {
  const { authority, grant, step, digest, exchange, effects, session } = fixture();
  await step();
  authority.reserve(grant);
  await expect(
    step((body) => {
      if (body.op === "report") {
        exchange(body);
        throw Error("lost ack");
      }
    }),
  ).rejects.toThrow("lost ack");
  const { id } = grant.task;
  authority.resolve(id, digest, "confirmed-stopped");
  const released = authority.status(id);
  const ref = { op: "report", runner: grant.runner, id, digest, seq: 6 };
  expect(() =>
    exchange({ ...ref, outcome: { result: "started", session: { ...session, session: "unrelated" } } }),
  ).toThrow();
  expect(await step()).toBe("reported");
  expect(authority.status(id)).toEqual(released);
  expect(await step()).toBe("idle");
  expect(effects.start).toHaveBeenCalledOnce();
});
