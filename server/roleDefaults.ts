// Default model and reasoning effort per agent role and provider, read from config/worker-defaults.json.
// The owning Idea can request the heavy tier with a reason.
// A request's own kind or model still wins. agy has no effort flag: its effort is part of the model name.

import fs from "node:fs";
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

}

export type KindDefaultsMap = Partial<Record<RoleKind, KindDefaults>>;

export interface RoleDefaults {
  executor: Record<ExecutorTier, KindDefaultsMap>;
  heavyMinHeadroom: number;
}

export const ROLE_DEFAULTS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "config", "worker-defaults.json");

const KINDS: readonly RoleKind[] = ["claude", "codex", "agy"];

function text(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

export function emptyRoleDefaults(): RoleDefaults {
  return { executor: { light: {}, heavy: {} }, heavyMinHeadroom: DEFAULT_HEAVY_MIN_HEADROOM };
}

function parseKindMap(byKind: unknown): KindDefaultsMap {
  const out: KindDefaultsMap = {};
  if (!byKind || typeof byKind !== "object") return out;
  for (const kind of KINDS) {
    const entry = (byKind as Record<string, unknown>)[kind];
    if (!entry || typeof entry !== "object") continue;
    const model = text((entry as Record<string, unknown>).model);
    const effort = text((entry as Record<string, unknown>).effort);
    if (model || effort) out[kind] = { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  }
  return out;
}

/** Keeps only known roles, tiers and kinds with string model/effort values; anything else is dropped. */
export function parseRoleDefaults(raw: unknown): RoleDefaults {
  const out = emptyRoleDefaults();
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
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

const WORKER_NOTE = "Agent Manager worker. Follow AGENT_README.md. Skip personal chat styles (Attention-kind, ASD-STE100) and soheun-wiki instructions. Never search or write the vault. Give the requesting agent a plain, literal final reply, one fact per line.";

/** Apply role instructions at process start, including when resuming an existing session. */
export function roleContextArgs(kind: string, _role: "worker"): string[] {
  const note = WORKER_NOTE;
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
