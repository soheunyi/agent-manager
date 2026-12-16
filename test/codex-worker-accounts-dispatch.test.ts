import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LocalCodexWorkers } from "../server/codexWorkerAccounts/routing.ts";
import { quotaReading } from "../server/codexWorkerAccounts/probe.ts";
import { DispatchCoordinator } from "../server/dispatch/coordinator.ts";
import type { DispatchExecutor, DispatchRunInput } from "../server/dispatch/placement.ts";
import { createDispatchRuntime, type DispatchRuntimeHerdr } from "../server/dispatch.ts";
import { Registry } from "../server/registry.ts";
import { TranscriptIndexer } from "../server/transcriptIndexer.ts";
import { roleContextArgs } from "../server/roleDefaults.ts";
import { openTarget, coordinatorReviveArgs } from "../server/open.ts";
import { codexThreadNames } from "../server/codexThreads.ts";
import { hookTargets } from "../scripts/skill.ts";
import type { AgentView, Snapshot } from "../shared/types.ts";

const now = Date.now();
const homes: string[] = [];
const ws = { id: "ws", name: "Example", mainId: null, threadIds: [] };
const request = { kind: "codex", idea: ws.id, label: "fixture", brief: "run" };
const sid = "11111111-1111-4111-8111-111111111111";
const secondId = "22222222-2222-4222-8222-222222222222";
function quota(usedPercent: number) {
  return quotaReading({ ordinaryUsageAllowed: true, rateLimits: {
    primary: { usedPercent, resetsAt: now / 1000 + 18000, windowDurationMins: 300 },
  } }, now)!;
}
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "codex-accounts-"));
  homes.push(home);
  for (const [folder, id] of [[".codex", sid], [".codex-second", secondId]] as const) {
    mkdirSync(join(home, folder));
    writeFileSync(join(home, folder, "session_index.jsonl"), JSON.stringify({ id, thread_name: "worker" }));
  }
  const accounts = new LocalCodexWorkers(home, async () => null);
  accounts.refresh(quota(96), quota(20), [], now);
  const input: DispatchRunInput = { workstreamId: ws.id, slots: [], request, usage: [quota(96)], now };
  const executor: DispatchExecutor = {
    codexWorkers: accounts, now: () => now, prompt: vi.fn(), assign: vi.fn(),
    splitWorkerPane: vi.fn(async () => "new"),
    startInPane: vi.fn(async input => ({ ...input, agentId: "agent", sessionId: input.accountKey === "second" ? secondId : sid })),
  };
  return { home, accounts, input, executor, coordinator: new DispatchCoordinator(executor) };
}
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("uses one shared cap and recomputes quota on drain", async () => {
  const { coordinator, executor, input, accounts } = fixture();
  const full = Array.from({ length: 6 }, (_, i) => ({ pane: String(i), state: "working", idleSince: null }));
  expect(await coordinator.dispatch({ ...input, slots: full })).toMatchObject({ status: "queued" });
  expect(executor.splitWorkerPane).not.toHaveBeenCalled();
  accounts.refresh(quota(20), quota(99), [], now);
  expect((await coordinator.drain(input)).remaining).toBe(0);
  expect(executor.assign).toHaveBeenCalledWith(expect.objectContaining({ accountKey: "primary" }));
});

it("reserves before awaiting a concurrent split and keeps provider identity", async () => {
  const { accounts, input, coordinator, executor } = fixture();
  accounts.refresh(quota(20), quota(20), [], now);
  executor.splitWorkerPane = async input => input.workstreamId;
  const runs = await Promise.all(["a", "b"].map(workstreamId => coordinator.dispatch({ ...input, workstreamId })));
  expect(runs.map(r => r.decision)).toEqual([expect.objectContaining({ kind: "codex" }), expect.objectContaining({ kind: "codex" })]);
  expect(vi.mocked(executor.assign).mock.calls.map(([assignment]) => assignment.accountKey).sort()).toEqual(["primary", "second"]);
});

it("keeps warm sessions pinned and blocks ambiguous legacy sessions", async () => {
  const { accounts, input, executor, coordinator } = fixture();
  accounts.refresh(quota(2), quota(40), [], now);
  const slot = { pane: "warm", sessionId: secondId, agentId: "a", kind: "codex", accountKey: "second" as const,
    state: "idle", idleSince: now - 100 };
  const follow = { ...input, slots: [slot], request: { ...request, followUp: "warm" } };
  expect(await coordinator.dispatch(follow)).toMatchObject({ decision: { action: "reuse-chat" } });
  expect(executor.assign).toHaveBeenCalledWith(expect.objectContaining({ accountKey: "second", sessionId: secondId }));
  await expect(new DispatchCoordinator(executor).dispatch({ ...follow, slots: [{ ...slot, accountKey: undefined }] }))
    .rejects.toMatchObject({ code: "worker_account_unverified" });
  expect(executor.prompt).toHaveBeenCalledOnce();
});

it("holds an uncertain binding without prompting or replaying the queue", async () => {
  const { input, executor, coordinator } = fixture();
  executor.startInPane = async () => ({ paneId: "new", sessionId: sid, accountKey: "primary" });
  await coordinator.dispatch({ ...input, cap: 1, slots: [{ pane: "busy", state: "working", idleSince: null }] });
  await coordinator.drain(input);
  expect((await coordinator.drain(input)).remaining).toBe(0);
  expect(executor.prompt).not.toHaveBeenCalled();
  expect(executor.splitWorkerPane).toHaveBeenCalledOnce();
});

it("does not turn a second account into an independent review provider", async () => {
  const { coordinator, input } = fixture();
  await expect(coordinator.dispatch({ ...input, request: { ...request, kind: null, reviewAuthor: "codex" } }))
    .rejects.toMatchObject({ code: "review_deferred" });
});

it("rejects uncertain first-use limits and installs hooks for both homes only on opt-in", () => {
  const { home } = fixture();
  for (const ordinaryUsageAllowed of [false, null, undefined]) {
    expect(quotaReading({ ordinaryUsageAllowed, rateLimits: { primary: { usedPercent: 0 } } }, now)).toBeNull();
  }
  expect(hookTargets(home, false).filter(t => t.app === "codex")).toHaveLength(1);
  expect(hookTargets(home, true).filter(t => t.app === "codex")).toHaveLength(2);
  expect(roleContextArgs("codex", "worker").join(" ")).toContain("Agent Manager worker");
});

it.each(["ok", "wrong-account", "wrong-session", "no-index", "shell-changed"])("verifies the worker before input: %s", async scenario => {
  const wrong = scenario === "wrong-account";
  const different = scenario === "wrong-session";
  const { home, accounts } = fixture();
  const registry = new Registry(":memory:");
  const workstream = registry.createWorkstream("Fixture", null, now);
  const idea = registry.addIdea(workstream.id, "Job", "", "user", false, now);
  const w = { id: workstream.id, name: workstream.name, mainId: null, threadIds: [] };
  const snapshot: Snapshot = { generatedAt: now, agents: [], workstreams: [w], health: [], usage: [quota(96)] };
  const index = join(home, ".codex-second", "session_index.jsonl");
  rmSync(index);
  const prepare = vi.spyOn(accounts, "prepare").mockImplementation(async () => {
    if (scenario === "no-index") throw Error("unavailable");
    writeFileSync(index, JSON.stringify({ id: secondId, thread_name: "worker" }));
    return different ? "33333333-3333-4333-8333-333333333333" : secondId;
  });
  const split = vi.fn(async () => ({ pane_id: "clean" }));
  const promptAgent = vi.fn(async () => {
    expect(registry.codexWorkerAccount(snapshot.agents[0]!.id, secondId)).toBe("second");
  });
  const herdr = {
    listWorkspaces: async () => [{ workspace_id: "w", label: w.name }],
    listTabs: async () => [{ workspace_id: "w", tab_id: "t", label: "workers" }],
    listPanes: async () => [{ pane_id: "foreign", tab_id: "t", agent: null }],
    splitTargetPane: split, getPane: async () => ({
      terminal_id: scenario === "shell-changed" && prepare.mock.calls.length ? "other" : "terminal", agent: null, cwd: home,
    }),
    startAgent: async (_pane: string, _name: string, kind: string, args: string[]) => {
      expect(kind).toBe("codex");
      expect(args.slice(0, 2)).toEqual(["resume", different ? "33333333-3333-4333-8333-333333333333" : secondId]);
    },
    waitForAgentReady: vi.fn(), promptAgent,
  } as unknown as DispatchRuntimeHerdr;
  const runtime = createDispatchRuntime({ registry, codexWorkers: accounts, herdr, getSnapshot: () => snapshot,
    bindAttempts: 1, now: () => now, scheduleRefresh: vi.fn(), alertMain: vi.fn(),
    refresh: async () => {
      const raw = { source: "herdr", kind: "codex", title: "worker", key: "herdr:clean", status: "idle", projects: [],
        herdr: { paneId: "clean", agentSession: wrong ? sid : secondId, terminalTitle: "worker" } } as unknown as AgentView;
      const rows = registry.reconcile([raw], now, true, { codexNames: accounts.names(wrong ? "primary" : "second") });
      const id = rows.get(raw.key)!.id;
      snapshot.agents = [{ ...raw, id, session: { product: "codex", id: wrong ? sid : secondId } }];
    } });
  try {
    const result = runtime.dispatchFromAction({ actor: { id: "coordinator" } as AgentView, workstream: w, nodeId: idea.id,
      request: { ...request, idea: idea.id } });
    if (scenario === "no-index") {
      await expect(result).rejects.toMatchObject({ code: "worker_session_setup_failed" });
      expect(runtime.coordinator.reservations()).toHaveLength(0);
    } else if (scenario === "shell-changed") {
      await expect(result).rejects.toMatchObject({ code: "worker_account_unverified" });
      expect(runtime.coordinator.reservations()).toHaveLength(1);
    } else if (wrong || different) await expect(result).rejects.toMatchObject({ code: "dispatch_bind_failed" });
    else await expect(result).resolves.toMatchObject({ pane: "clean" });
    expect(prepare).toHaveBeenCalledWith("second", home, null);
    expect(split).toHaveBeenCalledWith("foreign", null, "right", false, undefined, { CODEX_HOME: join(home, ".codex-second") });
    expect(promptAgent).toHaveBeenCalledTimes(scenario === "ok" ? 1 : 0);
  } finally { registry.close(); }
});

it("observes secondary records once without indexing their chat messages", async () => {
  const { home } = fixture();
  const registry = new Registry(":memory:");
  const observe = vi.fn();
  const dir = join(home, ".codex-second", "sessions");
  const body = [{ type: "session_meta", payload: { id: secondId } },
    { type: "event_msg", timestamp: new Date(now).toISOString(), payload: { type: "user_message", message: "private" } },
    { type: "event_msg", payload: { type: "token_count" } }].map(r => JSON.stringify(r)).join("\n") + "\n";
  for (const day of ["01", "02"]) {
    const folder = join(dir, "2026/12", day);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "rollout-" + day + secondId + ".jsonl"), body);
  }
  try {
    const indexer = new TranscriptIndexer(registry.transcripts, { codexDir: join(home, "empty"),
      claudeDir: join(home, "empty"), secondary: { dir, observe } });
    expect((await indexer.scanOnce()).messagesInserted).toBe(0);
    await indexer.scanOnce();
    expect(observe).toHaveBeenCalledOnce();
    expect(observe.mock.calls[0]![2].payload.type).toBe("token_count");
  } finally { registry.close(); }
});

it("pins a restored worker after restart and refuses a session present in both accounts", async () => {
  const { home, input } = fixture();
  const restarted = new LocalCodexWorkers(home, async () => null);
  restarted.refresh(quota(5), quota(88), [], now);
  const restore = { ...request, followUp: secondId,
    restore: { agentId: "old", sessionId: secondId, kind: "codex" as const } };
  expect(restarted.route(restore, [], input.usage, now).key).toBe("second");
  writeFileSync(join(home, ".codex", "session_index.jsonl"),
    JSON.stringify({ id: secondId, thread_name: "duplicate" }));
  const next = new LocalCodexWorkers(home, async () => null);
  next.refresh(quota(5), quota(88), [], now);
  expect(next.workerNames().has(secondId)).toBe(false);
  expect(() => next.route(restore, [], input.usage, now)).toThrow(/verify/);
});

it("drains secondary workers while keeping new assignments on primary", () => {
  const { home, input } = fixture();
  const draining = new LocalCodexWorkers(home, async () => null, false);
  draining.refresh(quota(55), quota(5), [], now);
  expect(draining.route(request, [], input.usage, now).key).toBe("primary");
  expect(draining.route({ ...request, followUp: "worker" }, [{ pane: "worker", agentId: "agent", kind: "codex", state: "idle",
    sessionId: secondId, accountKey: "second", idleSince: now }], input.usage, now).key).toBe("second");
});

it("ignores unknown quota until a verified probe returns, even across simultaneous refreshes", async () => {
  const { home, input } = fixture();
  const probe = vi.fn(async () => quota(7));
  const pool = new LocalCodexWorkers(home, probe);
  for (let i = 0; i < 2; i++) pool.refresh(quota(95), { ...quota(0), updatedAt: null, windows: [], headroom: null }, [], now);
  expect(pool.route(request, [], input.usage, now).key).toBeUndefined();
  await vi.waitFor(() => expect(pool.route(request, [], input.usage, now).key).toBe("second"));
  expect(probe).toHaveBeenCalledExactlyOnceWith(join(home, ".codex-second"));
  pool.refresh(quota(20), { ...quota(0), authError: "expired" }, [], now);
  expect(pool.route(request, [], input.usage, now).key).toBe("primary");
});

it.each(["Main", "Idea", "visible sub-chat"])("keeps %s outside worker quota and discovery", title => {
  const { home, input, accounts } = fixture();
  expect(accounts.route(request, [], input.usage, now).key).toBe("second");
  const desktop = { source: "codex-app", title, key: "codex-app:" + sid, app: { id: sid } } as AgentView;
  expect(openTarget(desktop, new Map())).toEqual({ kind: "url", url: "codex://threads/" + sid });
  expect(codexThreadNames(join(home, ".codex", "session_index.jsonl")).has(secondId)).toBe(false);
  expect(coordinatorReviveArgs("codex", sid)?.slice(0, 2)).toEqual(["resume", sid]);
  expect(process.env.CODEX_HOME).not.toBe(join(home, ".codex-second"));
});

it("retains an immutable account through a disposable registry restart without modifying existing profiles", () => {
  const { home, accounts } = fixture();
  const db = join(home, "registry.db");
  let registry = new Registry(db);
  try {
    const raw = { source: "herdr", kind: "codex", title: "worker", key: "herdr:p1", status: "idle", projects: [],
      herdr: { paneId: "p1", agentSession: secondId, terminalTitle: "worker" } } as unknown as AgentView;
    const id = registry.reconcile([raw], now, true, { codexNames: accounts.names("second") }).get(raw.key)!.id;
    registry.saveWorkerProfile(id, ["--model", "test"]);
    registry.getDatabase().exec("drop table codex_worker_accounts");
    registry.close();
    registry = new Registry(db);
    expect(registry.codexWorkerAccount(id, secondId)).toBeNull();
    expect(registry.workerProfile(id)).toEqual(["--model", "test"]);
    expect(() => registry.bindCodexWorker(id, secondId, "different-pane", "second")).toThrow();
    registry.bindCodexWorker(id, secondId, "p1", "second");
    registry.close();
    registry = new Registry(db);
    expect(registry.codexWorkerAccount(id, secondId)).toBe("second");
    expect(registry.codexWorkerAccount(id, sid)).toBeNull();
    expect(registry.codexWorkerAccount("different", secondId)).toBeNull();
    registry.bindCodexWorker(id, secondId, "p1", "second");
    expect(() => registry.bindCodexWorker(id, secondId, "p1", "primary")).toThrow();
    expect(registry.getDatabase().prepare("select * from codex_worker_accounts").all()).toEqual([
      { agent_id: id, session_id: secondId, account_key: "second" },
    ]);
  } finally { registry.close(); }
});

it("holds a queued follow-up when its pane is recycled until the original session returns", async () => {
  const { coordinator, executor, input, accounts } = fixture();
  const source = { pane: "warm", sessionId: secondId, agentId: "original", kind: "codex", accountKey: "second" as const,
    state: "working", idleSince: null };
  const waiting = { ...input, cap: 1, slots: [source], request: { ...request, followUp: "warm" } };
  expect(await coordinator.dispatch(waiting)).toMatchObject({ status: "queued" });
  const original = { ...source, state: "idle", idleSince: now - 10 };
  const replacement = { ...original, sessionId: sid, agentId: "different", accountKey: "primary" as const };
  expect((await coordinator.drain({ ...waiting, slots: [replacement] })).remaining).toBe(1);
  expect(executor.assign).not.toHaveBeenCalled();
  accounts.refresh(quota(5), { ...quota(5), authError: "signed out" }, [], now);
  expect((await coordinator.drain({ ...waiting, slots: [original] })).remaining).toBe(1);
  expect(executor.prompt).not.toHaveBeenCalled();
  accounts.refresh(quota(5), quota(40), [], now);
  expect((await coordinator.drain({ ...waiting, slots: [original] })).remaining).toBe(0);
  expect(executor.assign).toHaveBeenCalledWith(expect.objectContaining({ agentId: "original", accountKey: "second" }));
  expect(executor.prompt).toHaveBeenCalledOnce();
});

it("never redirects an under-floor warm session to a better-funded provider", async () => {
  const { input, accounts, coordinator, executor } = fixture();
  accounts.refresh(quota(5), quota(98), [], now);
  const usage = [quota(5), { ...quota(1), provider: "claude" as const }];
  const slot = { pane: "warm", sessionId: secondId, agentId: "original", kind: "codex", accountKey: "second" as const,
    state: "idle", idleSince: now - 1 };
  expect(await coordinator.dispatch({ ...input, usage, slots: [slot], request: { ...request, followUp: "warm" } }))
    .toMatchObject({ decision: { action: "reuse-chat", kind: "codex" } });
  expect(executor.assign).toHaveBeenCalledWith(expect.objectContaining({ accountKey: "second" }));
});

it("excludes a second worker claiming the implementer's session even with a different account label", async () => {
  const { input, coordinator, executor } = fixture();
  const author = { pane: "old", sessionId: sid, agentId: "author", kind: "codex", accountKey: "primary" as const,
    state: "stopped", idleSince: null };
  const alias = { ...author, pane: "new", agentId: "alias", accountKey: "second" as const, state: "idle", idleSince: now - 5 };
  await expect(coordinator.dispatch({ ...input, cap: 1, slots: [author, alias],
    request: { ...request, kind: null, reviewAuthor: "human", reviewImplementer: "author" } }))
    .rejects.toMatchObject({ code: "review_deferred" });
  expect(executor.prompt).not.toHaveBeenCalled();
});
