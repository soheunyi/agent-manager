// Configuration loader and validators for M4a read-only remote herdr host inventory.
// Stored outside registry.db (JSON file) so no SQLite schema changes are required.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RemoteHostAssociation, RemoteHostsConfig, RemoteProbeTuning } from "../shared/remoteHosts.ts";

export const DEFAULT_REMOTE_HOSTS_CONFIG_FILE = path.join(os.homedir(), ".config", "agent-manager", "remote-hosts.json");

export const DEFAULT_REMOTE_PROBE_TUNING: Readonly<RemoteProbeTuning> = {
  intervalMs: 180_000,
  timeoutMs: 8_000,
  maxConcurrency: 3,
  baseBackoffMs: 10_000,
  maxBackoffMs: 300_000,
  jitterRatio: 0.2,
  staleAfterMs: 360_000,
};

const HARD_LIMITS = {
  intervalMs: { min: 5_000, max: 600_000 },
  timeoutMs: { min: 1_000, max: 30_000 },
  maxConcurrency: { min: 1, max: 8 },
  baseBackoffMs: { min: 1_000, max: 120_000 },
  maxBackoffMs: { min: 5_000, max: 3_600_000 },
  jitterRatio: { min: 0, max: 0.5 },
  staleAfterMs: { min: 5_000, max: 3_600_000 },
} as const;

export interface LoadedRemoteHostsConfig {
  configured: boolean;
  config: RemoteHostsConfig;
  error: string | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function cleanString(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

function clampNum(v: unknown, fallback: number, min: number, max: number, integer = true): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  const clamped = Math.min(max, Math.max(min, v));
  return integer ? Math.round(clamped) : clamped;
}

/** Rejects SSH option injection (leading `-`), whitespace, control chars, and shell metacharacters. */
export function validateSshTarget(target: string): { ok: true; value: string } | { ok: false; reason: string } {
  const trimmed = target.trim();
  if (!trimmed) return { ok: false, reason: "SSH target is empty" };
  if (trimmed.length > 255) return { ok: false, reason: "SSH target exceeds 255 characters" };
  if (trimmed.startsWith("-")) return { ok: false, reason: "SSH target must not start with '-'" };
  if (/[\x00-\x20\x7f;|&$`'"\\<>]/.test(trimmed)) {
    return { ok: false, reason: "SSH target contains disallowed whitespace or shell characters" };
  }
  return { ok: true, value: trimmed };
}

/** Validates a saved herdr machine ID before passing it as a CLI argument. */
export function validateMachineId(id: string): { ok: true; value: string } | { ok: false; reason: string } {
  const trimmed = id.trim();
  if (!trimmed) return { ok: false, reason: "machine ID is empty" };
  if (trimmed.length > 128) return { ok: false, reason: "machine ID exceeds 128 characters" };
  if (trimmed.startsWith("-")) return { ok: false, reason: "machine ID must not start with '-'" };
  if (/[\x00-\x20\x7f]/.test(trimmed)) return { ok: false, reason: "machine ID contains whitespace or control characters" };
  return { ok: true, value: trimmed };
}

/** Validates a remote herdr session name before passing it to `herdr --session <name> agent list`. */
export function validateHerdrSession(session: string): { ok: true; value: string } | { ok: false; reason: string } {
  const trimmed = session.trim();
  if (!trimmed) return { ok: false, reason: "remote herdr session name is empty" };
  if (trimmed.length > 64) return { ok: false, reason: "remote herdr session name exceeds 64 characters" };
  if (trimmed.startsWith("-")) return { ok: false, reason: "remote herdr session name must not start with '-'" };
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    return { ok: false, reason: "remote herdr session name contains disallowed characters" };
  }
  return { ok: true, value: trimmed };
}

/** Validates an explicit known_hosts path and blocks insecure bypass paths such as /dev/null. */
export function validateKnownHostsFile(filePath: string): { ok: true; value: string } | { ok: false; reason: string } {
  const trimmed = filePath.trim();
  if (!trimmed) return { ok: false, reason: "knownHostsFile is empty" };
  if (/[\x00\r\n]/.test(trimmed)) return { ok: false, reason: "knownHostsFile contains control characters" };
  const lowered = trimmed.toLowerCase();
  if (lowered === "/dev/null" || lowered === "none" || lowered === "nul") {
    return { ok: false, reason: "knownHostsFile cannot bypass host-key verification" };
  }
  return { ok: true, value: trimmed };
}

export function emptyRemoteHostsConfig(): RemoteHostsConfig {
  return {
    designatedHubId: null,
    hosts: [],
    monitorUnassociatedSavedMachines: false,
    polling: { ...DEFAULT_REMOTE_PROBE_TUNING },
  };
}

function parsePolling(raw: unknown): RemoteProbeTuning {
  const p = isObj(raw) ? raw : {};
  const intervalMs = clampNum(p.intervalMs, DEFAULT_REMOTE_PROBE_TUNING.intervalMs, HARD_LIMITS.intervalMs.min, HARD_LIMITS.intervalMs.max);
  const timeoutMs = clampNum(p.timeoutMs, DEFAULT_REMOTE_PROBE_TUNING.timeoutMs, HARD_LIMITS.timeoutMs.min, HARD_LIMITS.timeoutMs.max);
  const maxConcurrency = clampNum(
    p.maxConcurrency,
    DEFAULT_REMOTE_PROBE_TUNING.maxConcurrency,
    HARD_LIMITS.maxConcurrency.min,
    HARD_LIMITS.maxConcurrency.max,
  );
  const baseBackoffMs = clampNum(
    p.baseBackoffMs,
    DEFAULT_REMOTE_PROBE_TUNING.baseBackoffMs,
    HARD_LIMITS.baseBackoffMs.min,
    HARD_LIMITS.baseBackoffMs.max,
  );
  const maxBackoffRaw = clampNum(
    p.maxBackoffMs,
    DEFAULT_REMOTE_PROBE_TUNING.maxBackoffMs,
    HARD_LIMITS.maxBackoffMs.min,
    HARD_LIMITS.maxBackoffMs.max,
  );
  const maxBackoffMs = Math.max(baseBackoffMs, maxBackoffRaw);
  const jitterRatio = clampNum(
    p.jitterRatio,
    DEFAULT_REMOTE_PROBE_TUNING.jitterRatio,
    HARD_LIMITS.jitterRatio.min,
    HARD_LIMITS.jitterRatio.max,
    false,
  );
  const defaultStale = Math.max(intervalMs * 2, DEFAULT_REMOTE_PROBE_TUNING.staleAfterMs);
  const staleAfterMs = clampNum(p.staleAfterMs, defaultStale, HARD_LIMITS.staleAfterMs.min, HARD_LIMITS.staleAfterMs.max);
  return { intervalMs, timeoutMs, maxConcurrency, baseBackoffMs, maxBackoffMs, jitterRatio, staleAfterMs };
}

/** Parses and validates a raw JSON object into a safe `RemoteHostsConfig`. */
export function parseRemoteHostsConfig(raw: unknown): { config: RemoteHostsConfig; error: string | null } {
  if (!isObj(raw)) {
    return { config: emptyRemoteHostsConfig(), error: "remote-hosts config must be a JSON object" };
  }

  const designatedHubId = cleanString(raw.designatedHubId);
  const monitorUnassociatedSavedMachines = raw.monitorUnassociatedSavedMachines === true;
  const polling = parsePolling(raw.polling);

  const hostsById = new Map<string, RemoteHostAssociation>();
  const warnings: string[] = [];
  if (raw.hosts !== undefined && !Array.isArray(raw.hosts)) {
    warnings.push("hosts must be an array");
  } else if (Array.isArray(raw.hosts)) {
    for (const item of raw.hosts) {
      if (!isObj(item)) {
        warnings.push("ignored non-object host entry");
        continue;
      }
      const rawId = cleanString(item.machineId);
      if (!rawId) {
        warnings.push("ignored host entry without machineId");
        continue;
      }
      const idCheck = validateMachineId(rawId);
      if (!idCheck.ok) {
        warnings.push(`ignored invalid machineId "${rawId}": ${idCheck.reason}`);
        continue;
      }
      const wsIds: string[] = [];
      const seenWs = new Set<string>();
      if (Array.isArray(item.workstreamIds)) {
        for (const w of item.workstreamIds) {
          const clean = cleanString(w);
          if (clean && !seenWs.has(clean)) {
            seenWs.add(clean);
            wsIds.push(clean);
          }
        }
      }
      let knownHostsFile: string | null = null;
      if (item.knownHostsFile !== undefined && item.knownHostsFile !== null) {
        const rawPath = cleanString(item.knownHostsFile);
        if (rawPath) {
          const khCheck = validateKnownHostsFile(rawPath);
          if (khCheck.ok) knownHostsFile = khCheck.value;
          else warnings.push(`host ${idCheck.value}: ${khCheck.reason}`);
        }
      }
      const expectedHostKeyFingerprint = cleanString(item.expectedHostKeyFingerprint);
      const labelHint = cleanString(item.labelHint) ?? undefined;
      const monitor = item.monitor === false ? false : true;
      hostsById.set(idCheck.value, {
        machineId: idCheck.value,
        ...(labelHint ? { labelHint } : {}),
        workstreamIds: wsIds,
        expectedHostKeyFingerprint,
        knownHostsFile,
        monitor,
      });
    }
  }

  return {
    config: {
      designatedHubId,
      hosts: [...hostsById.values()],
      monitorUnassociatedSavedMachines,
      polling,
    },
    error: warnings.length > 0 ? warnings.join("; ") : null,
  };
}

/**
 * Reads `~/.config/agent-manager/remote-hosts.json` (or `AM_REMOTE_HOSTS_CONFIG`).
 * A missing file returns `configured: false` so stock servers never run unsolicited SSH probes.
 */
export function loadRemoteHostsConfig(
  file: string = process.env.AM_REMOTE_HOSTS_CONFIG ?? DEFAULT_REMOTE_HOSTS_CONFIG_FILE,
): LoadedRemoteHostsConfig {
  let rawText: string;
  try {
    rawText = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { configured: false, config: emptyRemoteHostsConfig(), error: null };
    }
    return {
      configured: true,
      config: emptyRemoteHostsConfig(),
      error: `could not read ${file}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    const result = parseRemoteHostsConfig(parsed);
    return { configured: true, config: result.config, error: result.error };
  } catch (err) {
    return {
      configured: true,
      config: emptyRemoteHostsConfig(),
      error: `invalid JSON in ${file}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
