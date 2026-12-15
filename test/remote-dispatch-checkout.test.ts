import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { checkDestination } from "../scripts/check-hub-dispatch.ts";
import { inspectRemoteCheckout, type CheckoutBinding } from "../server/dispatch/remoteCheckout.ts";
import { remoteSessionKey, type RemoteSession } from "../shared/herdrDispatchProtocol.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "am-dispatch-"));
  roots.push(dir);
  const root = join(dir, "checkouts"),
    repository = join(dir, "repo"),
    path = join(root, "task");
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "--initial-branch=main", repository);
  writeFileSync(join(repository, "sample"), "example");
  git("-C", repository, "add", "sample");
  git(
    "-C",
    repository,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@local.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-m",
    "initial",
  );
  git("-C", repository, "worktree", "add", "-b", "task", path);
  const revision = git("-C", path, "rev-parse", "HEAD");
  const idea = randomUUID(),
    worktree = randomUUID(),
    machine = "cpu";
  const binding: CheckoutBinding = {
    machine,
    role: "cpu",
    idea,
    worktree,
    generation: 0,
    revision,
    root,
    repository,
    checkout: { machine, path },
    branch: "task",
  };
  const owner = { idea, worktree, generation: 0, owner: machine, writableMachine: machine, pending: null, activeChat: null };
  const runner = { machine, enrollment: randomUUID(), executor: randomUUID(), herdr: randomUUID() };
  const target: RemoteSession = { ...runner, pane: "w1:p1", provider: "codex", session: "one" };
  return { dir, git, path, binding, owner, runner, target };
}

it("validates the actual local pane twice and rejects re-enrollment, process restarts and recycled panes", async () => {
  const { binding, owner, runner, target } = setup();
  const local = { runner, binding };
  const current = { pane_id: target.pane, agent: "codex", agent_session: { value: target.session } };
  const lookup = vi.fn(async () => current);
  for (const update of [
    { machine: "hub" },
    { enrollment: randomUUID() },
    { executor: randomUUID() },
    { herdr: randomUUID() },
  ]) {
    const other = { ...target, ...update };
    expect(remoteSessionKey(other)).not.toBe(remoteSessionKey(target));
    await expect(checkDestination(local, owner, other, lookup)).rejects.toThrow("Runner identity");
  }
  expect(lookup).not.toHaveBeenCalled();
  await expect(checkDestination(local, owner, target, lookup)).resolves.toMatchObject({
    paneVerified: true,
    checkOnly: true,
  });
  expect(lookup).toHaveBeenCalledTimes(2);
  lookup.mockResolvedValueOnce(current).mockResolvedValueOnce({ ...current, agent_session: { value: "changed" } });
  await expect(checkDestination(local, owner, target, lookup)).rejects.toThrow("changed sessions");
});

it("refuses pending, stale, wrong-repository and escaping paths and hidden worktree changes", () => {
  const { dir, git, path, binding, owner } = setup();
  for (const update of [
    { pending: { id: randomUUID() } },
    { generation: 1 },
    { writableMachine: null },
    { owner: "hub" },
    { idea: randomUUID() },
  ]) {
    expect(() => inspectRemoteCheckout(binding, { ...owner, ...update })).toThrow("ownership");
  }
  expect(() => inspectRemoteCheckout({ ...binding, role: "cluster" as never }, owner)).toThrow("binding");
  expect(() => inspectRemoteCheckout({ ...binding, checkout: { machine: "laptop", path } }, owner)).toThrow("machine");
  expect(() => inspectRemoteCheckout({ ...binding, branch: "other" }, owner)).toThrow("branch");
  expect(() => inspectRemoteCheckout({ ...binding, revision: "a".repeat(40) }, owner)).toThrow("revision");
  const other = join(dir, "other");
  git("init", other);
  expect(() => inspectRemoteCheckout({ ...binding, repository: other }, owner)).toThrow("repository");
  const prefix = join(dir, "checkouts-other");
  mkdirSync(prefix);
  const escape = join(binding.root, "escape");
  symlinkSync(prefix, escape, "dir");
  expect(() => inspectRemoteCheckout({ ...binding, checkout: { machine: "cpu", path: escape } }, owner)).toThrow(
    "outside",
  );
  git("-C", path, "update-index", "--assume-unchanged", "sample");
  writeFileSync(join(path, "sample"), "hidden edit");
  expect(() => inspectRemoteCheckout(binding, owner)).toThrow();
  git("-C", path, "update-index", "--no-assume-unchanged", "sample");
  expect(() => inspectRemoteCheckout(binding, owner)).toThrow("changes");
}, 15000);

it("requires a matching accepted generation and local checkout marker for an emergency hub transfer", () => {
  const { git, path, binding, owner } = setup();
  const id = randomUUID(),
    machine = "hub",
    revision = binding.revision,
    relayRef = "refs/relay/topic";
  git("-C", path, "switch", "--detach");
  git("-C", path, "update-ref", relayRef, revision);
  const hub = {
    ...binding,
    role: "hub" as const,
    machine,
    checkout: { machine, path },
    generation: 1,
    transferId: id,
    branch: undefined,
  };
  const transfer = {
    id,
    worktree: binding.worktree,
    generation: 0,
    state: "accepted",
    destination: machine,
    revision,
    relayRef,
  };
  const accepted = { ...owner, owner: machine, writableMachine: machine, generation: 1, transfer };
  expect(() => inspectRemoteCheckout(hub, { ...accepted, transfer: { ...transfer, state: "cancelled" } })).toThrow(
    "accepted",
  );
  expect(() => inspectRemoteCheckout(hub, { ...accepted, transfer: { ...transfer, generation: 1 } })).toThrow(
    "accepted",
  );
  const identity = (name: string) => {
    const real = realpathSync(name),
      stat = statSync(real, { bigint: true });
    return { real, device: String(stat.dev), inode: String(stat.ino) };
  };
  const worktree = identity(git("-C", path, "rev-parse", "--absolute-git-dir"));
  const common = identity(git("-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  const marker = join(worktree.real, "am-relay-receipt");
  const receipt = { transferId: id, revision, relayRef, base: revision, checkout: identity(path), worktree, common };
  writeFileSync(marker, JSON.stringify(receipt), { mode: 0o600 });
  expect(inspectRemoteCheckout(hub, accepted)).toMatchObject({ machine, transferred: true });
  writeFileSync(marker, JSON.stringify({ ...receipt, transferId: randomUUID() }));
  expect(() => inspectRemoteCheckout(hub, accepted)).toThrow("marker");
  chmodSync(marker, 0o644);
  expect(() => inspectRemoteCheckout(hub, accepted)).toThrow("private");
}, 15000);

it("keeps local paths and session data out of the CLI output and checks permissions", () => {
  const { dir, runner, binding, owner } = setup();
  const files = [join(dir, "local.json"), join(dir, "owner.json")];
  writeFileSync(files[0]!, JSON.stringify({ runner, binding }), { mode: 0o600 });
  writeFileSync(files[1]!, JSON.stringify(owner), { mode: 0o600 });
  const args = ["scripts/check-hub-dispatch.ts", ...files];
  const result = execFileSync(process.execPath, args, { encoding: "utf8" });
  expect(JSON.parse(result)).toMatchObject({ checkOnly: true, paneVerified: false, machine: "cpu" });
  expect(result).not.toContain(dir);
  expect(result).not.toContain(runner.enrollment);
  chmodSync(files[0]!, 0o644);
  const denied = spawnSync(process.execPath, args, { encoding: "utf8" });
  expect(denied.status).toBe(1);
  expect(denied.stderr).not.toContain(dir);
});

it("requires complete chat ownership and permits another checkout of the same idea", () => {
  const { binding, owner } = setup();
  const chat = { worktree: randomUUID(), idea: owner.idea, machine: "hub", pane: "codex-app:test", binding: randomUUID() };
  const inspect = (activeChat: unknown) => inspectRemoteCheckout(binding,
    { ...owner, activeChat } as Parameters<typeof inspectRemoteCheckout>[1]);
  expect(inspect(chat)).toMatchObject({ worktree: owner.worktree });
  for (const value of [undefined, {}, { ...chat, worktree: owner.worktree }, { ...chat, worktree: "bad" }])
    expect(() => inspect(value)).toThrow(/chat/);
});
