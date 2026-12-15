import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { createSharedDispatchPool } from "../server/dispatch/sharedCapacity.ts";
import { dispatchDigest, type Grant, type Scope } from "../server/dispatch/remoteAuthority.ts";
import { Registry } from "../server/registry.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function setup(count: number) {
  const dir = mkdtempSync(join(tmpdir(), "am-capacity-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const registry = new Registry(":memory:");
  cleanup.push(() => registry.close());
  const workstream = registry.createWorkstream("fixture").id;
  const add = () => registry.markDispatched(randomUUID(), workstream, null, null).agent_id;
  const existing = Array.from({ length: count }, add);
  const scope: Scope = {
    role: "cpu",
    workstream,
    runner: {
      machine: "cpu",
      enrollment: randomUUID(),
      herdr: randomUUID(),
      executor: randomUUID(),
    },
  };
  const { runner } = scope;
  const coordinator = randomUUID();
  const approved = new Set<string>();
  type Local = NonNullable<ReturnType<Parameters<typeof createSharedDispatchPool>[2]>>;
  const snapshot: Local = { workstream, received: Date.now(), workers: [], reservations: [] };
  const open = (beforeRead?: () => void) => {
    const db = new DatabaseSync(join(dir, "authority.db"));
    cleanup.push(() => {
      if (db.isOpen) db.close();
    });
    const pool = createSharedDispatchPool(
      db,
      (_, digest) =>
        approved.has(digest)
          ? {
              ...scope,
              source: "user",
              coordinator,
              coordinatorGeneration: 1,
              providerAllowed: true,
              digest,
            }
          : undefined,
      () => {
        beforeRead?.();
        return { ...snapshot, workers: registry.dispatchedWorkers(workstream) };
      },
    );
    return { db, ...pool };
  };
  const first = open();
  const grant = (): Grant => {
    const idea = randomUUID(),
      tree = randomUUID();
    relayOwnerCommand(first.db, ["register", tree, idea, runner.machine]);
    const result: Grant = {
      ...scope,
      task: {
        id: randomUUID(),
        coordinator,
        coordinatorGeneration: 1,
        worktree: tree,
        idea,
        generation: 0,
        purpose: "cpu-task",
        provider: "codex",
        revision: "a".repeat(40),
        brief: "Private fixture",
      },
    };
    approved.add(dispatchDigest(result));
    return result;
  };
  const token = first.authority.enroll(scope);
  first.authority.exchange(token, { op: "poll", seq: 1, runner });
  const next = (g: Grant) => ({ runner, id: g.task.id, digest: dispatchDigest(g) });
  return { first, registry, workstream, open, grant, existing, snapshot, add, token, next };
}

it("reserves the last slot only once across connections and retains ambiguous operations after restart", () => {
  const { first, open, workstream, grant, next, token } = setup(5);
  const other = open(),
    task = grant(),
    local = randomUUID();
  expect(first.reserveLocal(workstream, local)).toBe(true);
  expect(other.reserveLocal(workstream, local)).toBe(false);
  expect(() => other.authority.reserve(task)).toThrow();
  expect(other.releaseLocal(workstream, local, "confirmed-no-effect")).toBe(true);
  expect(first.reserveLocal(workstream, local)).toBe(false);
  expect(other.authority.reserve(task)).toBe("reserved");
  const attempt = randomUUID();
  expect(first.reserveLocal(workstream, attempt)).toBe(false);
  const ref = next(task);
  expect(first.authority.exchange(token, { ...ref, op: "claim", seq: 2 })).toHaveProperty("grant", task);
  expect(first.authority.exchange(token, { ...ref, op: "begin", seq: 3 })).toHaveProperty("begin", ref.id);
  first.authority.exchange(token, { ...ref, op: "report", seq: 4, outcome: { result: "uncertain" } });
  first.db.close();
  other.db.close();
  const resumed = open();
  expect(resumed.reserveLocal(workstream, attempt)).toBe(false);
  resumed.authority.resolve(ref.id, ref.digest, "confirmed-stopped");
  expect(resumed.reserveLocal(workstream, attempt)).toBe(true);
  resumed.db.close();
  expect(open().reserveLocal(workstream, randomUUID())).toBe(false);
});

it("does not double count a registered local pane and holds an unassigned failed launch", () => {
  const { first, registry, workstream, grant, snapshot, add } = setup(4);
  const local = randomUUID(),
    task = grant();
  expect(first.reserveLocal(workstream, local)).toBe(true);
  const agent = add();
  expect(first.bindLocal(workstream, local, agent)).toBe(true);
  const active = { workstreamId: workstream, pane: "w1:p1", status: "busy" as const, agentId: agent };
  snapshot.reservations = [active, { ...active, pane: "w1:p2", status: "failed_occupied", agentId: null }];
  expect(() => first.authority.reserve(task)).toThrow();
  snapshot.reservations = [active];
  expect(first.authority.reserve(task)).toBe("reserved");
  expect(first.releaseLocal(workstream, local, "confirmed-stopped")).toBe(false);
  registry.closeDispatched(agent);
  expect(first.releaseLocal(workstream, local, "confirmed-stopped")).toBe(false);
  snapshot.reservations = [];
  expect(first.reserveLocal(workstream, randomUUID())).toBe(false);
  expect(first.releaseLocal(workstream, local, "confirmed-no-effect")).toBe(false);
  expect(first.releaseLocal(workstream, local, "confirmed-stopped")).toBe(true);
  expect(first.reserveLocal(workstream, randomUUID())).toBe(true);
});

it.each(["claim", "begin"])("rechecks new local occupancy at remote %s", (stage) => {
  const { first, add, token, grant, next } = setup(5);
  const task = grant(),
    ref = next(task);
  first.authority.reserve(task);
  const claim = () => first.authority.exchange(token, { ...ref, op: "claim", seq: 2 });
  if (stage === "begin") claim();
  add();
  if (stage === "claim") expect(claim()).toHaveProperty("grant", null);
  else expect(first.authority.exchange(token, { ...ref, op: "begin", seq: 3 })).toHaveProperty("begin", null);
  expect(first.authority.status(ref.id)?.state).toBe("cancelled");
});

it("fails closed for stale or mixed workstream data, and keeps other reservations separate", () => {
  const { first, registry, workstream, grant, snapshot } = setup(5);
  const task = grant();
  const another = registry.createWorkstream("other").id;
  for (let i = 0; i < 6; i++) registry.markDispatched(randomUUID(), another, null, null);
  for (const stamp of [Date.now() - 45000, Date.now() + 100000, NaN]) {
    snapshot.received = stamp;
    expect(first.reserveLocal(workstream, randomUUID())).toBe(false);
    expect(() => first.authority.reserve(task)).toThrow();
  }
  snapshot.received = Date.now();
  snapshot.workstream = another;
  expect(first.reserveLocal(workstream, randomUUID())).toBe(false);
  expect(() => first.authority.reserve(task)).toThrow();
  snapshot.workstream = workstream;
  expect(first.authority.reserve(task)).toBe("reserved");
});

it("holds the SQLite writer lock while both admission paths inspect their competing reservations", () => {
  const { first, open, workstream, grant } = setup(5);
  const task = grant(),
    local = randomUUID();
  first.db.exec("PRAGMA busy_timeout=0");
  const localWriter = open(() => {
    expect(() => first.authority.reserve(task)).toThrow(/locked/);
  });
  expect(localWriter.reserveLocal(workstream, local)).toBe(true);
  expect(() => first.authority.reserve(task)).toThrow(/stale/);
  expect(first.releaseLocal(workstream, local, "confirmed-no-effect")).toBe(true);
  const remoteWriter = open(() => {
    expect(() => first.reserveLocal(workstream, randomUUID())).toThrow(/locked/);
  });
  expect(remoteWriter.authority.reserve(task)).toBe("reserved");
  expect(first.reserveLocal(workstream, randomUUID())).toBe(false);
});
