import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localTrial } from "../server/localTrial.ts";
import {
  REQUIRED_PR_TOOL_FILES,
  assertPrAutomationReady,
  disablePrAutomation,
  enablePrAutomation,
  inspectPrAutomation,
  prAutomationActiveFor,
  prAutomationConfigPath,
  prReviewLedgerPath,
  resolvePrAutomationConfig,
} from "../server/prAutomationConfig.ts";
import { Registry } from "../server/registry.ts";
import { inspectStoppedMode, reserveModeAwareService, reserveServiceProfile } from "../server/registryWriter.ts";
import { trialOperator } from "../server/trialOperator.ts";
import { trialReview } from "../server/trialReview.ts";
import { workersOn } from "../server/workersOn.ts";
import { fixture } from "./idleWorkerFixture.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TOOLS_DIR = join(REPO_ROOT, "plugin", "skills", "agent-manager");

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  vi.unstubAllEnvs();
});

function makeHome(prefix: string): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  vi.stubEnv("HOME", home);
  for (const key of ["CODEX_HOME", "AM_REGISTRY", "AM_HUB_MODE", "AM_HUB_WORKSTREAMS_SHA256"]) {
    vi.stubEnv(key, undefined);
  }
  return home;
}

function initLedger(home: string): void {
  mkdirSync(join(home, ".config"), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, ".config", "agent-manager"), { recursive: true, mode: 0o700 });
  execFileSync(
    "python3",
    [
      "-I",
      "-B",
      "-c",
      `import sys; sys.path.insert(0, ${JSON.stringify(TOOLS_DIR)}); import pr_review as r\nwith r.ledger(): pass`,
    ],
    { env: { HOME: home, PATH: process.env.PATH } },
  );
}

function runCli(home: string, args: string[], pathEnv = process.env.PATH ?? "") {
  return spawnSync(process.execPath, [join(REPO_ROOT, "scripts/pr-automation.ts"), ...args], {
    cwd: REPO_ROOT,
    env: { HOME: home, PATH: pathEnv },
    encoding: "utf8",
  });
}

describe("Phase 3 PR automation config and stopped-profile operator", () => {
  it("defaults to disabled for new research installs and preserves legacy developer installs with pr-review.db", () => {
    const freshHome = makeHome("p3-cfg-fresh-");
    expect(resolvePrAutomationConfig(freshHome)).toMatchObject({ enabled: false, source: "default" });
    expect(prAutomationActiveFor("Project Atlas", freshHome)).toBe(false);
    expect(prAutomationActiveFor("Biology", freshHome)).toBe(false);
    expect(inspectPrAutomation({ home: freshHome })).toMatchObject({
      enabled: false,
      source: "default",
      configExists: false,
      ledgerExists: false,
      ready: true,
    });
    const statusFresh = runCli(freshHome, ["status"]);
    expect(statusFresh.status).toBe(0);
    expect(statusFresh.stdout).toContain("PR automation: disabled (default)");

    const devHome = makeHome("p3-cfg-legacy-");
    initLedger(devHome);
    expect(existsSync(prAutomationConfigPath(devHome))).toBe(false);
    expect(resolvePrAutomationConfig(devHome)).toMatchObject({ enabled: true, source: "legacy-ledger" });
    expect(prAutomationActiveFor("Project Atlas", devHome)).toBe(true);
    expect(prAutomationActiveFor("Agent Manager", devHome)).toBe(true);
    expect(prAutomationActiveFor("Transport", devHome)).toBe(false);
    const statusDev = runCli(devHome, ["status"]);
    expect(statusDev.status).toBe(0);
    expect(statusDev.stdout).toContain("PR automation: enabled (legacy-ledger)");
  });

  it("supports explicit opt-in, running-server refusal, guarded disable preserving ledger, and re-enable", async () => {
    const home = makeHome("p3-cfg-op-");

    // Enabling without --init-ledger refuses when no ledger exists.
    const noInit = runCli(home, ["enable"]);
    expect(noInit.status).toBe(1);
    expect(noInit.stderr).toContain("--init-ledger");
    expect(existsSync(prAutomationConfigPath(home))).toBe(false);
    expect(existsSync(prReviewLedgerPath(home))).toBe(false);

    // Explicit opt-in with --init-ledger creates 0600 config and 0600 valid ledger.
    const enabled = runCli(home, ["enable", "--init-ledger"]);
    expect(enabled.status).toBe(0);
    expect(enabled.stdout).toContain("now enabled");
    expect(enabled.stdout).toContain("Initialized a new PR review ledger");
    expect(lstatSync(prAutomationConfigPath(home)).mode & 0o777).toBe(0o600);
    expect(lstatSync(prReviewLedgerPath(home)).mode & 0o777).toBe(0o600);
    expect(resolvePrAutomationConfig(home)).toMatchObject({ enabled: true, source: "config" });

    // Busy ledger during status is reported as busy, not damaged.
    const busyLock = new DatabaseSync(prReviewLedgerPath(home));
    try {
      busyLock.exec("BEGIN EXCLUSIVE");
      const busyStatus = runCli(home, ["status"]);
      expect(busyStatus.status).toBe(0);
      expect(busyStatus.stdout).toContain("(busy)");
    } finally {
      busyLock.exec("ROLLBACK");
      busyLock.close();
    }

    // Idempotent second enable.
    const enabledAgain = runCli(home, ["enable"]);
    expect(enabledAgain.status).toBe(0);
    expect(enabledAgain.stdout).toContain("already enabled");

    // Running server lock blocks enable and disable.
    const running = reserveModeAwareService();
    try {
      expect(runCli(home, ["disable"]).stderr).toContain("server is running");
      expect(runCli(home, ["enable"]).stderr).toContain("server is running");
    } finally {
      running.db.close();
    }

    // Staged or active review workstream blocks disable; staged also blocks enable, active succeeds only when writer matches.
    const reg = new Registry(join(home, ".config/agent-manager/registry.db"));
    const atlas = reg.createWorkstream("Project Atlas", null);
    reg.close();
    const op = trialOperator(() => true);
    const staged = op.stage({ workstream: atlas.id }, 0);
    expect(runCli(home, ["disable"]).stderr).toContain("Drain and roll back");
    expect(runCli(home, ["enable"]).stderr).toContain("staged local dispatch transition");
    const active = op.activate(staged, []);
    expect(runCli(home, ["disable"]).stderr).toContain("Drain and roll back");
    expect(runCli(home, ["enable"]).status).toBe(0);
    expect(op.rollback(op.drain(active))).toBeNull();

    // Unsettled ledger rows block disable across heads, deliveries, server_merges, second_opinions, paired_reviews.
    const ledgerHeads = new DatabaseSync(prReviewLedgerPath(home));
    try {
      ledgerHeads.exec("INSERT INTO heads(pr,sha,base,author,state) VALUES(1,'a','b','human','running')");
    } finally {
      ledgerHeads.close();
    }
    expect(runCli(home, ["disable"]).stderr).toContain("reserved, running, or posting");

    const ledger2 = new DatabaseSync(prReviewLedgerPath(home));
    try {
      ledger2.exec("UPDATE heads SET state='ready'");
      ledger2.exec("INSERT INTO deliveries VALUES('k1','a1','sending')");
    } finally {
      ledger2.close();
    }
    expect(runCli(home, ["disable"]).stderr).toContain("deliveries are unsettled");

    const ledgerMerges = new DatabaseSync(prReviewLedgerPath(home));
    try {
      ledgerMerges.exec("UPDATE deliveries SET state='done'");
      ledgerMerges.exec("CREATE TABLE IF NOT EXISTS server_merges(pr INTEGER, state TEXT)");
      ledgerMerges.exec("INSERT INTO server_merges VALUES(1,'sending')");
    } finally {
      ledgerMerges.close();
    }
    expect(runCli(home, ["disable"]).stderr).toContain("server merge is unsettled");

    const ledgerOpinions = new DatabaseSync(prReviewLedgerPath(home));
    try {
      ledgerOpinions.exec("UPDATE server_merges SET state='merged'");
      ledgerOpinions.exec("CREATE TABLE IF NOT EXISTS second_opinions(pr INTEGER, state TEXT)");
      ledgerOpinions.exec("INSERT INTO second_opinions VALUES(1,'running')");
    } finally {
      ledgerOpinions.close();
    }
    expect(runCli(home, ["disable"]).stderr).toContain("second-opinion review is unsettled");

    const ledger3 = new DatabaseSync(prReviewLedgerPath(home));
    try {
      ledger3.exec("UPDATE second_opinions SET state='saved'");
      ledger3.prepare("INSERT INTO paired_reviews(pr,sha,ticket,request,since_ms,state) VALUES(1,'a','t1','{}',?,'running')").run(Date.now());
    } finally {
      ledger3.close();
    }
    expect(runCli(home, ["disable"]).stderr).toContain("paired review is still running");

    // Once settled (or expired past PAIR_WAIT_MS), disable succeeds, preserves ledger, and reports unpublished ready heads.
    const ledger4 = new DatabaseSync(prReviewLedgerPath(home));
    try {
      ledger4.prepare("UPDATE paired_reviews SET since_ms=?").run(Date.now() - 60 * 60 * 1000);
    } finally {
      ledger4.close();
    }
    const disabled = runCli(home, ["disable"]);
    expect(disabled.status).toBe(0);
    expect(disabled.stdout).toContain("now disabled");
    expect(disabled.stdout).toContain("preserved");
    expect(disabled.stdout).toContain('1 saved review report(s) in state "ready"');
    expect(existsSync(prReviewLedgerPath(home))).toBe(true);
    expect(resolvePrAutomationConfig(home)).toMatchObject({ enabled: false, source: "config" });

    // Idempotent second disable.
    expect(runCli(home, ["disable"]).stdout).toContain("already disabled");

    // Enforcement while disabled: activating "Project Atlas" runs as a normal research workstream
    // without touching review_writer or main_bindings, and re-enable refuses until rolled back.
    expect(workersOn("Project Atlas")).toEqual({ workstream: "Project Atlas", changed: true });
    const regCheck = new Registry(join(home, ".config/agent-manager/registry.db"));
    const resDisabled = reserveModeAwareService();
    try {
      const f = fixture();
      const ctx = { ...f.actionCtx(), registry: regCheck, agents: [], localTrial: resDisabled.mode!, workstreams: [] };
      const live = localTrial(resDisabled, regCheck, f.runtime, {
        context: () => ctx,
        live: async () => [],
        screen: async () => "",
        account: () => null,
        issue: vi.fn(),
      })!;
      expect(await live.publish("Project Atlas")).toBe(false);
      await live.service.close();
      expect(regCheck.getDatabase().prepare("SELECT 1 FROM sqlite_master WHERE name='main_bindings'").get()).toBeUndefined();
    } finally {
      resDisabled.db.close();
      regCheck.close();
    }
    const writerAfterDisabled = new DatabaseSync(prReviewLedgerPath(home), { readOnly: true });
    try {
      expect(writerAfterDisabled.prepare("SELECT mode FROM review_writer").get()?.mode).toBe("coordinator");
    } finally {
      writerAfterDisabled.close();
    }
    expect(runCli(home, ["enable"]).stderr).toContain("without a matching server review writer");

    // Roll back plain local dispatch, then cleanly re-enable without --init-ledger.
    expect(op.rollback(op.drain(inspectStoppedMode().mode!))).toBeNull();
    const reenabled = runCli(home, ["enable"]);
    expect(reenabled.status).toBe(0);
    expect(reenabled.stdout).toContain("now enabled");
    expect(reenabled.stdout).not.toContain("Initialized");
    expect(inspectStoppedMode().mode).toBeNull();
  });

  it("enforces fail-closed startup and default refusal for unconfigured review projects", async () => {
    // Unconfigured profile (no config, no ledger) allows ordinary research workstreams but refuses "Project Atlas".
    const hDefault = makeHome("p3-cfg-def-");
    reserveServiceProfile().close();
    const reg = new Registry(join(hDefault, ".config/agent-manager/registry.db"));
    const atlas = reg.createWorkstream("Project Atlas", null);
    reg.createWorkstream("Biology", null);
    reg.close();
    const op = trialOperator(() => true);
    const staged = op.stage({ workstream: atlas.id }, 0);
    expect(() => op.activate(staged, [])).toThrow("PR automation is not configured");
    expect(op.rollback(staged)).toBeNull();
    expect(workersOn("Biology")).toEqual({ workstream: "Biology", changed: true });

    // Enabled config with missing ledger causes server/main.ts to exit non-zero before binding.
    const hFail = makeHome("p3-cfg-startfail-");
    mkdirSync(join(hFail, ".config/agent-manager"), { recursive: true, mode: 0o700 });
    writeFileSync(prAutomationConfigPath(hFail), '{"version":1,"enabled":true}\n', { mode: 0o600 });
    chmodSync(prAutomationConfigPath(hFail), 0o600);
    const child = spawn(process.execPath, [join(REPO_ROOT, "server/main.ts")], {
      cwd: REPO_ROOT,
      env: { HOME: hFail, PATH: process.env.PATH ?? "", AM_PORT: "0", AM_HERDR_SOCKET: join(hFail, "absent.sock") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", d => { stderr += d; });
    const [code] = await once(child, "exit") as [number | null];
    expect(code).not.toBe(0);
    expect(stderr).toContain("Missing PR review ledger");

    // Orphaned -journal sidecar without pr-review.db fails closed on status and enable --init-ledger.
    const hOrphan = makeHome("p3-cfg-orphan-");
    mkdirSync(join(hOrphan, ".config/agent-manager/reviews"), { recursive: true, mode: 0o700 });
    writeFileSync(prReviewLedgerPath(hOrphan) + "-journal", "leftover");
    expect(() => resolvePrAutomationConfig(hOrphan)).toThrow("Orphaned PR review ledger sidecar");
    expect(runCli(hOrphan, ["enable", "--init-ledger"]).stderr).toContain("Orphaned PR review ledger sidecar");
  });

  it("allows an older pre-round_holds ledger to start unrelated profiles and opt out cleanly", async () => {
    const home = makeHome("p3-cfg-old-");
    mkdirSync(join(home, ".config/agent-manager/reviews"), { recursive: true, mode: 0o700 });
    const oldDb = new DatabaseSync(prReviewLedgerPath(home));
    oldDb.exec("CREATE TABLE heads(pr INTEGER, sha TEXT, state TEXT); CREATE TABLE reviews(pr INTEGER); CREATE TABLE deliveries(key TEXT, agent TEXT, state TEXT);");
    oldDb.close();

    // Server starts cleanly when no review workstream is bound, even with an older inferred ledger.
    const child = spawn(process.execPath, [join(REPO_ROOT, "server/main.ts")], {
      cwd: REPO_ROOT,
      env: { HOME: home, PATH: process.env.PATH ?? "", AM_PORT: "0", AM_HERDR_SOCKET: join(home, "absent.sock") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exit = once(child, "exit");
    let out = "";
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { out += d; });
    try {
      await vi.waitFor(() => {
        if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode}): ${out}`);
        expect(out).toContain("agent-manager on ");
      }, { timeout: 10_000 });
    } finally {
      child.kill("SIGTERM");
      await exit;
    }

    // Operator can cleanly disable PR automation on an older ledger.
    const disabled = runCli(home, ["disable"]);
    expect(disabled.status).toBe(0);
    expect(disabled.stdout).toContain("now disabled");
    expect(resolvePrAutomationConfig(home)).toMatchObject({ enabled: false, source: "config" });
  }, 15_000);

  it("recovers an active disabled Project Atlas profile when pr-automation.json is lost or has unsafe permissions, and backs up config", () => {
    for (const withLedger of [false, true]) {
      const home = makeHome(withLedger ? "p3-rec-leg-" : "p3-rec-noleg-");
      reserveServiceProfile().close();
      if (withLedger) initLedger(home);
      expect(runCli(home, ["disable"]).status).toBe(0);
      const reg = new Registry(join(home, ".config/agent-manager/registry.db"));
      reg.createWorkstream("Project Atlas", null);
      reg.close();
      expect(workersOn("Project Atlas")).toEqual({ workstream: "Project Atlas", changed: true });

      // trialBackup preserves pr-automation.json alongside registry/authority.
      const backupDirs = readdirSync(join(home, ".config/agent-manager/writer/backups"));
      expect(backupDirs.length).toBeGreaterThanOrEqual(1);
      const manifest = JSON.parse(
        readFileSync(join(home, ".config/agent-manager/writer/backups", backupDirs[0]!, "manifest.json"), "utf8"),
      ) as { files: Array<{ name: string }> };
      expect(manifest.files.map(f => f.name)).toContain("pr-automation.json");

      // Case 1: config deleted while active -> disable recovers immediately without deadlock.
      unlinkSync(prAutomationConfigPath(home));
      expect(runCli(home, ["disable"]).status).toBe(0);
      expect(resolvePrAutomationConfig(home)).toMatchObject({ enabled: false, source: "config" });

      // Case 2: config mode changed to 0644 while active -> disable atomically restores 0600 config.
      chmodSync(prAutomationConfigPath(home), 0o644);
      expect(() => resolvePrAutomationConfig(home)).toThrow("Invalid PR automation config");
      expect(runCli(home, ["disable"]).status).toBe(0);
      expect(lstatSync(prAutomationConfigPath(home)).mode & 0o777).toBe(0o600);
      expect(resolvePrAutomationConfig(home)).toMatchObject({ enabled: false, source: "config" });

      // Clean drain + rollback works after recovery.
      const op = trialOperator(() => true);
      expect(op.rollback(op.drain(inspectStoppedMode().mode!))).toBeNull();
    }
  });

  it("fails closed on unsafe or malformed config files, missing/corrupt ledgers, and missing PR tools", () => {
    // 1. Symlinked config.
    const h1 = makeHome("p3-cfg-sym-");
    mkdirSync(join(h1, ".config/agent-manager"), { recursive: true, mode: 0o700 });
    const target = join(h1, "outside.json");
    writeFileSync(target, '{"version":1,"enabled":false}\n', { mode: 0o600 });
    symlinkSync(target, prAutomationConfigPath(h1));
    expect(() => resolvePrAutomationConfig(h1)).toThrow("Invalid PR automation config");
    expect(() => disablePrAutomation()).toThrow("Refusing to replace unsafe PR automation config path");

    // 2. Group/world-readable config.
    const h2 = makeHome("p3-cfg-perm-");
    mkdirSync(join(h2, ".config/agent-manager"), { recursive: true, mode: 0o700 });
    writeFileSync(prAutomationConfigPath(h2), '{"version":1,"enabled":false}\n', { mode: 0o644 });
    chmodSync(prAutomationConfigPath(h2), 0o644);
    expect(() => resolvePrAutomationConfig(h2)).toThrow("Invalid PR automation config");

    // 3. Invalid JSON or schema.
    const h3 = makeHome("p3-cfg-bad-");
    mkdirSync(join(h3, ".config/agent-manager"), { recursive: true, mode: 0o700 });
    for (const bad of [
      '{"version":1,"enabled":true,"extra":1}\n',
      '{"version":2,"enabled":true}\n',
      '{"version":1,"enabled":"true"}\n',
      "[]\n",
      "{bad\n",
    ]) {
      writeFileSync(prAutomationConfigPath(h3), bad, { mode: 0o600 });
      chmodSync(prAutomationConfigPath(h3), 0o600);
      expect(() => resolvePrAutomationConfig(h3)).toThrow("Invalid PR automation config");
    }

    // 4. Symlinked reviews directory or zero-byte ledger fails closed.
    const h4 = makeHome("p3-cfg-rev-");
    mkdirSync(join(h4, ".config/agent-manager"), { recursive: true, mode: 0o700 });
    const extDir = join(h4, "ext-reviews");
    mkdirSync(extDir);
    symlinkSync(extDir, join(h4, ".config/agent-manager/reviews"));
    expect(() => resolvePrAutomationConfig(h4)).toThrow("Unsafe PR review ledger directory");

    const h5 = makeHome("p3-cfg-zero-");
    mkdirSync(join(h5, ".config/agent-manager/reviews"), { recursive: true, mode: 0o700 });
    writeFileSync(prReviewLedgerPath(h5), "");
    expect(() => resolvePrAutomationConfig(h5)).toThrow("Invalid PR review ledger file");

    // 5. Enabled config with missing or incomplete ledger fails closed.
    const h6 = makeHome("p3-cfg-noleg-");
    mkdirSync(join(h6, ".config/agent-manager"), { recursive: true, mode: 0o700 });
    writeFileSync(prAutomationConfigPath(h6), '{"version":1,"enabled":true}\n', { mode: 0o600 });
    chmodSync(prAutomationConfigPath(h6), 0o600);
    expect(inspectPrAutomation({ home: h6 }).ready).toBe(false);
    expect(runCli(h6, ["status"]).status).toBe(1);
    expect(() => assertPrAutomationReady(resolvePrAutomationConfig(h6))).toThrow("Missing PR review ledger");

    mkdirSync(join(h6, ".config/agent-manager/reviews"), { recursive: true, mode: 0o700 });
    const partial = new DatabaseSync(prReviewLedgerPath(h6));
    partial.exec("CREATE TABLE heads(pr INTEGER)");
    partial.close();
    expect(() => assertPrAutomationReady(resolvePrAutomationConfig(h6))).toThrow('missing table "reviews"');

    // 6. Missing required PR tool fails closed.
    const h7 = makeHome("p3-cfg-tool-");
    const partialTools = join(h7, "tools");
    mkdirSync(partialTools);
    for (const file of REQUIRED_PR_TOOL_FILES) {
      if (file === "pr_review.py") continue;
      copyFileSync(join(TOOLS_DIR, file), join(partialTools, file));
    }
    expect(() => enablePrAutomation({ initLedger: true, toolsDir: partialTools })).toThrow("Missing required PR automation tools");
    initLedger(h7);
    expect(() => assertPrAutomationReady(resolvePrAutomationConfig(h7), partialTools)).toThrow("Missing required PR automation tools");
    const p = reserveServiceProfile();
    try { expect(p.isOpen).toBe(true); } finally { p.close(); }
  });

  it("refuses false enable/status ready on a restored pre-rollback server-owned ledger and allows safe recovery without weakening active ownership", () => {
    const home = makeHome("p3-cfg-restore-");
    expect(runCli(home, ["enable", "--init-ledger"]).status).toBe(0);
    const reg = new Registry(join(home, ".config/agent-manager/registry.db"));
    const atlas = reg.createWorkstream("Project Atlas", null);
    reg.close();

    // Run a real activate -> drain -> rollback cycle so trialBackup captures a pre-rollback server-owned pr-review.db.
    const op = trialOperator(() => true);
    const active = op.activate(op.stage({ workstream: atlas.id }, 0), []);
    expect(runCli(home, ["status"]).status).toBe(0);
    expect(op.rollback(op.drain(active))).toBeNull();

    const backupsDir = join(home, ".config/agent-manager/writer/backups");
    const rollbackBackup = readdirSync(backupsDir).find(name => name.includes("-rollback-"));
    expect(rollbackBackup).toBeTruthy();

    // Lose the ledger and restore pr-review.db from the rollback backup (review_writer.mode = 'server', no local dispatch).
    unlinkSync(prReviewLedgerPath(home));
    copyFileSync(join(backupsDir, rollbackBackup!, "pr-review.db"), prReviewLedgerPath(home));
    chmodSync(prReviewLedgerPath(home), 0o600);

    // 1. Neither enable nor status may report ready/enabled for an orphaned server-owned ledger.
    const enableOrphan = runCli(home, ["enable"]);
    expect(enableOrphan.status).toBe(1);
    expect(enableOrphan.stderr).toContain("still records a server review writer without an active matching local dispatch");
    const statusOrphan = runCli(home, ["status"]);
    expect(statusOrphan.status).toBe(1);
    expect(statusOrphan.stderr).toContain("still records a server review writer without an active matching local dispatch");
    expect(inspectPrAutomation({ home }).ready).toBe(false);

    // 2. If the operator tried to stage + activate against that restored ledger, activate fails and leaves it staged;
    //    unsettled heads still block disable, while settled ledger lets disable recover and rollback clear the staged profile.
    const staged = op.stage({ workstream: atlas.id }, inspectStoppedMode().epoch);
    expect(() => op.activate(staged, [])).toThrow("Local review handover unconfirmed");
    expect(runCli(home, ["status"]).status).toBe(1);
    expect(runCli(home, ["enable"]).status).toBe(1);

    const unsettledDb = new DatabaseSync(prReviewLedgerPath(home));
    try {
      unsettledDb.exec("INSERT INTO heads(pr,sha,base,author,state) VALUES(7,'a','b','human','running')");
    } finally {
      unsettledDb.close();
    }
    expect(runCli(home, ["disable"]).stderr).toContain("reserved, running, or posting");

    const settledDb = new DatabaseSync(prReviewLedgerPath(home));
    try {
      settledDb.exec("UPDATE heads SET state='done'");
    } finally {
      settledDb.close();
    }
    const disabledFromStaged = runCli(home, ["disable"]);
    expect(disabledFromStaged.status).toBe(0);
    expect(disabledFromStaged.stdout).toContain("still records a server review writer");
    expect(existsSync(prReviewLedgerPath(home))).toBe(true);
    expect(op.rollback(staged)).toBeNull();
    expect(inspectStoppedMode().mode).toBeNull();
    expect(runCli(home, ["status"]).status).toBe(0);

    // 3. Direct disable when mode === null on a restored rollback backup also recovers cleanly.
    const homeDirect = makeHome("p3-cfg-restore-direct-");
    expect(runCli(homeDirect, ["enable", "--init-ledger"]).status).toBe(0);
    const regDirect = new Registry(join(homeDirect, ".config/agent-manager/registry.db"));
    const atlasDirect = regDirect.createWorkstream("Project Atlas", null);
    regDirect.close();
    const activeDirect = op.activate(op.stage({ workstream: atlasDirect.id }, 0), []);
    expect(op.rollback(op.drain(activeDirect))).toBeNull();
    const bDir2 = join(homeDirect, ".config/agent-manager/writer/backups");
    const rb2 = readdirSync(bDir2).find(name => name.includes("-rollback-"))!;
    unlinkSync(prReviewLedgerPath(homeDirect));
    copyFileSync(join(bDir2, rb2, "pr-review.db"), prReviewLedgerPath(homeDirect));
    chmodSync(prReviewLedgerPath(homeDirect), 0o600);
    expect(runCli(homeDirect, ["enable"]).status).toBe(1);
    expect(runCli(homeDirect, ["status"]).status).toBe(1);
    const disabledDirect = runCli(homeDirect, ["disable"]);
    expect(disabledDirect.status).toBe(0);
    expect(disabledDirect.stdout).toContain("still records a server review writer");
    expect(runCli(homeDirect, ["status"]).status).toBe(0);

    // 4. Interrupted activation (staged mode whose review_trial ALREADY transferred to server) is still protected!
    const homeInterrupt = makeHome("p3-cfg-interrupt-");
    expect(runCli(homeInterrupt, ["enable", "--init-ledger"]).status).toBe(0);
    const regInt = new Registry(join(homeInterrupt, ".config/agent-manager/registry.db"));
    const atlasInt = regInt.createWorkstream("Project Atlas", null);
    regInt.close();
    const stagedInt = op.stage({ workstream: atlasInt.id }, 0);
    // Simulate crash right after trialReview(staged, "activate") succeeded before authority commit.
    expect(trialReview(stagedInt, "activate")?.workstream).toBe(atlasInt.id);
    const disableInt = runCli(homeInterrupt, ["disable"]);
    expect(disableInt.status).toBe(1);
    expect(disableInt.stderr).toContain("Drain and roll back");
  });
});
