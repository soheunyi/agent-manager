import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ProviderUsage, Snapshot } from "../shared/types.ts";
import { CoordinatorRotationTracker, loadCoordinatorRotationConfig } from "../server/coordinatorRotation.ts";
import { createCoordinatorRotationRuntime } from "../server/coordinatorRotationRuntime.ts";
import { HerdrError, type HerdrAgent } from "../server/herdr.ts";
import { Registry, applyRegistry } from "../server/registry.ts";
import { emptyRoleDefaults } from "../server/roleDefaults.ts";
import { RotationPanes } from "../server/rotationHandoff.ts";
import { finalizeKeys, herdrAgentToView } from "../server/snapshot.ts";
import { view } from "./helpers.ts";

const now = 1_800_000_000_000;
const week = 7 * 24 * 60;
const source = "w7:p1";
const destination = "w7:p2";
const session = "00000000-0000-4000-8000-000000000001";
const worktree = "/repo";
const names = new Map([[session, "Original coordinator"]]);

function weekly(provider: ProviderUsage["provider"], remaining: number, minutes = week): ProviderUsage {
  return {
    provider, updatedAt: now, stale: false, headroom: remaining, plan: null, note: null,
    windows: [{ name: "weekly", usedPercent: 100 - remaining, resetsAt: now + minutes * 60_000, windowMinutes: week }],
  };
}
const broken = { ...weekly("codex", 60), authError: "sign-in required" };

const registries: Registry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.close();
});

function harness(
  usage: ProviderUsage[],
  destinationPath: string,
  sourcePath: string,
  options: {
    probeError?: Error;
    noticeAfterProbe?: boolean;
    statusAfterProbe?: "working" | "blocked";
    wakeLimitReached?: boolean;
    resetError?: "before exit" | "after exit";
  } = {},
) {
  const events: string[] = [];
  let pendingNotice = false;
  let time = now;
  const registry = new Registry(":memory:");
  registries.push(registry);
  const guard = new RotationPanes();
  const main = view({ source: "claude-app", key: "claude-app:main", projects: [worktree] });
  const old: HerdrAgent = {
    pane_id: source, workspace_id: "w7", tab_id: "w7:t1", focused: false, cwd: worktree,
    name: "coord-demo", agent: "codex", agent_status: "idle", terminal_title_stripped: "Original coordinator | repo",
    interactive_ready: true, launch_pending: false, agent_session: null,
  };
  const panes = new Map<string, HerdrAgent>([[source, old]]);
  const getAgent = async (pane: string) => panes.get(pane)?.agent ? panes.get(pane)! : null;
  const live = () => [...panes.values()].filter((p) => p.agent);
  const reconcile = () => {
    const raw = [main, ...live().map(herdrAgentToView)];
    const rows = registry.reconcile(raw, time, true, { codexNames: names });
    const final = finalizeKeys(raw, rows);
    return applyRegistry(final.views, final.rows);
  };
  const [desktop, previous] = reconcile();
  const ws = registry.createWorkstream("Demo", desktop!.id, now);
  registry.setCoordinator(ws.id, previous!.id);
  const tracker = new CoordinatorRotationTracker(loadCoordinatorRotationConfig({ AM_COORD_ROTATE_WAKES: "1" }));
  if (options.wakeLimitReached) tracker.recordWake(ws.id, previous!.id, now);
  const snapshot: Snapshot = { generatedAt: now, agents: [], health: [], usage };
  const refresh = async () => {
    snapshot.generatedAt = time;
    snapshot.agents = reconcile();
    snapshot.workstreams = [{ id: ws.id, name: ws.name, mainId: desktop!.id, threadIds: [],
      coordinatorId: registry.getWorkstream(ws.id)!.coordinator_id }];
  };
  const split = async (pane: string, cwd: string | null) => {
    expect(pane).toBe(source);
    panes.set(destination, { ...old, pane_id: destination, agent: null, name: null, cwd });
    return { pane_id: destination };
  };
  const start = async (pane: string, name: string, kind: string, args: string[]) => {
    for (const holder of panes.values()) {
      if (holder.name === name) throw new HerdrError("agent_name_taken", `candidates: pane_id=${holder.pane_id}`);
    }
    const resuming = args.includes(session);
    const result = spawnSync("/bin/sh", ["-c", 'exec "$1"', "sh", kind], {
      encoding: "utf8", env: { PATH: pane === source ? sourcePath : destinationPath },
    });
    events.push(`launch ${kind} in ${pane}: ${result.status} ${(result.stdout || result.stderr).trim()}`);
    if (result.status !== 0) throw new HerdrError("launch_failed", result.stderr.trim());
    panes.set(pane, { ...old, pane_id: pane, agent: kind, name, terminal_title_stripped: resuming ? old.terminal_title_stripped : null,
      agent_session: resuming ? null : { value: "00000000-0000-4000-8000-000000000002" } });
  };
  const prompt = vi.fn(async (_pane: string, _text: string) => {});
  const alertMain = vi.fn(async () => {});
  const sendPaneText = vi.fn(async () => {});
  const setSourceStatus = (status: HerdrAgent["agent_status"]) => {
    panes.get(source)!.agent_status = status;
  };
  const runtime = createCoordinatorRotationRuntime({
    registry, getSnapshot: () => snapshot, refresh, rotationPanes: guard, rotationTracker: tracker,
    roleDefaults: emptyRoleDefaults(), codexThreadNames: () => names, codexThreadLoaded: async () => false,
    isCoordinatorStarting: () => false, hasPendingNotice: () => pendingNotice, isNoticeDelivering: () => false,
    alertMain, now: () => time, pause: async () => {},
    herdr: {
      listAgents: async () => live(), getAgent, startAgent: start, waitForShell: (launch) => launch(),
      waitForAgentReady: async () => {}, promptAgent: prompt, foregroundPrograms: async (p) => [panes.get(p)?.agent ?? "zsh"],
      coordinatorPaneOps: {
        listWorkspaces: async () => [{ workspace_id: "w7", label: "Lab" }],
        listTabs: async () => [{ workspace_id: "w7", tab_id: "w7:t1", label: "coordinator" }],
        listPanes: async () => [...panes.values()], getAgent, foregroundPrograms: async () => ["zsh"],
        paneEnv: async () => ({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "180000" }),
        splitTargetPane: split,
        createWorkspacePane: async () => { throw new Error("left original workspace"); },
        createTab: async () => { throw new Error("left original tab"); },
      },
      destinationShell: {
        probe: async (pane, kind) => {
          expect(pane).toBe(destination);
          expect(panes.get(source)?.agent).toBe("codex");
          if (options.probeError) {
            events.push("probe failed");
            throw options.probeError;
          }
          const shell = spawnSync("/bin/sh", ["-c", 'command -v "$1"', "sh", kind], {
            env: { PATH: destinationPath },
          });
          events.push(`probe ${kind}: ${shell.status}`);
          if (events.length === 1) {
            if (options.noticeAfterProbe) pendingNotice = true;
            if (options.statusAfterProbe) setSourceStatus(options.statusAfterProbe);
          }
          return shell.status === 0;
        },
        close: async (pane) => {
          events.push("closed probe pane");
          panes.delete(pane);
        },
      },
      resetOptions: {
        getPane: async (p) => {
          if (options.resetError === "before exit") throw new HerdrError("occupant_changed", "source inspection failed");
          return { ...panes.get(p)!, terminal_id: p };
        }, getPaneProcessInfo: async (p) =>
          ({ pane_id: p, foreground_processes: [{ pid: 10, name: panes.get(p)?.agent ?? "zsh" }] }),
        sendPaneText, sendPaneKeys: async (p, keys) => {
          if (keys.includes("enter")) {
            events.push("source exited");
            panes.set(p, { ...panes.get(p)!, agent: null, terminal_title_stripped: null });
            if (options.resetError === "after exit") throw new HerdrError("timeout", "exit reply lost");
          }
        }, sleep: async () => {},
      },
    },
  });
  const rotate = async () => { await refresh(); await Promise.all(runtime.checkRotations(snapshot, time)); };
  const manualRotate = async () => { await refresh(); return runtime.rotate(ws.id, { automatic: false }); };
  const coordinator = () => registry.get(registry.getWorkstream(ws.id)!.coordinator_id!);
  return {
    rotate, manualRotate, prompt, coordinator, events, panes, alertMain, sendPaneText, setSourceStatus,
    advance: (ms: number) => { time += ms; },
    clearNotice: () => { pendingNotice = false; },
    recordWake: () => tracker.recordWake(ws.id, previous!.id, time),
  };
}

it.each([[true, false], [false, true], [true, true], [false, false]])(
  "compares server agy=%s with destination agy=%s",
  async (serverInstalled, destinationInstalled) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-destination-path-"));
    try {
      const serverPath = path.join(dir, "server");
      const destinationPath = path.join(dir, "destination");
      const sourcePath = path.join(dir, "source");
      for (const bin of [serverPath, destinationPath, sourcePath]) fs.mkdirSync(bin);
      const stub = (bin: string, kind: string) =>
        fs.writeFileSync(path.join(bin, kind), `#!/bin/sh\nprintf '%s\\n' 'ran ${kind}'\n`, { mode: 0o755 });
      if (serverInstalled) stub(serverPath, "agy");
      if (destinationInstalled) stub(destinationPath, "agy");
      stub(sourcePath, "codex");
      const read = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import { readUsage } from "./server/usage.ts";
        console.log(JSON.stringify(readUsage(${now}).find((u) => u.provider === "agy")));
      `], { encoding: "utf8", env: { HOME: dir, PATH: serverPath } });
      expect(read.status, read.stderr).toBe(0);
      const { binaryMissing } = JSON.parse(read.stdout);
      const usage = [broken, { ...weekly("agy", 60), binaryMissing }];
      expect(!!binaryMissing).toBe(!serverInstalled);
      const h = harness(usage, destinationPath, sourcePath);
      const previous = h.coordinator();
      await h.rotate();
      expect(h.events).toEqual(destinationInstalled
        ? ["probe agy: 0", "source exited", `launch agy in ${destination}: 0 ran agy`]
        : ["probe agy: 1", "closed probe pane"]);
      expect(h.coordinator()?.kind).toBe(destinationInstalled ? "agy" : "codex");
      expect(h.prompt).toHaveBeenCalledTimes(destinationInstalled ? 1 : 0);
      if (!destinationInstalled) {
        expect(h.coordinator()?.agent_session).toBe(previous?.agent_session);
        expect(h.panes.get(source)?.agent).toBe("codex");
        expect(h.panes.has(destination)).toBe(false);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

it("probes the next healthier provider if the highest-ranked one is absent", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-destination-fallback-"));
  try {
    fs.writeFileSync(path.join(dir, "claude"), "#!/bin/sh\nprintf '%s\n' 'ran claude'\n", { mode: 0o755 });
    const h = harness([broken, weekly("agy", 60), weekly("claude", 40)], dir, dir);
    await h.rotate();
    expect(h.events).toEqual([
      "probe agy: 1", "closed probe pane", "probe claude: 0", "source exited",
      `launch claude in ${destination}: 0 ran claude`,
    ]);
    expect(h.coordinator()?.kind).toBe("claude");
    expect(h.prompt).toHaveBeenCalledExactlyOnceWith(destination, expect.stringContaining("failing over to claude"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["probe throws", "notice arrives after a successful probe"] as const)(
  "cleans up a staged pane and preserves the original coordinator when %s",
  async (failure) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-probe-abort-"));
    try {
      fs.writeFileSync(path.join(dir, "agy"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const options = failure === "probe throws"
        ? { probeError: new Error("probe transport failed") }
        : { noticeAfterProbe: true };
      const h = harness([broken, weekly("agy", 60)], dir, dir, options);
      const previous = h.coordinator();
      await h.rotate();
      expect(h.events).toEqual([failure === "probe throws" ? "probe failed" : "probe agy: 0", "closed probe pane"]);
      expect(h.coordinator()?.id).toBe(previous?.id);
      expect(h.panes.get(source)?.agent).toBe("codex");
      expect(h.panes.has(destination)).toBe(false);
      expect(h.prompt).not.toHaveBeenCalled();
      expect(h.alertMain).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

it("rotates in place when the wake limit is reached and failover cannot launch", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-probe-wake-"));
  try {
    fs.writeFileSync(path.join(dir, "codex"), "#!/bin/sh\nprintf '%s\n' 'ran codex'\n", { mode: 0o755 });
    const h = harness([broken, weekly("agy", 60)], dir, dir, { wakeLimitReached: true });
    const previous = h.coordinator();
    await h.rotate();
    expect(h.events).toEqual(["probe agy: 1", "closed probe pane", "source exited", `launch codex in ${source}: 0 ran codex`]);
    expect(h.coordinator()).toMatchObject({ kind: "codex", pane_id: source });
    expect(h.coordinator()?.id).not.toBe(previous?.id);
    expect(h.prompt).toHaveBeenCalledExactlyOnceWith(source, expect.stringContaining("reached 1 wakes"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("throttles usage-only probes without blocking a wake-limit rotation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-probe-retry-"));
  try {
    fs.writeFileSync(path.join(dir, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const h = harness([broken, weekly("agy", 60)], dir, dir);
    const previous = h.coordinator();
    await h.rotate();
    h.advance(1_000);
    await h.rotate();
    expect(h.events).toEqual(["probe agy: 1", "closed probe pane"]);

    h.advance(59_000);
    await h.rotate();
    expect(h.events).toEqual(["probe agy: 1", "closed probe pane", "probe agy: 1", "closed probe pane"]);

    h.advance(1_000);
    h.recordWake();
    await h.rotate();
    expect(h.coordinator()?.id).not.toBe(previous?.id);
    expect(h.prompt).toHaveBeenCalledExactlyOnceWith(source, expect.stringContaining("reached 1 wakes"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each([true, false])("retries immediately after a worker notice clears (automatic=%s)", async (automatic) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-probe-notice-"));
  try {
    fs.writeFileSync(path.join(dir, "agy"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const h = harness([broken, weekly("agy", 60)], dir, dir, { noticeAfterProbe: true });
    if (automatic) await h.rotate();
    else await expect(h.manualRotate()).rejects.toMatchObject({ status: 409, message: "worker notice pending" });
    expect(h.events).toEqual(["probe agy: 0", "closed probe pane"]);
    expect(h.alertMain).not.toHaveBeenCalled();

    h.clearNotice();
    h.advance(1_000);
    await h.rotate();
    expect(h.coordinator()?.kind).toBe("agy");
    expect(h.prompt).toHaveBeenCalledOnce();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["before exit", "after exit"] as const)("closes the staged pane when source reset fails %s", async (resetError) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-probe-reset-"));
  try {
    for (const binary of ["agy", "codex"]) {
      fs.writeFileSync(path.join(dir, binary), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const h = harness([broken, weekly("agy", 60)], dir, dir, { resetError });
    const previous = h.coordinator();
    const error = resetError === "before exit" ? /source inspection failed/ : /exit reply lost.*resumed the previous codex session/;
    await expect(h.manualRotate()).rejects.toThrow(error);
    expect(h.events).toEqual(resetError === "before exit"
      ? ["probe agy: 0", "closed probe pane"]
      : ["probe agy: 0", "source exited", `launch codex in ${source}: 0 `, "closed probe pane"]);
    expect(h.panes.has(destination)).toBe(false);
    expect(h.coordinator()?.agent_session).toBe(previous?.agent_session);
    expect(h.panes.get(source)?.agent).toBe("codex");
    expect(h.alertMain).toHaveBeenCalledOnce();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps the attempted destination for inspection after a failed launch", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-probe-launch-"));
  try {
    fs.writeFileSync(path.join(dir, "agy"), "#!/bin/sh\nprintf '%s\n' 'stub launch failed' >&2\nexit 3\n", { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const h = harness([broken, weekly("agy", 60)], dir, dir);
    const previous = h.coordinator();
    await expect(h.manualRotate()).rejects.toThrow(/stub launch failed.*resumed the previous codex session.*Inspect the attempted replacement.*w7:p2/);
    expect(h.events).toEqual([
      "probe agy: 0", "source exited", `launch agy in ${destination}: 3 stub launch failed`, `launch codex in ${source}: 0 `,
    ]);
    expect(h.panes.has(destination)).toBe(true);
    expect(h.coordinator()?.agent_session).toBe(previous?.agent_session);
    expect(h.prompt).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("rotates in place when manually requested and all failover probes fail", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-probe-manual-"));
  try {
    fs.writeFileSync(path.join(dir, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const h = harness([broken, weekly("agy", 60)], dir, dir);
    const previous = h.coordinator();
    expect(await h.manualRotate()).toMatchObject({ pane: source, reason: "manual rotation" });
    expect(h.events).toEqual(["probe agy: 1", "closed probe pane", "source exited", `launch codex in ${source}: 0 `]);
    expect(h.coordinator()?.id).not.toBe(previous?.id);
    expect(h.prompt).toHaveBeenCalledOnce();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["working", "blocked"] as const)(
  "defers automatic rotation when the source becomes %s during the probe",
  async (statusAfterProbe) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-probe-source-busy-"));
    try {
      fs.writeFileSync(path.join(dir, "agy"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const h = harness([broken, weekly("agy", 60)], dir, dir, { statusAfterProbe });
      const previous = h.coordinator();
      await h.rotate();
      expect(h.events).toEqual(["probe agy: 0", "closed probe pane"]);
      expect(h.coordinator()?.id).toBe(previous?.id);
      expect(h.sendPaneText).not.toHaveBeenCalled();
      expect(h.alertMain).not.toHaveBeenCalled();

      h.setSourceStatus("idle");
      h.advance(1_000);
      await h.rotate();
      expect(h.coordinator()?.kind).toBe("agy");
      expect(h.prompt).toHaveBeenCalledOnce();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
