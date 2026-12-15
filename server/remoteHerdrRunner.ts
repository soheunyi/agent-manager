// Noninteractive command runner, payload parsers, host-key verifier, and error classifier
// for M4a read-only remote herdr inventory probing.
// Never uses shell interpolation, never prompts interactively, and enforces strict
// noninteractive known_hosts + host-key pinning on the exact SSH connection that enumerates.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AgentStatus,
  RemoteFailureCategory,
  RemoteHostReachability,
  SavedHerdrMachine,
} from "../shared/types.ts";
import {
  validateHerdrSession,
  validateKnownHostsFile,
  validateMachineId,
  validateSshTarget,
} from "./remoteHostsConfig.ts";

const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const ALLOWED_STATUSES = new Set<AgentStatus>(["idle", "working", "blocked", "done", "unknown", "active", "recent", "stopped"]);

/** Raw agent record parsed from a complete remote `herdr agent list` response. */
export interface RemoteRawAgent {
  pane_id: string;
  workspace_id: string;
  tab_id: string;
  terminal_id?: string | null;
  agent: string | null;
  agent_status: AgentStatus;
  cwd?: string | null;
  foreground_cwd?: string | null;
  focused: boolean;
  name?: string | null;
  title?: string | null;
  terminal_title_stripped?: string | null;
  agent_session?: { value: string } | null;
}

export interface HostKeyCheckResult {
  status: "verified" | "unverified" | "changed" | "error";
  fingerprints: string[];
  error: string | null;
  /** False when the transport cannot enforce the requested noninteractive known_hosts/pin policy. */
  policyEnforceable?: boolean;
}

export type RemoteAgentListResult =
  | {
      ok: true;
      complete: true;
      agents: RemoteRawAgent[];
      /** Explicitly false only when a runner reports policy enforcement could not be guaranteed. */
      policyEnforced?: boolean;
    }
  | {
      ok: false;
      complete: false;
      failureCategory: RemoteFailureCategory;
      reachability: RemoteHostReachability;
      error: string;
      /** True when the local herdr client reports the machine ID is no longer saved. */
      machineUnknown?: boolean;
      /** True when the error is ambiguous and a policy-enforcing status check may refine it. */
      needsStatusCheck?: boolean;
      /** Explicitly false when the runner could not enforce host-key/known_hosts policy. */
      policyEnforced?: boolean;
    };

export interface MachineStatusCheckResult {
  ok: boolean;
  reachability: RemoteHostReachability | null;
  failureCategory: RemoteFailureCategory | null;
  error: string | null;
  machineUnknown?: boolean;
  policyEnforced?: boolean;
}

/** Pluggable transport interface so tests use deterministic fake runners without real SSH hosts. */
export interface RemoteProbeRunner {
  listSavedMachines(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<SavedHerdrMachine[]>;
  verifyHostKey(
    machine: SavedHerdrMachine,
    opts: {
      knownHostsFile?: string | null;
      pinnedFingerprint?: string | null;
      timeoutMs: number;
      signal?: AbortSignal;
    },
  ): Promise<HostKeyCheckResult>;
  listRemoteAgents(
    machine: SavedHerdrMachine,
    opts: {
      knownHostsFile?: string | null;
      pinnedFingerprint?: string | null;
      timeoutMs: number;
      signal?: AbortSignal;
    },
  ): Promise<RemoteAgentListResult>;
  checkMachineStatus?(
    machine: SavedHerdrMachine,
    opts: {
      knownHostsFile?: string | null;
      pinnedFingerprint?: string | null;
      timeoutMs: number;
      signal?: AbortSignal;
    },
  ): Promise<MachineStatusCheckResult>;
}

export interface HerdrRemoteRunnerOptions {
  herdrBin?: string;
  sshBin?: string;
  sshKeygenBin?: string;
  sshControlDir?: string;
}

export const DEFAULT_SSH_CONTROL_DIR = path.join(os.homedir(), ".config", "agent-manager", "ssh");
export const SSH_CONTROL_PERSIST = "10m";
/** `sockaddr_un.sun_path` is 104 bytes on macOS (103 + NUL) and 108 on Linux (107 + NUL). */
export const MAX_UNIX_SOCKET_PATH_BYTES = process.platform === "darwin" ? 103 : 107;
/** OpenSSH `muxserver_listen` creates a temporary socket (`%s.XXXXXXXXXXX` / `%s.%016llx`) before renaming. */
export const OPENSSH_CONTROL_TMP_RESERVE_BYTES = 17;

/** Parsed key line from `ssh-keygen -F <host> [-f <knownHostsFile>]`. */
export interface KnownHostsKeyEntry {
  rawLine: string;
  marker: "@revoked" | "@cert-authority" | null;
  hostPattern: string;
  keyType: string;
  keyBlob: string;
  fingerprint: string;
}

/** Builds a strictly noninteractive environment so SSH/herdr never blocks on interactive prompts. */
export function noninteractiveSshEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.SSH_ASKPASS;
  env.SSH_ASKPASS_REQUIRE = "never";
  env.DISPLAY = "";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

/** Command arguments for `herdr machine list --json`. */
export function buildMachineListArgs(): string[] {
  return ["machine", "list", "--json"];
}

/** Command arguments for `herdr --machine <id> agent list` (reference helper). */
export function buildRemoteAgentListArgs(machineId: string): string[] {
  const valid = validateMachineId(machineId);
  if (!valid.ok) throw new Error(valid.reason);
  return ["--machine", valid.value, "agent", "list"];
}

/** Command arguments for `herdr machine status <id> --json`. */
export function buildMachineStatusArgs(machineId: string): string[] {
  const valid = validateMachineId(machineId);
  if (!valid.ok) throw new Error(valid.reason);
  return ["machine", "status", valid.value, "--json"];
}

/** Command arguments for local read-only `ssh-keygen -F <host> -l [-f <knownHostsFile>]`. */
export function buildHostKeyLookupArgs(hostLookup: string, knownHostsFile?: string | null): string[] {
  const args = ["-F", hostLookup, "-l"];
  if (knownHostsFile) {
    const check = validateKnownHostsFile(knownHostsFile);
    if (!check.ok) throw new Error(check.reason);
    args.push("-f", check.value);
  }
  return args;
}

/** Command arguments for local read-only `ssh-keygen -F <host> [-f <knownHostsFile>]` returning raw key lines. */
export function buildKnownHostsRawLookupArgs(hostLookup: string, knownHostsFile?: string | null): string[] {
  const args = ["-F", hostLookup];
  if (knownHostsFile) {
    const check = validateKnownHostsFile(knownHostsFile);
    if (!check.ok) throw new Error(check.reason);
    args.push("-f", check.value);
  }
  return args;
}

/** Command arguments for local-only `ssh -G` config resolution (never opens a network socket). */
export function buildSshResolveArgs(target: string): string[] {
  const valid = validateSshTarget(target);
  if (!valid.ok) throw new Error(valid.reason);
  return ["-G", "--", valid.value];
}

export interface ResolvedSshDestination {
  target: string;
  hostname: string;
  port: number | null;
  user: string | null;
  proxyJump: string | null;
  proxyCommand: string | null;
  identityFiles: string[];
}

export interface ControlSocketPathInput {
  controlDir?: string;
  destination: ResolvedSshDestination | string;
  pinnedFingerprint: string;
  matchedKeyMaterial?: string[];
}

/** Validates an explicit SSH ControlPath (non-empty, safe characters, within Unix `sun_path` limit). */
export function validateSshControlPath(controlPath: string): { ok: true; value: string } | { ok: false; reason: string } {
  const trimmed = controlPath.trim();
  if (!trimmed) return { ok: false, reason: "SSH ControlPath is empty" };
  if (/[\x00\r\n]/.test(trimmed)) return { ok: false, reason: "SSH ControlPath contains control characters" };
  const lowered = trimmed.toLowerCase();
  if (lowered === "none" || lowered === "/dev/null") {
    return { ok: false, reason: "SSH ControlPath cannot be disabled or /dev/null" };
  }
  const bytes = Buffer.byteLength(trimmed, "utf8");
  if (bytes > MAX_UNIX_SOCKET_PATH_BYTES) {
    return {
      ok: false,
      reason: `SSH ControlPath exceeds Unix socket limit (${bytes} > ${MAX_UNIX_SOCKET_PATH_BYTES} bytes): ${trimmed}`,
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Ensures the Agent Manager private SSH ControlPath directory exists, is owned by the current user,
 * is not a symlink, and has strict `0700` permissions.
 */
export function ensurePrivateSshControlDir(controlDir: string = DEFAULT_SSH_CONTROL_DIR): string {
  const trimmed = controlDir.trim();
  if (!trimmed || /[\x00\r\n]/.test(trimmed)) {
    throw new Error("invalid SSH ControlPath directory");
  }
  const resolved = path.resolve(trimmed);
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink()) {
    throw new Error(`refusing symlink SSH ControlPath directory: ${resolved}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`SSH ControlPath path is not a directory: ${resolved}`);
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(`refusing SSH ControlPath directory not owned by current user: ${resolved}`);
  }
  if ((st.mode & 0o777) !== 0o700) {
    fs.chmodSync(resolved, 0o700);
    const verified = fs.lstatSync(resolved);
    if ((verified.mode & 0o777) !== 0o700) {
      throw new Error(`failed to enforce 0700 permissions on SSH ControlPath directory: ${resolved}`);
    }
  }
  return resolved;
}

const BASE32_LOWER_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function digestLowerBase32(input: string, length: number): string {
  const bytes = crypto.createHash("sha256").update(input).digest();
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < length) {
      bits -= 5;
      out += BASE32_LOWER_ALPHABET[(buffer >>> bits) & 0x1f]!;
    }
    if (out.length >= length) break;
  }
  return out;
}

/**
 * Computes a compact, Agent Manager-exclusive ControlPath (`cm-<pin>-<dest>`) scoped to both
 * the pinned host-key trust identity and the resolved SSH destination/route.
 * Using fixed-length lowercase base32 digests (22-char filename: 40-bit pin + 50-bit route) keeps
 * the path well under macOS's 104-byte `sun_path` limit (including OpenSSH's temp bind suffix)
 * while avoiding APFS case-folding collisions.
 */
export function buildControlSocketPath(input: ControlSocketPathInput): string {
  const dir = (input.controlDir ?? DEFAULT_SSH_CONTROL_DIR).trim();
  if (!dir || /[\x00\r\n]/.test(dir)) {
    throw new Error("invalid SSH ControlPath directory");
  }
  const pinSeed = JSON.stringify({
    fp: input.pinnedFingerprint,
    keys: [...(input.matchedKeyMaterial ?? [])].sort(),
  });
  const destSeed =
    typeof input.destination === "string"
      ? JSON.stringify({ target: input.destination })
      : JSON.stringify({
          target: input.destination.target,
          hostname: input.destination.hostname,
          port: input.destination.port,
          user: input.destination.user,
          proxyJump: input.destination.proxyJump,
          proxyCommand: input.destination.proxyCommand,
          identityFiles: input.destination.identityFiles,
        });
  const pinHash = digestLowerBase32(pinSeed, 8);
  const destHash = digestLowerBase32(destSeed, 10);
  const socketPath = path.join(dir, `cm-${pinHash}-${destHash}`);
  const check = validateSshControlPath(socketPath);
  if (!check.ok) throw new Error(check.reason);
  return check.value;
}

/**
 * Builds strict noninteractive OpenSSH arguments for read-only `herdr agent list` enumeration.
 * CLI `-o` options take highest precedence in OpenSSH, overriding any lax `~/.ssh/config` directives
 * (`StrictHostKeyChecking no`, `UserKnownHostsFile /dev/null`, `ControlMaster no`, `ControlPath`, etc.)
 * while enabling private, pin-and-destination-scoped connection multiplexing (`ControlMaster=auto`,
 * `ControlPersist=10m`) exclusive to Agent Manager.
 */
export function buildPinnedSshArgs(
  target: string,
  pinnedKnownHostsFile: string,
  timeoutMs: number,
  remoteSession = "default",
  controlPath?: string,
): string[] {
  const targetCheck = validateSshTarget(target);
  if (!targetCheck.ok) throw new Error(targetCheck.reason);
  const khCheck = validateKnownHostsFile(pinnedKnownHostsFile);
  if (!khCheck.ok) throw new Error(khCheck.reason);
  const sessionCheck = validateHerdrSession(remoteSession || "default");
  if (!sessionCheck.ok) throw new Error(sessionCheck.reason);
  const effectiveControlPath =
    controlPath !== undefined
      ? validateSshControlPath(controlPath)
      : {
          ok: true as const,
          value: buildControlSocketPath({
            destination: targetCheck.value,
            pinnedFingerprint: khCheck.value,
          }),
        };
  if (!effectiveControlPath.ok) throw new Error(effectiveControlPath.reason);

  const connectTimeoutSec = Math.max(1, Math.min(30, Math.ceil(timeoutMs / 1000)));
  const remoteCmd =
    sessionCheck.value === "default"
      ? ["herdr", "agent", "list"]
      : ["herdr", "--session", sessionCheck.value, "agent", "list"];

  return [
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "PasswordAuthentication=no",
    "-o",
    "KbdInteractiveAuthentication=no",
    "-o",
    `UserKnownHostsFile=${khCheck.value}`,
    "-o",
    "GlobalKnownHostsFile=none",
    "-o",
    "KnownHostsCommand=none",
    "-o",
    "VerifyHostKeyDNS=no",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "ControlMaster=auto",
    "-o",
    `ControlPersist=${SSH_CONTROL_PERSIST}`,
    "-o",
    `ControlPath=${effectiveControlPath.value}`,
    "-o",
    "ForwardAgent=no",
    "-o",
    "ForwardX11=no",
    "-o",
    "RequestTTY=no",
    "-o",
    `ConnectTimeout=${connectTimeoutSec}`,
    "--",
    targetCheck.value,
    ...remoteCmd,
  ];
}

export interface ParsedSshTarget {
  user: string | null;
  host: string;
  port: number | null;
}

/** Parses `user@host`, `host`, `[host]:port`, `user@[host]:port`, or `ssh://user@host:port`. */
export function parseSshTarget(target: string): ParsedSshTarget | null {
  const valid = validateSshTarget(target);
  if (!valid.ok) return null;
  let rest = valid.value;
  if (rest.startsWith("ssh://")) {
    rest = rest.slice("ssh://".length);
    const slash = rest.indexOf("/");
    if (slash !== -1) rest = rest.slice(0, slash);
  }
  let user: string | null = null;
  const at = rest.lastIndexOf("@");
  if (at !== -1) {
    user = rest.slice(0, at) || null;
    rest = rest.slice(at + 1);
  }
  if (!rest) return null;
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest);
  if (bracketed) {
    const port = bracketed[2] ? Number(bracketed[2]) : null;
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) return null;
    return { user, host: bracketed[1]!, port };
  }
  const colonIdx = rest.lastIndexOf(":");
  if (colonIdx !== -1 && rest.indexOf(":") === colonIdx) {
    const host = rest.slice(0, colonIdx);
    const port = Number(rest.slice(colonIdx + 1));
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { user, host, port };
  }
  return { user, host: rest, port: null };
}

/** Formats a host + optional port as expected by `ssh-keygen -F` (`[host]:port` for non-22 ports). */
export function formatKnownHostsLookup(host: string, port: number | null): string {
  return port !== null && port !== 22 ? `[${host}]:${port}` : host;
}

/** Computes an OpenSSH `SHA256:...` fingerprint from a base64-encoded public key blob. */
export function computeSshKeySha256Fingerprint(base64KeyBlob: string): string | null {
  const trimmed = base64KeyBlob.trim();
  if (!trimmed || !/^[A-Za-z0-9+/]+=*$/.test(trimmed)) return null;
  const raw = Buffer.from(trimmed, "base64");
  if (raw.length < 16) return null;
  const digest = crypto.createHash("sha256").update(raw).digest("base64").replace(/=+$/, "");
  return `SHA256:${digest}`;
}

/** Parses raw `ssh-keygen -F <host>` output into normalized key entries with exact SHA256 fingerprints. */
export function parseKnownHostsEntries(stdout: string): KnownHostsKeyEntry[] {
  const entries: KnownHostsKeyEntry[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    let idx = 0;
    let marker: KnownHostsKeyEntry["marker"] = null;
    if (parts[0] === "@revoked" || parts[0] === "@cert-authority") {
      marker = parts[0];
      idx = 1;
    }
    const hostPattern = parts[idx];
    const keyType = parts[idx + 1];
    const keyBlob = parts[idx + 2];
    if (!hostPattern || !keyType || !keyBlob) continue;
    const fingerprint = computeSshKeySha256Fingerprint(keyBlob);
    if (!fingerprint) continue;
    const dedupeKey = `${marker ?? ""}|${hostPattern}|${keyType}|${fingerprint}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    entries.push({ rawLine: line, marker, hostPattern, keyType, keyBlob, fingerprint });
  }
  return entries;
}

/**
 * Selects only non-revoked, non-CA host-key lines matching `pinnedFingerprint` (or all valid host-key
 * lines when `pinnedFingerprint` is null). Revoked keys are always excluded and flagged.
 */
export function selectPinnedKnownHostsEntries(
  entries: readonly KnownHostsKeyEntry[],
  pinnedFingerprint: string | null,
): {
  validEntries: KnownHostsKeyEntry[];
  matchedEntries: KnownHostsKeyEntry[];
  observedFingerprints: string[];
  revokedFingerprints: string[];
} {
  const revokedFingerprints = [...new Set(entries.filter((e) => e.marker === "@revoked").map((e) => e.fingerprint))];
  const revokedSet = new Set(revokedFingerprints);
  const validEntries = entries.filter((e) => e.marker === null && !revokedSet.has(e.fingerprint));
  const observedFingerprints = [...new Set(validEntries.map((e) => e.fingerprint))];
  const matchedEntries = pinnedFingerprint
    ? validEntries.filter((e) => e.fingerprint === pinnedFingerprint)
    : validEntries;
  return { validEntries, matchedEntries, observedFingerprints, revokedFingerprints };
}

/** Extracts unique `SHA256:...` / `MD5:...` fingerprints from `ssh-keygen -F <host> -l` output. */
export function parseKnownHostsFingerprints(stdout: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /\b((?:SHA256|MD5):[A-Za-z0-9+/=:_-]+)\b/.exec(line);
    if (match && !seen.has(match[1]!)) {
      seen.add(match[1]!);
      out.push(match[1]!);
    }
  }
  return out;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Parses `herdr machine list --json` output into normalized `SavedHerdrMachine` rows. */
export function parseSavedMachinesJson(rawStdout: string): SavedHerdrMachine[] {
  const parsed: unknown = JSON.parse(rawStdout);
  const list = Array.isArray(parsed)
    ? parsed
    : isObj(parsed) && Array.isArray(parsed.machines)
      ? parsed.machines
      : isObj(parsed) && isObj(parsed.result) && Array.isArray(parsed.result.machines)
        ? parsed.result.machines
        : null;
  if (!list) throw new Error("herdr machine list returned an unexpected JSON shape");

  const out: SavedHerdrMachine[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (!isObj(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const target = typeof entry.target === "string" ? entry.target.trim() : "";
    if (!id || !target || seen.has(id)) continue;
    seen.add(id);
    const label = typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : target;
    const session = typeof entry.session === "string" && entry.session.trim() ? entry.session.trim() : "default";
    const enabled = entry.enabled !== false;
    const selected = entry.selected === true;
    out.push({ id, label, target, session, enabled, selected });
  }
  return out;
}

function normalizeStatus(raw: unknown): AgentStatus {
  if (typeof raw === "string" && ALLOWED_STATUSES.has(raw as AgentStatus)) return raw as AgentStatus;
  return "unknown";
}

function parseRawAgent(item: unknown): RemoteRawAgent | null {
  if (!isObj(item)) return null;
  if (typeof item.pane_id !== "string" || item.pane_id.trim() === "") return null;
  const workspaceId = typeof item.workspace_id === "string" ? item.workspace_id : "";
  const tabId = typeof item.tab_id === "string" ? item.tab_id : "";
  const sessionObj = isObj(item.agent_session) && typeof item.agent_session.value === "string"
    ? { value: item.agent_session.value }
    : null;
  return {
    pane_id: item.pane_id,
    workspace_id: workspaceId,
    tab_id: tabId,
    terminal_id: typeof item.terminal_id === "string" ? item.terminal_id : null,
    agent: typeof item.agent === "string" ? item.agent : null,
    agent_status: normalizeStatus(item.agent_status),
    cwd: typeof item.cwd === "string" ? item.cwd : null,
    foreground_cwd: typeof item.foreground_cwd === "string" ? item.foreground_cwd : null,
    focused: item.focused === true,
    name: typeof item.name === "string" ? item.name : null,
    title: typeof item.title === "string" ? item.title : null,
    terminal_title_stripped: typeof item.terminal_title_stripped === "string" ? item.terminal_title_stripped : null,
    agent_session: sessionObj,
  };
}

/**
 * Strictly parses remote `herdr agent list` JSON output.
 * Any truncated JSON, explicit partial flag, missing `agents` array, or malformed item
 * fails as `partial_enumeration` / `parse_error` so cached stale rows are retained.
 */
export function parseRemoteAgentListPayload(rawStdout: string): RemoteAgentListResult {
  const text = rawStdout.trim();
  if (!text) {
    return {
      ok: false,
      complete: false,
      failureCategory: "partial_enumeration",
      reachability: "ssh_reachable_herdr_unavailable",
      error: "remote herdr agent list returned empty output",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      complete: false,
      failureCategory: "partial_enumeration",
      reachability: "ssh_reachable_herdr_unavailable",
      error: `incomplete or malformed JSON from remote herdr: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (isObj(parsed) && parsed.error) {
    const errObj = isObj(parsed.error) ? parsed.error : null;
    const msg = errObj
      ? `${typeof errObj.code === "string" ? `${errObj.code}: ` : ""}${typeof errObj.message === "string" ? errObj.message : JSON.stringify(errObj)}`
      : String(parsed.error);
    const classified = classifyRemoteError(msg);
    return {
      ok: false,
      complete: false,
      failureCategory: classified.failureCategory,
      reachability: classified.reachability,
      error: msg,
      machineUnknown: classified.machineUnknown,
    };
  }

  if (isObj(parsed) && (parsed.partial === true || parsed.truncated === true || parsed.complete === false)) {
    return {
      ok: false,
      complete: false,
      failureCategory: "partial_enumeration",
      reachability: "ssh_reachable_herdr_unavailable",
      error: "remote herdr reported an incomplete enumeration",
    };
  }

  let rawList: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (isObj(parsed) && Array.isArray(parsed.agents)) {
    rawList = parsed.agents;
  } else if (isObj(parsed) && isObj(parsed.result)) {
    if (parsed.result.partial === true || parsed.result.truncated === true || parsed.result.complete === false) {
      return {
        ok: false,
        complete: false,
        failureCategory: "partial_enumeration",
        reachability: "ssh_reachable_herdr_unavailable",
        error: "remote herdr result reported an incomplete enumeration",
      };
    }
    if (Array.isArray(parsed.result.agents)) rawList = parsed.result.agents;
  }

  if (!rawList) {
    return {
      ok: false,
      complete: false,
      failureCategory: "parse_error",
      reachability: "ssh_reachable_herdr_unavailable",
      error: "remote herdr response is missing an agents array",
    };
  }

  const agents: RemoteRawAgent[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const parsedItem = parseRawAgent(rawList[i]);
    if (!parsedItem) {
      return {
        ok: false,
        complete: false,
        failureCategory: "partial_enumeration",
        reachability: "ssh_reachable_herdr_unavailable",
        error: `malformed agent record at index ${i} (missing pane_id)`,
      };
    }
    agents.push(parsedItem);
  }

  return { ok: true, complete: true, agents };
}

export interface ClassifiedRemoteError {
  failureCategory: RemoteFailureCategory;
  reachability: RemoteHostReachability;
  machineUnknown: boolean;
  ambiguous: boolean;
}

/** Classifies SSH / herdr error text into honest M4a reachability and failure categories (never `down_confirmed`). */
export function classifyRemoteError(errorText: string): ClassifiedRemoteError {
  const text = errorText.trim();
  const machineUnknown = /unknown machine\b/i.test(text);

  if (
    /REMOTE HOST IDENTIFICATION HAS CHANGED|Offending .* key in|POSSIBLE DNS SPOOFING|host key (?:has )?changed|host key mismatch/i.test(
      text,
    )
  ) {
    return { failureCategory: "host_key_changed", reachability: "host_key_error", machineUnknown, ambiguous: false };
  }
  if (
    /Host key verification failed|authenticity of host .* can't be established|Are you sure you want to continue connecting|not found in known_hosts|host key unverified/i.test(
      text,
    )
  ) {
    return { failureCategory: "host_key_unverified", reachability: "host_key_error", machineUnknown, ambiguous: false };
  }
  if (
    /Permission denied|authentication failed|publickey|password|passphrase|BatchMode|herdr machine reconnect|auth(?:entication)? required|needs? reconnect/i.test(
      text,
    )
  ) {
    return { failureCategory: "auth_required", reachability: "auth_failed", machineUnknown, ambiguous: false };
  }
  if (
    /incompatible|protocol (?:mismatch|version)|unsupported (?:protocol|api)|machine api forwarding/i.test(text)
  ) {
    return {
      failureCategory: "herdr_incompatible",
      reachability: "ssh_reachable_herdr_unavailable",
      machineUnknown,
      ambiguous: false,
    };
  }
  if (
    /ssh_reachable_herdr_unavailable|herdr.*(?:not running|unavailable|not found|command not found|socket)|remote (?:herdr )?server.*(?:not running|unavailable|not ready|stopped)|herdr\.sock|server_unavailable|socket_not_found|session_not_found|no running (?:herdr )?server/i.test(
      text,
    )
  ) {
    return {
      failureCategory: "ssh_reachable_herdr_unavailable",
      reachability: "ssh_reachable_herdr_unavailable",
      machineUnknown,
      ambiguous: false,
    };
  }
  if (/timed? ?out|ETIMEDOUT|operation timed out|AbortError|probe aborted/i.test(text)) {
    return { failureCategory: "timeout", reachability: "transport_unreachable", machineUnknown, ambiguous: false };
  }
  if (
    /Could not resolve hostname|No route to host|Network is unreachable|Connection refused|Connection reset|Connection closed|Broken pipe|kex_exchange_identification|Host is down|EHOSTUNREACH|ENETUNREACH|ECONNREFUSED|ECONNRESET|transport_unreachable/i.test(
      text,
    )
  ) {
    return {
      failureCategory: "transport_unreachable",
      reachability: "transport_unreachable",
      machineUnknown,
      ambiguous: false,
    };
  }

  return {
    failureCategory: "probe_error",
    reachability: "transport_unreachable",
    machineUnknown,
    ambiguous: true,
  };
}

/** Parses `herdr machine status <id> --json` output into a refined reachability classification. */
export function parseMachineStatusJson(rawStdout: string, machineId: string): MachineStatusCheckResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdout);
  } catch (err) {
    return {
      ok: false,
      reachability: null,
      failureCategory: "parse_error",
      error: `could not parse herdr machine status: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const entry = Array.isArray(parsed)
    ? (parsed.find((x) => isObj(x) && x.id === machineId) ?? parsed[0])
    : parsed;
  if (!isObj(entry)) {
    return { ok: false, reachability: null, failureCategory: null, error: "empty machine status response" };
  }
  const detailParts = [
    typeof entry.status === "string" ? entry.status : "",
    typeof entry.state === "string" ? entry.state : "",
    typeof entry.code === "string" ? entry.code : "",
    typeof entry.reason === "string" ? entry.reason : "",
    typeof entry.error === "string" ? entry.error : "",
    typeof entry.detail === "string" ? entry.detail : "",
    typeof entry.message === "string" ? entry.message : "",
  ].filter(Boolean);
  const combined = detailParts.join(" — ");

  const sshReachable = entry.ssh_reachable === true || entry.ssh_ok === true || entry.transport_ok === true;
  const serverReachable = entry.server_reachable === true || entry.server_ok === true || entry.herdr_ok === true || entry.ok === true;
  if (sshReachable && !serverReachable) {
    return {
      ok: false,
      reachability: "ssh_reachable_herdr_unavailable",
      failureCategory: /incompatible|protocol/i.test(combined) ? "herdr_incompatible" : "ssh_reachable_herdr_unavailable",
      error: combined || "SSH reachable, but remote herdr server is unavailable",
    };
  }
  if (combined) {
    const classified = classifyRemoteError(combined);
    if (!classified.ambiguous || entry.ok === false || entry.reachable === false) {
      return {
        ok: false,
        reachability: classified.reachability,
        failureCategory: classified.failureCategory,
        error: combined,
        machineUnknown: classified.machineUnknown,
      };
    }
  }
  return { ok: serverReachable, reachability: serverReachable ? "online" : null, failureCategory: null, error: combined || null };
}

interface ExecResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  errorMessage: string;
}

function execCommand(
  command: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = execFile(
      command,
      args,
      {
        cwd: os.tmpdir(),
        env: noninteractiveSshEnv(),
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        signal,
      },
      (err, stdout, stderr) => {
        const outStr = String(stdout ?? "");
        const errStr = String(stderr ?? "");
        if (!err) {
          resolve({ ok: true, exitCode: 0, stdout: outStr, stderr: errStr, timedOut: false, errorMessage: "" });
          return;
        }
        const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: string | number };
        const exitCode = typeof e.code === "number" ? e.code : null;
        const timedOut = e.code === "ABORT_ERR" || e.code === "ETIMEDOUT" || Boolean(e.killed && e.signal === "SIGTERM");
        const msg = [e.code === "ENOENT" ? `${command} binary not found` : e.message, errStr.trim(), outStr.trim()]
          .filter(Boolean)
          .join("\n");
        resolve({ ok: false, exitCode, stdout: outStr, stderr: errStr, timedOut, errorMessage: msg });
      },
    );
    child.stdin?.end();
  });
}

async function resolveKnownHostsForMachine(
  machine: SavedHerdrMachine,
  opts: { knownHostsFile?: string | null; timeoutMs: number; signal?: AbortSignal },
  bins: { sshBin: string; sshKeygenBin: string },
): Promise<
  | { ok: true; lookupLabel: string; entries: KnownHostsKeyEntry[]; destination: ResolvedSshDestination }
  | { ok: false; status: "unverified" | "error"; error: string }
> {
  const targetCheck = validateSshTarget(machine.target);
  if (!targetCheck.ok) {
    return { ok: false, status: "error", error: targetCheck.reason };
  }
  const parsed = parseSshTarget(targetCheck.value);
  if (!parsed) {
    return { ok: false, status: "error", error: `could not parse SSH target "${machine.target}"` };
  }

  let effectiveKnownHosts: string | null = null;
  if (opts.knownHostsFile) {
    const khCheck = validateKnownHostsFile(opts.knownHostsFile);
    if (!khCheck.ok) return { ok: false, status: "error", error: khCheck.reason };
    try {
      const st = fs.statSync(khCheck.value);
      if (!st.isFile()) {
        return { ok: false, status: "error", error: `knownHostsFile is not a regular file: ${khCheck.value}` };
      }
      fs.accessSync(khCheck.value, fs.constants.R_OK);
    } catch (err) {
      return {
        ok: false,
        status: "unverified",
        error: `knownHostsFile unreadable (${khCheck.value}): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    effectiveKnownHosts = khCheck.value;
  }

  // Resolve effective destination/route locally via `ssh -G` (never connects over the network).
  let host = parsed.host;
  let port = parsed.port;
  let user = parsed.user;
  let proxyJump: string | null = null;
  let proxyCommand: string | null = null;
  const identityFiles: string[] = [];
  const resolved = await execCommand(bins.sshBin, buildSshResolveArgs(targetCheck.value), Math.min(opts.timeoutMs, 3_000), opts.signal);
  if (resolved.ok) {
    for (const line of resolved.stdout.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("hostname ")) host = trimmed.slice("hostname ".length).trim() || host;
      else if (trimmed.startsWith("port ")) {
        const p = Number(trimmed.slice("port ".length).trim());
        if (Number.isInteger(p) && p >= 1 && p <= 65535) port = p;
      } else if (trimmed.startsWith("user ")) {
        user = trimmed.slice("user ".length).trim() || user;
      } else if (trimmed.startsWith("proxyjump ")) {
        const pj = trimmed.slice("proxyjump ".length).trim();
        proxyJump = pj && pj.toLowerCase() !== "none" ? pj : null;
      } else if (trimmed.startsWith("proxycommand ")) {
        const pc = trimmed.slice("proxycommand ".length).trim();
        proxyCommand = pc && pc.toLowerCase() !== "none" ? pc : null;
      } else if (trimmed.startsWith("identityfile ")) {
        const idf = trimmed.slice("identityfile ".length).trim();
        if (idf) identityFiles.push(idf);
      }
    }
  }

  const destination: ResolvedSshDestination = {
    target: targetCheck.value,
    hostname: host,
    port,
    user,
    proxyJump,
    proxyCommand,
    identityFiles,
  };

  const lookupLabel = formatKnownHostsLookup(host, port);
  const lookups = new Set<string>([lookupLabel, formatKnownHostsLookup(parsed.host, parsed.port)]);
  const entries: KnownHostsKeyEntry[] = [];
  const seen = new Set<string>();
  for (const lookup of lookups) {
    let args: string[];
    try {
      args = buildKnownHostsRawLookupArgs(lookup, effectiveKnownHosts);
    } catch (err) {
      return { ok: false, status: "error", error: err instanceof Error ? err.message : String(err) };
    }
    const check = await execCommand(bins.sshKeygenBin, args, Math.min(opts.timeoutMs, 3_000), opts.signal);
    if (check.ok) {
      for (const entry of parseKnownHostsEntries(check.stdout)) {
        const key = `${entry.marker ?? ""}|${entry.rawLine}`;
        if (!seen.has(key)) {
          seen.add(key);
          entries.push(entry);
        }
      }
    }
  }

  return { ok: true, lookupLabel, entries, destination };
}

/**
 * Real noninteractive runner:
 * - Reads saved profiles via local `herdr machine list --json`.
 * - Verifies host keys against `knownHostsFile` (or `~/.ssh/known_hosts`) via local `ssh -G` + `ssh-keygen -F`.
 * - Enforces the exact verified/pinned host key(s) on the actual enumerating SSH connection via an ephemeral
 *   `0600` `UserKnownHostsFile` + `GlobalKnownHostsFile=none` + `StrictHostKeyChecking=yes` + `BatchMode=yes`
 *   + private `0700` `ControlMaster=auto` (`ControlPersist=10m`, pin-and-destination-scoped `ControlPath`),
 *   running the supported read-only `herdr [--session <session>] agent list` over SSH.
 */
export function createHerdrRemoteRunner(optsOrBin: string | HerdrRemoteRunnerOptions = "herdr"): RemoteProbeRunner {
  const bins =
    typeof optsOrBin === "string"
      ? { herdrBin: optsOrBin, sshBin: "ssh", sshKeygenBin: "ssh-keygen", sshControlDir: DEFAULT_SSH_CONTROL_DIR }
      : {
          herdrBin: optsOrBin.herdrBin ?? "herdr",
          sshBin: optsOrBin.sshBin ?? "ssh",
          sshKeygenBin: optsOrBin.sshKeygenBin ?? "ssh-keygen",
          sshControlDir: optsOrBin.sshControlDir ?? DEFAULT_SSH_CONTROL_DIR,
        };

  return {
    async listSavedMachines(opts = {}): Promise<SavedHerdrMachine[]> {
      const res = await execCommand(bins.herdrBin, buildMachineListArgs(), opts.timeoutMs ?? 5_000, opts.signal);
      if (!res.ok) {
        throw new Error(res.errorMessage || "herdr machine list failed");
      }
      return parseSavedMachinesJson(res.stdout);
    },

    async verifyHostKey(machine, opts): Promise<HostKeyCheckResult> {
      const resolved = await resolveKnownHostsForMachine(machine, opts, bins);
      if (!resolved.ok) {
        return {
          status: resolved.status,
          fingerprints: [],
          error: resolved.error,
          policyEnforceable: true,
        };
      }
      const { observedFingerprints, revokedFingerprints } = selectPinnedKnownHostsEntries(resolved.entries, null);
      if (observedFingerprints.length === 0) {
        const revokedNote =
          revokedFingerprints.length > 0 ? ` (revoked key present: ${revokedFingerprints.join(", ")})` : "";
        return {
          status: "unverified",
          fingerprints: [],
          error: `no verified non-revoked SSH host key found in known_hosts for ${resolved.lookupLabel}${revokedNote}`,
          policyEnforceable: true,
        };
      }
      return {
        status: "verified",
        fingerprints: observedFingerprints,
        error: null,
        policyEnforceable: true,
      };
    },

    async listRemoteAgents(machine, opts): Promise<RemoteAgentListResult> {
      const idCheck = validateMachineId(machine.id);
      if (!idCheck.ok) {
        return {
          ok: false,
          complete: false,
          failureCategory: "invalid_target",
          reachability: "transport_unreachable",
          error: idCheck.reason,
          policyEnforced: true,
        };
      }
      const targetCheck = validateSshTarget(machine.target);
      if (!targetCheck.ok) {
        return {
          ok: false,
          complete: false,
          failureCategory: "invalid_target",
          reachability: "transport_unreachable",
          error: targetCheck.reason,
          policyEnforced: true,
        };
      }
      const sessionCheck = validateHerdrSession(machine.session || "default");
      if (!sessionCheck.ok) {
        return {
          ok: false,
          complete: false,
          failureCategory: "invalid_target",
          reachability: "transport_unreachable",
          error: sessionCheck.reason,
          policyEnforced: true,
        };
      }
      if (!opts.pinnedFingerprint) {
        return {
          ok: false,
          complete: false,
          failureCategory: "host_key_unverified",
          reachability: "host_key_error",
          error: "refusing to enumerate without a verified pinned SSH host-key fingerprint",
          policyEnforced: false,
        };
      }

      const resolved = await resolveKnownHostsForMachine(machine, opts, bins);
      if (!resolved.ok) {
        return {
          ok: false,
          complete: false,
          failureCategory: "host_key_unverified",
          reachability: "host_key_error",
          error: resolved.error,
          policyEnforced: true,
        };
      }
      const selected = selectPinnedKnownHostsEntries(resolved.entries, opts.pinnedFingerprint);
      if (selected.matchedEntries.length === 0) {
        return {
          ok: false,
          complete: false,
          failureCategory: selected.observedFingerprints.length > 0 ? "host_key_changed" : "host_key_unverified",
          reachability: "host_key_error",
          error:
            selected.observedFingerprints.length > 0
              ? `pinned SSH host key ${opts.pinnedFingerprint} is not present in known_hosts (found ${selected.observedFingerprints.join(", ")})`
              : `no verified SSH host key found in known_hosts for ${resolved.lookupLabel}`,
          policyEnforced: true,
        };
      }

      let controlPath: string;
      try {
        const resolvedControlDir = ensurePrivateSshControlDir(bins.sshControlDir);
        controlPath = buildControlSocketPath({
          controlDir: resolvedControlDir,
          destination: resolved.destination,
          pinnedFingerprint: opts.pinnedFingerprint,
          matchedKeyMaterial: selected.matchedEntries.map((e) => `${e.keyType}:${e.keyBlob}`),
        });
      } catch (err) {
        return {
          ok: false,
          complete: false,
          failureCategory: "probe_error",
          reachability: "transport_unreachable",
          error: err instanceof Error ? err.message : String(err),
          policyEnforced: true,
        };
      }

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "am-m4a-kh-"), { encoding: "utf8" });
      try {
        fs.chmodSync(tempDir, 0o700);
        const ephemeralKnownHosts = path.join(tempDir, "known_hosts");
        const content = selected.matchedEntries.map((e) => e.rawLine).join("\n") + "\n";
        fs.writeFileSync(ephemeralKnownHosts, content, { mode: 0o600 });

        const sshArgs = buildPinnedSshArgs(
          targetCheck.value,
          ephemeralKnownHosts,
          opts.timeoutMs,
          sessionCheck.value,
          controlPath,
        );
        const res = await execCommand(bins.sshBin, sshArgs, opts.timeoutMs, opts.signal);
        if (res.timedOut) {
          return {
            ok: false,
            complete: false,
            failureCategory: "timeout",
            reachability: "transport_unreachable",
            error: `remote probe timed out after ${opts.timeoutMs} ms`,
            policyEnforced: true,
          };
        }
        if (!res.ok) {
          const combined = [res.stderr.trim(), res.stdout.trim(), res.errorMessage].filter(Boolean).join("\n");
          // OpenSSH exits 255 for SSH-layer errors; exit 1..254 means SSH connected and verified the pinned
          // host key, and the remote read-only `herdr agent list` command failed.
          if (res.exitCode !== null && res.exitCode !== 255) {
            const isIncompatible = /incompatible|protocol (?:mismatch|version)|unsupported (?:protocol|api)/i.test(combined);
            return {
              ok: false,
              complete: false,
              failureCategory: isIncompatible ? "herdr_incompatible" : "ssh_reachable_herdr_unavailable",
              reachability: "ssh_reachable_herdr_unavailable",
              error: (res.stderr.trim() || res.errorMessage || `remote herdr exited with status ${res.exitCode}`).slice(0, 300),
              policyEnforced: true,
            };
          }
          const classified = classifyRemoteError(combined);
          return {
            ok: false,
            complete: false,
            failureCategory: classified.failureCategory,
            reachability: classified.reachability,
            error: (res.stderr.trim() || res.errorMessage || "remote SSH probe failed").slice(0, 300),
            machineUnknown: classified.machineUnknown,
            policyEnforced: true,
          };
        }

        const parsed = parseRemoteAgentListPayload(res.stdout);
        return { ...parsed, policyEnforced: true };
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  };
}

/** Query only the current account's queue and allocations. Never start herdr on a cluster. */
export async function pollSlurm(
  cluster: { alias: string; fingerprint: string },
  minutes: number,
  signal: AbortSignal,
  options: HerdrRemoteRunnerOptions = {},
): Promise<string> {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error("Invalid Slurm poll");
  const command = [
    "squeue --me --array --noheader --format='%i|%T'",
    "echo AM_ACCOUNTING",
    `SLURM_TIME_FORMAT=standard sacct --user="$(id -un)" --allocations --noheader --parsable2 --starttime=now-${minutes}minutes --format=JobID%64,State%48,End`,
    "echo AM_DONE",
  ].join(" && ");
  return runClusterCommand(cluster, command, signal, options);
}

/** A hub-configured batch file only. Validate its contents before handing the very
 * same bytes to sbatch. Neither the caller nor the device supplies shell text. */
export async function submitPinnedBatch(
  cluster: { alias: string; fingerprint: string },
  script: string,
  digest: string,
  signal: AbortSignal,
  options: HerdrRemoteRunnerOptions = {},
): Promise<string> {
  if (!/^\/[A-Za-z0-9_./-]+$/.test(script) || script.split("/").includes("..") ||
      !/^[0-9a-f]{64}$/.test(digest)) throw new Error("Invalid configured batch file");
  const command = [
    "set -eu", "umask 077", "f=$(mktemp)", "trap 'rm -f -- \"$f\"' EXIT",
    `cp -- '${script}' "$f"`, `printf '%s  %s\\n' '${digest}' "$f" | sha256sum --check --status -`,
    'sbatch --parsable < "$f"',
  ].join("; ");
  const result = await runClusterCommand(cluster, command, signal, options);
  const id = result.trim().match(/^(\d+)(?:;[A-Za-z0-9._-]+)?$/)?.[1];
  if (!id) throw new Error("Unconfirmed Slurm submission");
  return id;
}

async function runClusterCommand(
  cluster: { alias: string; fingerprint: string },
  command: string,
  signal: AbortSignal,
  options: HerdrRemoteRunnerOptions,
): Promise<string> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(cluster.alias) ||
      !/^SHA256:[A-Za-z0-9+/]{43}$/.test(cluster.fingerprint)) throw new Error("Invalid Slurm target");
  const machine = { id: cluster.alias, label: cluster.alias, target: cluster.alias, session: "default", enabled: true };
  const bins = { sshBin: options.sshBin ?? "ssh", sshKeygenBin: options.sshKeygenBin ?? "ssh-keygen" };
  const timeoutMs = 15_000;
  const resolved = await resolveKnownHostsForMachine(machine, { timeoutMs, signal }, bins);
  if (!resolved.ok) throw new Error("Could not resolve cluster host key");
  const { matchedEntries } = selectPinnedKnownHostsEntries(resolved.entries, cluster.fingerprint);
  if (!matchedEntries.length) throw new Error("Cluster pin missing, revoked or changed");
  const controlPath = buildControlSocketPath({
    controlDir: ensurePrivateSshControlDir(options.sshControlDir),
    destination: resolved.destination, pinnedFingerprint: cluster.fingerprint,
    matchedKeyMaterial: matchedEntries.map(e => e.keyType + ":" + e.keyBlob),
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-slurm-"));
  try {
    const file = path.join(dir, "known_hosts");
    fs.writeFileSync(file, matchedEntries.map(e => e.rawLine + "\n").join(""), { mode: 0o600 });
    const args = buildPinnedSshArgs(cluster.alias, file, timeoutMs, "default", controlPath);
    const targetIndex = args.indexOf("--") + 1;
    if (!targetIndex || args[targetIndex] !== cluster.alias) throw new Error("Unexpected SSH arguments");
    const result = await execCommand(bins.sshBin, [...args.slice(0, targetIndex + 1), command], timeoutMs, signal);
    if (!result.ok) throw new Error("Slurm SSH query failed");
    return result.stdout;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
