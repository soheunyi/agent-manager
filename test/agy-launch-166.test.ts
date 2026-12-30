import { spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  trackAgyLaunch,
  verifyOpenConversation,
  withAgyLaunch,
  type AgyLaunchEvidenceContext,
} from "../server/dispatch/agySession.ts";
import type { HerdrAgent, HerdrForegroundProcess } from "../server/herdr.ts";
import { Registry } from "../server/registry.ts";
import { herdrAgentToView } from "../server/snapshot.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("withAgyLaunch AGY CLI 1.5.8 & 1.6.6 compatibility", () => {
  it("accepts AGY 1.6.6 process name 'agy' when conversation evidence and PID are verified", async () => {
    const pane = "agy-166-ok";
    const workspace = makeTempDir("agy-ws-");
    const row = { pane_id: pane, agent: "agy", name: "review", foreground_cwd: workspace } as HerdrAgent;
    const proc: HerdrForegroundProcess = {
      pid: 4201,
      name: "agy",
      argv: ["/Users/example/.local/bin/agy", "--conversation", "conv-166", "--mode", "accept-edits"],
      cwd: workspace,
    };
    const opened = vi.fn(async (_pid: number, _id: string, _ctx?: AgyLaunchEvidenceContext) => false);
    const check = () => withAgyLaunch(row, async () => ({ pane_id: pane, foreground_processes: [proc] }), opened);

    trackAgyLaunch(pane, "review", "conv-166");

    // Process name + argv alone must never approve without runtime evidence.
    expect(await check()).toBe(row);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(opened.mock.calls[0]?.[2]?.processName).toBe("agy");

    opened.mockResolvedValueOnce(true);
    const pinned = await check();
    expect(pinned.agent_session).toEqual({ value: "conv-166", source: "local:agy-launch" });

    // Stable PID stays pinned without re-running opened before the renewal window.
    expect((await check()).agent_session?.value).toBe("conv-166");
    expect(opened).toHaveBeenCalledTimes(2);

    // Changing process name on the same PID or changing PID is rejected.
    proc.name = "antigravity";
    expect(await check()).toBe(row);
    proc.name = "agy";
    proc.pid = 4202;
    expect(await check()).toBe(row);
  });

  it("preserves AGY 1.5.8 process name 'antigravity' regression behavior", async () => {
    const pane = "agy-158-ok";
    const row = { pane_id: pane, agent: "agy", name: "review" } as HerdrAgent;
    const proc: HerdrForegroundProcess = {
      pid: 5101,
      name: "antigravity",
      argv: ["agy", "--conversation", "conv-158"],
    };
    const opened = vi.fn(async () => true);
    trackAgyLaunch(pane, "review", "conv-158");

    const pinned = await withAgyLaunch(row, async () => ({ pane_id: pane, foreground_processes: [proc] }), opened);
    expect(pinned.agent_session).toEqual({ value: "conv-158", source: "local:agy-launch" });
    expect(opened).toHaveBeenCalledWith(5101, "conv-158", { processName: "antigravity", paneCwd: null });
  });

  it.each(["agy-cli", "antigravity-server", "agy-helper", "node", "claude", "zsh", ""])(
    "rejects non-matching process name %j without calling opened",
    async (badName) => {
      const pane = `agy-bad-name-${badName || "empty"}`;
      const row = { pane_id: pane, agent: "agy", name: "review" } as HerdrAgent;
      const opened = vi.fn(async () => true);
      trackAgyLaunch(pane, "review", "conv-bad");

      const result = await withAgyLaunch(
        row,
        async () => ({
          pane_id: pane,
          foreground_processes: [{ pid: 6100, name: badName, argv: ["agy", "--conversation", "conv-bad"] }],
        }),
        opened,
      );
      expect(result).toBe(row);
      expect(opened).not.toHaveBeenCalled();
    },
  );

  it("rejects ambiguity when multiple matching AGY processes share the pane", async () => {
    const cases: HerdrForegroundProcess[][] = [
      [
        { pid: 7001, name: "agy", argv: ["agy", "--conversation", "conv-ambig"] },
        { pid: 7002, name: "agy", argv: ["agy", "--conversation", "conv-ambig"] },
      ],
      [
        { pid: 7003, name: "antigravity", argv: ["agy", "--conversation", "conv-ambig"] },
        { pid: 7004, name: "agy", argv: ["agy", "--conversation", "conv-ambig"] },
      ],
      [
        { pid: 7005, name: "agy", argv: ["agy", "--conversation", "conv-ambig"] },
        { pid: 7006, name: "agy", argv: ["agy", "--conversation", "other-conv"] },
      ],
    ];

    for (const [idx, foreground_processes] of cases.entries()) {
      const pane = `agy-ambig-${idx}`;
      const row = { pane_id: pane, agent: "agy", name: "review" } as HerdrAgent;
      const opened = vi.fn(async () => true);
      trackAgyLaunch(pane, "review", "conv-ambig");

      const result = await withAgyLaunch(row, async () => ({ pane_id: pane, foreground_processes }), opened);
      expect(result).toBe(row);
      expect(opened).not.toHaveBeenCalled();
    }
  });

  it("allows an unrelated shell/tool process alongside the single matching AGY 1.6.6 process", async () => {
    const pane = "agy-with-shell";
    const row = { pane_id: pane, agent: "agy", name: "review" } as HerdrAgent;
    const opened = vi.fn(async () => true);
    trackAgyLaunch(pane, "review", "conv-shell");

    const result = await withAgyLaunch(
      row,
      async () => ({
        pane_id: pane,
        foreground_processes: [
          { pid: 7100, name: "zsh", argv: ["-zsh"] },
          { pid: 7101, name: "agy", argv: ["agy", "--conversation", "conv-shell"] },
        ],
      }),
      opened,
    );
    expect(result.agent_session).toEqual({ value: "conv-shell", source: "local:agy-launch" });
  });

  it("rejects mismatched conversation ID, wrong flag, wrong pane, and mismatched or relative workspace cwd", async () => {
    const wsA = makeTempDir("agy-ws-a-");
    const wsB = makeTempDir("agy-ws-b-");

    const scenarios: Array<{
      label: string;
      row: HerdrAgent;
      info: { pane_id: string; foreground_processes: HerdrForegroundProcess[] };
    }> = [
      {
        label: "wrong conversation id",
        row: { pane_id: "p-conv", agent: "agy", name: "review" } as HerdrAgent,
        info: {
          pane_id: "p-conv",
          foreground_processes: [{ pid: 8001, name: "agy", argv: ["agy", "--conversation", "other"] }],
        },
      },
      {
        label: "resume flag instead of --conversation",
        row: { pane_id: "p-flag", agent: "agy", name: "review" } as HerdrAgent,
        info: {
          pane_id: "p-flag",
          foreground_processes: [{ pid: 8002, name: "agy", argv: ["agy", "--resume", "expected"] }],
        },
      },
      {
        label: "pane id mismatch",
        row: { pane_id: "p-pane", agent: "agy", name: "review" } as HerdrAgent,
        info: {
          pane_id: "other-pane",
          foreground_processes: [{ pid: 8003, name: "agy", argv: ["agy", "--conversation", "expected"] }],
        },
      },
      {
        label: "proc cwd mismatches pane cwd",
        row: { pane_id: "p-cwd", agent: "agy", name: "review", foreground_cwd: wsA } as HerdrAgent,
        info: {
          pane_id: "p-cwd",
          foreground_processes: [{ pid: 8004, name: "agy", argv: ["agy", "--conversation", "expected"], cwd: wsB }],
        },
      },
      {
        label: "relative pane cwd",
        row: { pane_id: "p-rel", agent: "agy", name: "review", foreground_cwd: "relative/workspace" } as HerdrAgent,
        info: {
          pane_id: "p-rel",
          foreground_processes: [{ pid: 8005, name: "agy", argv: ["agy", "--conversation", "expected"] }],
        },
      },
    ];

    for (const s of scenarios) {
      const opened = vi.fn(async () => true);
      trackAgyLaunch(s.row.pane_id, "review", "expected");
      const res = await withAgyLaunch(s.row, async () => s.info, opened);
      expect(res, s.label).toBe(s.row);
      expect(opened, s.label).not.toHaveBeenCalled();
    }
  });

  it("renews AGY 1.6.6 before expiry only when runtime evidence still verifies the same PID", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      const pane = "agy-166-renew";
      const ws = makeTempDir("agy-renew-ws-");
      const row = { pane_id: pane, agent: "agy", name: "review", foreground_cwd: ws } as HerdrAgent;
      const proc: HerdrForegroundProcess = {
        pid: 8100,
        name: "agy",
        argv: ["agy", "--conversation", "conv-renew"],
        cwd: ws,
      };
      const opened = vi.fn(async () => true);
      trackAgyLaunch(pane, "review", "conv-renew");
      const read = () => withAgyLaunch(row, async () => ({ pane_id: pane, foreground_processes: [proc] }), opened);

      expect((await read()).agent_session?.value).toBe("conv-renew");
      now.mockReturnValue(49_000);
      expect((await read()).agent_session?.value).toBe("conv-renew");
      expect(opened).toHaveBeenCalledTimes(2);

      now.mockReturnValue(95_000);
      opened.mockResolvedValueOnce(false);
      expect(await read()).toBe(row);
    } finally {
      now.mockRestore();
    }
  });

  it("keeps a prepared AGY 1.6.6 session unbound when registry evidence rejects it", async () => {
    const pane = "agy-166-registry-reject";
    const ws = makeTempDir("agy-reg-ws-");
    const row = { pane_id: pane, agent: "agy", name: "review", foreground_cwd: ws } as HerdrAgent;
    const proc: HerdrForegroundProcess = {
      pid: 8200,
      name: "agy",
      argv: ["/Users/example/.local/bin/agy", "--conversation", "conv-rejected"],
      cwd: ws,
    };
    trackAgyLaunch(pane, "review", "conv-rejected");
    const pinned = await withAgyLaunch(row, async () => ({ pane_id: pane, foreground_processes: [proc] }), async () => true);
    expect(pinned.agent_session).toEqual({ value: "conv-rejected", source: "local:agy-launch" });

    const db = new Registry(":memory:");
    try {
      const view = herdrAgentToView(pinned);
      const verifyAgySession = vi.fn(() => "rejected" as const);
      const result = db.reconcile([view], Date.now(), true, { verifyAgySession }).get(view.key);
      expect(verifyAgySession).toHaveBeenCalledWith(expect.objectContaining({ candidateSession: "conv-rejected" }));
      expect(result?.agent_session).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("verifyOpenConversation evidence checks", () => {
  function seedCliHome(id: string, opts: { db?: boolean; lock?: boolean } = {}) {
    const home = makeTempDir("agy-home-");
    const ws = makeTempDir("agy-cwd-");
    const cliDir = join(home, ".gemini", "antigravity-cli");
    const convDir = join(cliDir, "conversations");
    const presDir = join(cliDir, "presence");
    mkdirSync(convDir, { recursive: true });
    mkdirSync(presDir, { recursive: true });
    const dbPath = join(convDir, `${id}.db`);
    const lockPath = join(presDir, `${id}.lock`);
    if (opts.db !== false) writeFileSync(dbPath, "");
    if (opts.lock) writeFileSync(lockPath, "");
    return { home, ws, convDir, presDir, dbPath, lockPath };
  }

  it("verifies open conversations/<id>.db for both 1.5.8 and 1.6.6 and rejects wrong cwd or non-FD matches", async () => {
    const id = "11111111-2222-4333-8444-555555555555";
    const { home, ws, dbPath } = seedCliHome(id, { db: true });
    const otherWs = makeTempDir("agy-other-ws-");
    const realDb = realpathSync(dbPath);
    const realWs = realpathSync(ws);
    const realOtherWs = realpathSync(otherWs);

    // Numeric FD holding realDb with matching cwd succeeds for both versions.
    const goodLsof = async () => `p500\nfcwd\nn${realWs}\nf91\nn${realDb}\n`;
    expect(await verifyOpenConversation(500, id, { processName: "antigravity", paneCwd: ws }, { homeDir: home, runLsof: goodLsof })).toBe(true);
    expect(await verifyOpenConversation(500, id, { processName: "agy", paneCwd: ws }, { homeDir: home, runLsof: goodLsof })).toBe(true);

    // Memory-mapped/txt entry alone (non-numeric FD) is rejected.
    const txtOnlyLsof = async () => `p500\nfcwd\nn${realWs}\nftxt\nn${realDb}\n`;
    expect(await verifyOpenConversation(500, id, { processName: "agy", paneCwd: ws }, { homeDir: home, runLsof: txtOnlyLsof })).toBe(false);

    // Wrong PID in lsof output is rejected.
    const wrongPidLsof = async () => `p999\nfcwd\nn${realWs}\nf91\nn${realDb}\n`;
    expect(await verifyOpenConversation(500, id, { processName: "agy", paneCwd: ws }, { homeDir: home, runLsof: wrongPidLsof })).toBe(false);

    // Kernel cwd mismatch against paneCwd is rejected.
    const wrongCwdLsof = async () => `p500\nfcwd\nn${realOtherWs}\nf91\nn${realDb}\n`;
    expect(await verifyOpenConversation(500, id, { processName: "agy", paneCwd: ws }, { homeDir: home, runLsof: wrongCwdLsof })).toBe(false);
  });

  it("uses strict presence-lock fallback only for AGY 1.6.6 when DB is idle-closed, rejecting missing cwd, ambiguity, other processes, and 1.5.8", async () => {
    const id = "22222222-3333-4444-8555-666666666666";
    const { home, ws, lockPath } = seedCliHome(id, { db: true, lock: true });
    const otherWs = makeTempDir("agy-other-ws-");
    const realLock = realpathSync(lockPath);
    const realWs = realpathSync(ws);
    const realOtherWs = realpathSync(otherWs);

    const uniqueHolder = async (args: string[]) => {
      if (args.includes("-p")) return `p600\nfcwd\nn${realWs}\nf90\nn${realLock}\n`;
      return `p600\nf90\nn${realLock}\n`;
    };

    // Valid 1.6.6 fallback: DB exists on disk, lock uniquely held by PID 600, kernel cwd matches paneCwd.
    expect(await verifyOpenConversation(600, id, { processName: "agy", paneCwd: ws }, { homeDir: home, runLsof: uniqueHolder })).toBe(true);

    // 1.5.8 ("antigravity") never uses presence-lock fallback.
    expect(await verifyOpenConversation(600, id, { processName: "antigravity", paneCwd: ws }, { homeDir: home, runLsof: uniqueHolder })).toBe(false);

    // Missing paneCwd fails closed on presence-lock fallback.
    expect(await verifyOpenConversation(600, id, { processName: "agy", paneCwd: null }, { homeDir: home, runLsof: uniqueHolder })).toBe(false);

    // Mismatched kernel cwd fails closed.
    const wrongCwd = async (args: string[]) => {
      if (args.includes("-p")) return `p600\nfcwd\nn${realOtherWs}\nf90\nn${realLock}\n`;
      return `p600\nf90\nn${realLock}\n`;
    };
    expect(await verifyOpenConversation(600, id, { processName: "agy", paneCwd: ws }, { homeDir: home, runLsof: wrongCwd })).toBe(false);

    // Multiple PIDs holding presence/<id>.lock is ambiguous and rejected.
    const ambiguousHolders = async (args: string[]) => {
      if (args.includes("-p")) return `p600\nfcwd\nn${realWs}\nf90\nn${realLock}\n`;
      return `p600\nf90\nn${realLock}\np601\nf12\nn${realLock}\n`;
    };
    expect(await verifyOpenConversation(600, id, { processName: "agy", paneCwd: ws }, { homeDir: home, runLsof: ambiguousHolders })).toBe(false);

    // Holder scan failure fails closed.
    const failedHolderScan = async (args: string[]) => {
      if (args.includes("-p")) return `p600\nfcwd\nn${realWs}\nf90\nn${realLock}\n`;
      return null;
    };
    expect(await verifyOpenConversation(600, id, { processName: "agy", paneCwd: ws }, { homeDir: home, runLsof: failedHolderScan })).toBe(false);
  });

  it("rejects missing DB, symlinked DB/lock/presence dir, and path-traversal IDs", async () => {
    const id = "33333333-4444-4555-8666-777777777777";
    const { home, ws, presDir, dbPath, lockPath } = seedCliHome(id, { db: false, lock: true });
    const realWs = realpathSync(ws);
    const realLock = realpathSync(lockPath);

    // Presence lock without regular conversations/<id>.db on disk is rejected.
    const lockOpenLsof = async (args: string[]) =>
      args.includes("-p") ? `p700\nfcwd\nn${realWs}\nf90\nn${realLock}\n` : `p700\nf90\nn${realLock}\n`;
    expect(await verifyOpenConversation(700, id, { processName: "agy", paneCwd: ws }, { homeDir: home, runLsof: lockOpenLsof })).toBe(false);

    // Symlinked DB is rejected.
    const decoy = join(home, "decoy.db");
    writeFileSync(decoy, "");
    symlinkSync(decoy, dbPath);
    const realDecoy = realpathSync(decoy);
    const symlinkDbLsof = async () => `p700\nfcwd\nn${realWs}\nf91\nn${realDecoy}\n`;
    expect(await verifyOpenConversation(700, id, { processName: "agy", paneCwd: ws }, { homeDir: home, runLsof: symlinkDbLsof })).toBe(false);

    // Replace DB with a real file, then make lock a symlink -> rejected.
    rmSync(dbPath);
    writeFileSync(dbPath, "");
    rmSync(lockPath);
    const decoyLock = join(home, "decoy.lock");
    writeFileSync(decoyLock, "");
    symlinkSync(decoyLock, lockPath);
    const realDecoyLock = realpathSync(decoyLock);
    const symlinkLockLsof = async (args: string[]) =>
      args.includes("-p") ? `p700\nfcwd\nn${realWs}\nf90\nn${realDecoyLock}\n` : `p700\nf90\nn${realDecoyLock}\n`;
    expect(await verifyOpenConversation(700, id, { processName: "agy", paneCwd: ws }, { homeDir: home, runLsof: symlinkLockLsof })).toBe(false);

    // Symlinked presence directory is rejected.
    rmSync(presDir, { recursive: true, force: true });
    const realOtherDir = makeTempDir("agy-real-pres-");
    writeFileSync(join(realOtherDir, `${id}.lock`), "");
    symlinkSync(realOtherDir, presDir);
    expect(await verifyOpenConversation(700, id, { processName: "agy", paneCwd: ws }, { homeDir: home, runLsof: lockOpenLsof })).toBe(false);

    // Path-traversal IDs are rejected before touching lsof.
    const neverLsof = vi.fn(async () => "");
    for (const badId of ["", ".", "..", "../escape", "sub/id", "id\0null"]) {
      expect(await verifyOpenConversation(700, badId, { processName: "agy", paneCwd: ws }, { homeDir: home, runLsof: neverLsof })).toBe(false);
    }
    expect(neverLsof).not.toHaveBeenCalled();
  });

  it("verifies real OS lsof behavior on isolated temp files for open DB, idle-closed presence lock, and multi-process ambiguity", async () => {
    const id = "44444444-5555-4666-8777-888888888888";
    const { home, dbPath, lockPath } = seedCliHome(id, { db: true, lock: true });
    const wrongCwd = makeTempDir("agy-wrong-cwd-");
    const myCwd = process.cwd();

    let dbFd: number | null = openSync(dbPath, "r+");
    let lockFd: number | null = openSync(lockPath, "r+");
    let rival: ReturnType<typeof spawn> | null = null;
    try {
      // 1. Both DB and lock open on current PID -> verified via DB for both versions.
      expect(await verifyOpenConversation(process.pid, id, { processName: "agy", paneCwd: myCwd }, { homeDir: home })).toBe(true);
      expect(await verifyOpenConversation(process.pid, id, { processName: "antigravity", paneCwd: myCwd }, { homeDir: home })).toBe(true);
      expect(await verifyOpenConversation(process.pid, id, { processName: "agy", paneCwd: wrongCwd }, { homeDir: home })).toBe(false);

      // 2. Close DB (simulating 1.6.6 SetConnMaxIdleTime 30s eviction) while keeping presence lock open.
      closeSync(dbFd);
      dbFd = null;
      expect(await verifyOpenConversation(process.pid, id, { processName: "agy", paneCwd: myCwd }, { homeDir: home })).toBe(true);
      expect(await verifyOpenConversation(process.pid, id, { processName: "antigravity", paneCwd: myCwd }, { homeDir: home })).toBe(false);
      expect(await verifyOpenConversation(process.pid, id, { processName: "agy", paneCwd: wrongCwd }, { homeDir: home })).toBe(false);
      expect(await verifyOpenConversation(process.pid, id, { processName: "agy", paneCwd: null }, { homeDir: home })).toBe(false);

      // 3. Second process opens the same presence lock -> real lsof rejects as ambiguous.
      rival = spawn(
        process.execPath,
        [
          "-e",
          "const fs=require('node:fs'); const fd=fs.openSync(process.argv[1],'r'); process.stdout.write('READY\\n'); setInterval(()=>{},10000);",
          lockPath,
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error("rival timed out")), 5000);
        rival!.stdout!.once("data", () => {
          clearTimeout(timer);
          resolveReady();
        });
        rival!.once("exit", () => {
          clearTimeout(timer);
          rejectReady(new Error("rival exited early"));
        });
      });

      expect(await verifyOpenConversation(process.pid, id, { processName: "agy", paneCwd: myCwd }, { homeDir: home })).toBe(false);

      // 4. Closing the rival restores unique ownership.
      const exited = new Promise<void>((res) => rival!.once("close", () => res()));
      rival.kill("SIGTERM");
      await exited;
      rival = null;
      expect(await verifyOpenConversation(process.pid, id, { processName: "agy", paneCwd: myCwd }, { homeDir: home })).toBe(true);

      // 5. Closing the lock leaves zero runtime evidence -> rejected.
      closeSync(lockFd);
      lockFd = null;
      expect(await verifyOpenConversation(process.pid, id, { processName: "agy", paneCwd: myCwd }, { homeDir: home })).toBe(false);
    } finally {
      if (rival && rival.exitCode === null) {
        const exited = new Promise<void>((res) => rival!.once("close", () => res()));
        rival.kill("SIGKILL");
        await exited;
      }
      if (dbFd !== null) closeSync(dbFd);
      if (lockFd !== null) closeSync(lockFd);
    }
  });

  it("verifies non-ASCII workspace and home paths via real lsof when parent locale env is unset", async () => {
    const id = "55555555-6666-4777-8888-999999999999";
    const root = makeTempDir("agy-locale-");
    const home = join(root, "home-한글");
    const ws = join(root, "ws-한글");
    const otherWs = join(root, "ws-다른폴더");
    const convDir = join(home, ".gemini", "antigravity-cli", "conversations");
    const presDir = join(home, ".gemini", "antigravity-cli", "presence");
    mkdirSync(convDir, { recursive: true });
    mkdirSync(presDir, { recursive: true });
    mkdirSync(ws, { recursive: true });
    mkdirSync(otherWs, { recursive: true });
    const dbPath = join(convDir, `${id}.db`);
    const lockPath = join(presDir, `${id}.lock`);
    writeFileSync(dbPath, "");
    writeFileSync(lockPath, "");

    const savedLocale: Record<string, string | undefined> = {};
    for (const key of Object.keys(process.env)) {
      if (key === "LANG" || key === "LC_ALL" || key.startsWith("LC_")) {
        savedLocale[key] = process.env[key];
        delete process.env[key];
      }
    }

    const holder = spawn(
      process.execPath,
      [
        "-e",
        [
          "const fs = require('node:fs');",
          "const dbFd = fs.openSync(process.argv[1], 'r+');",
          "const lockFd = fs.openSync(process.argv[2], 'r+');",
          "process.stdout.write('OPEN\\n');",
          "process.stdin.resume();",
          "process.stdin.once('data', () => { fs.closeSync(dbFd); process.stdout.write('DB_CLOSED\\n'); });",
          "setInterval(() => {}, 10000);",
        ].join(" "),
        dbPath,
        lockPath,
      ],
      { cwd: ws, stdio: ["pipe", "pipe", "ignore"] },
    );

    const waitLine = (expected: string) =>
      new Promise<void>((resolveWait, rejectWait) => {
        let buf = "";
        const timer = setTimeout(() => rejectWait(new Error(`timed out waiting for ${expected}`)), 5000);
        const onData = (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          if (buf.includes(expected)) {
            clearTimeout(timer);
            holder.stdout!.off("data", onData);
            resolveWait();
          }
        };
        holder.stdout!.on("data", onData);
        holder.once("exit", () => {
          clearTimeout(timer);
          rejectWait(new Error(`holder exited early while waiting for ${expected}`));
        });
      });

    try {
      await waitLine("OPEN");
      const pid = holder.pid!;

      // With parent LANG/LC_* unset, both 1.5.8 ("antigravity") and 1.6.6 ("agy") bind via open DB.
      expect(await verifyOpenConversation(pid, id, { processName: "antigravity", paneCwd: ws }, { homeDir: home })).toBe(true);
      expect(await verifyOpenConversation(pid, id, { processName: "agy", paneCwd: ws }, { homeDir: home })).toBe(true);
      expect(await verifyOpenConversation(pid, id, { processName: "agy", paneCwd: otherWs }, { homeDir: home })).toBe(false);

      // Explicit C locale in parent process env is also overridden cleanly by defaultRunLsof.
      process.env.LC_ALL = "C";
      expect(await verifyOpenConversation(pid, id, { processName: "antigravity", paneCwd: ws }, { homeDir: home })).toBe(true);
      expect(await verifyOpenConversation(pid, id, { processName: "agy", paneCwd: ws }, { homeDir: home })).toBe(true);
      delete process.env.LC_ALL;

      // End-to-end withAgyLaunch binding in the non-ASCII workspace.
      for (const procName of ["antigravity", "agy"] as const) {
        const pane = `non-ascii-${procName}`;
        const row = { pane_id: pane, agent: "agy", name: "review", foreground_cwd: ws } as HerdrAgent;
        trackAgyLaunch(pane, "review", id);
        const pinned = await withAgyLaunch(
          row,
          async () => ({
            pane_id: pane,
            foreground_processes: [{ pid, name: procName, argv: ["agy", "--conversation", id], cwd: ws }],
          }),
          (p, cid, ctx) => verifyOpenConversation(p, cid, ctx, { homeDir: home }),
        );
        expect(pinned.agent_session).toEqual({ value: id, source: "local:agy-launch" });
      }

      // Close DB while keeping presence lock open -> 1.6.6 still verifies; 1.5.8 and wrong cwd reject.
      const closedPromise = waitLine("DB_CLOSED");
      holder.stdin!.write("close\n");
      await closedPromise;

      expect(await verifyOpenConversation(pid, id, { processName: "agy", paneCwd: ws }, { homeDir: home })).toBe(true);
      expect(await verifyOpenConversation(pid, id, { processName: "antigravity", paneCwd: ws }, { homeDir: home })).toBe(false);
      expect(await verifyOpenConversation(pid, id, { processName: "agy", paneCwd: otherWs }, { homeDir: home })).toBe(false);
    } finally {
      if (!("LC_ALL" in savedLocale)) delete process.env.LC_ALL;
      for (const [key, val] of Object.entries(savedLocale)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
      if (holder.exitCode === null) {
        const exited = new Promise<void>((res) => holder.once("close", () => res()));
        holder.kill("SIGKILL");
        await exited;
      }
    }
  });

  it("decodes C-locale escaped lsof names without colliding with literal backslashes", async () => {
    const id = "66666666-7777-4888-8999-aaaaaaaaaaaa";
    const root = makeTempDir("agy-escape-");
    const home = join(root, "home");
    const ws = join(root, "ws-한글");
    const convDir = join(home, ".gemini", "antigravity-cli", "conversations");
    mkdirSync(convDir, { recursive: true });
    mkdirSync(ws, { recursive: true });
    const dbPath = join(convDir, `${id}.db`);
    writeFileSync(dbPath, "");
    const realDb = realpathSync(dbPath);
    const realRoot = realpathSync(root);

    // Escaped UTF-8 bytes for "한글" (\xed\x95\x9c\xea\xb8\x80) decode to ws-한글.
    const escapedCwdLsof = async () =>
      `p888\nfcwd\nn${realRoot}/ws-\\xed\\x95\\x9c\\xea\\xb8\\x80\nf91\nn${realDb}\n`;
    expect(await verifyOpenConversation(888, id, { processName: "agy", paneCwd: ws }, { homeDir: home, runLsof: escapedCwdLsof })).toBe(true);

    // Doubled backslashes represent a literal "\\xed..." directory name and must NOT match ws-한글.
    const literalBackslashLsof = async () =>
      `p888\nfcwd\nn${realRoot}/ws-\\\\xed\\\\x95\\\\x9c\\\\xea\\\\xb8\\\\x80\nf91\nn${realDb}\n`;
    expect(await verifyOpenConversation(888, id, { processName: "agy", paneCwd: ws }, { homeDir: home, runLsof: literalBackslashLsof })).toBe(false);
  });
});
