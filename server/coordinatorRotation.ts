// Automatic and manual coordinator session rotation:
// Reads live context size (Codex rollout tail / Claude session tail) plus wake count and session age,
// decides when an idle coordinator should rotate, and builds a zero-LLM-cost SQLite handoff brief.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentStatus, AgentView, FindingView, IdeaView, ProviderUsage } from "../shared/types.ts";
import { evaluateUsage, type UsageEvaluation } from "../shared/usageScore.ts";
import { CODEX_SESSIONS_DIR } from "./usage.ts";
import type { MessageRow } from "./registry.ts";
import { coordinatorHerdrKind, type RoleDefaults, type RoleKind } from "./roleDefaults.ts";

export const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), ".claude", "projects");

export const DEFAULT_ROTATE_CONTEXT_TOKENS = 100_000;
export const DEFAULT_ROTATE_WAKES = 50;
export const DEFAULT_ROTATE_AGE_MS = 24 * 3600_000;
export const DEFAULT_ROTATE_MIN_WAKES_FOR_AGE = 10;
export const DEFAULT_ROTATE_COOLDOWN_MS = 30 * 60_000;

const TAIL_BYTES = 256 * 1024;
const MAX_CACHE_ENTRIES = 64;

export interface CoordinatorRotationConfig {
  enabled: boolean;
  maxContextTokens: number;
  maxWakes: number;
  maxAgeMs: number;
  minWakesForAge: number;
  cooldownMs: number;
}

function positiveIntEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name] ?? env[name.replace("AM_COORD_", "AM_ORCH_")];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function loadCoordinatorRotationConfig(env: NodeJS.ProcessEnv = process.env): CoordinatorRotationConfig {
  const rawEnabled = (env.AM_COORD_AUTO_ROTATE ?? env.AM_ORCH_AUTO_ROTATE)?.trim().toLowerCase();
  const enabled = rawEnabled === undefined || rawEnabled === "" ? true : !["0", "false", "no", "off"].includes(rawEnabled);
  return {
    enabled,
    maxContextTokens: positiveIntEnv(env, "AM_COORD_ROTATE_TOKENS", DEFAULT_ROTATE_CONTEXT_TOKENS),
    maxWakes: positiveIntEnv(env, "AM_COORD_ROTATE_WAKES", DEFAULT_ROTATE_WAKES),
    maxAgeMs: positiveIntEnv(env, "AM_COORD_ROTATE_AGE_HOURS", 24) * 3600_000,
    minWakesForAge: positiveIntEnv(env, "AM_COORD_ROTATE_MIN_WAKES_FOR_AGE", DEFAULT_ROTATE_MIN_WAKES_FOR_AGE),
    cooldownMs: positiveIntEnv(env, "AM_COORD_ROTATE_COOLDOWN_MIN", 30) * 60_000,
  };
}

// ---------- Tail-read context token telemetry ----------

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

function readTail(file: string): string {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

function boundedSet<K, V>(map: Map<K, V>, key: K, val: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  if (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

const sessionFileCache = new Map<string, string>();
const tokenCache = new Map<string, number | null>();

function sortedNames(dir: string, pattern: RegExp): string[] {
  try {
    return fs.readdirSync(dir).filter((n) => pattern.test(n)).sort().reverse();
  } catch {
    return [];
  }
}

function findCodexRolloutFile(sessionId: string, sessionsDir: string): string | null {
  const cacheKey = `codex:${sessionsDir}:${sessionId}`;
  const cached = sessionFileCache.get(cacheKey);
  if (cached && fs.existsSync(cached)) return cached;

  for (const y of sortedNames(sessionsDir, /^\d{4}$/)) {
    for (const m of sortedNames(path.join(sessionsDir, y), /^\d{2}$/)) {
      for (const d of sortedNames(path.join(sessionsDir, y, m), /^\d{2}$/)) {
        const day = path.join(sessionsDir, y, m, d);
        for (const n of sortedNames(day, /\.jsonl$/)) {
          if (n.includes(sessionId)) {
            const full = path.join(day, n);
            boundedSet(sessionFileCache, cacheKey, full);
            return full;
          }
        }
      }
    }
  }
  return null;
}

function findClaudeSessionFile(sessionId: string, projectsDir: string): string | null {
  const cacheKey = `claude:${projectsDir}:${sessionId}`;
  const cached = sessionFileCache.get(cacheKey);
  if (cached && fs.existsSync(cached)) return cached;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const target = `${sessionId}.jsonl`;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const candidate = path.join(projectsDir, e.name, target);
    if (fs.existsSync(candidate)) {
      boundedSet(sessionFileCache, cacheKey, candidate);
      return candidate;
    }
  }
  return null;
}

export function parseCodexTailTokens(tail: string): number | null {
  const lines = tail.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"token_count"')) continue;
    try {
      const ev: unknown = JSON.parse(line);
      const payload = isObj(ev) ? ev.payload : null;
      const info = isObj(payload) ? payload.info : null;
      const last = isObj(info) && isObj(info.last_token_usage) ? info.last_token_usage : null;
      if (!last) continue;
      const inp = num(last.input_tokens);
      if (inp !== null) return inp;
      const total = num(last.total_tokens);
      if (total !== null) return total;
    } catch {
      // Partial or malformed line: try the previous one.
    }
  }
  return null;
}

export function parseClaudeTailTokens(tail: string): number | null {
  const lines = tail.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"usage"')) continue;
    try {
      const ev: unknown = JSON.parse(line);
      const msg = isObj(ev) && isObj(ev.message) ? ev.message : null;
      const u = msg && isObj(msg.usage) ? msg.usage : null;
      if (!u) continue;
      const inp = num(u.input_tokens) ?? 0;
      const cacheRead = num(u.cache_read_input_tokens) ?? 0;
      const cacheWrite = num(u.cache_creation_input_tokens) ?? 0;
      const total = inp + cacheRead + cacheWrite;
      if (total > 0) return total;
    } catch {
      // Partial or malformed line: try the previous one.
    }
  }
  return null;
}

function readCachedTokens(file: string, parser: (tail: string) => number | null): number | null {
  try {
    const mtime = fs.statSync(file).mtimeMs;
    const key = `${file}@${mtime}`;
    if (tokenCache.has(key)) return tokenCache.get(key) ?? null;
    const tokens = parser(readTail(file));
    boundedSet(tokenCache, key, tokens);
    return tokens;
  } catch {
    return null;
  }
}

export function readCodexContextTokens(sessionId: string, sessionsDir = CODEX_SESSIONS_DIR): number | null {
  const sid = sessionId.trim();
  if (!sid) return null;
  const file = findCodexRolloutFile(sid, sessionsDir);
  return file ? readCachedTokens(file, parseCodexTailTokens) : null;
}

export function readClaudeContextTokens(sessionId: string, projectsDir = CLAUDE_PROJECTS_DIR): number | null {
  const sid = sessionId.trim();
  if (!sid) return null;
  const file = findClaudeSessionFile(sid, projectsDir);
  return file ? readCachedTokens(file, parseClaudeTailTokens) : null;
}

export function readCoordinatorContextTokens(
  orch: { kind: string; herdr?: { paneId?: string; agentSession?: string | null } },
  opts: { codexSessionsDir?: string; claudeProjectsDir?: string } = {},
): number | null {
  const sid = orch.herdr?.agentSession?.trim();
  if (!sid) return null;
  if (orch.kind === "codex") return readCodexContextTokens(sid, opts.codexSessionsDir ?? CODEX_SESSIONS_DIR);
  if (orch.kind === "claude") return readClaudeContextTokens(sid, opts.claudeProjectsDir ?? CLAUDE_PROJECTS_DIR);
  return null;
}

// ---------- Usage-aware provider selection & failover ----------

export const COORDINATOR_KINDS: readonly RoleKind[] = ["claude", "codex", "agy"];

/**
 * Health tiers for coordinator stickiness and failover, derived directly from shared/usageScore.ts:
 * - 0 (healthy): no authError, !underFloor (>= 10% on every live window), and shortFactor === 1.
 * - 1 (tight_5h): no authError, !underFloor, and shortFactor < 1 (live 5h window < 35% left and behind pace).
 * - 2 (under_floor): no authError, underFloor (< 10% left on a live window).
 * - 3 (auth_error): provider has an authError.
 */
export type CoordinatorHealthTier = 0 | 1 | 2 | 3;

export interface CoordinatorProviderCandidate {
  kind: RoleKind;
  model: string | null;
  tier: CoordinatorHealthTier;
  authError: string | null;
  evaluation: UsageEvaluation;
}

export interface CoordinatorProviderSelection {
  currentKind: RoleKind;
  targetKind: RoleKind;
  changed: boolean;
  healthyAlternative: boolean;
  reason: string;
  current: CoordinatorProviderCandidate;
  candidates: CoordinatorProviderCandidate[];
}

function healthTierOf(authError: string | null, ev: UsageEvaluation): CoordinatorHealthTier {
  if (authError) return 3;
  if (ev.underFloor) return 2;
  if (ev.shortFactor < 1) return 1;
  return 0;
}

function compareCoordinatorUsage(a: UsageEvaluation, b: UsageEvaluation): number {
  if (a.underFloor !== b.underFloor) return a.underFloor ? 1 : -1;
  if (a.underFloor && b.underFloor) {
    const remaining = (b.tightestRemaining ?? 0) - (a.tightestRemaining ?? 0);
    if (remaining !== 0) return remaining;
  }
  return b.score - a.score;
}

function describeFailoverReason(current: CoordinatorProviderCandidate, target: CoordinatorProviderCandidate): string {
  if (current.authError) return `provider ${current.kind} has authError; failing over to ${target.kind}`;
  if (current.evaluation.underFloor) return `provider ${current.kind} below 10% usage floor; failing over to ${target.kind}`;
  return `provider ${current.kind} 5h window throttled; failing over to ${target.kind}`;
}

/**
 * Selects the coordinator's target provider for automatic or manual rotation using the shared
 * time-aware usage formula (shared/usageScore.ts) scored against `roleDefaults.coordinator[kind].model`.
 * Keeps `currentKind` whenever it is healthy (tier 0) or when no strictly healthier alternative exists.
 */
export function selectCoordinatorProvider(params: {
  currentKind: string;
  usage: readonly ProviderUsage[];
  now: number;
  roleDefaults?: Pick<RoleDefaults, "coordinator"> | null;
}): CoordinatorProviderSelection | null {
  const currentKind = coordinatorHerdrKind(params.currentKind);
  if (!currentKind) return null;

  const byProvider = new Map<RoleKind, ProviderUsage>();
  const pool: RoleKind[] = [];
  for (const u of params.usage) {
    const k = coordinatorHerdrKind(u.provider);
    if (!k || (u.binaryMissing && k !== currentKind)) continue;
    byProvider.set(k, u);
    if (!pool.includes(k)) pool.push(k);
  }
  if (params.usage.length === 0) {
    pool.push(...COORDINATOR_KINDS);
  } else if (!pool.includes(currentKind)) {
    pool.push(currentKind);
  }

  const candidates: CoordinatorProviderCandidate[] = pool.map((kind) => {
    const model = params.roleDefaults?.coordinator[kind]?.model?.trim() || null;
    const u = byProvider.get(kind);
    const authError = u?.authError ?? null;
    const evaluation = evaluateUsage(u, params.now, model);
    return {
      kind,
      model,
      tier: healthTierOf(authError, evaluation),
      authError,
      evaluation,
    };
  });

  const current = candidates.find((c) => c.kind === currentKind)!;
  if (current.tier === 0) {
    return {
      currentKind,
      targetKind: currentKind,
      changed: false,
      healthyAlternative: false,
      reason: "current provider is healthy",
      current,
      candidates,
    };
  }

  const alternatives = candidates
    .filter((c) => c.kind !== currentKind && c.tier < current.tier)
    .sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      const diff = compareCoordinatorUsage(a.evaluation, b.evaluation);
      if (diff !== 0) return diff;
      return COORDINATOR_KINDS.indexOf(a.kind) - COORDINATOR_KINDS.indexOf(b.kind);
    });

  if (alternatives.length === 0) {
    return {
      currentKind,
      targetKind: currentKind,
      changed: false,
      healthyAlternative: false,
      reason: "no healthy alternative",
      current,
      candidates,
    };
  }

  const best = alternatives[0]!;
  return {
    currentKind,
    targetKind: best.kind,
    changed: true,
    healthyAlternative: true,
    reason: describeFailoverReason(current, best),
    current,
    candidates,
  };
}

// ---------- Pure rotation decision ----------

export interface RotationDecisionInput {
  enabled: boolean;
  hasPane: boolean;
  stopped: boolean;
  status: AgentStatus;
  contextTokens: number | null;
  wakeCount: number;
  ageMs: number;
  msSinceLastRotate: number | null;
  hasPendingNotice: boolean;
  inFlight: boolean;
  config: Pick<CoordinatorRotationConfig, "maxContextTokens" | "maxWakes" | "maxAgeMs" | "minWakesForAge" | "cooldownMs">;
  usageSelection?: CoordinatorProviderSelection | null;
}

export interface RotationDecision {
  rotate: boolean;
  reason: string;
}

export function shouldRotateCoordinator(input: RotationDecisionInput): RotationDecision {
  if (!input.enabled) return { rotate: false, reason: "auto-rotation disabled" };
  if (!input.hasPane || input.stopped) return { rotate: false, reason: "no live herdr pane" };
  if (input.inFlight) return { rotate: false, reason: "rotation already in flight" };
  if (input.status !== "idle") return { rotate: false, reason: `pane is ${input.status}` };
  if (input.hasPendingNotice) return { rotate: false, reason: "worker notice pending" };
  if (input.msSinceLastRotate !== null && input.msSinceLastRotate < input.config.cooldownMs) {
    return { rotate: false, reason: "cooldown active" };
  }

  if (input.contextTokens !== null && input.contextTokens >= input.config.maxContextTokens) {
    const curK = Math.round(input.contextTokens / 1000);
    const limK = Math.round(input.config.maxContextTokens / 1000);
    return { rotate: true, reason: `context reached ${curK}K tokens (limit ${limK}K)` };
  }
  if (input.wakeCount >= input.config.maxWakes) {
    return { rotate: true, reason: `reached ${input.wakeCount} wakes (limit ${input.config.maxWakes})` };
  }
  if (input.ageMs >= input.config.maxAgeMs && input.wakeCount >= input.config.minWakesForAge) {
    const hrs = Math.round(input.ageMs / 3600_000);
    return { rotate: true, reason: `session age ${hrs}h with ${input.wakeCount} wakes` };
  }
  if (input.usageSelection?.changed && input.usageSelection.healthyAlternative) {
    return { rotate: true, reason: input.usageSelection.reason };
  }
  return { rotate: false, reason: "within limits" };
}

// ---------- Zero-LLM-cost SQLite handoff builder ----------

export interface CoordinatorHandoffWorker {
  ref: string;
  label: string;
  status: string;
  ideaName: string | null;
  task: string | null;
}

export interface CoordinatorHandoffInput {
  workstreamName: string;
  reason: string;
  rootFinding?: FindingView | null;
  ideas: readonly IdeaView[];
  workers: readonly CoordinatorHandoffWorker[];
  recentMessages: readonly Pick<MessageRow, "from_agent_id" | "to_agent_id" | "text" | "sent_at">[];
  mainId?: string | null;
}

function oneLine(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

/**
 * Builds a concise (<30 lines) boot handoff purely from SQLite state so a freshly rotated
 * coordinator resumes with full situational awareness at zero extra LLM cost.
 */
export function buildCoordinatorHandoff(input: CoordinatorHandoffInput): string {
  const lines: string[] = [];
  lines.push(`[Agent Manager] Session rotated (${input.reason}). Durable state lives in the server; run the every-wake procedure in coordinator.md (includes op:health) and op:list first.`);

  if (input.rootFinding?.text) {
    lines.push(`Workstream root finding: ${oneLine(input.rootFinding.text, 180)}`);
  }

  const activeIdeas = input.ideas.filter((i) => i.status !== "done" && i.status !== "dropped");
  if (activeIdeas.length > 0) {
    lines.push("Active & pending ideas:");
    for (const idea of activeIdeas.slice(0, 10)) {
      const state = idea.pending ? `pending ${idea.pending}` : idea.status;
      const finding = idea.latestFinding?.text ? ` | latest: ${oneLine(idea.latestFinding.text, 140)}` : "";
      lines.push(`- [${idea.id.slice(0, 8)}] ${oneLine(idea.name, 70)} (${state})${finding}`);
    }
    if (activeIdeas.length > 10) lines.push(`- (+${activeIdeas.length - 10} more; run op:list)`);
  }

  if (input.workers.length > 0) {
    lines.push("Live workers:");
    for (const w of input.workers.slice(0, 8)) {
      const ideaPart = w.ideaName ? ` on "${oneLine(w.ideaName, 50)}"` : "";
      const taskPart = w.task ? ` — ${oneLine(w.task, 110)}` : "";
      lines.push(`- ${w.ref} (${oneLine(w.label, 40)}, ${w.status})${ideaPart}${taskPart}`);
    }
    if (input.workers.length > 8) lines.push(`- (+${input.workers.length - 8} more; run op:health)`);
  }

  if (input.recentMessages.length > 0) {
    lines.push("Recent Main/coordinator notes:");
    for (const m of input.recentMessages.slice(-3)) {
      const who = input.mainId && m.from_agent_id === input.mainId ? "Main" : m.from_agent_id ? "Agent" : "Manager";
      lines.push(`- ${who}: ${oneLine(m.text, 170)}`);
    }
  }

  return lines.join("\n");
}

// ---------- Per-workstream stateful tracker ----------

interface TrackedCoordinator {
  coordinatorId: string;
  startedAt: number;
  wakes: number;
}

export class CoordinatorRotationTracker {
  private readonly config: CoordinatorRotationConfig;
  private readonly byWs = new Map<string, TrackedCoordinator>();
  private readonly lastRotatedAt = new Map<string, number>();
  private readonly inFlight = new Set<string>();

  constructor(config: CoordinatorRotationConfig = loadCoordinatorRotationConfig()) {
    this.config = config;
  }

  getConfig(): CoordinatorRotationConfig {
    return this.config;
  }

  observe(wsId: string, orchId: string, now: number, createdAt?: number | null): TrackedCoordinator {
    const prev = this.byWs.get(wsId);
    if (prev && prev.coordinatorId === orchId) return prev;
    const entry: TrackedCoordinator = {
      coordinatorId: orchId,
      startedAt: typeof createdAt === "number" && Number.isFinite(createdAt) && createdAt > 0 ? createdAt : now,
      wakes: 0,
    };
    this.byWs.set(wsId, entry);
    return entry;
  }

  recordWake(wsId: string, orchId: string, now: number): number {
    const entry = this.observe(wsId, orchId, now);
    entry.wakes += 1;
    return entry.wakes;
  }

  beginRotation(wsId: string): boolean {
    if (this.inFlight.has(wsId)) return false;
    this.inFlight.add(wsId);
    return true;
  }

  cancelRotation(wsId: string): void {
    this.inFlight.delete(wsId);
  }

  endRotation(wsId: string, newOrchId: string | null, now: number): void {
    this.cancelRotation(wsId);
    this.lastRotatedAt.set(wsId, now);
    if (newOrchId) {
      this.byWs.set(wsId, { coordinatorId: newOrchId, startedAt: now, wakes: 0 });
    }
  }

  isRotating(wsId: string): boolean {
    return this.inFlight.has(wsId);
  }

  wakeCountOf(wsId: string, orchId: string): number {
    const entry = this.byWs.get(wsId);
    return entry && entry.coordinatorId === orchId ? entry.wakes : 0;
  }

  evaluate(params: {
    wsId: string;
    orch: { id: string; kind: string; herdr?: { paneId?: string; agentSession?: string | null }; status: AgentStatus; stopped?: AgentView["stopped"] };
    now: number;
    createdAt?: number | null;
    hasPendingNotice: boolean;
    contextTokens?: number | null;
    usage?: readonly ProviderUsage[];
    roleDefaults?: Pick<RoleDefaults, "coordinator"> | null;
  }): RotationDecision & { contextTokens: number | null; wakeCount: number; usageSelection: CoordinatorProviderSelection | null } {
    const entry = this.observe(params.wsId, params.orch.id, params.now, params.createdAt);
    const contextTokens = params.contextTokens !== undefined ? params.contextTokens : readCoordinatorContextTokens(params.orch);
    const lastRot = this.lastRotatedAt.get(params.wsId);
    const usageSelection = params.usage
      ? selectCoordinatorProvider({
          currentKind: params.orch.kind,
          usage: params.usage,
          now: params.now,
          roleDefaults: params.roleDefaults,
        })
      : null;
    const decision = shouldRotateCoordinator({
      enabled: this.config.enabled,
      hasPane: Boolean(params.orch.herdr?.paneId),
      stopped: Boolean(params.orch.stopped),
      status: params.orch.status,
      contextTokens,
      wakeCount: entry.wakes,
      ageMs: Math.max(0, params.now - entry.startedAt),
      msSinceLastRotate: lastRot === undefined ? null : Math.max(0, params.now - lastRot),
      hasPendingNotice: params.hasPendingNotice,
      inFlight: this.inFlight.has(params.wsId),
      config: this.config,
      usageSelection,
    });
    return { ...decision, contextTokens, wakeCount: entry.wakes, usageSelection };
  }
}
