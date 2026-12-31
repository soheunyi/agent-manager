import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("supports explicit opt-in, running-server refusal, guarded disable preserving ledger, and re-enable", () => {
    const home = makeHome("p3-cfg-op-");

    // Enabling without --init-ledger refuses when no ledger exists.
    const noInit = runCli(home, ["enable"]);
    expect(noInit.status).toBe(1);
    expect(noInit.stderr).toContain("--init-ledger");
    expect(existsSync(prAutomationConfigPath(home))).toBe(false);
    expect(existsSync(prReviewLedgerPath(home))).toBe(false);

    // Explicit opt-in with --init-ledger creates 0600 config and valid ledger.
    const enabled = runCli(home, ["enable", "--init-ledger"]);
    expect(enabled.status).toBe(0);
    expect(enabled.stdout).toContain("now enabled");
    expect(enabled.stdout).toContain("Initialized a new PR review ledger");
    expect(lstatSync(prAutomationConfigPath(home)).mode & 0o777).toBe(0o600);
    expect(resolvePrAutomationConfig(home)).toMatchObject({ enabled: true, source: "config" });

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

    // Unsettled ledger rows block disable across review_writer, heads, deliveries, server_merges, second_opinions, paired_reviews.
    const ledger = new DatabaseSync(prReviewLedgerPath(home));
    try {
      ledger.exec("UPDATE review_writer SET mode='server'");
    } finally {
      ledger.close();
    }
    expect(runCli(home, ["disable"]).stderr).toContain("server still owns the PR review writer");

    const ledgerHeads = new DatabaseSync(prReviewLedgerPath(home));
    try {
      ledgerHeads.exec("UPDATE review_writer SET mode='coordinator'");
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

    // Idempotent second disable, then clean re-enable without --init-ledger.
    expect(runCli(home, ["disable"]).stdout).toContain("already disabled");
    const reenabled = runCli(home, ["enable"]);
    expect(reenabled.status).toBe(0);
    expect(reenabled.stdout).toContain("now enabled");
    expect(reenabled.stdout).not.toContain("Initialized");
    expect(inspectStoppedMode().mode).toBeNull();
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
});
