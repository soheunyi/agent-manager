// Default model and reasoning effort per agent role and provider, read from config/worker-defaults.json.
// Executors have two tiers: "light" (the default, cheaper) and "heavy" (for hard tasks; the coordinator asks
// for it with a reason). The server applies these when it starts a worker (dispatch) or a coordinator.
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
  /** Context size (tokens) at which the CLI compacts its history. Only Codex coordinators use it today. */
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

/** CLI arguments that make a long-lived agent compact its history early. Only Codex has a flag for it. */
export function compactArgs(kind: string, compactAt: number | null | undefined): string[] {
  if (kind !== "codex" || !tokenCount(compactAt)) return [];
  return ["-c", `model_auto_compact_token_limit=${compactAt}`];
}

/**
 * Launch arguments for a coordinator of `kind`: the default model, the effort flag, then the compact limit.
 * A coordinator wakes for every worker notice and re-reads its whole history on each step, so a small
 * compact limit keeps its usage down. Its state lives in the server (op:list, op:health), so little is lost.
 */
export function coordinatorLaunchArgs(defaults: RoleDefaults, kind: string): string[] {
  const d = defaults.coordinator[kind as RoleKind];
  if (!d) return [];
  return [...(d.model ? ["--model", d.model] : []), ...effortArgs(kind, d.effort), ...compactArgs(kind, d.compactAt)];
}
