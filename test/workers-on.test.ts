import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  vi.restoreAllMocks();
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

it("leaves the pull request review workstream to the operator guide", () => {
  profile("Agent Manager", "Work");
  expect(() => workersOn("Agent Manager")).toThrow("docs/local-idea-trial.md");
  expect(mode()).toBeNull();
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

it("refuses to add a workstream while workers are busy", () => {
  profile("First", "Second");
  workersOn("First");
  const before = mode()!;
  const busy = vi.spyOn(ExecutionStore.prototype, "openAttempts").mockReturnValue([{}] as ReturnType<ExecutionStore["openAttempts"]>);
  expect(() => workersOn("Second")).toThrow("still busy");
  expect(mode()).toEqual(before);
  busy.mockRestore();
  expect(trialStore(before.instance)).toContain(home);
  expect(workersOn("Second").changed).toBe(true);
});
