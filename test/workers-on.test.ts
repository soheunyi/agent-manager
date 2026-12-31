import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ExecutionStore } from "../server/executionStore.ts";
import { trialStore } from "../server/localTrial.ts";
import { Registry } from "../server/registry.ts";
import { inspectStoppedMode, reserveModeAwareService } from "../server/registryWriter.ts";
import { trialOperator } from "../server/trialOperator.ts";
import { workersOn } from "../server/workersOn.ts";

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "workers-on-"));
  vi.stubEnv("HOME", home);
  for (const key of ["CODEX_HOME", "AM_REGISTRY", "AM_HUB_MODE", "AM_HUB_WORKSTREAMS_SHA256"]) vi.stubEnv(key, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

/** Leaves a stopped profile, as a first server run would. */
function profile(...names: string[]): string[] {
  reserveModeAwareService().db.close();
  const registry = new Registry(join(home, ".config/agent-manager/registry.db"));
  try { return names.map(name => registry.createWorkstream(name, null).id); }
  finally { registry.close(); }
}
function worker(workstream: string, closed: number | null) {
  const registry = new Registry(join(home, ".config/agent-manager/registry.db"));
  registry.getDatabase().prepare("INSERT INTO dispatch_workers VALUES(?,?,NULL,NULL,1,1,?)").run("w-" + workstream, workstream, closed);
  registry.close();
}
const mode = () => inspectStoppedMode().mode;

it("turns on the only workstream, keeps a backup and changes nothing the second time", () => {
  const [id] = profile("Recipe site");
  expect(workersOn()).toEqual({ workstream: "Recipe site", changed: true });
  const first = mode();
  expect(first).toMatchObject({ workstream: id, phase: "active" });
  expect(readdirSync(join(home, ".config/agent-manager/writer/backups"))).toHaveLength(1);
  expect(workersOn("Recipe site")).toEqual({ workstream: "Recipe site", changed: false });
  expect(mode()).toEqual(first);
  const service = reserveModeAwareService();
  expect(service.mode?.phase).toBe("active");
  service.db.close();
});

it("adds a second workstream without replacing the first", () => {
  const [a, b] = profile("First", "Second");
  expect(() => workersOn()).toThrow("Name one workstream");
  workersOn("First");
  worker(a!, null);
  expect(workersOn("Second").changed).toBe(true);
  expect(mode()).toMatchObject({ workstream: a, phase: "active", members: [{ workstream: b, project: "Second" }] });
  expect(workersOn("Second").changed).toBe(false);
});

it("finishes a setup that stopped halfway", () => {
  const [id] = profile("Work", "Other");
  trialOperator(() => true).stage({ workstream: id! }, 0);
  expect(() => workersOn("Other")).toThrow("unfinished");
  expect(workersOn("Work").changed).toBe(true);
  expect(mode()?.phase).toBe("active");
});

it("explains a missing profile, a running server and an unknown name", () => {
  expect(() => workersOn()).toThrow("Run npm start");
  profile("Work");
  const running = reserveModeAwareService();
  try { expect(() => workersOn()).toThrow("Stop it with Ctrl-C"); } finally { running.db.close(); }
  expect(() => workersOn("work")).toThrow('No workstream is named "work"');
  expect(mode()).toBeNull();
});

it("enables the Agent Manager workstream without requiring PR review setup", () => {
  const [id] = profile("Agent Manager", "Work");
  expect(workersOn("Agent Manager")).toEqual({ workstream: "Agent Manager", changed: true });
  expect(mode()).toMatchObject({ workstream: id, phase: "active" });
});

it("refuses old open workers and leaves workers off", () => {
  const [a, b] = profile("Work", "Second");
  worker(b!, null);
  expect(() => workersOn("Work")).toThrow("still open");
  expect(mode()).toBeNull();
  const registry = new Registry(join(home, ".config/agent-manager/registry.db"));
  registry.getDatabase().exec("UPDATE dispatch_workers SET closed_at=2");
  registry.close();
  expect(workersOn("Work").changed).toBe(true);
  expect(mode()?.workstream).toBe(a);
});

/** Leaves one real job of the active profile at the given point. */
function job(at: "queued" | "starting" | "pending" | "claimed") {
  const m = mode()!;
  const owner = { workstream: m.workstream, scope: "idea:one", agent: "agent", generation: 1 };
  const store = new ExecutionStore(trialStore(m.instance), { deliveryTarget: () => owner });
  try {
    const { task } = store.submitLocalTask(owner, "job", { request: { idea: "one" }, completion: "individual" });
    const queued = store.queueAttempt({ taskId: task.taskId, attemptKey: "initial" });
    if (queued.kind !== "queued") throw Error(queued.kind);
    const attemptId = queued.attempt.attemptId;
    if (at === "queued") return;
    const worker = { worker: "worker", session: "s" };
    const start = store.beginStart({ attemptId, worker, placement: { provider: "claude", machine: m.instance, pane: "p", accountKey: null } });
    if (start.kind !== "started") throw Error(start.kind);
    if (at === "starting") return;
    const result = store.recordResult({ attemptId, worker: start.attempt.worker!, outcome: { status: "succeeded", result: "done" } });
    if (result.kind !== "recorded") throw Error(result.kind);
    if (at === "claimed") expect(store.claimReport(result.receipt.receiptId, owner)?.claims).toHaveLength(1);
  } finally { store.close(); }
}
const backups = () => readdirSync(join(home, ".config/agent-manager/writer/backups"));

it.each(["queued", "starting", "pending", "claimed"] as const)("refuses to add a workstream with a %s job, after a backup of its original state", at => {
  profile("First", "Second");
  workersOn("First");
  job(at);
  const before = mode()!, old = backups();
  expect(() => workersOn("Second")).toThrow("still busy");
  expect(mode()).toEqual(before);
  const added = backups().filter(name => !old.includes(name));
  expect(added).toHaveLength(1);
  const saved = new DatabaseSync(join(home, ".config/agent-manager/writer/backups", added[0]!, `local-${before.instance}.db`), { readOnly: true });
  try {
    expect(saved.prepare("SELECT state FROM attempts").get()?.state).toBe(at === "queued" || at === "starting" ? at : "succeeded");
    if (at === "claimed") expect(saved.prepare("SELECT state FROM delivery_claims").get()?.state).toBe("claimed");
  } finally { saved.close(); }
});

it("reports a missing job record as damage, not busy workers, and does not recreate it", () => {
  profile("First", "Second");
  workersOn("First");
  const before = mode()!, store = trialStore(before.instance);
  rmSync(store);
  expect(() => workersOn("Second")).toThrow(/ENOENT/);
  expect(existsSync(store)).toBe(false);
  expect(mode()).toEqual(before);
});

it("does not call a changed profile busy", () => {
  profile("First", "Second");
  workersOn("First");
  const registry = new Registry(join(home, ".config/agent-manager/registry.db"));
  registry.getDatabase().exec("DELETE FROM local_trial");
  registry.close();
  let error = "";
  try { workersOn("Second"); } catch (err) { error = String(err); }
  expect(error).toContain("Incomplete local trial reconciliation");
  expect(error).not.toContain("busy");
});

it("refuses open workers of the workstream being added", () => {
  const [, b] = profile("First", "Second");
  workersOn("First");
  worker(b!, null);
  const before = mode();
  expect(() => workersOn("Second")).toThrow("still open");
  expect(mode()).toEqual(before);
});

it("refuses a profile that is being turned off", () => {
  profile("First", "Second");
  workersOn("First");
  trialOperator(() => true).drain(mode()!);
  for (const name of ["First", "Second"]) expect(() => workersOn(name)).toThrow("unfinished");
  expect(mode()?.phase).toBe("draining");
});

it("asks to rename one of two workstreams with the same name", () => {
  profile("Work", "Work");
  expect(() => workersOn("Work")).toThrow('Two workstreams are named "Work"');
  expect(mode()).toBeNull();
});

it("extends an Agent Manager profile without modifying an existing review ledger", () => {
  const [review, work] = profile("Agent Manager", "Work");
  execFileSync("python3", ["-I", "-B", "-c",
    "import sys;sys.path.insert(0,'plugin/skills/agent-manager');import pr_review as r\nwith r.ledger() as db:\n pass"],
    { env: { HOME: home, PATH: process.env.PATH } });
  const operator = trialOperator(() => true);
  operator.activate(operator.stage({ workstream: review! }, 0), []);
  expect(workersOn("Agent Manager").changed).toBe(false);
  expect(workersOn("Work")).toEqual({ workstream: "Work", changed: true });
  expect(mode()).toMatchObject({ workstream: review, phase: "active", members: [{ workstream: work, project: "Work" }] });
  const ledger = new DatabaseSync(join(home, ".config/agent-manager/reviews/pr-review.db"), { readOnly: true });
  try {
    expect(ledger.prepare("SELECT 1 FROM sqlite_master WHERE name='review_writer'").get()).toBeUndefined();
  } finally { ledger.close(); }
});

it("prints one clear line and an exit code from the command", () => {
  profile("Recipe site");
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, ["scripts/workers-on.ts", ...args], { env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8" });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  expect(run("Recipe", "site")).toMatchObject({ code: 1, out: "", err: expect.stringContaining("in quotes") });
  expect(run("Other")).toMatchObject({ code: 1, out: "", err: expect.stringContaining("No workstream is named") });
  expect(run("Recipe site")).toEqual({ code: 0, err: "", out: 'Workers are now on for "Recipe site". Run npm start to continue.' });
  expect(run()).toMatchObject({ code: 0, out: expect.stringContaining("already on") });
});
