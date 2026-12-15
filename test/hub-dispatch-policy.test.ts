import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { matchesApproval, prepareRemoteGrant, type CurrentApproval } from "../server/dispatch/remotePolicy.ts";
import { RemoteAuthority, dispatchDigest, type Grant, type Scope } from "../server/dispatch/remoteAuthority.ts";
import { RemoteExecutor } from "../server/dispatch/remoteExecutor.ts";

function taskFor(machine = "cpu") {
  const scope: Scope = {
    role: "cpu",
    workstream: randomUUID(),
    runner: { machine, enrollment: randomUUID(), executor: randomUUID(), herdr: randomUUID() },
  };
  const grant: Grant = {
    ...scope,
    task: {
      id: randomUUID(),
      worktree: randomUUID(),
      idea: randomUUID(),
      generation: 1,
      coordinator: randomUUID(),
      coordinatorGeneration: 4,
      revision: "1".repeat(40),
      provider: "codex",
      purpose: "cpu-task",
      brief: "Fixture only",
    },
  };
  const { worktree, idea, generation, coordinator, coordinatorGeneration } = grant.task;
  const approval: CurrentApproval = {
    ...scope,
    digest: dispatchDigest(grant),
    source: "user",
    coordinator,
    coordinatorGeneration,
    occupiedByOthers: 0,
    providerAllowed: true,
    owner: { worktree, idea, generation, pending: null, writableMachine: machine, owner: machine, activeChat: null },
  };
  return { scope, grant, approval };
}

it("requires trusted approval for the exact grant, owner, coordinator, capacity and provider", () => {
  const { grant, approval } = taskFor();
  const d = dispatchDigest(grant);
  expect(matchesApproval(grant, d, approval)).toBe(true);
  expect(matchesApproval(grant, d, undefined)).toBe(false);
  for (const change of [
    { digest: "2".repeat(64) },
    { role: "hub" as const },
    { coordinator: randomUUID() },
    { coordinatorGeneration: 5 },
    { workstream: randomUUID() },
    { runner: { ...approval.runner, executor: randomUUID() } },
    { occupiedByOthers: -1 },
    { occupiedByOthers: 6 },
    { providerAllowed: false },
    { owner: { ...approval.owner, pending: {} } },
    { owner: { ...approval.owner, generation: 3 } },
    { owner: { ...approval.owner, writableMachine: null } },
    { owner: { ...approval.owner, idea: randomUUID() } },
  ]) {
    expect(matchesApproval(grant, d, { ...approval, ...change })).toBe(false);
  }
  const hub = taskFor("home");
  hub.grant.role = "hub";
  hub.approval.role = "hub";
  hub.grant.task.purpose = "emergency-relay";
  hub.grant.task.transferId = randomUUID();
  const id = hub.grant.task.transferId;
  const hash = (hub.approval.digest = dispatchDigest(hub.grant));
  expect(matchesApproval(hub.grant, hash, hub.approval)).toBe(false);
  hub.approval.owner.transfer = {
    id,
    worktree: hub.grant.task.worktree,
    destination: "home",
    state: "accepted",
    generation: 0,
    revision: hub.grant.task.revision,
    relayRef: "refs/relay/topic",
  };
  expect(matchesApproval(hub.grant, hash, hub.approval)).toBe(true);
  hub.approval.owner.transfer.id = randomUUID();
  expect(matchesApproval(hub.grant, hash, hub.approval)).toBe(false);
});

it("holds capacity across machines after an ambiguous start and rejects a later no-effect claim", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const { scope, grant } = taskFor(),
      { runner } = scope;
    const other = taskFor("second");
    other.scope.workstream = other.grant.workstream = scope.workstream;
    const service = new RemoteAuthority(db, () => true);
    const token = service.enroll(scope),
      otherToken = service.enroll(other.scope);
    service.exchange(token, { op: "poll", seq: 1, runner });
    service.exchange(otherToken, { op: "poll", seq: 1, runner: other.scope.runner });
    service.reserve(grant);
    const ref = { id: grant.task.id, digest: dispatchDigest(grant), runner };
    service.exchange(token, { op: "claim", seq: 2, ...ref });
    service.exchange(token, { op: "begin", seq: 3, ...ref });
    expect(() => service.exchange(token, { op: "begin", seq: 4, ...ref })).toThrow();
    expect(() => service.exchange(token, { op: "report", seq: 5, ...ref, outcome: { result: "rejected" } })).toThrow();
    service.exchange(token, { op: "report", seq: 6, ...ref, outcome: { result: "uncertain" } });
    for (let n = 0; n < 5; n++)
      service.reserve({ ...grant, task: { ...grant.task, id: randomUUID(), worktree: randomUUID() } });
    expect(() => service.reserve(other.grant)).toThrow();
    service.resolve(ref.id, ref.digest, "confirmed-stopped");
    expect(service.reserve(other.grant)).toBe("reserved");
  } finally {
    db.close();
  }
});

it("checks the actual destination on a CPU fixture, rechecks after preparation and prevents a stale effect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "am-ready-"));
  const db = new DatabaseSync(":memory:"),
    journal = new DatabaseSync(":memory:");
  try {
    const repository = join(dir, "repo"),
      root = join(dir, "worktrees"),
      path = join(root, "task");
    mkdirSync(root);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" }).trim();
    git("init", "--initial-branch=main", repository);
    git(
      "-C",
      repository,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "--allow-empty",
      "-m",
      "base",
    );
    git("-C", repository, "worktree", "add", "-b", "task", path);
    const { scope, grant, approval } = taskFor();
    const revision = (grant.task.revision = git("-C", path, "rev-parse", "HEAD"));
    approval.digest = dispatchDigest(grant);
    const binding = {
      role: scope.role,
      worktree: grant.task.worktree,
      idea: grant.task.idea,
      generation: grant.task.generation,
      machine: "cpu",
      checkout: { machine: "cpu", path },
      root,
      repository,
      branch: "task",
      revision,
    };
    expect(prepareRemoteGrant(grant, { ...binding, worktree: randomUUID() }, approval.owner)).toBe(false);
    const authority = new RemoteAuthority(db, (ctx, digest) => matchesApproval(ctx, digest, approval));
    const token = authority.enroll(scope);
    const executor = new RemoteExecutor(journal, scope);
    const start = vi.fn(async () => ({ ...scope.runner, provider: "codex" as const, session: "demo", pane: "w1:p1" }));
    const prepare = vi.fn(async (g: Grant) => {
      const ready = prepareRemoteGrant(g, binding, approval.owner);
      approval.owner.pending = { id: randomUUID() };
      return ready;
    });
    const send = async (body: Record<string, unknown>) =>
      authority.exchange(token, body) as Awaited<ReturnType<Parameters<RemoteExecutor["step"]>[0]>>;
    await executor.step(send, { prepare, start });
    authority.reserve(grant);
    expect(await executor.step(send, { prepare, start })).toBe("cancelled");
    expect(start).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledOnce();
  } finally {
    db.close();
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("checks a complete active-chat record even outside the shared authority", () => {
  const { grant, approval } = taskFor();
  const { idea, worktree } = grant.task;
  const activeChat = { idea, worktree, machine: "cpu", pane: "codex-app:fixture", binding: randomUUID() };
  const check = (chat: unknown) => matchesApproval(grant, approval.digest,
    { ...approval, owner: { ...approval.owner, activeChat: chat } } as CurrentApproval);
  expect(check(null)).toBe(true);
  const separate = { ...activeChat, worktree: randomUUID() };
  expect(check(separate)).toBe(true);
  for (const value of [activeChat, undefined, {}, [], "invalid", { ...separate, idea: randomUUID() },
    { ...separate, binding: "initial-" + worktree }, { ...separate, pane: "bad" }, { ...separate, worktree: "bad" }])
    expect(check(value)).toBe(false);
});
