import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { createRelaySnapshot, receiveRelaySnapshot } from "../scripts/hub-relay-snapshot.ts";
import { createRelayAuthority } from "../server/dispatch/relayAuthority.ts";
import { dispatchDigest, type Grant, type Scope } from "../server/dispatch/remoteAuthority.ts";
import { RemoteExecutor } from "../server/dispatch/remoteExecutor.ts";
import { prepareRemoteGrant } from "../server/dispatch/remotePolicy.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function fixture(role: Scope["role"], revision: string, transferId?: string) {
  const dir = mkdtempSync(join(tmpdir(), "am-relay-dispatch-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "ownership.db");
  const open = (name = file) => {
    const db = new DatabaseSync(name);
    cleanup.push(() => {
      if (db.isOpen) db.close();
    });
    return db;
  };
  const operator = open(),
    db = open();
  const machine = role,
    idea = randomUUID(),
    worktree = randomUUID(),
    coordinator = randomUUID();
  const scope: Scope = {
    role,
    runner: { machine, enrollment: randomUUID(), executor: randomUUID(), herdr: randomUUID() },
    workstream: randomUUID(),
  };
  const grant: Grant = {
    ...scope,
    task: {
      id: randomUUID(),
      worktree,
      idea,
      coordinator,
      coordinatorGeneration: 1,
      revision,
      generation: role === "hub" ? 1 : 0,
      purpose: role === "hub" ? "emergency-relay" : "cpu-task",
      provider: "codex",
      brief: "Synthetic task",
      ...(transferId && { transferId }),
    },
  };
  const decision = {
    ...scope,
    source: "user" as const,
    digest: dispatchDigest(grant),
    coordinator,
    coordinatorGeneration: 1,
    occupiedByOthers: 0,
    providerAllowed: true,
  };
  const approve = vi.fn(() => decision);
  const authority = createRelayAuthority(db, approve);
  const token = authority.enroll(scope);
  const owner = (op: string, ...args: string[]) => relayOwnerCommand(operator, [op, worktree, ...args]);
  const send = async (body: Record<string, unknown>) =>
    authority.exchange(token, body) as Awaited<ReturnType<Parameters<RemoteExecutor["step"]>[0]>>;
  return { dir, open, db, operator, owner, authority, token, scope, grant, decision, approve, send };
}

it("allows emergency dispatch only after the selected receipt and holds the checkout through a fake start", async () => {
  const transferId = randomUUID();
  const dir = mkdtempSync(join(tmpdir(), "am-relay-git-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const repository = join(dir, "repo"),
    root = join(dir, "worktrees"),
    path = join(root, "incoming");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
  mkdirSync(root);
  git("init", "--initial-branch=topic", repository);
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
  writeFileSync(join(repository, "example"), "synthetic");
  const snapshot = createRelaySnapshot(repository);
  const { revision } = snapshot;
  const report = join(dir, "report.json"),
    receipt = join(dir, "receipt.json");
  writeFileSync(report, JSON.stringify(snapshot));
  git("-C", repository, "update-ref", snapshot.relayRef, revision);
  const { owner, authority, scope, grant, decision, approve, send, open } = fixture("hub", revision, transferId);
  const { idea, worktree, id, generation } = grant.task;
  const executor = new RemoteExecutor(open(":memory:"), scope);
  const returning = () => owner("begin", randomUUID(), "1", "hub", "laptop", report);
  const binding = {
    role: scope.role,
    machine: "hub",
    worktree,
    idea,
    generation,
    revision,
    transferId,
    root,
    repository,
    checkout: { machine: "hub", path },
  };
  const accept = () => owner("accept", transferId, "hub", receipt);
  const prepare = vi.fn(async (g: Grant) => prepareRemoteGrant(g, binding, accept()));
  const start = vi.fn(async () => ({ ...scope.runner, pane: "w1:p1", provider: "codex" as const, session: "fake" }));
  const effects = { prepare, start };
  expect(await executor.step(send, effects)).toBe("idle");
  expect(() => authority.reserve(grant)).toThrow();
  owner("register", idea, "laptop");
  owner("begin", transferId, "0", "laptop", "hub", report);
  writeFileSync(receipt, JSON.stringify(receiveRelaySnapshot(repository, snapshot, path, transferId)));
  expect(() => authority.reserve(grant)).toThrow();
  expect(accept().generation).toBe(1);
  const wrong = { ...grant, task: { ...grant.task, transferId: randomUUID() } };
  decision.digest = dispatchDigest(wrong);
  expect(() => authority.reserve(wrong)).toThrow();
  decision.digest = dispatchDigest(grant);
  approve.mockClear();
  expect(authority.reserve(grant)).toBe("reserved");
  expect(returning).toThrow(/Reconcile remote dispatch/);
  const checkedSend = async (body: Record<string, unknown>) => {
    const response = await send(body);
    if (body.op === "claim" || body.op === "begin") expect(returning).toThrow(/Reconcile remote dispatch/);
    return response;
  };
  expect(await executor.step(checkedSend, effects)).toBe("started");
  expect(approve).toHaveBeenCalledTimes(3);
  expect(start).toHaveBeenCalledOnce();
  expect(returning).toThrow(/Reconcile remote dispatch/);
  authority.resolve(id, decision.digest, "confirmed-stopped");
  const pending = returning();
  expect(pending.writableMachine).toBeNull();
  const retry = { ...grant, task: { ...grant.task, id: randomUUID() } };
  decision.digest = dispatchDigest(retry);
  expect(() => authority.reserve(retry)).toThrow();
  expect(owner("cancel", pending.transfer!.id, "hub").generation).toBe(2);
  expect(() => authority.reserve(retry)).toThrow();
});

it("survives authority restart and holds only the affected worktree until reconciliation", () => {
  const revision = "a".repeat(40);
  const { dir, db, open, operator, owner, authority, scope, grant, decision, approve, token } = fixture(
    "cpu",
    revision,
  );
  const report = join(dir, "report.json");
  writeFileSync(report, JSON.stringify({ revision, relayRef: "refs/relay/fixture" }));
  const begin = () => owner("begin", randomUUID(), "0", "cpu", "laptop", report);
  const { runner } = scope;
  owner("register", grant.task.idea, "cpu");
  authority.exchange(token, { op: "poll", runner, seq: 1 });
  authority.reserve(grant);
  expect(begin).toThrow(/Reconcile remote dispatch/);
  authority.resolve(grant.task.id, decision.digest, "cancel-before-claim");
  const next = { ...grant, task: { ...grant.task, id: randomUUID() } };
  decision.digest = dispatchDigest(next);
  authority.reserve(next);
  const ref = { runner, id: next.task.id, digest: decision.digest };
  authority.exchange(token, { op: "claim", seq: 2, ...ref });
  authority.exchange(token, { op: "begin", seq: 3, ...ref });
  authority.revoke(runner);
  db.close();
  expect(begin).toThrow(/Reconcile remote dispatch/);
  const other = randomUUID();
  relayOwnerCommand(operator, ["register", other, randomUUID(), "cpu"]);
  expect(
    relayOwnerCommand(operator, ["begin", other, randomUUID(), "0", "cpu", "laptop", report]).pending,
  ).toBeTruthy();
  const restored = createRelayAuthority(open(), approve);
  expect(restored.status(ref.id)?.state).toBe("uncertain");
  expect(() => restored.resolve(ref.id, ref.digest, "cancel-before-claim")).toThrow();
  expect(begin).toThrow(/Reconcile remote dispatch/);
  restored.resolve(ref.id, ref.digest, "confirmed-stopped");
  expect(begin().pending).toBeTruthy();
});
