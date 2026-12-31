// Explicit developer opt-in and legacy upgrade detection for repo-specific PR automation.
// Stopped-profile operator only for writes. No environment toggle and no remote HTTP switch.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { withStoppedProfileLock } from "./registryWriter.ts";
import { isReviewProject } from "./reviewProject.ts";

export type PrAutomationSource = "config" | "legacy-ledger" | "default";

export interface PrAutomationConfig {
  readonly enabled: boolean;
  readonly source: PrAutomationSource;
  readonly configPath: string;
  readonly ledgerPath: string;
}

export interface PrAutomationStatus {
  readonly enabled: boolean;
  readonly source: PrAutomationSource;
  readonly configPath: string;
  readonly configExists: boolean;
  readonly ledgerPath: string;
  readonly ledgerExists: boolean;
  readonly ledgerBusy: boolean;
  readonly ledgerError: string | null;
  readonly toolsDir: string;
  readonly missingTools: readonly string[];
  readonly ready: boolean;
}

export const REQUIRED_PR_TOOL_FILES = [
  "pr_review.py",
  "pr_merge.py",
  "pr_opinion.py",
  "pr_approval.py",
  "pr_integration.py",
  "pr_runtime.py",
  "pr_trial.py",
  "pr_observe.py",
  "review-pause.md",
] as const;

const REQUIRED_LEDGER_TABLES = ["heads", "reviews", "deliveries", "round_holds"] as const;
const PAIR_WAIT_MS = 45 * 60 * 1000;

export function prAutomationConfigPath(home = homedir()): string {
  return join(home, ".config", "agent-manager", "pr-automation.json");
}

export function prReviewLedgerPath(home = homedir()): string {
  return join(home, ".config", "agent-manager", "reviews", "pr-review.db");
}

export function defaultPrToolsDir(): string {
  return fileURLToPath(new URL("../plugin/skills/agent-manager", import.meta.url));
}

function currentUid(): number | undefined {
  return process.getuid?.();
}

function assertSafeDirIfPresent(dir: string, label: string): boolean {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return false;
  if (!st.isDirectory() || st.uid !== currentUid() || (st.mode & 0o022) !== 0) {
    throw new Error(`Unsafe ${label} directory`);
  }
  return true;
}

function flushDir(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readConfigFile(home: string, configPath: string): { version: 1; enabled: boolean } | null {
  assertSafeDirIfPresent(join(home, ".config"), "config");
  assertSafeDirIfPresent(join(home, ".config", "agent-manager"), "PR automation config");
  const st = lstatSync(configPath, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile() || st.nlink !== 1 || st.uid !== currentUid() || (st.mode & 0o077) !== 0 ||
      st.size <= 0 || st.size > 4096) {
    throw new Error("Invalid PR automation config file");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    throw new Error("Invalid PR automation config JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid PR automation config schema");
  }
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 2 || obj.version !== 1 || typeof obj.enabled !== "boolean") {
    throw new Error("Invalid PR automation config schema (expected version 1 and boolean enabled)");
  }
  return { version: 1, enabled: obj.enabled };
}

function inspectLedgerFile(ledgerPath: string): "absent" | "present" {
  assertSafeDirIfPresent(dirname(ledgerPath), "PR review ledger");
  const st = lstatSync(ledgerPath, { throwIfNoEntry: false });
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    const sidecar = lstatSync(ledgerPath + suffix, { throwIfNoEntry: false });
    if (!sidecar) continue;
    if (!st) {
      throw new Error(
        `Orphaned PR review ledger sidecar at ${ledgerPath}${suffix} without ${ledgerPath}. Restore the ledger or remove the leftover sidecar before retrying.`,
      );
    }
    if (!sidecar.isFile() || sidecar.nlink !== 1 || sidecar.uid !== currentUid()) {
      throw new Error(`Invalid PR review ledger sidecar file at ${ledgerPath}${suffix}`);
    }
  }
  if (!st) return "absent";
  if (!st.isFile() || st.nlink !== 1 || st.uid !== currentUid() || st.size <= 0) {
    throw new Error(
      `Invalid PR review ledger file at ${ledgerPath} (empty, symlinked, or unexpected owner). Restore a valid backup or remove the broken file before re-initializing.`,
    );
  }
  return "present";
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

export function assertValidLedgerSchema(ledgerPath = prReviewLedgerPath()): void {
  if (inspectLedgerFile(ledgerPath) !== "present") {
    throw new Error(`Missing PR review ledger at ${ledgerPath}`);
  }
  const hasJournal = (lstatSync(ledgerPath + "-journal", { throwIfNoEntry: false })?.size ?? 0) > 0;
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000");
    for (const table of REQUIRED_LEDGER_TABLES) {
      if (!tableExists(db, table)) {
        throw new Error(
          `Invalid PR review ledger schema at ${ledgerPath} (missing table "${table}"). Open the ledger once with a PR review helper to upgrade an older schema, or run "node scripts/pr-automation.ts disable" if PR automation is not used.`,
        );
      }
    }
    if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") {
      throw new Error(`Damaged PR review ledger database at ${ledgerPath}`);
    }
  } catch (err) {
    if (hasJournal && err instanceof Error && /readonly/i.test(err.message)) {
      throw new Error(
        `PR review ledger at ${ledgerPath} has a pending SQLite rollback journal. Recover it by running a PR review helper once before retrying.`,
      );
    }
    throw err;
  } finally {
    db.close();
  }
}

export function missingPrTools(toolsDir = defaultPrToolsDir()): string[] {
  const dirStat = statSync(toolsDir, { throwIfNoEntry: false });
  if (!dirStat || !dirStat.isDirectory()) return [...REQUIRED_PR_TOOL_FILES];
  const missing: string[] = [];
  for (const name of REQUIRED_PR_TOOL_FILES) {
    const st = lstatSync(join(toolsDir, name), { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size <= 0) missing.push(name);
  }
  return missing;
}

export function assertPrToolsPresent(toolsDir = defaultPrToolsDir()): void {
  const missing = missingPrTools(toolsDir);
  if (missing.length > 0) {
    throw new Error(`Missing required PR automation tools in ${toolsDir}: ${missing.join(", ")}`);
  }
}

export function resolvePrAutomationConfig(home = homedir()): PrAutomationConfig {
  const configPath = prAutomationConfigPath(home);
  const ledgerPath = prReviewLedgerPath(home);
  const configured = readConfigFile(home, configPath);
  if (configured !== null) {
    return Object.freeze({ enabled: configured.enabled, source: "config", configPath, ledgerPath });
  }
  const ledger = inspectLedgerFile(ledgerPath);
  if (ledger === "present") {
    return Object.freeze({ enabled: true, source: "legacy-ledger", configPath, ledgerPath });
  }
  return Object.freeze({ enabled: false, source: "default", configPath, ledgerPath });
}

export function prAutomationActiveFor(project: unknown, home = homedir()): boolean {
  return isReviewProject(project) && resolvePrAutomationConfig(home).enabled;
}

export function assertPrAutomationReady(
  config: PrAutomationConfig,
  toolsDir = defaultPrToolsDir(),
): void {
  if (!config.enabled) return;
  assertPrToolsPresent(toolsDir);
  assertValidLedgerSchema(config.ledgerPath);
}

export function inspectPrAutomation(options?: {
  home?: string;
  toolsDir?: string;
}): PrAutomationStatus {
  const home = options?.home ?? homedir();
  const toolsDir = options?.toolsDir ?? defaultPrToolsDir();
  const config = resolvePrAutomationConfig(home);
  const missingTools = missingPrTools(toolsDir);
  const ledgerExists = inspectLedgerFile(config.ledgerPath) === "present";
  let ledgerValid = false;
  let ledgerBusy = false;
  let ledgerError: string | null = null;
  if (ledgerExists) {
    try {
      assertValidLedgerSchema(config.ledgerPath);
      ledgerValid = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/database is locked|SQLITE_BUSY/i.test(msg)) {
        ledgerBusy = true;
        ledgerError = `PR review ledger at ${config.ledgerPath} is currently busy (another process holds a write lock).`;
      } else {
        ledgerError = msg;
      }
    }
  } else if (config.enabled) {
    ledgerError = `Missing PR review ledger at ${config.ledgerPath}`;
  }
  if (config.enabled && ledgerValid) {
    const auth = readAuthorityModeReadOnly(home);
    if (!auth.busy) {
      try {
        const mismatch = ledgerWriterCompatibilityError(auth.mode, config.ledgerPath);
        if (mismatch) {
          ledgerValid = false;
          ledgerError = mismatch;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/database is locked|SQLITE_BUSY/i.test(msg)) {
          ledgerBusy = true;
          ledgerError = `PR review ledger at ${config.ledgerPath} is currently busy (another process holds a write lock).`;
        } else {
          ledgerValid = false;
          ledgerError = msg;
        }
      }
    }
  }
  const ready = !config.enabled || ((ledgerValid || ledgerBusy) && missingTools.length === 0);
  return Object.freeze({
    enabled: config.enabled,
    source: config.source,
    configPath: config.configPath,
    configExists: config.source === "config",
    ledgerPath: config.ledgerPath,
    ledgerExists,
    ledgerBusy,
    ledgerError,
    toolsDir,
    missingTools: Object.freeze(missingTools),
    ready,
  });
}

function writeConfigAtomic(home: string, configPath: string, enabled: boolean): void {
  const parent = join(home, ".config", "agent-manager");
  for (const dir of [join(home, ".config"), parent]) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    assertSafeDirIfPresent(dir, "PR automation config");
  }
  const existing = lstatSync(configPath, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1 || existing.uid !== currentUid())) {
    throw new Error("Refusing to replace unsafe PR automation config path");
  }
  const tmpPath = join(parent, `.pr-automation-${randomUUID()}.tmp`);
  let renamed = false;
  try {
    const fd = openSync(tmpPath, "wx", 0o600);
    try {
      writeSync(fd, JSON.stringify({ version: 1, enabled }) + "\n", undefined, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, configPath);
    renamed = true;
    flushDir(parent);
  } finally {
    if (!renamed) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Best effort cleanup of our own unpublished temp file.
      }
    }
  }
}

type ModeHeader = { instance: string; workstream: string; generation: number; project: string; phase: string };

function readAuthorityModeReadOnly(home: string): { mode: ModeHeader | null; busy: boolean } {
  const authPath = join(home, ".config", "agent-manager", "writer", "authority.db");
  const st = lstatSync(authPath, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.nlink !== 1 || st.uid !== currentUid()) return { mode: null, busy: false };
  const db = new DatabaseSync(authPath, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000");
    if (!tableExists(db, "local_dispatch_mode")) return { mode: null, busy: false };
    const rows = db.prepare("SELECT instance, workstream, generation, project, phase FROM local_dispatch_mode LIMIT 2").all() as unknown as ModeHeader[];
    return { mode: rows.length === 1 ? rows[0]! : null, busy: false };
  } catch (err) {
    return { mode: null, busy: /database is locked|SQLITE_BUSY/i.test(err instanceof Error ? err.message : String(err)) };
  } finally {
    db.close();
  }
}

function readLedgerWriterState(db: DatabaseSync) {
  const trial = tableExists(db, "review_trial")
    ? db.prepare("SELECT instance, epoch, mode, generation FROM review_trial LIMIT 2").all() as Array<{ instance: string; epoch: number; mode: string; generation: number }>
    : [];
  const writer = tableExists(db, "review_writer")
    ? db.prepare("SELECT mode, workstream, generation FROM review_writer LIMIT 2").all() as Array<{ mode: string; workstream: string; generation: number }>
    : [];
  const hasServerWriter = writer.some(r => r.mode !== "coordinator") || trial.some(r => r.mode === "server");
  const matchesMode = (mode: ModeHeader) =>
    trial.length === 1 && writer.length === 1 &&
    trial[0]!.instance === mode.instance && trial[0]!.epoch === mode.generation && trial[0]!.mode === "server" &&
    writer[0]!.mode === "server" && writer[0]!.workstream === mode.workstream && writer[0]!.generation === trial[0]!.generation;
  return { hasServerWriter, matchesMode };
}

function orphanedWriterMessage(ledgerPath: string): string {
  return `PR review ledger at ${ledgerPath} still records a server review writer without an active matching local dispatch (for example, after restoring a pre-rollback backup). Restore a post-rollback ledger or run "node scripts/pr-automation.ts disable" to turn PR automation off safely.`;
}

function ledgerWriterCompatibilityError(mode: ModeHeader | null, ledgerPath: string): string | null {
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000");
    const { hasServerWriter, matchesMode } = readLedgerWriterState(db);
    if (!mode || !isReviewProject(mode.project)) return hasServerWriter ? orphanedWriterMessage(ledgerPath) : null;
    if (mode.phase === "staged") return hasServerWriter && !matchesMode(mode) ? orphanedWriterMessage(ledgerPath) : null;
    if (!matchesMode(mode)) {
      return `PR automation cannot be enabled while "${mode.project}" is active without a matching server review writer. Drain and roll back local dispatch first, enable PR automation, then reactivate it via docs/local-idea-trial.md.`;
    }
    return null;
  } finally {
    db.close();
  }
}

function assertLedgerSettledForDisable(
  ledgerPath: string,
  mode: Readonly<import("./registryWriter.ts").LocalMode> | null,
): { pendingReadyHeads: number; orphanedServerWriter: boolean } {
  if (inspectLedgerFile(ledgerPath) !== "present") {
    return { pendingReadyHeads: 0, orphanedServerWriter: false };
  }
  const hasJournal = (lstatSync(ledgerPath + "-journal", { throwIfNoEntry: false })?.size ?? 0) > 0;
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000");
    if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") {
      throw new Error(`Damaged PR review ledger database at ${ledgerPath}`);
    }
    const { hasServerWriter, matchesMode } = readLedgerWriterState(db);
    const members = mode ? [mode, ...(mode.members ?? [])] : [];
    const reviewMember = members.find(m => isReviewProject(m.project));
    const ownedByMode = !!reviewMember && (mode!.phase !== "staged" || matchesMode(mode!));
    if (hasServerWriter && ownedByMode) {
      throw new Error(
        `PR automation cannot be disabled while "${reviewMember!.project}" has local dispatch ${mode!.phase}. Drain and roll back local dispatch first (see docs/local-idea-trial.md).`,
      );
    }
    if (tableExists(db, "heads") &&
        db.prepare("SELECT 1 FROM heads WHERE state IN ('reserved', 'running', 'posting') LIMIT 1").get()) {
      throw new Error("PR automation cannot be disabled while PR reviews are reserved, running, or posting.");
    }
    if (tableExists(db, "deliveries") &&
        db.prepare("SELECT 1 FROM deliveries WHERE state != 'done' LIMIT 1").get()) {
      throw new Error("PR automation cannot be disabled while PR review deliveries are unsettled.");
    }
    if (tableExists(db, "server_merges") &&
        db.prepare("SELECT 1 FROM server_merges WHERE state IN ('sending', 'unknown') LIMIT 1").get()) {
      throw new Error("PR automation cannot be disabled while a server merge is unsettled.");
    }
    if (tableExists(db, "second_opinions") &&
        db.prepare("SELECT 1 FROM second_opinions WHERE state != 'saved' LIMIT 1").get()) {
      throw new Error("PR automation cannot be disabled while a second-opinion review is unsettled.");
    }
    if (tableExists(db, "paired_reviews") &&
        db.prepare("SELECT 1 FROM paired_reviews WHERE state IN ('reserved', 'running') AND (? - since_ms) < ? LIMIT 1")
          .get(Date.now(), PAIR_WAIT_MS)) {
      throw new Error("PR automation cannot be disabled while a paired review is still running.");
    }
    const readyRow = tableExists(db, "heads")
      ? db.prepare("SELECT COUNT(*) AS n FROM heads WHERE state='ready'").get() as { n?: number } | undefined
      : undefined;
    return { pendingReadyHeads: Number(readyRow?.n ?? 0), orphanedServerWriter: hasServerWriter };
  } catch (err) {
    if (hasJournal && err instanceof Error && /readonly/i.test(err.message)) {
      throw new Error(
        `PR review ledger at ${ledgerPath} has a pending SQLite rollback journal. Recover it by running a PR review helper once before retrying.`,
      );
    }
    throw err;
  } finally {
    db.close();
  }
}

function assertCompatibleModeForEnable(
  mode: Readonly<import("./registryWriter.ts").LocalMode> | null,
  ledgerPath: string,
): void {
  const reviewMember = mode?.members?.find(m => isReviewProject(m.project));
  if (reviewMember) {
    throw new Error(
      `PR automation cannot be enabled while "${reviewMember.project}" is a member workstream of local dispatch. Drain and roll back local dispatch first.`,
    );
  }
  if (mode && isReviewProject(mode.project) && mode.phase === "staged") {
    throw new Error(
      `PR automation cannot be enabled while "${mode.project}" has a staged local dispatch transition. Complete or roll it back first.`,
    );
  }
  const mismatch = ledgerWriterCompatibilityError(mode, ledgerPath);
  if (mismatch) throw new Error(mismatch);
}

function wrapProfileLockError(err: unknown): never {
  if (err instanceof Error && /already active/.test(err.message)) {
    throw new Error("The server is running. Stop it before changing PR automation.");
  }
  throw err;
}

const INIT_LEDGER_SCRIPT = `
import sys
sys.path.insert(0, sys.argv[1])
import pr_review as r
with r.ledger():
    pass
`;

function initializeLedgerAtomically(ledgerPath: string, toolsDir: string): void {
  const reviewsDir = dirname(ledgerPath);
  try {
    mkdirSync(reviewsDir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  assertSafeDirIfPresent(reviewsDir, "PR review ledger");
  const stageHome = mkdtempSync(join(reviewsDir, ".init-"));
  let cleaned = false;
  try {
    mkdirSync(join(stageHome, ".config"), { mode: 0o700 });
    mkdirSync(join(stageHome, ".config", "agent-manager"), { mode: 0o700 });
    const child = spawnSync("python3", ["-I", "-B", "-c", INIT_LEDGER_SCRIPT, toolsDir], {
      env: { HOME: stageHome, PATH: process.env.PATH },
      timeout: 15_000,
      maxBuffer: 4096,
      encoding: "utf8",
    });
    if (child.status !== 0 || child.error) {
      const detail = (child.stderr || child.error?.message || "python3 failed").trim();
      throw new Error(`Could not initialize PR review ledger: ${detail}`);
    }
    const builtPath = prReviewLedgerPath(stageHome);
    assertValidLedgerSchema(builtPath);
    chmodSync(builtPath, 0o600);
    const fd = openSync(builtPath, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Atomic fail-on-EEXIST publish on the same filesystem so a concurrent ledger is never overwritten.
    linkSync(builtPath, ledgerPath);
    rmSync(stageHome, { recursive: true, force: true });
    cleaned = true;
    flushDir(reviewsDir);
    assertValidLedgerSchema(ledgerPath);
  } finally {
    if (!cleaned) {
      rmSync(stageHome, { recursive: true, force: true });
    }
  }
}

export function enablePrAutomation(options?: {
  initLedger?: boolean;
  toolsDir?: string;
}): { changed: boolean; config: PrAutomationConfig; initializedLedger: boolean } {
  const initLedger = options?.initLedger === true;
  const toolsDir = options?.toolsDir ?? defaultPrToolsDir();
  const home = homedir();
  const configPath = prAutomationConfigPath(home);
  const ledgerPath = prReviewLedgerPath(home);
  try {
    return withStoppedProfileLock(true, ({ mode }) => {
      assertPrToolsPresent(toolsDir);
      let priorEnabled = false;
      let priorExplicit = false;
      try {
        const current = resolvePrAutomationConfig(home);
        priorEnabled = current.enabled;
        priorExplicit = current.source === "config";
      } catch {
        // An explicitly invoked stopped-profile enable can replace a damaged regular config file
        // once safety checks pass; unsafe symlinks/owners still fail closed in writeConfigAtomic.
      }
      const ledgerState = inspectLedgerFile(ledgerPath);
      let initializedLedger = false;
      if (ledgerState === "present") {
        assertValidLedgerSchema(ledgerPath);
      } else {
        if (!initLedger) {
          throw new Error(
            `PR review ledger is missing at ${ledgerPath}. Pass --init-ledger to initialize a new developer ledger, or restore your existing ledger first.`,
          );
        }
        if (mode && [mode, ...(mode.members ?? [])].some(m => isReviewProject(m.project))) {
          throw new Error(
            `PR automation cannot be enabled while "${mode.project}" has local dispatch ${mode.phase}. Drain and roll back local dispatch first.`,
          );
        }
        initializeLedgerAtomically(ledgerPath, toolsDir);
        initializedLedger = true;
      }
      assertCompatibleModeForEnable(mode, ledgerPath);
      writeConfigAtomic(home, configPath, true);
      const config = resolvePrAutomationConfig(home);
      return { changed: !(priorExplicit && priorEnabled), config, initializedLedger };
    });
  } catch (err) {
    wrapProfileLockError(err);
  }
}

export function disablePrAutomation(): {
  changed: boolean;
  config: PrAutomationConfig;
  ledgerPreserved: boolean;
  pendingReadyHeads: number;
  orphanedServerWriter: boolean;
} {
  const home = homedir();
  const configPath = prAutomationConfigPath(home);
  const ledgerPath = prReviewLedgerPath(home);
  try {
    return withStoppedProfileLock(true, ({ mode }) => {
      let priorEnabled = true;
      let priorExplicit = false;
      try {
        const current = resolvePrAutomationConfig(home);
        priorEnabled = current.enabled;
        priorExplicit = current.source === "config";
      } catch {
        // Stopped-profile disable can replace a damaged regular config file once safety checks pass.
      }
      const ledgerExists = inspectLedgerFile(ledgerPath) === "present";
      const settled = ledgerExists
        ? assertLedgerSettledForDisable(ledgerPath, mode)
        : { pendingReadyHeads: 0, orphanedServerWriter: false };
      if (mode?.phase === "staged" && isReviewProject(mode.project) && !settled.orphanedServerWriter) {
        throw new Error(
          `PR automation cannot be disabled while "${mode.project}" has local dispatch staged. Drain and roll back local dispatch first (see docs/local-idea-trial.md).`,
        );
      }
      writeConfigAtomic(home, configPath, false);
      const config = resolvePrAutomationConfig(home);
      return {
        changed: !(priorExplicit && !priorEnabled),
        config,
        ledgerPreserved: ledgerExists,
        pendingReadyHeads: settled.pendingReadyHeads,
        orphanedServerWriter: settled.orphanedServerWriter,
      };
    });
  } catch (err) {
    wrapProfileLockError(err);
  }
}
