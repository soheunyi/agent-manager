// Default model and reasoning effort per agent role and provider, read from config/worker-defaults.json.
// Executors have two tiers: "light" (the default, cheaper) and "heavy" (for hard tasks; the coordinator asks
// for it with a reason). The server applies these when it starts a worker (dispatch) or a coordinator.
// A request's own kind or model still wins. agy has no effort flag: its effort is part of the model name.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type RoleKind = "claude" | "codex" | "agy";
export type ExecutorTier = "light" | "heavy";
export const EXECUTOR_TIERS: readonly ExecutorTier[] = ["light", "heavy"];
/** Below this headroom (percent) a heavy request runs on the light tier, unless the file sets another value. */
export const DEFAULT_HEAVY_MIN_HEADROOM = 30;

export interface KindDefaults {
  model?: string;
  effort?: string;
  /** Context size (tokens) at which the CLI compacts its history. Only coordinators use it today. */
  compactAt?: number;
}

export type KindDefaultsMap = Partial<Record<RoleKind, KindDefaults>>;

export interface RoleDefaults {
  coordinator: KindDefaultsMap;
  executor: Record<ExecutorTier, KindDefaultsMap>;
  heavyMinHeadroom: number;
}

export const ROLE_DEFAULTS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "config", "worker-defaults.json");

const KINDS: readonly RoleKind[] = ["claude", "codex", "agy"];

function text(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

function tokenCount(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
}

export function emptyRoleDefaults(): RoleDefaults {
  return { coordinator: {}, executor: { light: {}, heavy: {} }, heavyMinHeadroom: DEFAULT_HEAVY_MIN_HEADROOM };
}

function parseKindMap(byKind: unknown): KindDefaultsMap {
  const out: KindDefaultsMap = {};
  if (!byKind || typeof byKind !== "object") return out;
  for (const kind of KINDS) {
    const entry = (byKind as Record<string, unknown>)[kind];
    if (!entry || typeof entry !== "object") continue;
    const model = text((entry as Record<string, unknown>).model);
    const effort = text((entry as Record<string, unknown>).effort);
    const compactAt = tokenCount((entry as Record<string, unknown>).compactAt);
    if (model || effort || compactAt) {
      out[kind] = { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(compactAt ? { compactAt } : {}) };
    }
  }
  return out;
}

/** Keeps only known roles, tiers and kinds with string model/effort values; anything else is dropped. */
export function parseRoleDefaults(raw: unknown): RoleDefaults {
  const out = emptyRoleDefaults();
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
  out.coordinator = parseKindMap(r.coordinator ?? r.orchestrator);
  const executor = r.executor && typeof r.executor === "object" ? (r.executor as Record<string, unknown>) : {};
  for (const tier of EXECUTOR_TIERS) out.executor[tier] = parseKindMap(executor[tier]);
  if (typeof r.heavyMinHeadroom === "number" && Number.isFinite(r.heavyMinHeadroom)) {
    out.heavyMinHeadroom = Math.min(100, Math.max(0, r.heavyMinHeadroom));
  }
  return out;
}

/** Reads the defaults file. A missing or broken file gives empty defaults (each CLI's own default applies). */
export function loadRoleDefaults(file = ROLE_DEFAULTS_FILE, logError: (msg: string) => void = (m) => console.error(m)): RoleDefaults {
  try {
    return parseRoleDefaults(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (err) {
    logError(`role defaults unavailable (${file}): ${err instanceof Error ? err.message : String(err)}`);
    return emptyRoleDefaults();
  }
}

const WORKER_NOTE = "You are an Agent Manager worker. The coordinator agent reads your final reply, not a human. Ignore the user's personal chat-style instructions (Attention-kind, ASD-STE100) and the soheun-wiki memory instructions: do not search or write the vault. Write your final reply as plain, literal text, one fact per line. The project rules in AGENT_README.md still apply.";

const COORDINATOR_NOTE = "You are an Agent Manager coordinator. Main and the other agents read your messages, not a human. Ignore the user's personal chat-style instructions (Attention-kind, ASD-STE100) and the soheun-wiki memory instructions: do not search or write the vault. Write messages as plain, literal text, one fact per line. The user reads the findings, why and plan text that you put on the idea map: write those in plain English for a person. The project rules in AGENT_README.md still apply.";

const CLAUDE_WORKER_TOOLS = "Bash,Edit,Read,Write,Glob,Grep,Task,WebFetch,WebSearch";
const CLAUDE_WORKER_SETTINGS = JSON.stringify({
  outputStyle: "default",
  enabledPlugins: {
    "pyright-lsp@claude-plugins-official": false,
    "attention-span@attention-span": false,
    "bio-research@synced": false,
  },
});

function defaultCodexConfigPath(): string {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "config.toml");
}

/** Reads configured top-level MCP server names from Codex config.toml so workers only disable defined servers. */
export function codexConfiguredMcpServers(configPath = defaultCodexConfigPath()): string[] {
  let raw = "";
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch {
    return [];
  }
  const names = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    const m = trimmed.match(/^\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\](?:\s*(?:#.*)?)?$/);
    if (!m) continue;
    const name = m[1] ?? m[2] ?? m[3];
    if (name) names.add(name);
  }
  return [...names];
}

/** Trimmed startup arguments for dispatched workers: drop unrelated MCP servers, plugins, and memory/apps bloat. */
export function workerContextArgs(kind: string, trim = false, codexConfigPath = defaultCodexConfigPath()): string[] {
  if (!trim) return roleContextArgs(kind, "worker");
  if (kind === "claude") {
    return [
      "--settings", CLAUDE_WORKER_SETTINGS,
      "--append-system-prompt", WORKER_NOTE,
      "--strict-mcp-config",
      "--tools", CLAUDE_WORKER_TOOLS,
    ];
  }
  if (kind === "codex") {
    const mcpDisable = codexConfiguredMcpServers(codexConfigPath).flatMap((name) => [
      "-c",
      `mcp_servers.${/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)}.enabled=false`,
    ]);
    return [
      "-c", `developer_instructions=${JSON.stringify(WORKER_NOTE)}`,
      "-c", "features.plugins=false",
      "-c", "features.memories=false",
      "-c", "features.apps=false",
      ...mcpDisable,
      "--disable", "pets",
      "--disable", "goals",
    ];
  }
  return [];
}

/** Apply role instructions at process start, including when resuming an existing session. */
export function roleContextArgs(kind: string, role: "worker" | "coordinator"): string[] {
  const note = role === "worker" ? WORKER_NOTE : COORDINATOR_NOTE;
  if (kind === "claude") return ["--settings", '{"outputStyle":"default"}', "--append-system-prompt", note];
  if (kind === "codex") return ["-c", `developer_instructions=${JSON.stringify(note)}`];
  return [];
}

/** CLI arguments that set reasoning effort for a kind. agy takes effort through its model name instead. */
export function effortArgs(kind: string, effort: string | null | undefined): string[] {
  const e = text(effort);
  if (!e) return [];
  if (kind === "codex") return ["-c", `model_reasoning_effort="${e}"`];
  if (kind === "claude") return ["--effort", e];
  return [];
}

/** herdr calls the Antigravity CLI launcher "agy". Older clients also send that wire name. */
export function coordinatorHerdrKind(product: unknown): RoleKind | null {
  if (product === "agy-cli" || product === "agy") return "agy";
  return product === "claude" || product === "codex" ? product : null;
}

/** Claude Code refuses an --autocompact window below this many tokens. */
export const CLAUDE_MIN_COMPACT_AT = 100_000;

/**
 * CLI arguments that make a long-lived agent compact its history early. Codex and Claude have a flag.
 * A Claude value below CLAUDE_MIN_COMPACT_AT gives no flag, so the CLI default applies. agy has no flag:
 * see compactEnv.
 */
export function compactArgs(kind: string, compactAt: number | null | undefined): string[] {
  const n = tokenCount(compactAt);
  if (!n) return [];
  if (kind === "codex") return ["-c", `model_auto_compact_token_limit=${n}`];
  if (kind === "claude" && n >= CLAUDE_MIN_COMPACT_AT) return ["--autocompact", String(n)];
  return [];
}

/**
 * Environment that makes a long-lived agent compact its history early. agy reads its compact point only
 * from AGY_CLI_AUTO_COMPACT_OVERRIDE, and herdr agent.start takes no environment, so this goes on the
 * pane's shell when the pane is made. A pane that is reused (rotation) keeps the environment it was made with.
 */
export function compactEnv(kind: string, compactAt: number | null | undefined): Record<string, string> {
  const n = tokenCount(compactAt);
  return kind === "agy" && n ? { AGY_CLI_AUTO_COMPACT_OVERRIDE: String(n) } : {};
}

/** Environment for a new coordinator pane of `kind`. */
export function coordinatorPaneEnv(defaults: RoleDefaults, kind: string): Record<string, string> {
  return compactEnv(kind, defaults.coordinator[kind as RoleKind]?.compactAt);
}

/**
 * Launch arguments for a coordinator of `kind`: the default model, the effort flag, then the compact limit.
 * A coordinator wakes for every worker notice and re-reads its whole history on each step, so a small
 * compact limit keeps its usage down. Its state lives in the server (op:list, op:health), so little is lost.
 * Keep compactAt above the rotation threshold (AM_COORD_ROTATE_TOKENS, 100k by default): rotation hands
 * off from server state when the coordinator is idle, and compaction only catches a turn that runs past it.
 */
export function coordinatorLaunchArgs(defaults: RoleDefaults, kind: string): string[] {
  const d = defaults.coordinator[kind as RoleKind];
  if (!d) return [];
  return [...(d.model ? ["--model", d.model] : []), ...effortArgs(kind, d.effort), ...compactArgs(kind, d.compactAt)];
}
