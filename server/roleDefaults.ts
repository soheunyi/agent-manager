// Default model and reasoning effort per agent role and provider, read from config/worker-defaults.json.
// The server applies them when it starts a worker (dispatch) or an orchestrator. A request's own kind or
// model still wins. agy has no effort flag: its effort is part of the model name (e.g. gemini-4-hydrogen-xhigh).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type AgentRole = "orchestrator" | "executor";
export type RoleKind = "claude" | "codex" | "agy";

export interface KindDefaults {
  model?: string;
  effort?: string;
}

export type RoleDefaults = Record<AgentRole, Partial<Record<RoleKind, KindDefaults>>>;

export const ROLE_DEFAULTS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "config", "worker-defaults.json");

const ROLES: readonly AgentRole[] = ["orchestrator", "executor"];
const KINDS: readonly RoleKind[] = ["claude", "codex", "agy"];

function text(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

/** Keeps only known roles and kinds with string model/effort values; anything else is dropped. */
export function parseRoleDefaults(raw: unknown): RoleDefaults {
  const out: RoleDefaults = { orchestrator: {}, executor: {} };
  if (!raw || typeof raw !== "object") return out;
  for (const role of ROLES) {
    const byKind = (raw as Record<string, unknown>)[role];
    if (!byKind || typeof byKind !== "object") continue;
    for (const kind of KINDS) {
      const entry = (byKind as Record<string, unknown>)[kind];
      if (!entry || typeof entry !== "object") continue;
      const model = text((entry as Record<string, unknown>).model);
      const effort = text((entry as Record<string, unknown>).effort);
      if (model || effort) out[role][kind] = { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    }
  }
  return out;
}

/** Reads the defaults file. A missing or broken file gives empty defaults (each CLI's own default applies). */
export function loadRoleDefaults(file = ROLE_DEFAULTS_FILE, logError: (msg: string) => void = (m) => console.error(m)): RoleDefaults {
  try {
    return parseRoleDefaults(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (err) {
    logError(`role defaults unavailable (${file}): ${err instanceof Error ? err.message : String(err)}`);
    return { orchestrator: {}, executor: {} };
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

/** Launch arguments for an orchestrator of `kind`: the default model, then the effort flag. */
export function orchestratorLaunchArgs(defaults: RoleDefaults, kind: string): string[] {
  const d = defaults.orchestrator[kind as RoleKind];
  if (!d) return [];
  return [...(d.model ? ["--model", d.model] : []), ...effortArgs(kind, d.effort)];
}
