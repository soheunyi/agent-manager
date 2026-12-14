import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { dispatchDigest, RemoteAuthority, type Grant, type Scope } from "../server/dispatch/remoteAuthority.ts";
import { RemoteExecutor } from "../server/dispatch/remoteExecutor.ts";

it.each([45000, -1000])("withholds a delayed start after a runner clock jump of %i ms", async (jump) => {
  const db = new DatabaseSync(":memory:"),
    journal = new DatabaseSync(":memory:");
  const runner = { machine: "cpu", enrollment: randomUUID(), executor: randomUUID(), herdr: randomUUID() };
  const scope: Scope = { runner, workstream: randomUUID(), role: "cpu" };
  const grant: Grant = {
    ...scope,
    task: {
      id: randomUUID(),
      idea: randomUUID(),
      worktree: randomUUID(),
      revision: "a".repeat(40),
      generation: 0,
      coordinator: randomUUID(),
      coordinatorGeneration: 0,
      purpose: "cpu-task",
      provider: "codex",
      brief: "Synthetic task",
    },
  };
  const clock = vi.spyOn(Date, "now").mockReturnValue(10000);
  try {
    const authority = new RemoteAuthority(
      db,
      (_, digest) => digest === dispatchDigest(grant),
      () => 10000,
    );
    const token = authority.enroll(scope);
    const executor = new RemoteExecutor(journal, scope);
    const effects = {
      prepare: async () => true,
      start: vi.fn(async () => ({ ...runner, pane: "w1:p1", provider: "codex" as const, session: "fixture" })),
    };
    const step = () =>
      executor.step(async (body) => {
        const response = authority.exchange(token, body);
        // Simulate sleep while the hub's start approval is in transit.
        if (body.op === "begin") clock.mockReturnValue(10000 + jump);
        return response as Awaited<ReturnType<Parameters<RemoteExecutor["step"]>[0]>>;
      }, effects);
    await step();
    authority.reserve(grant);
    expect(await step()).toBe("uncertain");
    expect(effects.start).not.toHaveBeenCalled();
    expect(authority.status(grant.task.id)?.state).toBe("uncertain");
    expect(await step()).toBe("idle");
    expect(effects.start).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
    journal.close();
    db.close();
  }
});
