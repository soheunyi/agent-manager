// Per-workstream user-configured run roots and host/path validators for M4b experiment logs.
// Arbitrary filesystem paths are never accepted; every registered log source must resolve
// within a user-configured run root on an approved host ("local" or an approved M4a remote host).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RemoteHostsConfig } from "../shared/remoteHosts.ts";
import { EXPERIMENT_LOG_BOUNDS, type ExperimentRunRootView } from "../shared/experimentMetrics.ts";
import { validateMachineId } from "./remoteHostsConfig.ts";

export const DEFAULT_EXPERIMENT_ROOTS_CONFIG_FILE = path.join(
  os.homedir(),
  ".config",
  "agent-manager",
  "experiment-roots.json",
);

export interface ExperimentRunRoot {
  rootId: string;
  workstreamId: string;
  hostId: string;
  path: string;
  label: string;
  enabled: boolean;
}

export interface ExperimentRootsConfig {
  roots: ExperimentRunRoot[];
}

export interface LoadedExperimentRootsConfig {
  configured: boolean;
  config: ExperimentRootsConfig;
  error: string | null;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function cleanString(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Remote experiment log reads ship DISABLED BY DEFAULT and require explicit AM_REMOTE_LOGS_ENABLED=1 opt-in. */
export function isRemoteExperimentLogsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AM_REMOTE_LOGS_ENABLED === "1";
}

export function validateRootId(raw: string): { ok: true; value: string } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "rootId is required" };
  if (trimmed.length > 64) return { ok: false, reason: "rootId exceeds 64 characters" };
  if (trimmed.startsWith("-")) return { ok: false, reason: "rootId must not start with '-'" };
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    return { ok: false, reason: "rootId may contain only letters, digits, '.', '_', and '-'" };
  }
  return { ok: true, value: trimmed };
}

export function validateHostId(raw: string): { ok: true; value: string } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "hostId is required" };
  if (trimmed === "local") return { ok: true, value: "local" };
  return validateMachineId(trimmed);
}

/** Validates an absolute configured run root directory path (never allows `/` or `..` segments). */
export function validateRootPath(raw: string): { ok: true; value: string } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "root path is required" };
  if (trimmed.includes("\0") || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, reason: "root path contains NUL or control characters" };
  }
  if (trimmed.includes("\\")) {
    return { ok: false, reason: "root path must use POSIX '/' separators" };
  }
  if (!trimmed.startsWith("/")) {
    return { ok: false, reason: "root path must be an absolute path" };
  }
  const rawSegments = trimmed.split("/");
  for (const seg of rawSegments) {
    if (seg === ".." || seg === ".") {
      return { ok: false, reason: "root path must not contain '.' or '..' segments" };
    }
  }
  const normalized = path.posix.normalize(trimmed).replace(/\/+$/, "");
  if (!normalized || normalized === "/") {
    return { ok: false, reason: "root path cannot be '/'" };
  }
  return { ok: true, value: normalized };
}

/**
 * Validates a relative log path inside a configured run root.
 * Rejects absolute paths, drive prefixes, backslashes, NUL/control bytes, and `.` / `..` traversal.
 */
export function validateRelativeLogPath(
  raw: unknown,
): { ok: true; value: string; segments: string[] } | { ok: false; reason: string } {
  if (typeof raw !== "string") {
    return { ok: false, reason: "relPath must be a string" };
  }
  if (raw.includes("\0") || /[\x00-\x1f\x7f]/.test(raw)) {
    return { ok: false, reason: "relPath contains NUL or control characters" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: "relPath is required" };
  }
  if (trimmed.length > EXPERIMENT_LOG_BOUNDS.maxRelPathLength) {
    return { ok: false, reason: `relPath exceeds ${EXPERIMENT_LOG_BOUNDS.maxRelPathLength} characters` };
  }
  if (trimmed.includes("\\")) {
    return { ok: false, reason: "relPath must use '/' separators (backslashes are rejected)" };
  }
  if (trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) {
    return { ok: false, reason: "relPath must be a relative path inside the configured run root" };
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg) {
      return { ok: false, reason: "relPath must not contain empty path segments or trailing '/'" };
    }
    if (seg === "." || seg === "..") {
      return { ok: false, reason: "relPath must not contain '.' or '..' path traversal segments" };
    }
  }
  return { ok: true, value: segments.join("/"), segments };
}

/** Verifies that `hostId` is `"local"` or an approved M4a remote host associated with `workstreamId`. */
export function isApprovedHostForWorkstream(
  hostId: string,
  workstreamId: string,
  remoteHostsConfig?: RemoteHostsConfig | null,
): { ok: true } | { ok: false; reason: string } {
  const idCheck = validateHostId(hostId);
  if (!idCheck.ok) return idCheck;
  if (idCheck.value === "local") return { ok: true };

  if (!remoteHostsConfig) {
    return { ok: false, reason: `remote host "${idCheck.value}" is not approved (remote hosts config unavailable)` };
  }
  const host = remoteHostsConfig.hosts.find((h) => h.machineId === idCheck.value);
  if (!host) {
    return { ok: false, reason: `remote host "${idCheck.value}" is not in the approved M4a remote hosts configuration` };
  }
  if (host.monitor === false) {
    return { ok: false, reason: `remote host "${idCheck.value}" is disabled in remote hosts configuration` };
  }
  if (!host.workstreamIds.includes(workstreamId)) {
    return {
      ok: false,
      reason: `remote host "${idCheck.value}" is not associated with workstream "${workstreamId}"`,
    };
  }
  return { ok: true };
}

export function emptyExperimentRootsConfig(): ExperimentRootsConfig {
  return { roots: [] };
}

export function findConfiguredRoot(
  config: ExperimentRootsConfig,
  workstreamId: string,
  rootId: string,
  hostId?: string,
): { ok: true; root: ExperimentRunRoot } | { ok: false; reason: string } {
  const root = config.roots.find((r) => r.workstreamId === workstreamId && r.rootId === rootId);
  if (!root) {
    return {
      ok: false,
      reason: `run root "${rootId}" is not configured for workstream "${workstreamId}"`,
    };
  }
  if (!root.enabled) {
    return {
      ok: false,
      reason: `run root "${rootId}" is disabled for workstream "${workstreamId}"`,
    };
  }
  if (hostId !== undefined && root.hostId !== hostId) {
    return {
      ok: false,
      reason: `run root "${rootId}" is configured for host "${root.hostId}", not "${hostId}"`,
    };
  }
  return { ok: true, root };
}

export function listWorkstreamRootViews(
  config: ExperimentRootsConfig,
  workstreamId: string,
): ExperimentRunRootView[] {
  return config.roots
    .filter((r) => r.workstreamId === workstreamId)
    .map((r) => ({
      rootId: r.rootId,
      workstreamId: r.workstreamId,
      hostId: r.hostId,
      label: r.label,
      enabled: r.enabled,
    }));
}

export function parseExperimentRootsConfig(
  raw: unknown,
): { config: ExperimentRootsConfig; error: string | null } {
  if (!isObj(raw)) {
    return { config: emptyExperimentRootsConfig(), error: "experiment-roots config must be a JSON object" };
  }
  const warnings: string[] = [];
  const rootsByKey = new Map<string, ExperimentRunRoot>();

  if (raw.roots !== undefined && !Array.isArray(raw.roots)) {
    warnings.push("roots must be an array");
  } else if (Array.isArray(raw.roots)) {
    for (const item of raw.roots) {
      if (!isObj(item)) {
        warnings.push("ignored non-object root entry");
        continue;
      }
      const rawRootId = cleanString(item.rootId);
      const rawWsId = cleanString(item.workstreamId);
      const rawHostId = cleanString(item.hostId) ?? "local";
      const rawPath = cleanString(item.path);
      if (!rawRootId || !rawWsId || !rawPath) {
        warnings.push("ignored root entry missing rootId, workstreamId, or path");
        continue;
      }
      const rootIdCheck = validateRootId(rawRootId);
      if (!rootIdCheck.ok) {
        warnings.push(`ignored root "${rawRootId}": ${rootIdCheck.reason}`);
        continue;
      }
      const hostIdCheck = validateHostId(rawHostId);
      if (!hostIdCheck.ok) {
        warnings.push(`ignored root "${rawRootId}": ${hostIdCheck.reason}`);
        continue;
      }
      const pathCheck = validateRootPath(rawPath);
      if (!pathCheck.ok) {
        warnings.push(`ignored root "${rawRootId}": ${pathCheck.reason}`);
        continue;
      }
      const rawLabel = cleanString(item.label) ?? rootIdCheck.value;
      const label =
        rawLabel.length > EXPERIMENT_LOG_BOUNDS.maxLabelLength
          ? rawLabel.slice(0, EXPERIMENT_LOG_BOUNDS.maxLabelLength)
          : rawLabel;
      const enabled = item.enabled === false ? false : true;
      rootsByKey.set(`${rawWsId}\0${rootIdCheck.value}`, {
        rootId: rootIdCheck.value,
        workstreamId: rawWsId,
        hostId: hostIdCheck.value,
        path: pathCheck.value,
        label,
        enabled,
      });
    }
  }

  return {
    config: { roots: [...rootsByKey.values()] },
    error: warnings.length > 0 ? warnings.join("; ") : null,
  };
}

/**
 * Reads `~/.config/agent-manager/experiment-roots.json` (or `AM_EXPERIMENT_ROOTS_CONFIG`).
 * A missing file returns `configured: false` with an empty roots list (never opens arbitrary paths).
 */
export function loadExperimentRootsConfig(
  file: string = process.env.AM_EXPERIMENT_ROOTS_CONFIG ?? DEFAULT_EXPERIMENT_ROOTS_CONFIG_FILE,
): LoadedExperimentRootsConfig {
  let rawText: string;
  try {
    rawText = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { configured: false, config: emptyExperimentRootsConfig(), error: null };
    }
    return {
      configured: true,
      config: emptyExperimentRootsConfig(),
      error: `could not read ${file}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    const result = parseExperimentRootsConfig(parsed);
    return { configured: true, config: result.config, error: result.error };
  } catch (err) {
    return {
      configured: true,
      config: emptyExperimentRootsConfig(),
      error: `invalid JSON in ${file}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
