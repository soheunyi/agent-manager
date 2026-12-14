// Step 6 dispatch core & runtime: pure worker slot decision, handoff builder, queue,
// slot-building from registry/status_events, herdr executor wiring, queue draining, and alerts.

import { execFile } from "node:child_process";
import type { AgentStatus, AgentView, IdeaView, ProviderUsage, Snapshot, WorkstreamView } from "../shared/types.ts";
import { placeIndex } from "../shared/places.ts";
import { evaluateUsage, shouldDowngradeHeavy, type UsageEvaluation } from "../shared/usageScore.ts";
import { cleanTail, finalReplyFromTail, healthRefOf, isComposerChromeLine, readyWorkerReply, workerPaneNeedsInput, TAIL_LINES, type WorkerEvent } from "./health.ts";
export { finalReplyFromTail } from "./health.ts";
import {
  HerdrError,
  READY_POLL_MS,
  READY_TIMEOUT_MS,
  resetPaneToShell,
  startInFreshShell,
  waitForAgentReady,
  type HerdrAgent,
  type HerdrPane,
  type HerdrPaneLayout,
  type HerdrProcessInfo,
  type HerdrTab,
  type ResetPaneOptions,
} from "./herdr.ts";
import { matchLiveResumeSession, safeResumeSession } from "./health.ts";
import { mainWorkspace, resumeArgs } from "./open.ts";
import { effortArgs, roleContextArgs } from "./roleDefaults.ts";
import { assessIdleWorker, composerInputLines, composerState, type PaneRejection } from "./workerReadiness.ts";
import { RegistryError, type Registry } from "./registry.ts";
import { herdrProduct, livePaneOf } from "./snapshot.ts";

export const WORKER_KINDS = ["claude", "codex", "agy"] as const;
export type WorkerKind = (typeof WORKER_KINDS)[number];

export const DEFAULT_DISPATCH_CAP = 6;
export const DEFAULT_WARM_WINDOW_MS = 15 * 60_000;
export const WORKERS_TAB_LABEL = "workers";
// Used only when no model is asked for and config/worker-defaults.json gives none; matches the light tier there.
export const DEFAULT_AGY_MODEL = "gemini-4-hydrogen-high";
const SESSION_ROTATE_SKEW_MS = 5_000;
const HAND_STARTED_ALERT_DEDUPE_MS = 24 * 60 * 60 * 1000;

export class DispatchError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * A pane that cannot be reused safely right now (draft, background work, not interactive).
 * Raised before any input reaches the pane, so dispatch may try another idle pane.
 */
export class PaneRejectedError extends DispatchError {
  readonly pane: string;
  readonly reason: PaneRejection["code"];

  constructor(pane: string, rejection: PaneRejection, code?: string) {
    super(409, code ?? (rejection.code === "draft" || rejection.code === "unreadable_input" ? "worker_input_pending" : "worker_not_reusable"), rejection.detail);
    this.pane = pane;
    this.reason = rejection.code;
  }
}

export interface DispatchTaskRef {
  id?: string;
  label?: string | null;
  idea?: string | null;
  summary?: string | null;
  diffStat?: string | null;
}

export interface DispatchSlot {
  pane: string;
  state: AgentStatus | string;
  /** Epoch ms when the slot's last turn ended; null when unknown or currently running. */
  idleSince: number | null;
  /** Defaults to true when state is "idle" or "done". */
  turnEnded?: boolean;
  /** True (or waitingMessages > 0) when a message is queued/waiting for this slot. */
  waitingMessage?: boolean;
  /** A question, draft or unreadable input area prevents automatic reuse. */
  pendingUserInput?: boolean;
  /** Set with `pendingUserInput` when Herdr readiness was checked: why this idle pane cannot be reused. */
  unavailableReason?: string;
  /** The input box holds a draft or cannot be read, so a cached tail may contain unsent text. */
  composerUnsafe?: boolean;
  waitingMessages?: number;
  kind?: WorkerKind | string | null;
  model?: string | null;
  /** Launch args (e.g. ["--model", "gemini-4-hydrogen-medium", "--mode", "accept-edits"] or CLI string). */
  launchArgs?: readonly string[] | string | null;
  lastTask?: string | DispatchTaskRef | null;
  sessionId?: string | null;
  agentId?: string | null;
  lastSummary?: string | null;
  lastDiffStat?: string | null;
  /** True for dispatch-started workers (default); false excludes hand-started panes. */
  dispatchStarted?: boolean;
}

export interface DispatchFollowUp {
  target?: string | null;
  pane?: string | null;
  sessionId?: string | null;
  task?: string | null;
  label?: string | null;
  summary?: string | null;
  diffStat?: string | null;
}

export interface DispatchRequest {
  brief: string;
  idea: string;
  label: string;
  followUp?: string | DispatchFollowUp | null;
  /** Resolved by the server from a stopped, dispatched worker in this workstream. */
  restore?: { agentId: string; sessionId: string; kind: WorkerKind; profileArgs?: string[] };
  kind?: WorkerKind | string | null;
  model?: string | null;
  /** Executor tier: "light" (default, cheaper) or "heavy" (hard tasks). Picks the default model when `model` is absent. */
  tier?: ExecutorTier | string | null;
  /** One line on why the task needs the heavy tier. */
  tierReason?: string | null;
  /** Independent PR review. "human" is an explicitly requested review of a manually opened PR. */
  reviewImplementer?: string;
  reviewAuthor?: WorkerKind | "human";
  /** Requesting actor's manager ID (carried explicitly across queue/drain/assign). */
  actorId?: string | null;
}

export interface DecideDispatchInput {
  /** Handoff captured when this follow-up first waited for capacity. */
  queuedHandoff?: string;
  slots: readonly DispatchSlot[];
  request: DispatchRequest;
  usage: readonly ProviderUsage[];
  cap?: number;
  warmWindowMs?: number;
  now: number;
  /** Executor defaults per kind (config/worker-defaults.json). The model fills in when the request names none. */
  defaults?: ExecutorDefaults;
}

export type ExecutorTier = "light" | "heavy";
type KindDefaultsMap = Partial<Record<WorkerKind, { model?: string; effort?: string }>>;

/** Default model and effort per tier and worker kind for executors (config/worker-defaults.json). */
export interface ExecutorDefaults {
  light?: KindDefaultsMap;
  heavy?: KindDefaultsMap;
  /** Below this headroom (percent) of the chosen provider, a heavy request runs on the light tier. */
  heavyMinHeadroom?: number;
}

const DEFAULT_HEAVY_MIN_HEADROOM = 30;

/** Set on decisions when executor defaults are in use: the tier applied, and whether low usage forced light. */
export interface DecisionTier {
  tier?: ExecutorTier;
  tierDowngraded?: boolean;
}

/** The tier to apply on `kind`: heavy runs light when 5h is under floor, or 7d is under floor and behind pace. */
function resolveTier(
  askedTier: ExecutorTier | null,
  kind: WorkerKind,
  input: Pick<DecideDispatchInput, "usage" | "defaults" | "now">,
  askedModel?: string | null,
): Required<DecisionTier> {
  if (askedTier !== "heavy") return { tier: "light", tierDowngraded: false };
  const targetModel = normalizeModel(askedModel) ?? normalizeModel(input.defaults?.heavy?.[kind]?.model);
  const floor = input.defaults?.heavyMinHeadroom ?? DEFAULT_HEAVY_MIN_HEADROOM;
  const downgrade = shouldDowngradeHeavy(input.usage.find((u) => u.provider === kind), input.now, floor, targetModel);
  return downgrade ? { tier: "light", tierDowngraded: true } : { tier: "heavy", tierDowngraded: false };
}

function normalizeTier(tier: unknown): ExecutorTier | null {
  if (tier === undefined || tier === null || tier === "") return null;
  if (tier === "light" || tier === "heavy") return tier;
  throw new DispatchError(400, "invalid_tier", `tier must be "light" or "heavy", not ${JSON.stringify(tier)}`);
}

export type DispatchDecision = DecisionTier & (
  | {
      action: "reuse-chat";
      pane: string;
      kind: WorkerKind;
      model: string | null;
    }
  | {
      action: "fresh-session";
      pane: string;
      kind: WorkerKind;
      model: string | null;
      handoff?: string;
    }
  | {
      action: "new-slot";
      kind: WorkerKind;
      model: string | null;
      handoff?: string;
    }
  | {
      action: "queue";
      needsFreePane?: true;
      reason: string;
      handoff?: string;
    });

export interface HandoffInput {
  summary?: string | null;
  diffStat?: string | null;
  fromPane?: string | null;
  fromLabel?: string | null;
  fromSession?: string | null;
  reason?: string | null;
}

export function normalizeWorkerKind(kind: string | null | undefined): WorkerKind | null {
  if (!kind) return null;
  const trimmed = kind.trim().toLowerCase();
  if (trimmed === "claude" || trimmed === "codex" || trimmed === "agy") return trimmed;
  if (trimmed === "agy-cli") return "agy";
  return null;
}

function normalizeModel(model: string | null | undefined): string | null {
  if (typeof model !== "string") return null;
  const trimmed = model.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function tokenizeLaunchArgs(raw: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

/** Extracts worker kind and model from launch args (e.g. `["--model", "opus"]` or `"agy --model gemini-4-hydrogen-medium"`). */
export function parseLaunchArgs(
  args: readonly string[] | string | null | undefined,
): { kind: WorkerKind | null; model: string | null } {
  if (!args) return { kind: null, model: null };
  const tokens = typeof args === "string" ? tokenizeLaunchArgs(args) : [...args];
  let kind: WorkerKind | null = null;
  let model: string | null = null;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!.trim();
    if (!tok) continue;
    if (i === 0 && !tok.startsWith("-")) {
      const base = tok.split("/").pop() ?? tok;
      kind = normalizeWorkerKind(base);
      continue;
    }
    if (tok === "--model" || tok === "-m") {
      const next = tokens[i + 1];
      if (next && !next.startsWith("-")) {
        model = normalizeModel(next);
        i++;
      }
      continue;
    }
    if (tok.startsWith("--model=")) {
      model = normalizeModel(tok.slice("--model=".length));
      continue;
    }
    if (tok.startsWith("-m=")) {
      model = normalizeModel(tok.slice("-m=".length));
    }
  }
  return { kind, model };
}

/** Builds CLI launch args for `herdr agent.start`. Mirrors `boardFlow.seatStartArgs` for `agy`. */
export function workerLaunchArgs(kind: WorkerKind, model?: string | null): string[] {
  const m = normalizeModel(model);
  if (kind === "agy") {
    return ["--model", m ?? DEFAULT_AGY_MODEL, "--mode", "accept-edits"];
  }
  return m ? ["--model", m] : [];
}

/** Resolves effective kind and model for a slot, preferring explicit launchArgs values. */
export function slotIdentity(slot: DispatchSlot): { kind: WorkerKind | null; model: string | null } {
  const parsed = parseLaunchArgs(slot.launchArgs);
  const kind = parsed.kind ?? normalizeWorkerKind(slot.kind);
  const model = parsed.model ?? normalizeModel(slot.model);
  return { kind, model };
}

/**
 * Plan rule 5: an available slot is a worker that dispatch started, idle or done,
 * whose last turn ended and with no message waiting.
 */
export function isSlotAvailable(slot: DispatchSlot): boolean {
  if (slot.dispatchStarted === false) return false;
  if (slot.state !== "idle" && slot.state !== "done") return false;
  if (slot.turnEnded === false) return false;
  if (slot.pendingUserInput || slot.waitingMessage || (slot.waitingMessages ?? 0) > 0) return false;
  return true;
}

/**
 * Why an idle dispatched worker whose turn ended cannot take new work now, or null when it can
 * or when no reason was recorded (a slot without Herdr readiness keeps the older rules).
 */
export function idleUnavailableReason(slot: DispatchSlot): string | null {
  if (slot.dispatchStarted === false || slot.turnEnded === false) return null;
  if (slot.state !== "idle" && slot.state !== "done") return null;
  return slot.unavailableReason ?? null;
}

/** Reason text for an idle worker with unread messages waiting, or null when none wait. */
export function waitingMessagesReason(slot: DispatchSlot): string | null {
  const waiting = Math.max(slot.waitingMessages ?? 0, slot.waitingMessage ? 1 : 0);
  return waiting > 0 ? `pane ${slot.pane} has ${waiting} unread message${waiting === 1 ? "" : "s"} waiting` : null;
}

/** Builds a cold/busy follow-up handoff block from the prior worker's summary and `git diff --stat` text. */
export function buildHandoff(input: HandoffInput): string {
  const whoParts = [
    input.fromLabel ? `label "${input.fromLabel}"` : null,
    input.fromPane ? `pane ${input.fromPane}` : null,
    input.fromSession ? `session ${input.fromSession}` : null,
  ].filter((x): x is string => x !== null);
  const who = whoParts.length > 0 ? ` (${whoParts.join(", ")})` : "";
  const reasonNote = input.reason ? ` [${input.reason}]` : "";
  const summary = typeof input.summary === "string" ? input.summary.trim() : "";
  const diffStat = typeof input.diffStat === "string" ? input.diffStat.trim() : "";

  const sections: string[] = [`[Handoff from previous worker${who}${reasonNote}]`];
  if (!summary) {
    sections.push("Final summary:\n(no final summary recorded)");
  } else {
    const reply = finalReplyFromTail(summary);
    sections.push(
      reply
        ? `Previous worker's final reply:\n${reply}`
        : `Last lines of the previous worker's pane (may include unrelated screen text):\n${summary}`,
    );
  }
  sections.push(`Changed files (git diff --stat):\n${diffStat || "(no changed files reported)"}`);
  return sections.join("\n\n");
}

/** Appends a handoff block to the task brief when present. */
export function buildDispatchPrompt(brief: string, handoff?: string | null): string {
  const b = brief.trim();
  const h = typeof handoff === "string" ? handoff.trim() : "";
  return h ? `${b}\n\n${h}` : b;
}

function candidateModel(
  kind: WorkerKind,
  askedKind: WorkerKind | null,
  askedTier: ExecutorTier | null,
  askedModel: string | null | undefined,
  input: Pick<DecideDispatchInput, "usage" | "defaults" | "now">,
): string | null {
  const providerOverridden = askedKind !== null && kind !== askedKind;
  const effectiveAskedModel = providerOverridden ? null : normalizeModel(askedModel);
  if (effectiveAskedModel) return effectiveAskedModel;
  const { tier } = resolveTier(askedTier, kind, input, effectiveAskedModel);
  return normalizeModel(input.defaults?.[tier]?.[kind]?.model);
}

/** Negative when a's pool should be spent first, zero when warm-chat or provider preference breaks the tie. */
function compareUsage(a: UsageEvaluation, b: UsageEvaluation): number {
  if (a.underFloor !== b.underFloor) return a.underFloor ? 1 : -1;
  if (a.underFloor && b.underFloor) {
    const remaining = (b.tightestRemaining ?? 0) - (a.tightestRemaining ?? 0);
    if (remaining !== 0) return remaining;
  }
  return b.score - a.score;
}

function selectProvider(
  askedKind: WorkerKind | null,
  usage: readonly ProviderUsage[],
  preferredTieKinds: readonly WorkerKind[],
  now: number,
  askedModel?: string | null,
  defaults?: ExecutorDefaults,
  askedTier?: ExecutorTier | null,
): WorkerKind {
  const byProvider = new Map<WorkerKind, ProviderUsage>();
  for (const u of usage) byProvider.set(u.provider, u);

  const pool: WorkerKind[] =
    usage.length > 0
      ? [...new Set(usage.map((u) => u.provider))]
      : [...WORKER_KINDS];

  const eligible = pool.filter((p) => !byProvider.get(p)?.authError);
  if (eligible.length === 0) {
    throw new DispatchError(503, "all_providers_auth_error", "no provider is available: all providers have a sign-in error");
  }

  const evalInput = { usage, defaults, now };
  const evalFor = (kind: WorkerKind) => {
    const model = candidateModel(kind, askedKind, askedTier ?? null, askedModel, evalInput);
    return evaluateUsage(byProvider.get(kind), now, model);
  };

  const bestAlternative = (preferred: readonly WorkerKind[]): WorkerKind => {
    const evals = new Map(eligible.map((kind) => [kind, evalFor(kind)]));
    const sorted = [...eligible].sort((a, b) => {
      const diff = compareUsage(evals.get(a)!, evals.get(b)!);
      if (diff !== 0) return diff;
      const aPref = preferred.indexOf(a);
      const bPref = preferred.indexOf(b);
      if (aPref !== -1 || bPref !== -1) {
        if (aPref === -1) return 1;
        if (bPref === -1) return -1;
        return aPref - bPref;
      }
      return pool.indexOf(a) - pool.indexOf(b);
    });
    return sorted[0]!;
  };

  if (askedKind) {
    const askedUsage = byProvider.get(askedKind);
    const askedAuth = Boolean(askedUsage?.authError);
    const askedEv = evalFor(askedKind);
    if (!askedAuth && !askedEv.underFloor) {
      return askedKind;
    }
    return bestAlternative([askedKind, ...preferredTieKinds]);
  }

  return bestAlternative(preferredTieKinds);
}

function reviewProvider(input: DecideDispatchInput, tier: ExecutorTier | null): WorkerKind {
  const author = input.request.reviewAuthor;
  const pools = WORKER_KINDS.map((kind) => {
    const usage = input.usage.find((u) => u.provider === kind);
    const applied = resolveTier(tier, kind, input).tier;
    const model = input.defaults?.[applied]?.[kind]?.model;
    const ev = usage?.authError ? null : evaluateUsage(usage, input.now, model);
    return { kind, ev, ready: ev !== null && ev.known && !ev.underFloor };
  });
  const alternatives = pools.filter((p) => p.kind !== author);
  const best = alternatives.filter((p) => p.ready).sort((a, b) => b.ev!.score - a.ev!.score)[0];
  if (best) return best.kind;
  const own = pools.find((p) => p.kind === author);
  if (own?.ready && alternatives.every((p) => p.ev !== null && p.ev.known && p.ev.underFloor)) return own.kind;
  throw new DispatchError(409, "review_deferred", "review deferred: waiting for eligible provider usage");
}

function normalizeFollowUp(
  followUp: DispatchRequest["followUp"],
): DispatchFollowUp | null {
  if (!followUp) return null;
  if (typeof followUp === "string") {
    const trimmed = followUp.trim();
    return trimmed ? { target: trimmed } : null;
  }
  const hasAny =
    Boolean(followUp.target?.trim()) ||
    Boolean(followUp.pane?.trim()) ||
    Boolean(followUp.sessionId?.trim()) ||
    Boolean(followUp.task?.trim()) ||
    Boolean(followUp.label?.trim());
  return hasAny ? followUp : null;
}

function slotLastTaskMeta(slot: DispatchSlot): { id: string | null; label: string | null; summary: string | null; diffStat: string | null } {
  if (!slot.lastTask) return { id: null, label: null, summary: null, diffStat: null };
  if (typeof slot.lastTask === "string") {
    return { id: slot.lastTask, label: slot.lastTask, summary: null, diffStat: null };
  }
  return {
    id: slot.lastTask.id ?? null,
    label: slot.lastTask.label ?? null,
    summary: slot.lastTask.summary ?? null,
    diffStat: slot.lastTask.diffStat ?? null,
  };
}

function matchesSession(target: string, kind: string | null | undefined, session?: string | null): boolean {
  if (!session) return false;
  const product = herdrProduct(kind ?? null);
  return target === session || target === `${product}:${session}` || (product === "agy-cli" && target === `agy:${session}`);
}

function findFollowUpSlot(slots: readonly DispatchSlot[], f: DispatchFollowUp): DispatchSlot | null {
  // A pane, session or label can match stopped records of earlier workers too (a reused pane keeps them),
  // so every lookup prefers a live slot and falls back to the first stopped one.
  const find = (pred: (s: DispatchSlot) => boolean): DispatchSlot | undefined => {
    const all = slots.filter(pred);
    return all.find((s) => s.state !== "stopped") ?? all[0];
  };
  const byExact = (needle: string | null | undefined): DispatchSlot | null => {
    if (!needle) return null;
    const t = needle.trim();
    if (!t) return null;
    return (
      slotForPane(slots, t) ??
      find((s) => matchesSession(t, s.kind, s.sessionId)) ??
      find((s) => Boolean(s.agentId) && s.agentId === t) ??
      find((s) => {
        const meta = slotLastTaskMeta(s);
        return meta.id === t || meta.label === t;
      }) ??
      null
    );
  };

  if (f.pane) {
    const m = slotForPane(slots, f.pane);
    if (m) return m;
  }
  if (f.sessionId) {
    const m = find((s) => matchesSession(f.sessionId!, s.kind, s.sessionId));
    if (m) return m;
  }
  if (f.task) {
    const m = find((s) => {
      const meta = slotLastTaskMeta(s);
      return meta.id === f.task || meta.label === f.task;
    });
    if (m) return m;
  }
  if (f.label) {
    const m = find((s) => slotLastTaskMeta(s).label === f.label);
    if (m) return m;
  }
  return byExact(f.target);
}

/** A stopped notice can outlive its open dispatch record. Match only this workstream's workers. */
export function stoppedRestoreTarget(
  request: DispatchRequest,
  agents: readonly AgentView[],
  history: readonly DispatchedWorkerRow[],
  slots: readonly DispatchSlot[],
  workstreamId: string,
): DispatchRequest["restore"] {
  const follow = normalizeFollowUp(request.followUp);
  if (!follow) return;
  const target = (follow.sessionId || follow.target || follow.pane || follow.label || follow.task)?.trim();
  if (!target) return;
  const live = findFollowUpSlot(slots.filter(slot => slot.state !== "stopped"), follow);
  if (live) return;
  const ids = new Set(history.filter(row => row.workstream_id === workstreamId).map(row => row.agent_id));
  const stopped = agents.filter(a => a.stopped && ids.has(a.id));
  const exact = stopped.filter(a => a.id === target || a.key === target || matchesSession(target, a.kind, safeResumeSession(a)));
  const matches = exact.length ? exact : stopped.filter(a => a.ideaLabel === request.label &&
    (a.ideaId ?? workstreamId) === request.idea && (a.ideaLabel === target || a.stopped!.paneId === target));
  if (!matches.length) return;
  if (matches.length !== 1) throw new DispatchError(409, "ambiguous_restore", "use the specific stopped worker ID");
  const original = matches[0]!;
  const kind = normalizeWorkerKind(original.kind);
  const sessionId = safeResumeSession(original);
  if (!kind || !sessionId || !resumeArgs(kind, sessionId)) {
    if (follow.sessionId || (original.key === target && target !== original.id)) {
      throw new DispatchError(409, "unknown_session", `cannot verify that session; use followUp:${JSON.stringify(original.id)} to continue in a fresh worker with a handoff`);
    }
    return;
  }
  return { agentId: original.id, sessionId, kind };
}

function chooseAvailableSlot(
  available: readonly DispatchSlot[],
  targetKind: WorkerKind,
  targetModel: string | null,
  preferredPane: string | null,
  now: number,
  warmWindowMs: number,
): DispatchSlot | null {
  if (available.length === 0) return null;

  const ranked = [...available].sort((a, b) => {
    const idA = slotIdentity(a);
    const idB = slotIdentity(b);

    const tier = (id: { kind: WorkerKind | null; model: string | null }): number => {
      if (id.kind === targetKind && (targetModel === null || id.model === targetModel)) return 0;
      if (id.kind === targetKind) return 1;
      return 2;
    };

    const tDiff = tier(idA) - tier(idB);
    if (tDiff !== 0) return tDiff;

    // For cold follow-ups or model-mismatched restarts on the same worker, prefer the target pane within the same tier.
    if (preferredPane) {
      if (a.pane === preferredPane && b.pane !== preferredPane) return -1;
      if (b.pane === preferredPane && a.pane !== preferredPane) return 1;
    }

    // Prefer already-cold slots first so warm caches of unrelated tasks stay intact longer.
    const isWarm = (s: DispatchSlot) => s.idleSince !== null && Math.max(0, now - s.idleSince) < warmWindowMs;
    const warmDiff = Number(isWarm(a)) - Number(isWarm(b));
    if (warmDiff !== 0) return warmDiff;

    const idleA = a.idleSince ?? 0;
    const idleB = b.idleSince ?? 0;
    if (idleA !== idleB) return idleA - idleB;

    return a.pane.localeCompare(b.pane);
  });

  return ranked[0]!;
}

function freePaneQueueReason(cap: number): string {
  return `Follow-up needs a free pane. At the worker cap (${cap}), wait for a worker to exit so the follow-up can start in a free pane.`;
}

/**
 * Pure Step 6 dispatch decision.
 * Enforces: fresh for new tasks, availability before allocation, warm follow-up (<15m) chat reuse,
 * cold/busy follow-up fresh session + handoff, mismatched model restart in place, <10% headroom override,
 * auth-error exclusion, and workstream cap=6 queueing.
 */
export function decideDispatch(input: DecideDispatchInput): DispatchDecision {
  const tierOut: { value?: Required<DecisionTier> } = {};
  const decision = decideDispatchCore(input, tierOut);
  if (!input.defaults || !tierOut.value || decision.action === "reuse-chat") return decision;
  return { ...decision, tier: tierOut.value.tier, ...(tierOut.value.tierDowngraded ? { tierDowngraded: true } : {}) };
}

function decideDispatchCore(input: DecideDispatchInput, tierOut: { value?: Required<DecisionTier> }): DispatchDecision {
  const cap = input.cap ?? DEFAULT_DISPATCH_CAP;
  const warmWindowMs = input.warmWindowMs ?? DEFAULT_WARM_WINDOW_MS;
  if (!Number.isFinite(cap) || cap < 1) {
    throw new DispatchError(400, "invalid_cap", "cap must be >= 1");
  }
  if (!input.request.brief?.trim()) {
    throw new DispatchError(400, "invalid_request", "brief is required");
  }
  if (!input.request.idea?.trim()) {
    throw new DispatchError(400, "invalid_request", "idea is required");
  }
  if (!input.request.label?.trim()) {
    throw new DispatchError(400, "invalid_request", "label is required");
  }

  if (input.request.kind !== undefined && input.request.kind !== null && !normalizeWorkerKind(input.request.kind)) {
    throw new DispatchError(400, "invalid_kind", `unsupported worker kind: ${String(input.request.kind)}`);
  }

  const askedKind = normalizeWorkerKind(input.request.kind);
  const askedTier = normalizeTier(input.request.tier);
  const askedModel = normalizeModel(input.request.model);

  const dispatchSlots = input.slots.filter((s) => s.dispatchStarted !== false);
  const liveSlots = dispatchSlots.filter((s) => s.state !== "stopped");
  const availableSlots = liveSlots.filter(s => isSlotAvailable(s) && !(input.request.reviewImplementer && s.agentId === input.request.reviewImplementer));

  if (input.request.reviewAuthor && (input.request.followUp || askedKind || askedModel)) {
    throw new DispatchError(400, "invalid_review", "independent reviews require a new task with automatic provider selection");
  }
  const followUp = normalizeFollowUp(input.request.followUp);
  const followUpSlot = followUp ? findFollowUpSlot(dispatchSlots, followUp) : null;
  const followUpIdentity = followUpSlot ? slotIdentity(followUpSlot) : null;

  if (input.request.restore) {
    const { kind, sessionId } = input.request.restore;
    if (askedKind && askedKind !== kind) throw new DispatchError(409, "restore_provider", "resume requires the original provider");
    if (input.usage.find(u => u.provider === kind)?.authError) {
      throw new DispatchError(409, "restore_auth", "sign in to the original provider before resuming this worker");
    }
    if (liveSlots.some(s => s.sessionId === sessionId && normalizeWorkerKind(s.kind) === kind)) {
      throw new DispatchError(409, "session_running", "the requested session already has a live worker");
    }
    if (liveSlots.length >= cap) return { action: "queue", needsFreePane: true, reason: freePaneQueueReason(cap) };
    const tier = resolveTier(askedTier, kind, input, askedModel);
    const model = askedModel ?? (askedTier ? input.defaults?.[tier.tier]?.[kind]?.model : parseLaunchArgs(input.request.restore.profileArgs).model) ?? null;
    if (askedTier && !model) throw new DispatchError(409, "restore_tier", "no model is configured for the requested restore tier");
    return { action: "new-slot", kind, model, ...(askedTier ? tier : {}) };
  }
  // Explicit session keys request a particular conversation. Worker IDs from stopped/gone
  // notices can still continue the task when no conversation can be verified.
  if (followUp && (!followUpSlot || followUpSlot.state === "stopped") && !input.queuedHandoff &&
      (followUp.sessionId || /^(claude|codex|agy(?:-cli)?):/.test(followUp.target ?? ""))) {
    throw new DispatchError(409, "unknown_follow_up", "cannot find a verified session for this follow-up; check the worker in health");
  }

  const availableKinds = availableSlots
    .map((s) => slotIdentity(s).kind)
    .filter((k): k is WorkerKind => k !== null);
  const preferredTieKinds: WorkerKind[] = [
    ...(followUpIdentity?.kind ? [followUpIdentity.kind] : []),
    ...availableKinds,
  ];

  const targetKind = input.request.reviewAuthor
    ? reviewProvider(input, askedTier)
    : selectProvider(askedKind, input.usage, preferredTieKinds, input.now, askedModel, input.defaults, askedTier);
  // Do not carry an asked model across a provider override (e.g. Claude model name onto Codex).
  const providerOverridden = askedKind !== null && targetKind !== askedKind;
  const effectiveAskedModel = providerOverridden ? null : askedModel;
  const { tier, tierDowngraded } = resolveTier(askedTier, targetKind, input, effectiveAskedModel);
  tierOut.value = { tier, tierDowngraded };
  const defaultModel = normalizeModel(input.defaults?.[tier]?.[targetKind]?.model);
  const targetModel = providerOverridden ? defaultModel : (askedModel ?? defaultModel);

  if (
    followUpSlot && followUpIdentity?.kind && isSlotAvailable(followUpSlot) && followUpSlot.idleSince !== null &&
    Math.max(0, input.now - followUpSlot.idleSince) < warmWindowMs
  ) {
    const { kind, model } = followUpIdentity;
    const slotUsage = input.usage.find((u) => u.provider === kind);
    const reuse = { action: "reuse-chat", pane: followUpSlot.pane, kind, model } as const;
    if (!slotUsage?.authError && (askedModel === null || askedModel === model)) {
      if (askedKind === null || askedKind === kind) {
        const tierModel = askedTier && !askedModel ? candidateModel(kind, askedKind, askedTier, null, input) : null;
        if (tierModel === null || tierModel === model) {
          const warm = evaluateUsage(slotUsage, input.now, model);
          // Keep a feasible warm chat. Below the floor it must also beat or tie the best fresh launch.
          if (!warm.underFloor) return reuse;
          const freshUsage = input.usage.find((u) => u.provider === targetKind);
          if (compareUsage(warm, evaluateUsage(freshUsage, input.now, targetModel)) <= 0) return reuse;
        }
      } else if (targetKind === kind) {
        // A provider override scored the launch model, so only reuse a chat that can realize that choice.
        const launchModel = targetModel ?? (kind === "agy" ? DEFAULT_AGY_MODEL : null);
        if (launchModel === null || launchModel === model) return reuse;
      }
    }
  }

  let handoff: string | undefined;
  if (followUp) {
    const taskMeta = followUpSlot ? slotLastTaskMeta(followUpSlot) : null;
    // A cached turn-end tail can contain text still in the user's composer.
    // A readiness rejection for background work or unread messages leaves the reply usable.
    const summaryUnsafe = Boolean(followUpSlot?.pendingUserInput &&
      (followUpSlot.unavailableReason === undefined || followUpSlot.composerUnsafe));
    const previousSummary = summaryUnsafe ? null : followUpSlot?.lastSummary ?? taskMeta?.summary;
    const summary = followUp.summary ?? previousSummary;
    const diffStat = followUp.diffStat ?? followUpSlot?.lastDiffStat ?? taskMeta?.diffStat ?? null;
    let reason: string = "follow-up";
    if (!followUpSlot || followUpSlot.state === "stopped") {
      reason = "prior worker stopped or missing";
    } else if (!isSlotAvailable(followUpSlot)) {
      const why = idleUnavailableReason(followUpSlot);
      reason = why ? `prior worker not reusable: ${why}` : `prior worker busy (${followUpSlot.state})`;
    } else if (followUpSlot.idleSince === null || Math.max(0, input.now - followUpSlot.idleSince) >= warmWindowMs) {
      reason = "cold follow-up (>= 15 min)";
    } else if (askedModel && followUpIdentity?.model !== askedModel) {
      reason = "model change";
    } else if (askedKind && targetKind !== followUpIdentity?.kind) {
      reason = "provider change";
    }
    handoff = (!followUpSlot || (followUpSlot.state === "stopped" && !summary) ? input.queuedHandoff : undefined) ?? buildHandoff({
      summary,
      diffStat,
      fromPane: followUpSlot?.pane ?? followUp.pane ?? null,
      fromLabel: taskMeta?.label ?? followUp.label ?? null,
      fromSession: followUpSlot?.sessionId ?? followUp.sessionId ?? null,
      reason,
    });
  }

  const needsFreePane = Boolean(followUp && (!followUpSlot || followUpSlot.state === "stopped"));
  const chosen = chooseAvailableSlot(
    needsFreePane ? [] : availableSlots,
    targetKind,
    targetModel,
    followUpSlot?.pane ?? null,
    input.now,
    warmWindowMs,
  );

  if (chosen) {
    return {
      action: "fresh-session",
      pane: chosen.pane,
      kind: targetKind,
      model: targetModel,
      ...(handoff !== undefined ? { handoff } : {}),
    };
  }

  // Never open a new pane while an idle worker exists. When the idle panes cannot be reused safely,
  // defer and name each pane's reason. (The reviewed implementer's own pane does not count.)
  const rejected = liveSlots
    .filter(s => !(input.request.reviewImplementer && s.agentId === input.request.reviewImplementer))
    .map(idleUnavailableReason)
    .filter((why): why is string => why !== null);
  if (rejected.length > 0 && !needsFreePane) {
    return {
      action: "queue",
      reason: `no idle worker can be reused safely: ${rejected.join("; ")}`,
      ...(handoff !== undefined ? { handoff } : {}),
    };
  }

  if (liveSlots.length < cap) {
    return {
      action: "new-slot",
      kind: targetKind,
      model: targetModel,
      ...(handoff !== undefined ? { handoff } : {}),
    };
  }

  return {
    action: "queue",
    ...(needsFreePane ? { needsFreePane: true as const } : {}),
    reason: needsFreePane ? freePaneQueueReason(cap) : `workstream at worker cap (${cap}) with no free slot`,
    ...(handoff !== undefined ? { handoff } : {}),
  };
}

// ---------- Small Queue ----------

export interface QueuedDispatch {
  id: string;
  workstreamId: string;
  request: DispatchRequest;
  actorId?: string | null;
  handoff?: string;
  enqueuedAt: number;
  waitingForSignIn?: WorkerKind;
  /** Retried on each healthy refresh: an idle worker could not be reused yet (draft, background work, unread messages, unreadable state). */
  waitingForWorkerInput?: boolean;
  /** Latest reason it is still waiting (for op:"health"). */
  reason?: string;
}

function queueItemKey(workstreamId: string, id: string): string {
  return `${workstreamId}\u0000${id}`;
}

export class DispatchQueue {
  private readonly queues = new Map<string, QueuedDispatch[]>();
  private seq = 0;

  enqueue(workstreamId: string, request: DispatchRequest, now: number, handoff?: string): QueuedDispatch {
    const item: QueuedDispatch = {
      id: `dq-${++this.seq}`,
      workstreamId,
      request,
      ...(request.actorId !== undefined ? { actorId: request.actorId } : {}),
      ...(handoff !== undefined ? { handoff } : {}),
      enqueuedAt: now,
    };
    const list = this.queues.get(workstreamId) ?? [];
    list.push(item);
    this.queues.set(workstreamId, list);
    return item;
  }

  peek(workstreamId: string): QueuedDispatch | undefined {
    return this.queues.get(workstreamId)?.[0];
  }

  shift(workstreamId: string): QueuedDispatch | undefined {
    const list = this.queues.get(workstreamId);
    if (!list || list.length === 0) return undefined;
    const head = list.shift();
    if (list.length === 0) this.queues.delete(workstreamId);
    return head;
  }

  prepend(item: QueuedDispatch): void {
    const list = this.queues.get(item.workstreamId) ?? [];
    list.unshift(item);
    this.queues.set(item.workstreamId, list);
  }

  remove(workstreamId: string, id: string): boolean {
    const list = this.queues.get(workstreamId);
    if (!list) return false;
    const idx = list.findIndex((i) => i.id === id);
    if (idx < 0) return false;
    list.splice(idx, 1);
    if (list.length === 0) this.queues.delete(workstreamId);
    return true;
  }

  list(workstreamId?: string): QueuedDispatch[] {
    if (workstreamId !== undefined) return [...(this.queues.get(workstreamId) ?? [])];
    return [...this.queues.values()].flat();
  }

  size(workstreamId?: string): number {
    if (workstreamId !== undefined) return this.queues.get(workstreamId)?.length ?? 0;
    let total = 0;
    for (const list of this.queues.values()) total += list.length;
    return total;
  }

  clear(workstreamId?: string): void {
    if (workstreamId !== undefined) this.queues.delete(workstreamId);
    else this.queues.clear();
  }
}

// ---------- Executor Abstraction & Workers Tab Placement ----------

export interface HerdrTabOps {
  listWorkspaces: (socketPath?: string) => Promise<{ workspace_id: string; label?: string | null }[]>;
  createWorkspace: (
    cwd: string | null,
    label: string | null,
    focus: boolean,
    socketPath?: string,
  ) => Promise<{ workspace: { workspace_id: string; label?: string | null }; tab: { tab_id: string }; root_pane: { pane_id: string } }>;
  listTabs: (
    workspaceId: string | null,
    socketPath?: string,
  ) => Promise<{ tab_id: string; workspace_id: string; label: string }[]>;
  createTab: (
    workspaceId: string | null,
    label: string | null,
    cwd: string | null,
    focus: boolean,
    socketPath?: string,
  ) => Promise<{ tab: { tab_id: string }; root_pane: { pane_id: string } }>;
  listPanes: (
    workspaceId: string | null,
    socketPath?: string,
  ) => Promise<{ pane_id: string; tab_id: string; agent: string | null }[]>;
  splitTargetPane: (
    paneId: string,
    cwd: string | null,
    direction: "right" | "down",
    focus: boolean,
    socketPath?: string,
  ) => Promise<{ pane_id: string }>;
  /** Optional: without it (and resizePane) a full workers tab grows by splitting its last pane to the right. */
  paneLayout?: (paneId: string, socketPath?: string) => Promise<HerdrPaneLayout>;
  resizePane?: (
    paneId: string,
    direction: "left" | "right" | "up" | "down",
    amount: number,
    socketPath?: string,
  ) => Promise<void>;
}

export interface WorkerGridSplit {
  paneId: string;
  direction: "right" | "down";
  /** After the split, move the root vertical edge so the left column is one third wide (2x2 -> 2x3). */
  leftColumnToThird: boolean;
}

/**
 * Chooses the next split so the workers tab grows 1x1 -> 1x2 -> 2x2 -> 2x3 using only splits:
 * 1 pane: split it right. 2: split the left pane down. 3: split the tall right pane down.
 * 4: split the top-right pane right, then narrow the left column to 1/3. 5: split the wide
 * bottom-right pane right. 6 or more (or an unexpected shape): split the largest pane along its
 * longer side (terminal cells are about twice as tall as wide).
 */
export function planWorkerGridSplit(layout: HerdrPaneLayout): WorkerGridSplit | null {
  const panes = layout.panes;
  if (panes.length === 0) return null;
  const area = (p: (typeof panes)[number]) => p.rect.width * p.rect.height;
  const largest = [...panes].sort((a, b) => area(b) - area(a) || a.rect.y - b.rect.y || a.rect.x - b.rect.x)[0]!;
  const fallback: WorkerGridSplit = {
    paneId: largest.pane_id,
    direction: largest.rect.width / 2 >= largest.rect.height ? "right" : "down",
    leftColumnToThird: false,
  };
  switch (panes.length) {
    case 1:
      return { paneId: panes[0]!.pane_id, direction: "right", leftColumnToThird: false };
    case 2: {
      const left = [...panes].sort((a, b) => a.rect.x - b.rect.x)[0]!;
      return { paneId: left.pane_id, direction: "down", leftColumnToThird: false };
    }
    case 3:
      return { paneId: largest.pane_id, direction: "down", leftColumnToThird: false };
    case 4: {
      const topRight = [...panes].sort((a, b) => a.rect.y - b.rect.y || b.rect.x - a.rect.x)[0]!;
      return { paneId: topRight.pane_id, direction: "right", leftColumnToThird: true };
    }
    case 5:
      return { paneId: largest.pane_id, direction: "right", leftColumnToThird: false };
    default:
      return fallback;
  }
}

async function splitWorkersTabGrid(
  herdr: HerdrTabOps,
  tabPanes: { pane_id: string }[],
  cwd: string | null,
  socketPath: string | undefined,
): Promise<{ pane_id: string }> {
  const anchor = tabPanes[tabPanes.length - 1]!;
  if (!herdr.paneLayout || !herdr.resizePane) {
    return herdr.splitTargetPane(anchor.pane_id, cwd, "right", false, socketPath);
  }
  const plan = planWorkerGridSplit(await herdr.paneLayout(anchor.pane_id, socketPath));
  if (!plan) return herdr.splitTargetPane(anchor.pane_id, cwd, "right", false, socketPath);
  const split = await herdr.splitTargetPane(plan.paneId, cwd, plan.direction, false, socketPath);
  if (plan.leftColumnToThird) {
    try {
      const after = await herdr.paneLayout(split.pane_id, socketPath);
      const root = after.splits.find(
        (s) => s.direction === "right" && s.rect.x === after.area.x && s.rect.width === after.area.width,
      );
      const leftPane = after.panes.find((p) => p.rect.x === after.area.x);
      const delta = root ? root.ratio - 1 / 3 : 0;
      if (leftPane && delta > 0.01) await herdr.resizePane(leftPane.pane_id, "left", delta, socketPath);
    } catch {
      // Layout is cosmetic: the new pane exists, so a failed resize must not fail the dispatch.
    }
  }
  return split;
}

export interface SplitWorkersTabInput {
  workspaceId?: string | null;
  workspaceName?: string | null;
  cwd?: string | null;
  claimedPanes?: Set<string>;
  socketPath?: string;
  tabLabel?: string;
}

/**
 * Allocates a pane in the workstream's `"workers"` herdr tab (without stealing focus):
 * reuses an unclaimed free shell pane in that tab, else splits an existing pane in that tab,
 * else creates the `"workers"` tab (and workspace if needed).
 */
export async function splitWorkerPaneInTab(
  herdr: HerdrTabOps,
  input: SplitWorkersTabInput,
): Promise<{ paneId: string; tabId: string; workspaceId: string; createdTab: boolean }> {
  const tabLabel = input.tabLabel ?? WORKERS_TAB_LABEL;
  const cwd = input.cwd ?? null;
  const claimed = input.claimedPanes;
  const spaces = await herdr.listWorkspaces(input.socketPath);
  const existingWs =
    spaces.find((w) => input.workspaceId && w.workspace_id === input.workspaceId) ??
    spaces.find((w) => input.workspaceName && w.label === input.workspaceName);

  let workspaceId: string;
  if (existingWs) {
    workspaceId = existingWs.workspace_id;
  } else {
    const createdWs = await herdr.createWorkspace(cwd, input.workspaceName ?? null, false, input.socketPath);
    workspaceId = createdWs.workspace.workspace_id;
  }

  const tabs = await herdr.listTabs(workspaceId, input.socketPath);
  const workersTab = tabs.find((t) => t.workspace_id === workspaceId && t.label === tabLabel);

  if (!workersTab) {
    const created = await herdr.createTab(workspaceId, tabLabel, cwd, false, input.socketPath);
    claimed?.add(created.root_pane.pane_id);
    return { paneId: created.root_pane.pane_id, tabId: created.tab.tab_id, workspaceId, createdTab: true };
  }

  const panes = await herdr.listPanes(workspaceId, input.socketPath);
  const tabPanes = panes.filter((p) => p.tab_id === workersTab.tab_id);
  const freePane = tabPanes.find((p) => !p.agent && !claimed?.has(p.pane_id));
  if (freePane) {
    claimed?.add(freePane.pane_id);
    return { paneId: freePane.pane_id, tabId: workersTab.tab_id, workspaceId, createdTab: false };
  }

  if (tabPanes.length > 0) {
    const split = await splitWorkersTabGrid(herdr, tabPanes, cwd, input.socketPath);
    claimed?.add(split.pane_id);
    return { paneId: split.pane_id, tabId: workersTab.tab_id, workspaceId, createdTab: false };
  }

  const created = await herdr.createTab(workspaceId, tabLabel, cwd, false, input.socketPath);
  claimed?.add(created.root_pane.pane_id);
  return { paneId: created.root_pane.pane_id, tabId: created.tab.tab_id, workspaceId, createdTab: true };
}

export interface SplitWorkerPaneInput {
  workstreamId: string;
  workspaceId?: string | null;
  workspaceName?: string | null;
  cwd?: string | null;
  tabLabel: string;
}

export interface StartInPaneInput {
  paneId: string;
  name: string;
  kind: WorkerKind;
  model: string | null;
  args: string[];
  workstreamId: string;
  ideaId: string;
  label: string;
  replaceExisting: boolean;
  restore?: DispatchRequest["restore"];
  expectedOccupant?: {
    agentId?: string | null;
    kind?: WorkerKind | null;
    model?: string | null;
    sessionId?: string | null;
  } | null;
  provenance: "dispatch";
}

export interface StartInPaneResult {
  paneId: string;
  agentId?: string | null;
  sessionId?: string | null;
  replacedAgentIds?: string[];
}

export interface VerifyOccupantInput {
  mode: "reuse" | "restart";
  paneId: string;
  workstreamId: string;
  expectedAgentId?: string | null;
  expectedKind: WorkerKind;
  expectedModel: string | null;
  expectedSessionId?: string | null;
}

export interface AssignWorkerInput {
  paneId: string;
  agentId?: string | null;
  sessionId?: string | null;
  replacedAgentIds?: readonly string[];
  profileArgs?: string[];
  workstreamId: string;
  ideaId: string;
  label: string;
  task?: string | null;
  actorId?: string | null;
  provenance: "dispatch";
  followUp: boolean;
}

export interface DispatchExecutor {
  /** Same clock used to timestamp registry status events during startup. */
  now?: () => number;
  notifyDropped?: (item: QueuedDispatch, error: string) => Promise<void>;
  verifyRestore?(restore: NonNullable<DispatchRequest["restore"]>, idea: string): void;
  splitWorkerPane(input: SplitWorkerPaneInput): Promise<{ paneId: string } | string>;
  verifyOccupant?(input: VerifyOccupantInput): Promise<void>;
  startInPane(input: StartInPaneInput): Promise<StartInPaneResult | void>;
  prompt(paneId: string, text: string): Promise<void>;
  assign(input: AssignWorkerInput): Promise<void>;
}

/** How many numbered names a restart tries when its own pane still holds the old name. */
const STALE_NAME_RETRIES = 3;

/**
 * Starts a worker agent and returns the name it got. A pane that was just split can still be
 * loading its shell, so herdr refuses with agent_pane_busy: wait that out (startInFreshShell, up
 * to 5 s). A name left on the terminal by an exited agent in this same pane (or a verified stale
 * pane in `staleNamePanes`, such as a previous coordinator's bare shell after moving tabs): retry
 * with -r1..-r3.
 */
export async function startWorkerWithRetries(
  start: (name: string) => Promise<void>,
  baseName: string,
  paneId: string,
  waitForShell: (launch: () => Promise<void>) => Promise<void> = startInFreshShell,
  staleNamePanes: readonly string[] = [],
): Promise<string> {
  const allowedPanes = [paneId, ...staleNamePanes];
  let name = baseName;
  for (let attempt = 1; ; attempt++) {
    try {
      await waitForShell(() => start(name));
      return name;
    } catch (err) {
      if (attempt > STALE_NAME_RETRIES || !nameTakenOnlyByPanes(err, allowedPanes)) throw err;
      name = nextRetryName(baseName, attempt);
    }
  }
}

/** Increments an existing `-r<n>` suffix instead of stacking `-r1-r1`, keeping names within 32 chars. */
export function nextRetryName(baseName: string, attempt: number): string {
  const m = baseName.match(/^(.*)-r(\d+)$/);
  if (m && m[1] && m[2]) {
    const start = Number(m[2]);
    if (Number.isSafeInteger(start) && start >= 0) {
      return retryWorkerName(m[1], start + attempt);
    }
  }
  return retryWorkerName(baseName, attempt);
}

/**
 * The slot that describes a pane's current occupant. A reused pane also keeps stopped records of earlier
 * workers (for example an agy worker before the codex one now running there); those must not decide the
 * expected occupant, or the restart refuses the live agent as a mismatch.
 */
export function slotForPane(slots: readonly DispatchSlot[], pane: string): DispatchSlot | undefined {
  const inPane = slots.filter((s) => s.pane === pane);
  return inPane.find((s) => s.state !== "stopped") ?? inPane[0];
}

/**
 * True when herdr refused a start with agent_name_taken and every holder of the name is in `paneIds`.
 * herdr keeps an exited agent's launch name on its old terminal, so restarting in place or moving a
 * stopped coordinator to another pane hits the stale name held by the destination or old bare shell.
 */
export function nameTakenOnlyByPanes(err: unknown, paneIds: readonly string[]): boolean {
  if (!(err instanceof HerdrError) || err.code !== "agent_name_taken") return false;
  const allowed = new Set(paneIds.filter(Boolean));
  if (allowed.size === 0) return false;
  const panes = [...err.message.matchAll(/pane_id=(\S+)/g)].map((m) => m[1]);
  return panes.length > 0 && panes.every((p) => typeof p === "string" && allowed.has(p));
}

/**
 * True when herdr refused a start with agent_name_taken and every holder of the name is `paneId`
 * itself. herdr keeps a worker's name on its pane's terminal after the agent exits, so a restart
 * in place hits its own stale name.
 */
export function nameTakenOnlyByPane(err: unknown, paneId: string): boolean {
  return nameTakenOnlyByPanes(err, [paneId]);
}

/** The name for restart attempt `attempt` (1, 2, ...): the base name with a numbered suffix, at most 32 characters. */
export function retryWorkerName(name: string, attempt: number): string {
  const suffix = `-r${attempt}`;
  return name.slice(0, 32 - suffix.length) + suffix;
}

export function workerNameForLabel(label: string, paneId: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20) || "worker";
  // herdr accepts only lowercase names of 1-32 characters, and pane IDs such as "w8:pK" carry capitals.
  const paneSlug = paneId.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(-6) || "pane";
  return `wrk-${slug}-${paneSlug}`.slice(0, 32);
}

export interface DispatchRunInput {
  workstreamId: string;
  workspaceId?: string | null;
  workspaceName?: string | null;
  cwd?: string | null;
  slots: readonly DispatchSlot[];
  request: DispatchRequest;
  usage: readonly ProviderUsage[];
  cap?: number;
  warmWindowMs?: number;
  now: number;
}

export type DispatchRunResult =
  | {
      status: "dispatched";
      paneId: string;
      agentId: string | null;
      decision: Exclude<DispatchDecision, { action: "queue" }>;
    }
  | {
      status: "queued";
      decision: Extract<DispatchDecision, { action: "queue" }>;
      queued: QueuedDispatch;
    };

export interface DrainInput {
  workstreamId: string;
  workspaceId?: string | null;
  workspaceName?: string | null;
  cwd?: string | null;
  slots: readonly DispatchSlot[];
  usage: readonly ProviderUsage[];
  cap?: number;
  warmWindowMs?: number;
  now: number;
}

export interface DrainResult {
  dispatched: { item: QueuedDispatch; paneId: string; decision: Exclude<DispatchDecision, { action: "queue" }> }[];
  failed: { item: QueuedDispatch; error: string } | null;
  remaining: number;
}

export interface SlotReservation {
  pane: string;
  workstreamId: string;
  /**
   * "busy": dispatch succeeded and the worker is expected to be running a turn.
   * "failed_occupied": a partial executor failure occurred after mutating or allocating the pane
   * (e.g. splitWorkerPane succeeded before startInPane failed, or startInPane/prompt failed on an
   * existing pane). Held conservatively as unavailable and counted toward cap until cleared.
   */
  status: "busy" | "failed_occupied";
  restorePhase?: "unassigned" | "assigned";
  kind: WorkerKind;
  model: string | null;
  launchArgs: string[];
  label: string;
  idea: string;
  agentId: string | null;
  sessionId: string | null;
  reservedAt: number;
  isNewSlot: boolean;
  observedInSnapshot: boolean;
  observedWorking: boolean;
  baseline: {
    state: string;
    idleSince: number | null;
    sessionId: string | null;
  } | null;
}

/**
 * Coordinates pure decisions, queueing at cap, per-workstream serialization, slot reservations
 * (to guard against overlapping calls and stale caller snapshots), and execution via `DispatchExecutor`.
 *
 * Reservation lifecycle and release rules (reconciled on every `dispatch`, `drain`, or `reconcile` call):
 * 1. Stale caller snapshots (unchanged baseline `idleSince`, or missing a newly split `new-slot` pane)
 *    keep the reservation active so subsequent calls cannot double-book the pane or allocate past cap=6.
 * 2. A fresh snapshot releases a reservation automatically when any of the following hold:
 *    - The pane enters `"stopped"`, or disappears after previously being observed in a snapshot (closed).
 *    - The pane was observed `"working"`/`"blocked"` after reservation (`observedWorking = true`) and
 *      later reports `"idle"` or `"done"` with `turnEnded !== false` and no waiting message.
 *    - The pane reports `"idle"` or `"done"` (with `turnEnded !== false`, no waiting message) and its
 *      `idleSince` is later than both the reservation timestamp and the original idle observation.
 * 3. Conservative `"failed_occupied"` reservations from partial executor failures follow the same fresh
 *    observation release rules (recovery to post-failure idle/done, stopped, or closed), or can be
 *    cleared explicitly via `release(workstreamId, paneId)` after external pane cleanup.
 */
export class DispatchCoordinator {
  readonly executor: DispatchExecutor;
  readonly queue: DispatchQueue;
  private readonly workstreamReservations = new Map<string, Map<string, SlotReservation>>();
  /** Queue items that left the queue by starting, for a clear `dispatch-cancel` error. */
  private readonly startedQueueItems = new Map<string, { workstreamId: string; pane: string }>();
  /** Queue items whose start is in progress (drain awaits executeDecision); keyed by workstream and ID. */
  private readonly startingQueueItems = new Set<string>();
  private readonly locks = new Map<string, Promise<void>>();

  readonly defaults: ExecutorDefaults;

  constructor(executor: DispatchExecutor, queue: DispatchQueue = new DispatchQueue(), defaults: ExecutorDefaults = {}) {
    this.executor = executor;
    this.queue = queue;
    this.defaults = defaults;
  }

  /** Launch args for a worker: model args plus the tier's default effort flag for the kind. */
  private launchArgsFor(kind: WorkerKind, model: string | null, tier: ExecutorTier | undefined): string[] {
    return [...workerLaunchArgs(kind, model), ...effortArgs(kind, this.defaults[tier ?? "light"]?.[kind]?.effort)];
  }

  private async withWorkstreamLock<T>(workstreamId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(workstreamId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.catch(() => undefined).then(() => gate);
    this.locks.set(workstreamId, next);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(workstreamId) === next) {
        this.locks.delete(workstreamId);
      }
    }
  }

  private wsMap(workstreamId: string): Map<string, SlotReservation> {
    let map = this.workstreamReservations.get(workstreamId);
    if (!map) {
      map = new Map<string, SlotReservation>();
      this.workstreamReservations.set(workstreamId, map);
    }
    return map;
  }

  /** Lists active slot reservations (optionally filtered to one workstream). */
  reservations(workstreamId?: string): SlotReservation[] {
    if (workstreamId !== undefined) {
      return [...(this.workstreamReservations.get(workstreamId)?.values() ?? [])].map((r) => ({ ...r }));
    }
    const out: SlotReservation[] = [];
    for (const map of this.workstreamReservations.values()) {
      for (const r of map.values()) out.push({ ...r });
    }
    return out;
  }

  /** Explicitly releases a slot reservation (e.g. after external cleanup of a failed pane). */
  release(workstreamId: string, paneId: string): boolean {
    const map = this.workstreamReservations.get(workstreamId);
    if (!map) return false;
    const deleted = map.delete(paneId);
    if (map.size === 0) this.workstreamReservations.delete(workstreamId);
    return deleted;
  }

  /** Recheck failed launches whose occupancy cannot be determined from the dispatch rows. */
  async reconcileRestorePanes(
    wsId: string, rows: readonly DispatchedWorkerRow[], slots: readonly DispatchSlot[],
    occupiedPanes: () => Promise<ReadonlySet<string>>,
  ): Promise<void> {
    const uncertain: SlotReservation[] = [];
    for (const res of this.workstreamReservations.get(wsId)?.values() ?? []) {
      if (res.restorePhase === "unassigned") {
        uncertain.push(res);
      } else if (res.restorePhase === "assigned") {
        if (!rows.some(row => row.agent_id === res.agentId)) this.release(wsId, res.pane);
        else if (!slots.some(s => s.pane === res.pane && s.agentId === res.agentId && s.state !== "stopped")) uncertain.push(res);
      }
    }
    if (!uncertain.length) return;
    const occupied = await occupiedPanes().catch(() => null);
    if (!occupied) return; // Retry on the next refresh. An unavailable inventory cannot prove a pane is free.
    for (const res of uncertain) {
      if (!occupied.has(res.pane) && this.workstreamReservations.get(wsId)?.get(res.pane) === res) {
        this.release(wsId, res.pane);
      }
    }
  }

  /** Updates a busy reservation's tracked agent/session when its worker rotates session in place. */
  rebindReservationAgent(paneId: string, fromAgentId: string, toAgentId: string, toSessionId: string | null): void {
    for (const map of this.workstreamReservations.values()) {
      const res = map.get(paneId);
      if (res && res.status === "busy" && res.agentId === fromAgentId) {
        res.agentId = toAgentId;
        res.sessionId = toSessionId;
      }
    }
  }

  /**
   * Reconciles stored reservations for `workstreamId` against `freshSlots` and returns the effective
   * slot list (releasing completed/stopped/closed reservations and overlaying active/failed ones).
   */
  reconcile(workstreamId: string, freshSlots: readonly DispatchSlot[]): DispatchSlot[] {
    const map = this.workstreamReservations.get(workstreamId);
    if (!map || map.size === 0) {
      return freshSlots.map((s) => ({ ...s }));
    }

    const overlaid = new Map<string, DispatchSlot>();

    for (const [pane, res] of [...map.entries()]) {
      const snap = res.restorePhase === "assigned"
        ? freshSlots.find(s => s.pane === pane && s.agentId === res.agentId)
        : slotForPane(freshSlots, pane);
      if (res.restorePhase === "unassigned" || (res.restorePhase === "assigned" && snap?.state === "stopped")) {
        // A restore can resurrect the same row in the same pane. Its pre-launch stopped
        // snapshot can recur during this drain. Only fresh inventory proves that it exited.
        overlaid.set(pane, this.reservationAsSlot(res, snap ?? null));
        continue;
      }
      if (!snap) {
        if (!res.isNewSlot || res.observedInSnapshot) {
          // Existing or previously-observed pane is no longer listed -> closed/removed.
          map.delete(pane);
          continue;
        }
        // Newly split slot has not appeared in caller snapshot yet: keep it counted and busy.
        overlaid.set(pane, this.reservationAsSlot(res, null));
        continue;
      }

      res.observedInSnapshot = true;

      if (snap.state === "stopped") {
        map.delete(pane);
        continue;
      }

      if (snap.state === "working" || snap.state === "blocked") {
        res.observedWorking = true;
        overlaid.set(pane, this.reservationAsSlot(res, snap));
        continue;
      }

      if (snap.state === "idle" || snap.state === "done") {
        const turnReady = snap.turnEnded !== false && !snap.waitingMessage && (snap.waitingMessages ?? 0) === 0;
        const idleBaseline = Math.max(res.reservedAt, res.baseline?.idleSince ?? res.reservedAt);
        const advancedPastBaseline = snap.idleSince !== null && snap.idleSince > idleBaseline;

        if (turnReady && (res.observedWorking || advancedPastBaseline)) {
          map.delete(pane);
          continue;
        }
        // The turn ended but messages wait (Herdr readiness recorded why). Keep the reservation until
        // they are read, but show the idle worker as it is, so dispatch defers instead of opening a pane.
        if (snap.turnEnded !== false && snap.unavailableReason && (res.observedWorking || advancedPastBaseline)) {
          overlaid.set(pane, { ...snap });
          continue;
        }
      }

      // Stale snapshot (or unknown/booting state before turn completes): preserve reservation overlay.
      overlaid.set(pane, this.reservationAsSlot(res, snap));
    }

    if (map.size === 0) this.workstreamReservations.delete(workstreamId);

    // Count the reservation once even if the pane also has rows from earlier workers.
    return [...freshSlots.filter(s => !overlaid.has(s.pane)).map(s => ({ ...s })), ...overlaid.values()];
  }

  private reservationAsSlot(res: SlotReservation, snap: DispatchSlot | null): DispatchSlot {
    const effectiveState =
      res.status === "failed_occupied"
        ? snap?.state === "working" || snap?.state === "blocked"
          ? snap.state
          : "unknown"
        : snap?.state === "blocked"
          ? "blocked"
          : "working";

    return {
      ...(snap ?? {}),
      pane: res.pane,
      state: effectiveState,
      idleSince: null,
      turnEnded: false,
      kind: res.kind,
      model: res.model,
      launchArgs: res.launchArgs,
      lastTask: { label: res.label, idea: res.idea },
      agentId: res.agentId ?? snap?.agentId ?? null,
      sessionId: res.sessionId ?? snap?.sessionId ?? null,
      dispatchStarted: true,
    };
  }

  private recordReservation(res: SlotReservation): void {
    this.wsMap(res.workstreamId).set(res.pane, res);
  }

  private async executeDecision(
    decision: Exclude<DispatchDecision, { action: "queue" }>,
    ctx: {
      workstreamId: string;
      workspaceId?: string | null;
      workspaceName?: string | null;
      cwd?: string | null;
      rawSlots: readonly DispatchSlot[];
      request: DispatchRequest;
      now: number;
    },
  ): Promise<{ paneId: string; agentId: string | null }> {
    if (decision.action === "reuse-chat") {
      const raw = slotForPane(ctx.rawSlots, decision.pane);
      const rawId = raw ? slotIdentity(raw) : null;
      const baseline = raw
        ? { state: raw.state, idleSince: raw.idleSince, sessionId: raw.sessionId ?? null }
        : null;
      const launchArgs = raw?.launchArgs
        ? Array.isArray(raw.launchArgs)
          ? [...raw.launchArgs]
          : [raw.launchArgs]
        : this.launchArgsFor(decision.kind, decision.model, decision.tier);

      const recordReuseFailure = () => {
        this.recordReservation({
          pane: decision.pane,
          workstreamId: ctx.workstreamId,
          status: "failed_occupied",
          kind: decision.kind,
          model: decision.model,
          launchArgs,
          label: ctx.request.label,
          idea: ctx.request.idea,
          agentId: raw?.agentId ?? null,
          sessionId: raw?.sessionId ?? null,
          reservedAt: ctx.now,
          isNewSlot: false,
          observedInSnapshot: Boolean(raw),
          observedWorking: false,
          baseline,
        });
      };

      try {
        await this.executor.verifyOccupant?.({
          mode: "reuse",
          paneId: decision.pane,
          workstreamId: ctx.workstreamId,
          expectedAgentId: raw?.agentId ?? null,
          expectedKind: rawId?.kind ?? decision.kind,
          expectedModel: rawId?.model ?? decision.model,
          expectedSessionId: raw?.sessionId ?? null,
        });
      } catch (err) {
        if (!(err instanceof PaneRejectedError) && !(err instanceof DispatchError && err.code === "worker_input_pending")) recordReuseFailure();
        throw err;
      }

      await this.executor.assign({
        paneId: decision.pane,
        agentId: raw?.agentId ?? null,
        sessionId: raw?.sessionId ?? null,
        workstreamId: ctx.workstreamId,
        ideaId: ctx.request.idea,
        label: ctx.request.label,
        task: ctx.request.brief.trim().slice(0, 300),
        actorId: ctx.request.actorId ?? null,
        provenance: "dispatch",
        followUp: true,
      });

      try {
        await this.executor.prompt(decision.pane, ctx.request.brief.trim());
      } catch (err) {
        // Prompt may have timed out after partial delivery; hold pane conservatively.
        recordReuseFailure();
        throw err;
      }

      this.recordReservation({
        pane: decision.pane,
        workstreamId: ctx.workstreamId,
        status: "busy",
        kind: decision.kind,
        model: decision.model,
        launchArgs,
        label: ctx.request.label,
        idea: ctx.request.idea,
        agentId: raw?.agentId ?? null,
        sessionId: raw?.sessionId ?? null,
        reservedAt: ctx.now,
        isNewSlot: false,
        observedInSnapshot: Boolean(raw),
        observedWorking: false,
        baseline,
      });
      return { paneId: decision.pane, agentId: raw?.agentId ?? null };
    }

    const restore = ctx.request.restore;
    const args = restore ? resumeArgs(restore.kind, restore.sessionId) : [];
    if (!args) throw new DispatchError(409, "invalid_session", "invalid worker resume session");
    let profileArgs: string[];
    if (restore && !ctx.request.model && !ctx.request.tier) {
      // Older dispatch rows predate saved profiles. Leave their model and effort to the CLI,
      // but restore the worker's non-interactive edit mode for Antigravity.
      profileArgs = restore.profileArgs ?? (restore.kind === "agy" ? ["--mode", "accept-edits"] : []);
    } else {
      profileArgs = this.launchArgsFor(decision.kind, decision.model, decision.tier);
    }
    args.push(...profileArgs);

    let paneId: string;
    let replaceExisting: boolean;
    let isNewSlot: boolean;
    if (decision.action === "new-slot") {
      const created = await this.executor.splitWorkerPane({
        workstreamId: ctx.workstreamId,
        workspaceId: ctx.workspaceId ?? null,
        workspaceName: ctx.workspaceName ?? null,
        cwd: ctx.cwd ?? null,
        tabLabel: WORKERS_TAB_LABEL,
      });
      paneId = typeof created === "string" ? created : created.paneId;
      replaceExisting = false;
      isNewSlot = true;
    } else {
      paneId = decision.pane;
      replaceExisting = true;
      isNewSlot = false;
    }

    const raw = slotForPane(ctx.rawSlots, paneId);
    const rawId = raw ? slotIdentity(raw) : null;
    const expectedOccupant = replaceExisting
      ? {
          agentId: raw?.agentId ?? null,
          kind: rawId?.kind ?? decision.kind,
          model: rawId?.model ?? null,
          sessionId: raw?.sessionId ?? null,
        }
      : null;
    const baseline = raw
      ? { state: raw.state, idleSince: raw.idleSince, sessionId: raw.sessionId ?? null }
      : null;
    let started: StartInPaneResult | void = undefined;
    let assigned = false;
    let reservedAt = ctx.now;

    try {
      if (replaceExisting) {
        await this.executor.verifyOccupant?.({
          mode: "restart",
          paneId,
          workstreamId: ctx.workstreamId,
          expectedAgentId: expectedOccupant?.agentId ?? null,
          expectedKind: expectedOccupant?.kind ?? decision.kind,
          expectedModel: expectedOccupant?.model ?? null,
          expectedSessionId: expectedOccupant?.sessionId ?? null,
        });
      }

      started = await this.executor.startInPane({
        paneId,
        name: workerNameForLabel(ctx.request.label, paneId),
        kind: decision.kind,
        model: decision.model,
        args,
        workstreamId: ctx.workstreamId,
        ideaId: ctx.request.idea,
        label: ctx.request.label,
        replaceExisting,
        expectedOccupant,
        restore,
        provenance: "dispatch",
      });

      await this.executor.assign({
        paneId,
        agentId: started?.agentId ?? null,
        sessionId: started?.sessionId ?? null,
        replacedAgentIds: started?.replacedAgentIds,
        profileArgs,
        workstreamId: ctx.workstreamId,
        ideaId: ctx.request.idea,
        label: ctx.request.label,
        task: ctx.request.brief.trim().slice(0, 300),
        actorId: ctx.request.actorId ?? null,
        provenance: "dispatch",
        followUp: Boolean(ctx.request.followUp),
      });

      assigned = true;
      const promptText = buildDispatchPrompt(ctx.request.brief, decision.handoff);
      // Binding observes the new CLI idle before it receives its first prompt.
      reservedAt = this.executor.now?.() ?? ctx.now;
      await this.executor.prompt(paneId, promptText);
    } catch (err) {
      if (err instanceof PaneRejectedError) throw err; // No input reached the pane.
      if (err instanceof DispatchError && (err.code === "worker_input_pending" || (restore && err.code === "restore_conflict"))) throw err;
      // Split already created a pane or startInPane already disrupted the existing pane:
      // hold a conservative reservation so concurrent/subsequent calls neither reuse it nor exceed cap.
      this.recordReservation({
        pane: paneId,
        workstreamId: ctx.workstreamId,
        status: "failed_occupied",
        restorePhase: restore ? (assigned ? "assigned" : "unassigned") : undefined,
        kind: decision.kind,
        model: decision.model,
        launchArgs: args,
        label: ctx.request.label,
        idea: ctx.request.idea,
        agentId: started?.agentId ?? null,
        sessionId: started?.sessionId ?? restore?.sessionId ?? null,
        reservedAt,
        isNewSlot,
        observedInSnapshot: !restore && Boolean(raw),
        observedWorking: false,
        baseline,
      });
      throw err;
    }

    this.recordReservation({
      pane: paneId,
      workstreamId: ctx.workstreamId,
      status: "busy",
      restorePhase: restore ? "assigned" : undefined,
      kind: decision.kind,
      model: decision.model,
      launchArgs: args,
      label: ctx.request.label,
      idea: ctx.request.idea,
      agentId: started?.agentId ?? null,
      sessionId: started?.sessionId ?? null,
      reservedAt,
      isNewSlot,
      observedInSnapshot: !restore && Boolean(raw),
      observedWorking: false,
      baseline,
    });

    return { paneId, agentId: started?.agentId ?? null };
  }

  /** Marks panes that failed the point-of-action check so the next decision tries another idle pane. */
  private withRejectedPanes(slots: readonly DispatchSlot[], rejected: ReadonlyMap<string, PaneRejectedError>): DispatchSlot[] {
    if (rejected.size === 0) return [...slots];
    return slots.map(s => {
      const err = rejected.get(s.pane);
      if (!err) return s;
      // The pane left idle since the snapshot: treat it as busy, not as an idle worker that blocks a new pane.
      if (err.reason === "not_idle") return { ...s, state: "working", turnEnded: false, idleSince: null, unavailableReason: undefined };
      const composerUnsafe = s.composerUnsafe || err.reason === "draft" || err.reason === "unreadable_input";
      return { ...s, pendingUserInput: true, unavailableReason: err.message, ...(composerUnsafe ? { composerUnsafe } : {}) };
    });
  }

  private async dropQueued(item: QueuedDispatch, error: string): Promise<void> {
    this.queue.remove(item.workstreamId, item.id);
    await this.executor.notifyDropped?.(item, error);
  }

  private async drainUnlocked(input: DrainInput, deferred = new Set<string>()): Promise<DrainResult> {
    const dispatched: DrainResult["dispatched"] = [];
    let failed: DrainResult["failed"] = null;

    for (const head of this.queue.list(input.workstreamId)) {
      // dispatch-cancel can remove a later item while an earlier one starts.
      if (!this.queue.list(input.workstreamId).some(item => item.id === head.id)) continue;
      const rejectedPanes = new Map<string, PaneRejectedError>();
      let stop = false;
      // Retries the same item on another idle pane when a pane fails the point-of-action check.
      for (;;) {
      const effectiveSlots = this.withRejectedPanes(this.reconcile(input.workstreamId, input.slots), rejectedPanes);
      let decision: DispatchDecision;
      try {
        if (head.request.restore) this.executor.verifyRestore?.(head.request.restore, head.request.idea);
        decision = decideDispatch({
          slots: effectiveSlots,
          request: head.request,
          queuedHandoff: head.handoff,
          usage: input.usage,
          cap: input.cap,
          warmWindowMs: input.warmWindowMs,
          now: input.now,
          defaults: this.defaults,
        });
      } catch (err) {
        if (!(err instanceof DispatchError)) throw err;
        failed ??= { item: head, error: err.message };
        if (err.code === "restore_auth" && head.request.restore) {
          head.waitingForSignIn = head.request.restore.kind;
          deferred.add(head.id);
          break;
        }
        if (err.status >= 500) { stop = true; break; }
        await this.dropQueued(head, err.message);
        break;
      }

      delete head.waitingForSignIn;
      delete head.waitingForWorkerInput;
      if (decision.action === "queue") {
        head.reason = decision.reason;
        if (!decision.needsFreePane) {
          head.waitingForWorkerInput = effectiveSlots.some(slot => slot.pendingUserInput || idleUnavailableReason(slot) !== null);
          if (rejectedPanes.size > 0) failed ??= { item: head, error: decision.reason };
          stop = true;
          break;
        }
        // This job cannot use an occupied idle pane. Later jobs may use one under ordinary dispatch rules.
        deferred.add(head.id);
        break;
      }

      // Preserve pre-computed handoff if the queued item already built one and the live follow-up path needed one.
      const effectiveDecision =
        decision.action !== "reuse-chat" && !decision.handoff && head.handoff
          ? { ...decision, handoff: head.handoff }
          : decision;

      // dispatch-cancel is not serialized with drain. Start only an item that is still queued, and
      // mark the start so a cancel during it is refused instead of reporting a false success.
      if (!this.queue.list(input.workstreamId).some(item => item.id === head.id)) break;
      const startingKey = queueItemKey(input.workstreamId, head.id);
      this.startingQueueItems.add(startingKey);
      try {
        const { paneId } = await this.executeDecision(effectiveDecision, {
          workstreamId: input.workstreamId,
          workspaceId: input.workspaceId,
          workspaceName: input.workspaceName,
          cwd: input.cwd,
          rawSlots: input.slots,
          request: head.request,
          now: input.now,
        });
        this.queue.remove(input.workstreamId, head.id);
        this.startedQueueItems.set(head.id, { workstreamId: input.workstreamId, pane: paneId });
        dispatched.push({ item: head, paneId, decision: effectiveDecision });
        break;
      } catch (err) {
        if (err instanceof PaneRejectedError && effectiveDecision.action !== "new-slot" && !rejectedPanes.has(err.pane)) {
          rejectedPanes.set(err.pane, err);
          continue;
        }
        const error = err instanceof Error ? err.message : String(err);
        failed ??= { item: head, error };
        if (err instanceof DispatchError && err.code === "worker_input_pending") {
          head.waitingForWorkerInput = true;
          stop = true;
          break;
        }
        // The launch may have succeeded even if verification or prompting failed. Never replay it.
        if (head.request.restore) {
          await this.dropQueued(head, error);
          break;
        }
        stop = true;
        break;
      } finally {
        this.startingQueueItems.delete(startingKey);
      }
      }
      if (stop) break;
    }

    return {
      dispatched,
      failed,
      remaining: this.queue.size(input.workstreamId),
    };
  }

  async dispatch(input: DispatchRunInput): Promise<DispatchRunResult> {
    return await this.withWorkstreamLock(input.workstreamId, async () => {
      const deferred = new Set<string>();
      // Drain waiting FIFO items first if capacity/slots became available before handling the new arrival.
      if (this.queue.size(input.workstreamId) > 0) {
        await this.drainUnlocked({
          workstreamId: input.workstreamId,
          workspaceId: input.workspaceId,
          workspaceName: input.workspaceName,
          cwd: input.cwd,
          slots: input.slots,
          usage: input.usage,
          cap: input.cap,
          warmWindowMs: input.warmWindowMs,
          now: input.now,
        }, deferred);
      }
      const waitingAhead = this.queue.list(input.workstreamId).some(item => !deferred.has(item.id));

      if (input.request.restore) this.executor.verifyRestore?.(input.request.restore, input.request.idea);
      const rejectedPanes = new Map<string, PaneRejectedError>();
      // Retries on another idle pane when the chosen pane fails the point-of-action check.
      for (;;) {
      const effectiveSlots = this.withRejectedPanes(this.reconcile(input.workstreamId, input.slots), rejectedPanes);
      const decision = decideDispatch({
        slots: effectiveSlots,
        request: input.request,
        usage: input.usage,
        cap: input.cap,
        warmWindowMs: input.warmWindowMs,
        now: input.now,
        defaults: this.defaults,
      });

      // The review ledger retries on wake. Keep one queue entry per head and respect older work.
      if (input.request.reviewAuthor && (decision.action === "queue" || waitingAhead)) {
        const why = decision.action === "queue" && decision.reason.startsWith("no idle worker")
          ? decision.reason
          : "waiting for worker capacity";
        throw new DispatchError(409, "review_deferred", `review deferred: ${why}`);
      }

      // Keep strict FIFO order if prior queued items are still waiting ahead of this arrival.
      if (decision.action === "queue" || waitingAhead) {
        const queuedDecision: Extract<DispatchDecision, { action: "queue" }> =
          decision.action === "queue"
            ? decision
            : {
                action: "queue",
                reason: "waiting behind earlier queued workstream tasks",
                ...("handoff" in decision && decision.handoff !== undefined ? { handoff: decision.handoff } : {}),
              };
        const queued = this.queue.enqueue(input.workstreamId, input.request, input.now, queuedDecision.handoff);
        queued.reason = queuedDecision.reason;
        if (!queuedDecision.needsFreePane && effectiveSlots.some(slot => slot.pendingUserInput || idleUnavailableReason(slot) !== null)) {
          queued.waitingForWorkerInput = true;
        }
        return { status: "queued", decision: queuedDecision, queued };
      }

      try {
        const assignment = await this.executeDecision(decision, {
          workstreamId: input.workstreamId,
          workspaceId: input.workspaceId,
          workspaceName: input.workspaceName,
          cwd: input.cwd,
          rawSlots: input.slots,
          request: input.request,
          now: input.now,
        });
        return { status: "dispatched", ...assignment, decision };
      } catch (err) {
        if (!(err instanceof PaneRejectedError) || decision.action === "new-slot" || rejectedPanes.has(err.pane)) throw err;
        rejectedPanes.set(err.pane, err);
      }
      }
    });
  }

  /**
   * Removes a dispatch that is still waiting in the queue. An item that is starting now or has
   * started cannot be cancelled; the error says which, and names the pane of a started item.
   */
  cancelQueued(workstreamId: string, id: string): QueuedDispatch {
    if (this.startingQueueItems.has(queueItemKey(workstreamId, id))) {
      throw new DispatchError(409, "dispatch_starting", `queued dispatch ${id} is starting now; it can no longer be cancelled`);
    }
    const item = this.queue.list(workstreamId).find(i => i.id === id);
    if (item) {
      this.queue.remove(workstreamId, id);
      return item;
    }
    const started = this.startedQueueItems.get(id);
    if (started && started.workstreamId === workstreamId) {
      throw new DispatchError(409, "dispatch_started", `queued dispatch ${id} already started in pane ${started.pane}; it can no longer be cancelled`);
    }
    throw new DispatchError(404, "unknown_dispatch", `no queued dispatch ${id} in this workstream`);
  }

  async drain(input: DrainInput): Promise<DrainResult> {
    return await this.withWorkstreamLock(input.workstreamId, () => this.drainUnlocked(input));
  }
}

// ---------- Shared Registry Contract & Production Runtime Wiring ----------

export interface DispatchedWorkerRow {
  agent_id: string;
  workstream_id: string;
  task: string | null;
  label: string | null;
  started_at: number;
  last_task_at: number;
  closed_at: number | null;
}

export interface DispatchRegistry {
  markDispatched(agentId: string, workstreamId: string, label: string | null, task: string | null, now?: number): void;
  dispatchedWorkers(workstreamId?: string, includeClosed?: boolean): DispatchedWorkerRow[];
  closeDispatched(agentId: string, now?: number): void;
}

export function dispatchRegistryOf(reg: Registry): DispatchRegistry | null {
  const candidate = reg as Registry & Partial<DispatchRegistry>;
  if (
    typeof candidate.markDispatched === "function" &&
    typeof candidate.dispatchedWorkers === "function" &&
    typeof candidate.closeDispatched === "function"
  ) {
    return {
      markDispatched: (agentId, workstreamId, label, task, now) =>
        candidate.markDispatched!(agentId, workstreamId, label, task, now),
      dispatchedWorkers: (workstreamId, includeClosed) => candidate.dispatchedWorkers!(workstreamId, includeClosed),
      closeDispatched: (agentId, now) => candidate.closeDispatched!(agentId, now),
    };
  }
  return null;
}

export interface TurnEndEvent {
  agent_id: string;
  status: string;
  at: number;
}

/**
 * Returns the epoch ms when the agent's last turn ended, by finding the start of the trailing
 * contiguous `"idle"` / `"done"` run in `status_events` (oldest-first). Returns `null` if empty or
 * the latest recorded status is not `"idle"` / `"done"`.
 */
export function lastTurnEndAt(events: readonly TurnEndEvent[]): number | null {
  if (events.length === 0) return null;
  const last = events[events.length - 1]!;
  if (last.status !== "idle" && last.status !== "done") return null;
  let turnEndAt = last.at;
  for (let i = events.length - 2; i >= 0; i--) {
    const ev = events[i]!;
    if (ev.status === "idle" || ev.status === "done") {
      turnEndAt = ev.at;
    } else {
      break;
    }
  }
  return turnEndAt;
}

export interface BuildSlotsInput {
  rows: readonly DispatchedWorkerRow[];
  agents: readonly AgentView[];
  statusEventsByAgent: ReadonlyMap<string, readonly TurnEndEvent[]>;
  launchArgsByPane?: ReadonlyMap<string, readonly string[] | string>;
  terminalTitlesByPane?: ReadonlyMap<string, string>;
  summariesByAgent?: ReadonlyMap<string, { summary?: string | null; diffStat?: string | null }>;
}

/** Builds `DispatchSlot[]` for `decideDispatch` from active `dispatch_workers` rows, live views, and `status_events`. */
export function buildSlotsFromDispatched(input: BuildSlotsInput): DispatchSlot[] {
  const byId = new Map(input.agents.filter((a) => a.id).map((a) => [a.id, a]));
  const slots: DispatchSlot[] = [];

  for (const row of input.rows) {
    if (row.closed_at !== null && row.closed_at !== undefined) continue;
    const agent = byId.get(row.agent_id);
    const cached = input.summariesByAgent?.get(row.agent_id);

    if (!agent) {
      if (cached) {
        slots.push({
          pane: `stopped:${row.agent_id}`,
          state: "stopped",
          idleSince: null,
          lastTask: {
            id: row.label ?? row.task ?? row.agent_id,
            label: row.label,
            summary: cached.summary ?? null,
            diffStat: cached.diffStat ?? null,
          },
          agentId: row.agent_id,
          lastSummary: cached.summary ?? null,
          lastDiffStat: cached.diffStat ?? null,
          dispatchStarted: true,
        });
      }
      continue;
    }

    const pane = livePaneOf(agent) ?? agent.herdr?.paneId ?? agent.stopped?.paneId ?? "";
    if (!pane) continue;

    const state = agent.stopped ? "stopped" : agent.status;
    const events = input.statusEventsByAgent.get(agent.id) ?? [];
    const idleSince = state === "idle" || state === "done" ? lastTurnEndAt(events) : null;
    const rawArgs = input.launchArgsByPane?.get(pane) ?? input.terminalTitlesByPane?.get(pane) ?? null;
    const parsedTitle = !input.launchArgsByPane?.has(pane) && agent.herdr ? parseLaunchArgs(agent.title) : null;
    const launchArgs = rawArgs ?? (parsedTitle?.model ? agent.title : null);
    const sessionId = agent.session?.id ?? agent.herdr?.agentSession ?? agent.stopped?.agentSession ?? null;

    slots.push({
      pane,
      state,
      idleSince,
      waitingMessages: agent.queued ?? 0,
      kind: agent.kind,
      launchArgs,
      lastTask: {
        id: row.label ?? row.task ?? agent.id,
        label: row.label,
        idea: agent.ideaId ?? null,
        summary: cached?.summary ?? null,
        diffStat: cached?.diffStat ?? null,
      },
      sessionId,
      agentId: agent.id,
      lastSummary: cached?.summary ?? null,
      lastDiffStat: cached?.diffStat ?? null,
      dispatchStarted: true,
    });
  }

  return slots;
}

function gitStdout(cwd: string, args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(stdout.trim());
    });
  });
}

/**
 * Runs `git diff --stat` in `cwd` (non-throwing, returns `""` when unavailable).
 * On a branch other than `main`, diffs the working tree against `git merge-base HEAD origin/main`
 * (falling back to `main`, then plain `git diff --stat`) so committed and uncommitted branch
 * changes are shown. When `HEAD` is `main` itself, runs plain `git diff --stat`.
 */
export async function readGitDiffStat(cwd: string | null | undefined, timeoutMs = 5000): Promise<string> {
  if (!cwd) return "";
  const branch = await gitStdout(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], timeoutMs);
  if (branch !== null && branch !== "main") {
    const base =
      (await gitStdout(cwd, ["merge-base", "HEAD", "origin/main"], timeoutMs)) ||
      (await gitStdout(cwd, ["merge-base", "HEAD", "main"], timeoutMs));
    if (base) {
      return (await gitStdout(cwd, ["diff", "--stat", base], timeoutMs)) ?? "";
    }
  }
  return (await gitStdout(cwd, ["diff", "--stat"], timeoutMs)) ?? "";
}

export interface DispatchRuntimeHerdr extends HerdrTabOps {
  getPane?: (paneId: string, socketPath?: string, timeoutMs?: number) => Promise<HerdrPane | null>;
  getAgent: (target: string, socketPath?: string, timeoutMs?: number) => Promise<HerdrAgent | null>;
  getPaneProcessInfo?: (paneId: string, socketPath?: string, timeoutMs?: number) => Promise<HerdrProcessInfo | null>;
  startAgent: (paneId: string, name: string, kind: string, args: string[], socketPath?: string) => Promise<void>;
  waitForAgentReady?: (paneId: string, expectedKind: string, expectedName: string) => Promise<HerdrAgent>;
  resetPaneToShell?: (paneId: string, opts?: ResetPaneOptions) => Promise<void>;
  promptAgent: (paneId: string, text: string, socketPath?: string) => Promise<void>;
  readWorkerScreen?: (paneId: string, socketPath?: string) => Promise<string>;
  /** Visible screen with ANSI styling, to tell a dim suggestion from a typed draft. */
  readWorkerScreenAnsi?: (paneId: string, socketPath?: string) => Promise<string>;
  readAgent: (paneId: string, lines: number, socketPath?: string) => Promise<string>;
}

function processKindOfExecutable(exe: string): WorkerKind | null {
  const base = (exe.split("/").pop() ?? exe).trim().toLowerCase();
  if (base === "claude") return "claude";
  if (base === "codex") return "codex";
  if (base === "agy" || base === "antigravity") return "agy";
  return null;
}

export interface DispatchRuntimeDeps {
  registry: Registry;
  dispatchRegistry?: DispatchRegistry;
  herdr: DispatchRuntimeHerdr;
  socketPath?: string;
  getSnapshot: () => Snapshot;
  getTerminalTitles?: () => ReadonlyMap<string, string>;
  refresh: () => Promise<void>;
  scheduleRefresh: () => void;
  sendQueueNotice?: (coordinator: AgentView, text: string) => Promise<boolean>;
  alertMain: (s: Snapshot, ws: WorkstreamView, text: string) => Promise<void>;
  readDiffStat?: (cwd: string | null) => Promise<string>;
  now?: () => number;
  bindAttempts?: number;
  bindDelayMs?: number;
  cap?: number;
  warmWindowMs?: number;
  /** Executor defaults per kind (config/worker-defaults.json). */
  executorDefaults?: ExecutorDefaults;
}

export interface DispatchFromActionInput {
  actor: AgentView;
  workstream: WorkstreamView;
  nodeId: string;
  request: DispatchRequest;
}

export type DispatchActionOutput =
  | {
      decision: Exclude<DispatchDecision["action"], "queue">;
      pane: string;
      kind: WorkerKind;
      model: string | null;
      idea: string;
      label: string;
      agent?: string;
      handoff?: string;
      /** Executor tier applied (present when defaults are configured). */
      tier?: ExecutorTier;
      /** True when a heavy request ran on the light tier because the provider's usage was low. */
      tierDowngraded?: boolean;
      tierReason?: string;
      /** The coordinator's named model, ignored because worker defaults set the tier's model. */
      modelIgnored?: string;
    }
  | {
      queued: true;
      position: number;
      id: string;
      reason: string;
      modelIgnored?: string;
    };

export class DispatchRuntime {
  private readonly deps: DispatchRuntimeDeps;
  private readonly now: () => number;
  private readonly readDiffStat: (cwd: string | null) => Promise<string>;
  private readonly launchArgsByPane = new Map<string, string[]>();
  private readonly launchArgsCache = new Map<string, { occupantKey: string; args: string[] }>();
  private liveLaunchArgsSnapshot: ReadonlyMap<string, string | readonly string[]> = new Map();
  private readonly agentIdByPane = new Map<string, string>();
  private readonly summariesByAgent = new Map<string, { summary?: string | null; diffStat?: string | null }>();
  private readonly claimedPanes = new Set<string>();
  private readonly inFlightPanes = new Set<string>();

  /**
   * Ends a pane's dispatch reservation. claimedPanes only guards the gap between choosing a pane and
   * the agent showing in herdr; kept forever it made a stopped worker's bare shell look taken, so the
   * workers tab split a 7th pane instead of reusing it.
   */
  private releasePane(paneId: string): void {
    this.inFlightPanes.delete(paneId);
    this.claimedPanes.delete(paneId);
  }
  private readonly wsWorkspaceIds = new Map<string, string>();
  private readonly handStartedTabAlerted = new Set<string>();
  private readonly handStartedAssignAlerted = new Set<string>();
  readonly queue = new DispatchQueue();
  readonly coordinator: DispatchCoordinator;

  constructor(deps: DispatchRuntimeDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.readDiffStat = deps.readDiffStat ?? ((cwd) => readGitDiffStat(cwd));
    this.coordinator = new DispatchCoordinator(this.createExecutor(), this.queue, this.deps.executorDefaults ?? {});
  }

  private findDispatchReg(): DispatchRegistry | null {
    return this.deps.dispatchRegistry ?? dispatchRegistryOf(this.deps.registry);
  }

  private getDispatchReg(): DispatchRegistry {
    const dr = this.findDispatchReg();
    if (!dr) {
      throw new DispatchError(501, "dispatch_registry_missing", "registry does not implement dispatch_workers contract");
    }
    return dr;
  }

  private workstreamCwd(s: Snapshot, wsId: string): string | null {
    const ws = (s.workstreams ?? []).find((w) => w.id === wsId);
    const main = ws?.mainId ? s.agents.find((a) => a.id === ws.mainId) : undefined;
    if (main?.projects[0]) return main.projects[0];
    const places = placeIndex(s.agents, s.workstreams ?? [], s.ideas ?? [], s.boardSeats ?? []);
    return places.members(wsId).find((a) => a.projects[0])?.projects[0] ?? null;
  }

  private workstreamWorkspace(s: Snapshot, wsId: string): { workspaceId: string | null; workspaceName: string | null } {
    const ws = (s.workstreams ?? []).find((w) => w.id === wsId);
    const places = placeIndex(s.agents, s.workstreams ?? [], s.ideas ?? [], s.boardSeats ?? []);
    const workspaceId = mainWorkspace(places.members(wsId)) ?? this.wsWorkspaceIds.get(wsId) ?? null;
    return { workspaceId, workspaceName: ws?.name ?? null };
  }

  private async readWorkerSummary(pane: string, capturedTail?: string): Promise<string | null> {
    const { herdr, socketPath } = this.deps;
    const readHistory = () => capturedTail ?? herdr.readAgent(pane, TAIL_LINES, socketPath);
    try {
      if (!herdr.readWorkerScreen) return cleanTail(await readHistory());
      const [screen, recent] = await Promise.all([
        herdr.readWorkerScreen(pane, socketPath),
        readHistory(),
      ]);
      // A notice may supply a tail captured before the visible composer was cleared.
      // Only cache it if the captured pane also showed a completed reply and empty composer.
      if (capturedTail !== undefined && workerPaneNeedsInput(capturedTail, capturedTail)) return null;
      return readyWorkerReply(screen, recent);
    } catch {
      return null;
    }
  }

  private async loadWorkerSummary(slot: DispatchSlot, agent?: AgentView): Promise<void> {
    const interactiveReady = agent?.herdr?.interactiveReady;
    if (interactiveReady !== undefined && this.deps.herdr.readWorkerScreen) {
      // Herdr reports readiness: trust its status, protect only drafts and background work,
      // and keep the reply summary (used for handoffs) out of the eligibility decision.
      const assessed = await this.assessPane(slot.pane, slot.state, interactiveReady);
      const { composer } = assessed;
      // A busy slot is already excluded by its status; only the input box and background work matter here.
      const rejection = assessed.rejection?.code === "not_idle" ? null : assessed.rejection;
      slot.pendingUserInput = rejection !== null || composer === "draft" || composer === "unreadable";
      if (rejection) slot.unavailableReason = rejection.detail;
      if (composer !== "empty" && composer !== "suggestion") {
        slot.composerUnsafe = true;
        return;
      }
      slot.lastSummary ??= await this.readReplySummary(slot.pane, composer === "suggestion" ? assessed.input : null);
      return;
    }
    const summary = await this.readWorkerSummary(slot.pane);
    slot.pendingUserInput = Boolean(this.deps.herdr.readWorkerScreen) && summary === null;
    slot.lastSummary ??= summary;
  }

  /**
   * Best-effort final reply for a handoff. Never decides whether the pane is free.
   * `suggestion` holds the visible input box lines when it shows a dim suggestion. Only that exact
   * input at the end of the history is removed; a user prompt or a markdown quote ("> ...") earlier
   * in the history stays part of the transcript. When the history does not end with that input
   * (for example a draft typed since the screen read), no summary is returned.
   */
  private async readReplySummary(pane: string, suggestion: readonly string[] | null): Promise<string | null> {
    const recent = await this.deps.herdr.readAgent(pane, TAIL_LINES, this.deps.socketPath).catch(() => "");
    if (!suggestion) return finalReplyFromTail(recent);
    const lines = recent.replace(/\r/g, "").trimEnd().split("\n").map(l => l.trimEnd());
    let end = lines.length;
    while (end > 0 && isComposerChromeLine(lines[end - 1]!)) end--;
    const start = end - suggestion.length;
    if (start < 0 || suggestion.some((line, i) => lines[start + i] !== line)) return null;
    // Leave an empty prompt in place of the suggestion so the usual chrome stripping applies.
    const glyph = suggestion[0]!.match(/^\s*([>›❯])/)?.[1] ?? "❯";
    return finalReplyFromTail([...lines.slice(0, start), glyph, ...lines.slice(end)].join("\n"));
  }

  /** Herdr status and readiness first; then the visible input box and background work counters. */
  private async assessPane(
    pane: string,
    status: string | null | undefined,
    interactiveReady: boolean | null | undefined,
  ): Promise<{ rejection: PaneRejection | null; composer: ReturnType<typeof composerState> | null; input: string[] | null }> {
    try {
      const { herdr, socketPath } = this.deps;
      const ansiScreen = herdr.readWorkerScreenAnsi ? await herdr.readWorkerScreenAnsi(pane, socketPath).catch(() => null) : null;
      const screen = ansiScreen === null ? await herdr.readWorkerScreen!(pane, socketPath) : "";
      return {
        rejection: assessIdleWorker({ pane, status, interactiveReady, screen, ansiScreen }),
        composer: composerState(screen, ansiScreen),
        input: composerInputLines(ansiScreen ?? screen),
      };
    } catch {
      return { rejection: { code: "unreadable_input", detail: `pane ${pane} screen could not be read` }, composer: null, input: null };
    }
  }

  /**
   * Point-of-action recheck, immediately before input reaches the pane. With Herdr readiness the
   * check covers drafts, background work and readiness and raises `PaneRejectedError`.
   * A failed Herdr agent read also raises `PaneRejectedError`: without the agent state the
   * readiness and background-work protections cannot be applied, so the pane is not reused now.
   */
  private async verifyWorkerInput(pane: string, live?: HerdrAgent | null): Promise<void> {
    if (!this.deps.herdr.readWorkerScreen) return;
    const agent = live === undefined ? await this.readAgentOrReject(pane) : live;
    if (agent && typeof agent.interactive_ready === "boolean") {
      const ready = agent.interactive_ready && agent.launch_pending !== true;
      const { rejection } = await this.assessPane(pane, agent.agent_status, ready);
      if (rejection) throw new PaneRejectedError(pane, rejection);
      // A message queued for the worker after the snapshot must reach it before the pane is reused.
      const occupant = this.deps.registry.liveByPane(pane)?.id;
      const unread = occupant ? this.deps.registry.inbox(occupant).length : 0;
      if (unread > 0) {
        throw new PaneRejectedError(pane, {
          code: "waiting_messages",
          detail: `pane ${pane} has ${unread} unread message${unread === 1 ? "" : "s"} waiting`,
        });
      }
      return;
    }
    if ((await this.readWorkerSummary(pane)) === null) {
      throw new DispatchError(409, "worker_input_pending", `pane ${pane} may be waiting for user input`);
    }
  }

  /** Herdr agent state, null when no agent is listed; a failed read rejects reuse of the pane. */
  private async readAgentOrReject(pane: string): Promise<HerdrAgent | null> {
    try {
      return await this.deps.herdr.getAgent(pane, this.deps.socketPath);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new PaneRejectedError(pane, {
        code: "agent_unreadable",
        detail: `pane ${pane} agent state could not be read from Herdr (${why})`,
      });
    }
  }

  private async verifyLiveOccupant(input: VerifyOccupantInput): Promise<void> {
    let agentReadError: PaneRejectedError | null = null;
    const liveAgent = await this.readAgentOrReject(input.paneId).catch((err: unknown) => {
      if (!(err instanceof PaneRejectedError)) throw err;
      agentReadError = err;
      return null;
    });
    // getPane already returns null for a missing pane. Any other failure is a read error, not a missing pane.
    const pane = this.deps.herdr.getPane
      ? await this.deps.herdr.getPane(input.paneId, this.deps.socketPath).catch((err: unknown) => {
        const why = err instanceof Error ? err.message : String(err);
        agentReadError ??= new PaneRejectedError(input.paneId, {
          code: "agent_unreadable",
          detail: `pane ${input.paneId} state could not be read from Herdr (${why})`,
        });
        return null;
      })
      : null;
    // A failed read rejects the pane before any input, so dispatch can try another one.
    if (agentReadError) throw agentReadError;
    if (this.deps.herdr.getPane && !pane) {
      throw new DispatchError(409, "pane_not_found", `pane ${input.paneId} no longer exists`);
    }
    if (!pane && !liveAgent) {
      throw new DispatchError(409, "pane_not_found", `pane ${input.paneId} is not present in herdr`);
    }

    const status = liveAgent?.agent_status ?? pane?.agent_status ?? null;
    if (status !== "idle" && status !== "done") {
      const code = status === "blocked" ? "pane_blocked" : "pane_not_available";
      const detail = status === "blocked"
        ? `pane ${input.paneId} is blocked at an approval or question`
        : `pane ${input.paneId} is ${status ?? "unknown"}, not available`;
      // Before a restart no input has reached the pane: reject it so dispatch can try another pane or
      // a new slot. A warm follow-up stays with its own worker and fails, as before.
      if (input.mode === "restart") throw new PaneRejectedError(input.paneId, { code: "not_idle", detail }, code);
      throw new DispatchError(409, code, detail);
    }

    const liveKindRaw = liveAgent?.agent ?? pane?.agent ?? null;
    if (!liveKindRaw) {
      throw new DispatchError(409, "pane_no_agent", `pane ${input.paneId} has no running agent`);
    }
    if (normalizeWorkerKind(liveKindRaw) !== input.expectedKind) {
      throw new DispatchError(
        409,
        "pane_kind_mismatch",
        `pane ${input.paneId} runs ${liveKindRaw}, expected ${input.expectedKind}`,
      );
    }

    const dr = this.getDispatchReg();
    const expectedAgentId = input.expectedAgentId ?? null;
    const activeRow = expectedAgentId
      ? dr.dispatchedWorkers(input.workstreamId).find((r) => r.agent_id === expectedAgentId && r.closed_at == null)
      : undefined;
    if (!expectedAgentId || !activeRow) {
      throw new DispatchError(
        409,
        "dispatch_not_active",
        `pane ${input.paneId} does not correspond to an active dispatched worker`,
      );
    }

    const liveRegRow = this.deps.registry.liveByPane(input.paneId);
    if (!liveRegRow || liveRegRow.id !== expectedAgentId) {
      throw new DispatchError(
        409,
        "registry_occupant_mismatch",
        `pane ${input.paneId} registry occupant (${liveRegRow?.id ?? "none"}) does not match expected worker ${expectedAgentId}`,
      );
    }

    const liveSession = liveAgent?.agent_session?.value ?? pane?.agent_session?.value ?? null;
    let sessionCorroborated = false;
    if (input.expectedSessionId && liveSession) {
      if (liveSession !== input.expectedSessionId) {
        throw new DispatchError(
          409,
          "session_mismatch",
          `pane ${input.paneId} session changed from ${input.expectedSessionId} to ${liveSession}`,
        );
      }
      sessionCorroborated = true;
    }

    let processCorroborated = false;
    const procInfo = this.deps.herdr.getPaneProcessInfo
      ? await this.deps.herdr.getPaneProcessInfo(input.paneId, this.deps.socketPath).catch(() => null)
      : null;
    if (procInfo) {
      const fg = procInfo.foreground_processes ?? [];
      const agentProcs = fg
        .map((p) => ({ proc: p, kind: processKindOfExecutable(p.argv?.[0] ?? p.name ?? "") }))
        .filter((x): x is { proc: (typeof fg)[number]; kind: WorkerKind } => x.kind !== null);

      if (agentProcs.some((x) => x.kind !== input.expectedKind)) {
        throw new DispatchError(
          409,
          "process_kind_mismatch",
          `pane ${input.paneId} foreground process does not match ${input.expectedKind}`,
        );
      }

      const matchedProc = agentProcs.find((x) => x.kind === input.expectedKind);
      if (matchedProc) {
        if (input.expectedModel) {
          const parsed = parseLaunchArgs(matchedProc.proc.argv ?? matchedProc.proc.cmdline ?? "");
          if (parsed.model && parsed.model !== input.expectedModel) {
            throw new DispatchError(
              409,
              "process_model_mismatch",
              `pane ${input.paneId} foreground model (${parsed.model}) does not match expected (${input.expectedModel})`,
            );
          }
        }
        processCorroborated = true;
      } else if (fg.length > 0) {
        throw new DispatchError(
          409,
          "process_mismatch",
          `pane ${input.paneId} foreground process does not match ${input.expectedKind}`,
        );
      }
    }

    if (!sessionCorroborated && !processCorroborated) {
      throw new DispatchError(
        409,
        "occupant_uncorroborated",
        `cannot corroborate live occupant of pane ${input.paneId}; failing closed`,
      );
    }
    await this.verifyWorkerInput(input.paneId, liveAgent);
  }

  private verifyRestore(restore: NonNullable<DispatchRequest["restore"]>, idea: string): void {
    const agents = this.deps.getSnapshot().agents;
    const original = agents.find(a => a.id === restore.agentId);
    const launchSources = [this.liveLaunchArgsSnapshot, this.launchArgsByPane];
    if (!original?.stopped || original.ideaId !== idea || safeResumeSession(original) !== restore.sessionId ||
        launchSources.some(args => matchLiveResumeSession(original, agents, undefined, args).kind !== "none")) {
      throw new DispatchError(409, "restore_conflict", "the worker assignment or session changed, or the session already has a live pane");
    }
  }

  private createExecutor(): DispatchExecutor {
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    return {
      now: this.now,
      splitWorkerPane: async (input) => {
        const res = await splitWorkerPaneInTab(this.deps.herdr, {
          workspaceId: input.workspaceId,
          workspaceName: input.workspaceName,
          cwd: input.cwd,
          claimedPanes: this.claimedPanes,
          socketPath: this.deps.socketPath,
          tabLabel: input.tabLabel,
        });
        this.wsWorkspaceIds.set(input.workstreamId, res.workspaceId);
        this.inFlightPanes.add(res.paneId);
        return { paneId: res.paneId };
      },

      notifyDropped: async (item, error) => {
        const snap = this.deps.getSnapshot();
        const ws = snap.workstreams?.find(w => w.id === item.workstreamId);
        if (!ws) return console.error("queued dispatch lost its workstream:", item.id, error);
        const text = `[Agent Manager] Queued dispatch ${item.id} ("${item.request.label}") was removed: ${error}. Check worker health and assignment before retrying.`;
        const coord = snap.agents.find(a => a.id === ws.coordinatorId);
        if (coord && !coord.stopped && livePaneOf(coord) && this.deps.sendQueueNotice) {
          if (await this.deps.sendQueueNotice(coord, text).catch(() => false)) return;
        }
        await this.deps.alertMain(snap, ws, text);
      },
      verifyRestore: (restore, idea) => this.verifyRestore(restore, idea),
      verifyOccupant: (input) => this.verifyLiveOccupant(input),

      startInPane: async (input) => {
        const args = [...input.args, ...roleContextArgs(input.kind, "worker")];
        this.inFlightPanes.add(input.paneId);
        const dr = this.getDispatchReg();
        const replacedAgentIds: string[] = [];
        // Every agent that lived in the pane before this start; the new worker must not bind to one.
        const previousIds = new Set<string>();

        if (input.replaceExisting) {
          const prevSnapIds = this.deps
            .getSnapshot()
            .agents.filter((a) => !a.stopped && livePaneOf(a) === input.paneId && a.id)
            .map((a) => a.id);
          const liveRowId = this.deps.registry.liveByPane(input.paneId)?.id;
          for (const id of prevSnapIds) previousIds.add(id);
          if (liveRowId) previousIds.add(liveRowId);
          const activeDispatchIds = new Set(
            dr.dispatchedWorkers(input.workstreamId).filter((r) => r.closed_at == null).map((r) => r.agent_id),
          );
          for (const id of new Set([...prevSnapIds, ...(liveRowId ? [liveRowId] : [])])) {
            if (activeDispatchIds.has(id)) replacedAgentIds.push(id);
          }

          let exitSent = false;
          const resetOpts: ResetPaneOptions = {
            onExitAttempt: async () => {
              try {
                await this.verifyWorkerInput(input.paneId);
              } catch (err) {
                this.releasePane(input.paneId); // No exit input has been sent.
                throw err;
              }
              exitSent = true;
            },
            socketPath: this.deps.socketPath,
            expectedKind: input.expectedOccupant?.kind ?? input.kind,
            expectedSessionId: input.expectedOccupant?.sessionId ?? null,
            getPane: this.deps.herdr.getPane
              ? (p, sock, timeout) => this.deps.herdr.getPane!(p, sock, timeout)
              : undefined,
            getAgent: (p, sock, timeout) => this.deps.herdr.getAgent(p, sock, timeout),
            getPaneProcessInfo: this.deps.herdr.getPaneProcessInfo
              ? (p, sock, timeout) => this.deps.herdr.getPaneProcessInfo!(p, sock, timeout)
              : undefined,
          };
          try {
            if (this.deps.herdr.resetPaneToShell) {
              await this.deps.herdr.resetPaneToShell(input.paneId, resetOpts);
            } else {
              await resetPaneToShell(input.paneId, resetOpts);
            }
          } catch (err) {
            if (!(err instanceof HerdrError)) throw err;
            if (!exitSent && (err.code === "agent_blocked" || err.code === "agent_busy")) {
              this.releasePane(input.paneId); // The initial check refused before any input.
              throw new PaneRejectedError(input.paneId, { code: "not_idle", detail: `pane ${input.paneId} is no longer idle (${err.code})` });
            }
            if (exitSent && err.code === "agent_blocked") {
              // For example a warning that exiting stops background work. Never answer it.
              throw new DispatchError(409, "worker_exit_blocked", `pane ${input.paneId} showed a prompt after the exit command; it was left unanswered and the pane stays reserved until it is idle again`);
            }
            throw err;
          }
          // A poll can miss the bare shell entirely. Retire only the verified old occupant;
          // keep its dispatch assignment until the replacement actually binds.
          if (input.expectedOccupant?.agentId) {
            this.deps.registry.recordPaneExit(input.expectedOccupant.agentId, input.paneId, this.now());
          }
          this.launchArgsByPane.delete(input.paneId);
          this.launchArgsCache.delete(input.paneId);
        }

        if (input.restore) {
          // A refresh can change the source assignment during the asynchronous split.
          try {
            this.verifyRestore(input.restore, input.ideaId);
          } catch (err) {
            this.releasePane(input.paneId); // still an unused shell
            throw err;
          }
        }
        const name = await startWorkerWithRetries(
          (n) => this.deps.herdr.startAgent(input.paneId, n, input.kind, args, this.deps.socketPath),
          input.name,
          input.paneId,
        );
        this.launchArgsByPane.set(input.paneId, args);

        if (this.deps.herdr.waitForAgentReady) {
          await this.deps.herdr.waitForAgentReady(input.paneId, input.kind, name);
        } else {
          await waitForAgentReady(input.paneId, {
            expectedKind: input.kind,
            expectedName: name,
            socketPath: this.deps.socketPath,
            timeoutMs: READY_TIMEOUT_MS,
            pollMs: READY_POLL_MS,
            getAgent: (target, sock, timeout) => this.deps.herdr.getAgent(target, sock, timeout),
          });
        }

        const attempts = this.deps.bindAttempts ?? 10;
        const delayMs = this.deps.bindDelayMs ?? 250;
        const liveInPane = (a: AgentView) => !a.stopped && livePaneOf(a) === input.paneId && Boolean(a.id) && a.kind === input.kind;
        let bound: AgentView | undefined;
        // After a restart in place, herdr can report the old session for a moment, so the snapshot
        // still shows the previous agent in the pane. Binding to it put the dispatch record on the
        // stopped session and made the real worker look hand-started. Wait longer for a new agent.
        const newAttempts = previousIds.size > 0 ? attempts * 4 : attempts;
        for (let i = 0; i < newAttempts; i++) {
          await this.deps.refresh();
          bound = this.deps.getSnapshot().agents.find(a => {
            if (!liveInPane(a) || previousIds.has(a.id)) return false;
            if (!input.restore) return true;
            const session = a.session === undefined && a.kind !== "codex" ? a.herdr?.agentSession : a.session?.id;
            return !a.sessionUnknown && session === input.restore.sessionId;
          });
          if (bound) break;
          if (i + 1 < newAttempts) await sleep(delayMs);
        }
        if (!bound) {
          if (input.restore) throw new DispatchError(409, "restore_unverified", "could not verify the resumed session; no brief was sent");
          throw new DispatchError(502, "dispatch_bind_failed", `could not verify the new worker in ${input.paneId}; no brief was sent`);
        }
        return {
          paneId: input.paneId,
          agentId: bound.id,
          sessionId: bound.session?.id ?? bound.herdr?.agentSession ?? null,
          replacedAgentIds,
        };
      },

      assign: async (input) => {
        const snap = this.deps.getSnapshot();
        const agent = snap.agents.find(a => a.id === input.agentId);
        if (!agent?.id) {
          throw new DispatchError(502, "dispatch_bind_failed", `dispatched pane ${input.paneId} is not in the registry yet`);
        }

        const now = this.now();
        const actorId = input.actorId || "coordinator";
        this.deps.registry.setAgentIdea(agent.id, input.ideaId, actorId, now, input.label);

        // Retire stopped twins with the same (workstream, idea, label).
        const places = placeIndex(snap.agents, snap.workstreams ?? [], snap.ideas ?? [], snap.boardSeats ?? []);
        for (const a of snap.agents) {
          if (!a.stopped || !a.id || a.id === agent.id || a.ideaLabel !== input.label) continue;
          const p = places.of(a);
          if (p.kind !== "worker" || p.ws.id !== input.workstreamId || (a.ideaId ?? input.workstreamId) !== input.ideaId) continue;
          this.deps.registry.setAgentIdea(a.id, null, actorId, now);
        }

        const dr = this.getDispatchReg();
        dr.markDispatched(agent.id, input.workstreamId, input.label, input.task ?? input.label, now);
        if (input.profileArgs) this.deps.registry.saveWorkerProfile?.(agent.id, input.profileArgs);
        // Close prior replaced dispatch rows ONLY after the replacement agent is bound and marked dispatched.
        for (const prevId of input.replacedAgentIds ?? []) {
          if (prevId && prevId !== agent.id) {
            dr.closeDispatched(prevId, now);
          }
        }
        this.agentIdByPane.set(input.paneId, agent.id);
        this.releasePane(input.paneId);
      },

      prompt: async (paneId, text) => {
        await this.deps.herdr.promptAgent(paneId, text, this.deps.socketPath);
        this.deps.scheduleRefresh();
      },
    };
  }

  /**
   * Extracts foreground agent launch argv from `pane.process_info` (preferring an executable
   * matching `expectedKind`, then any recognized agent executable, ignoring sidecar helper processes).
   */
  private extractProcessLaunchArgs(info: HerdrProcessInfo | null, expectedKind?: string | null): string[] | null {
    const fg = info?.foreground_processes ?? [];
    if (fg.length === 0) return null;
    const norm = normalizeWorkerKind(expectedKind);
    const asTokens = (p: (typeof fg)[number]): string[] | null =>
      p.argv && p.argv.length > 0 ? [...p.argv] : p.cmdline ? tokenizeLaunchArgs(p.cmdline) : null;

    const byMatchingKind = norm
      ? fg.find((p) => processKindOfExecutable(p.argv?.[0] ?? p.name ?? "") === norm)
      : undefined;
    if (byMatchingKind) {
      const toks = asTokens(byMatchingKind);
      if (toks && toks.length > 0) return toks;
    }

    const byAnyAgent = fg.find((p) => processKindOfExecutable(p.argv?.[0] ?? p.name ?? "") !== null);
    if (byAnyAgent) {
      const toks = asTokens(byAnyAgent);
      if (toks && toks.length > 0) return toks;
    }

    for (const p of fg) {
      const toks = asTokens(p);
      if (!toks || toks.length === 0) continue;
      if (toks.some((t) => /^--(?:conversation|resume|model)(?:=|$)/.test(t) || t === "resume")) {
        return toks;
      }
    }
    return null;
  }

  private occupantKeyFor(a: AgentView, herdrMeta?: HerdrAgent): string {
    const sessionKey = a.session?.id ?? a.herdr?.agentSession ?? "";
    const seqKey = herdrMeta?.state_change_seq !== undefined ? String(herdrMeta.state_change_seq) : "";
    return `${a.id}\0${a.kind}\0${sessionKey}\0${a.firstSeenAt ?? ""}\0${seqKey}`;
  }

  /**
   * Refreshes the live-snapshot-scoped `paneId -> launchArgs` map for `op:"health"` and slot matching.
   * Evicts closed/reused panes before querying `pane.process_info`; failures never throw or block.
   */
  async syncLiveLaunchArgs(
    s: Snapshot,
    herdrAgents: readonly HerdrAgent[] = [],
  ): Promise<ReadonlyMap<string, string | readonly string[]>> {
    const herdrByPane = new Map(herdrAgents.map((h) => [h.pane_id, h]));
    const liveViews = s.agents.filter((a) => !a.stopped && Boolean(livePaneOf(a)));
    const livePaneIds = new Set(liveViews.map((a) => livePaneOf(a)!));

    for (const paneId of [...this.launchArgsCache.keys()]) {
      if (!livePaneIds.has(paneId)) this.launchArgsCache.delete(paneId);
    }
    for (const paneId of [...this.launchArgsByPane.keys()]) {
      if (!livePaneIds.has(paneId)) this.launchArgsByPane.delete(paneId);
    }

    const nextMap = new Map<string, string | readonly string[]>();
    const getInfo = this.deps.herdr.getPaneProcessInfo;
    const rawTitles = this.deps.getTerminalTitles?.();

    await Promise.all(
      liveViews.map(async (a) => {
        const paneId = livePaneOf(a)!;
        const herdrMeta = herdrByPane.get(paneId);
        const occupantKey = this.occupantKeyFor(a, herdrMeta);
        const cached = this.launchArgsCache.get(paneId);
        if (cached && cached.occupantKey !== occupantKey) {
          this.launchArgsCache.delete(paneId);
          this.launchArgsByPane.delete(paneId);
        }

        if (getInfo) {
          let failed = false;
          const info = await getInfo(paneId, this.deps.socketPath).catch(() => {
            failed = true;
            return null;
          });
          if (!failed) {
            const args = this.extractProcessLaunchArgs(info, a.kind);
            if (args && args.length > 0) {
              this.launchArgsCache.set(paneId, { occupantKey, args });
              nextMap.set(paneId, args);
              return;
            }
            // Pane process_info succeeded with no agent argv (e.g. bare shell): clear any stale entry.
            this.launchArgsCache.delete(paneId);
          } else {
            const sameOccupant = this.launchArgsCache.get(paneId);
            if (sameOccupant && sameOccupant.occupantKey === occupantKey) {
              nextMap.set(paneId, sameOccupant.args);
              return;
            }
          }
        }

        const dispatchedArgs = this.launchArgsByPane.get(paneId);
        if (dispatchedArgs && dispatchedArgs.length > 0) {
          nextMap.set(paneId, dispatchedArgs);
          return;
        }

        const title = rawTitles?.get(paneId) ?? herdrMeta?.terminal_title_stripped ?? null;
        if (title) {
          const parsed = parseLaunchArgs(title);
          if (parsed.kind || parsed.model || /--(?:conversation|resume)\b|\bresume\b/.test(title)) {
            nextMap.set(paneId, title);
          }
        }
      }),
    );

    this.liveLaunchArgsSnapshot = nextMap;
    return nextMap;
  }

  /** Live-snapshot-scoped `paneId -> launchArgs` map for `healthReport`. */
  liveLaunchArgs(): ReadonlyMap<string, string | readonly string[]> {
    return this.liveLaunchArgsSnapshot;
  }

  private async hydrateLaunchArgsFromProcessInfo(slots: readonly DispatchSlot[]): Promise<void> {
    const getInfo = this.deps.herdr.getPaneProcessInfo;
    if (!getInfo) return;
    for (const s of slots) {
      if (s.state === "stopped" || this.launchArgsByPane.has(s.pane)) continue;
      if (s.launchArgs && parseLaunchArgs(s.launchArgs).model) continue;
      const info = await getInfo(s.pane, this.deps.socketPath).catch(() => null);
      const args = this.extractProcessLaunchArgs(info, s.kind);
      if (args && args.length > 0) {
        this.launchArgsByPane.set(s.pane, args);
        s.launchArgs = args;
      }
    }
  }

  async buildWorkstreamSlots(s: Snapshot, wsId: string): Promise<DispatchSlot[]> {
    const dr = this.getDispatchReg();
    const rows = dr.dispatchedWorkers(wsId);
    const eventsByAgent = new Map<string, readonly TurnEndEvent[]>();
    for (const r of rows) {
      eventsByAgent.set(r.agent_id, this.deps.registry.statusHistory(r.agent_id, 0));
    }
    const slots = buildSlotsFromDispatched({
      rows,
      agents: s.agents,
      statusEventsByAgent: eventsByAgent,
      launchArgsByPane: this.launchArgsByPane,
      terminalTitlesByPane: this.deps.getTerminalTitles?.(),
      summariesByAgent: this.summariesByAgent,
    });
    if (this.deps.herdr.readWorkerScreen) {
      const byId = new Map(s.agents.filter(a => a.id).map(a => [a.id, a]));
      await Promise.all(slots.filter(isSlotAvailable).map(slot => this.loadWorkerSummary(slot, slot.agentId ? byId.get(slot.agentId) : undefined)));
      // With Herdr readiness, an idle worker with unread messages is an idle worker that cannot take
      // work now: record why, so dispatch defers instead of opening a new pane beside it.
      for (const slot of slots) {
        const agent = slot.agentId ? byId.get(slot.agentId) : undefined;
        if (agent?.herdr?.interactiveReady === undefined || slot.unavailableReason) continue;
        const waiting = waitingMessagesReason(slot);
        if (waiting) slot.unavailableReason = waiting;
      }
    }
    await this.coordinator.reconcileRestorePanes(wsId, rows, slots, async () => {
      const panes = await this.deps.herdr.listPanes(null, this.deps.socketPath);
      return new Set(panes.filter(p => p.agent).map(p => p.pane_id));
    });
    for (const sl of slots) {
      if (sl.agentId && sl.pane && !sl.pane.startsWith("stopped:")) {
        this.agentIdByPane.set(sl.pane, sl.agentId);
      }
    }
    await this.hydrateLaunchArgsFromProcessInfo(slots);
    return slots;
  }

  private async populateFollowUpHandoff(
    s: Snapshot,
    wsId: string,
    slots: DispatchSlot[],
    followUp: DispatchRequest["followUp"],
  ): Promise<void> {
    const norm = normalizeFollowUp(followUp);
    if (!norm) return;
    const target = findFollowUpSlot(slots, norm);
    if (!target) return;

    // Busy workers skip the availability check, but their handoffs need the same draft protection.
    if (target.pendingUserInput === undefined && target.state !== "stopped" && target.pane) {
      await this.loadWorkerSummary(target, target.agentId ? s.agents.find(a => a.id === target.agentId) : undefined);
    }
    if (!norm.diffStat && !target.lastDiffStat) {
      const agent = target.agentId ? s.agents.find((a) => a.id === target.agentId) : undefined;
      const cwd = agent?.projects[0] ?? this.workstreamCwd(s, wsId);
      const diffStat = await this.readDiffStat(cwd).catch(() => "");
      if (diffStat) target.lastDiffStat = diffStat;
    }
  }

  async dispatchFromAction(input: DispatchFromActionInput): Promise<DispatchActionOutput> {
    const snap = this.deps.getSnapshot();
    const now = this.now();
    const wsId = input.workstream.id;
    const slots = await this.buildWorkstreamSlots(snap, wsId);

    const { workspaceId, workspaceName } = this.workstreamWorkspace(snap, wsId);
    const cwd = this.workstreamCwd(snap, wsId);
    const requestWithActor: DispatchRequest = {
      ...input.request,
      actorId: input.request.actorId ?? (input.actor.id || null),
    };
    if (requestWithActor.followUp) {
      const rows = this.getDispatchReg().dispatchedWorkers(wsId, true);
      requestWithActor.restore = stoppedRestoreTarget(requestWithActor, snap.agents, rows, slots, wsId);
      if (requestWithActor.restore) {
        requestWithActor.restore.profileArgs = this.deps.registry.workerProfile?.(requestWithActor.restore.agentId);
      }
      const follow = normalizeFollowUp(requestWithActor.followUp);
      if (follow && !requestWithActor.restore && !findFollowUpSlot(slots, follow)) {
        const row = rows.find(r => r.agent_id === follow.target);
        if (row) {
          const cached = this.summariesByAgent.get(row.agent_id);
          requestWithActor.followUp = {
            ...follow,
            summary: follow.summary ?? cached?.summary, diffStat: follow.diffStat ?? cached?.diffStat,
          };
        }
      }
    }
    if (!requestWithActor.restore) await this.populateFollowUpHandoff(snap, wsId, slots, input.request.followUp);
    let result: DispatchRunResult;
    try {
      result = await this.coordinator.dispatch({
        workstreamId: wsId,
        workspaceId,
        workspaceName,
        cwd,
        slots,
        request: requestWithActor,
        usage: snap.usage ?? [],
        cap: this.deps.cap,
        warmWindowMs: this.deps.warmWindowMs,
        now,
      });
    } catch (err) {
      // A herdr refusal is not a server bug: give the caller its code and text, not "internal error".
      if (err instanceof HerdrError) throw new DispatchError(502, `herdr_${err.code}`, `herdr refused: ${err.message}`);
      throw err;
    } finally {
      for (const r of this.coordinator.reservations(wsId)) {
        this.releasePane(r.pane);
      }
    }

    if (result.status === "queued") {
      const list = this.queue.list(wsId);
      const idx = list.findIndex((i) => i.id === result.queued.id);
      return {
        queued: true,
        position: idx >= 0 ? idx + 1 : list.length,
        id: result.queued.id,
        reason: result.decision.reason,
      };
    }

    return {
      decision: result.decision.action,
      pane: result.paneId,
      kind: result.decision.kind,
      model: result.decision.model,
      idea: input.nodeId,
      label: input.request.label,
      ...(result.agentId ? { agent: result.agentId } : {}),
      ...("handoff" in result.decision && result.decision.handoff ? { handoff: result.decision.handoff } : {}),
      ...(result.decision.tier ? { tier: result.decision.tier } : {}),
      ...(result.decision.tierDowngraded ? { tierDowngraded: true } : {}),
      ...(input.request.tierReason ? { tierReason: input.request.tierReason } : {}),
    };
  }

  /** Queue items waiting in a workstream, with the latest reason each still waits. */
  queuedDispatches(wsId: string): { id: string; label: string; idea: string; enqueuedAt: number; reason: string | null }[] {
    return this.queue.list(wsId).map(item => ({
      id: item.id,
      label: item.request.label,
      idea: item.request.idea,
      enqueuedAt: item.enqueuedAt,
      reason: item.waitingForSignIn ? `waiting for ${item.waitingForSignIn} sign-in` : item.reason ?? null,
    }));
  }

  /** `op:"dispatch-cancel"`: removes a queued dispatch that has not started. */
  cancelQueuedDispatch(wsId: string, id: string): { id: string; label: string; idea: string } {
    const item = this.coordinator.cancelQueued(wsId, id);
    console.info(`dispatch: cancelled queued dispatch ${item.id} ("${item.request.label}") in workstream ${wsId}`);
    return { id: item.id, label: item.request.label, idea: item.request.idea };
  }

  private readonly refreshingRecovery = new Set<string>();

  /** Called on healthy Herdr refreshes, including when no worker turn ended. */
  async onRecoveryRefresh(snapshot: Snapshot): Promise<void> {
    const affected = new Set<string>();
    const reservations = this.coordinator.reservations();
    for (const r of reservations) {
      if (r.restorePhase === "unassigned" || (r.restorePhase === "assigned" &&
          !snapshot.agents.some(a => a.id === r.agentId && !a.stopped && livePaneOf(a) === r.pane))) {
        affected.add(r.workstreamId);
      }
    }
    const signedIn = new Set((snapshot.usage ?? []).filter(u => !u.authError).map(u => u.provider));
    // Clearing an unsent draft does not emit a turn-end event.
    const ready = new Set(this.queue.list().filter(job =>
      job.waitingForWorkerInput ||
      (job.waitingForSignIn && signedIn.has(job.waitingForSignIn))
    ).map(job => job.workstreamId));
    await Promise.all([...new Set([...affected, ...ready])].map(async wsId => {
      if (this.refreshingRecovery.has(wsId)) return;
      this.refreshingRecovery.add(wsId);
      try {
        if (affected.has(wsId)) await this.buildWorkstreamSlots(snapshot, wsId);
        const remaining = this.coordinator.reservations(wsId).length;
        const released = remaining < reservations.filter(r => r.workstreamId === wsId).length;
        if ((released || ready.has(wsId)) && this.queue.size(wsId)) {
          await this.drainWorkstream(this.deps.getSnapshot(), wsId);
        }
      } finally {
        this.refreshingRecovery.delete(wsId);
      }
    }));
  }

  async drainWorkstream(s: Snapshot, wsId: string, now = this.now()): Promise<DrainResult> {
    if (this.queue.size(wsId) === 0) {
      return { dispatched: [], failed: null, remaining: 0 };
    }
    const slots = await this.buildWorkstreamSlots(s, wsId);
    const { workspaceId, workspaceName } = this.workstreamWorkspace(s, wsId);
    const cwd = this.workstreamCwd(s, wsId);

    // Pre-hydrate handoffs if any queued follow-ups lack summaries.
    for (const item of this.queue.list(wsId)) {
      if (item.request.followUp && !item.request.restore) {
        await this.populateFollowUpHandoff(s, wsId, slots, item.request.followUp);
      }
    }

    const res = await this.coordinator.drain({
      workstreamId: wsId,
      workspaceId,
      workspaceName,
      cwd,
      slots,
      usage: s.usage ?? [],
      cap: this.deps.cap,
      warmWindowMs: this.deps.warmWindowMs,
      now,
    });
    for (const d of res.dispatched) {
      this.releasePane(d.paneId);
    }
    for (const r of this.coordinator.reservations(wsId)) {
      if (r.status === "failed_occupied") this.releasePane(r.pane);
    }
    if (res.dispatched.length > 0) {
      this.deps.scheduleRefresh();
    }
    return res;
  }

  /**
   * Hooks into the existing worker notice lifecycle (`workerChanges` / `sendWorkerNotice`):
   * caches finished tails for follow-up handoffs, closes stopped dispatched rows, and drains
   * queued workstream tasks when a dispatched worker finishes or frees a slot.
   */
  async onWorkerTurnEvents(
    s: Snapshot,
    wsId: string,
    events: readonly WorkerEvent[],
    now = this.now(),
    tails?: ReadonlyMap<string, string>,
  ): Promise<DrainResult | null> {
    const dr = this.findDispatchReg();
    if (!dr) return null;
    const dispatchedRows = dr.dispatchedWorkers(wsId);
    const dispatchedIds = new Set(dispatchedRows.map((r) => r.agent_id));
    let sawDispatchedTurnEnd = false;

    for (const ev of events) {
      const agent = s.agents.find((a) => healthRefOf(a, s.agents) === ev.ref);
      const mappedId = agent?.id || this.agentIdByPane.get(ev.ref) || null;
      const isDispatched = Boolean((agent && agent.dispatch) || (mappedId && dispatchedIds.has(mappedId)));
      if (!isDispatched || !mappedId) continue;

      if (ev.kind === "finished" && agent) {
        sawDispatchedTurnEnd = true;
        const summary = await this.readWorkerSummary(ev.ref, tails?.get(ev.ref));
        const diffStat = await this.readDiffStat(agent.projects[0] ?? this.workstreamCwd(s, wsId)).catch(() => "");
        if (summary || diffStat) {
          this.summariesByAgent.set(mappedId, { summary: summary || null, diffStat: diffStat || null });
        }
      } else if (ev.kind === "stopped") {
        sawDispatchedTurnEnd = true;
        // A late pane-addressed event can resolve to the live replacement after a restart in place.
        const row = this.deps.registry.get(mappedId);
        if (row && row.ended_at === null) continue;
        dr.closeDispatched(mappedId, now);
        const pane = agent?.stopped?.paneId ?? ev.ref;
        if (this.agentIdByPane.get(pane) === mappedId) {
          this.agentIdByPane.delete(pane);
        }
      }
    }

    // Reconcile any active reservations on this workstream with the latest snapshot.
    const slots = await this.buildWorkstreamSlots(s, wsId);
    this.coordinator.reconcile(wsId, slots);

    if (!sawDispatchedTurnEnd || this.queue.size(wsId) === 0) return null;
    return await this.drainWorkstream(s, wsId, now);
  }

  /** Returns true when `agentId` is an active dispatched worker. */
  isDispatchedWorker(agentId: string): boolean {
    const dr = this.findDispatchReg();
    if (!dr) return false;
    return dr.dispatchedWorkers().some((r) => r.agent_id === agentId && r.closed_at == null);
  }

  /**
   * Moves open `dispatch_workers` records (and linked idea assignment via `moveAgentLinks`)
   * when a dispatched worker's session rotates mid-run in the same pane and reconcile ends the
   * old row and inserts a replacement row of the same kind.
   */
  followRotatedSessions(): { fromId: string; toId: string; paneId: string }[] {
    const dr = this.findDispatchReg();
    if (!dr) return [];
    const openDispatches = dr.dispatchedWorkers().filter((r) => r.closed_at == null);
    if (openDispatches.length === 0) return [];

    const openDispatchAgentIds = new Set(openDispatches.map((r) => r.agent_id));
    const reservationsByPane = new Map<string, SlotReservation[]>();
    for (const res of this.coordinator.reservations()) {
      const list = reservationsByPane.get(res.pane);
      if (list) list.push(res);
      else reservationsByPane.set(res.pane, [res]);
    }
    const moved: { fromId: string; toId: string; paneId: string }[] = [];

    for (const rec of openDispatches) {
      const oldRow = this.deps.registry.get(rec.agent_id);
      if (!oldRow || oldRow.ended_at === null || oldRow.source !== "herdr") continue;
      const paneId = oldRow.pane_id;
      const oldProduct = herdrProduct(oldRow.kind);
      if (!paneId || !oldProduct) continue;
      if (this.inFlightPanes.has(paneId)) continue;
      const paneReservations = reservationsByPane.get(paneId) ?? [];
      // Skip panes held by a failed or different dispatch reservation; allow the worker's own
      // active "busy" turn reservation so mid-run session rotations follow in place.
      if (paneReservations.some((r) => r.status !== "busy" || r.agentId !== oldRow.id)) continue;

      const minCreatedAt = oldRow.ended_at - SESSION_ROTATE_SKEW_MS;
      const candidates = this.deps.registry
        .liveRowsInPane(paneId)
        .filter(
          (c) =>
            c.id !== oldRow.id &&
            herdrProduct(c.kind) === oldProduct &&
            c.created_at >= minCreatedAt &&
            !openDispatchAgentIds.has(c.id),
        );
      if (candidates.length !== 1) continue;

      const target = candidates[0]!;
      const db = this.deps.registry.getDatabase();
      db.exec("savepoint follow_rotated_session");
      try {
        this.deps.registry.moveAgentLinks(oldRow.id, target.id);
        db.exec("release savepoint follow_rotated_session");
      } catch (err) {
        db.exec("rollback to savepoint follow_rotated_session");
        db.exec("release savepoint follow_rotated_session");
        if (err instanceof RegistryError) continue;
        throw err;
      }

      openDispatchAgentIds.delete(oldRow.id);
      openDispatchAgentIds.add(target.id);
      this.coordinator.rebindReservationAgent(paneId, oldRow.id, target.id, target.agent_session ?? null);
      if (this.agentIdByPane.get(paneId) === oldRow.id) {
        this.agentIdByPane.set(paneId, target.id);
      }
      const prevSummary = this.summariesByAgent.get(oldRow.id);
      if (prevSummary && !this.summariesByAgent.has(target.id)) {
        this.summariesByAgent.set(target.id, prevSummary);
        this.summariesByAgent.delete(oldRow.id);
      }
      moved.push({ fromId: oldRow.id, toId: target.id, paneId });
    }

    return moved;
  }

  private wasRecentlyAlerted(ws: WorkstreamView, text: string, now: number): boolean {
    if (!ws.mainId) return false;
    return this.deps.registry.hasRecentMessage(ws.mainId, text, now - HAND_STARTED_ALERT_DEDUPE_MS);
  }

  /**
   * Detects hand-started agent panes inside any workstream's `"workers"` tab and alerts Main once
   * per episode, skipping active dispatched workers, reservations, and in-flight dispatch launches.
   */
  checkHandStartedWorkers(
    s: Snapshot,
    tabs: readonly HerdrTab[],
    workspaces: readonly { workspace_id: string; label?: string | null }[] = [],
  ): { workstreamId: string; paneId: string; text: string }[] {
    this.followRotatedSessions();
    const dr = this.findDispatchReg();
    const dispatchedIds = new Set(dr ? dr.dispatchedWorkers().filter((r) => r.closed_at == null).map((r) => r.agent_id) : []);
    const wsList = s.workstreams ?? [];
    const places = placeIndex(s.agents, wsList, s.ideas ?? [], s.boardSeats ?? []);
    const workerTabs = tabs.filter((t) => t.label === WORKERS_TAB_LABEL);
    if (workerTabs.length === 0) return [];
    const now = this.now();

    const wsForWorkspace = new Map<string, WorkstreamView>();
    for (const ws of wsList) {
      const knownId =
        this.wsWorkspaceIds.get(ws.id) ??
        mainWorkspace(places.members(ws.id)) ??
        workspaces.find((w) => w.label && w.label === ws.name)?.workspace_id ??
        null;
      if (knownId && !wsForWorkspace.has(knownId)) {
        wsForWorkspace.set(knownId, ws);
      }
    }

    const alerts: { workstreamId: string; paneId: string; text: string }[] = [];
    for (const tab of workerTabs) {
      const ws = wsForWorkspace.get(tab.workspace_id);
      if (!ws) continue;

      const reservedPanes = new Set(this.coordinator.reservations(ws.id).map((r) => r.pane));
      for (const a of s.agents) {
        if (a.stopped || !a.herdr || a.herdr.tabId !== tab.tab_id) continue;
        if (a.kind === "unknown") continue;
        const paneId = a.herdr.paneId;
        if (a.dispatch || (a.id && dispatchedIds.has(a.id))) continue;
        if (this.inFlightPanes.has(paneId) || reservedPanes.has(paneId)) continue;
        if (ws.coordinatorId === a.id) continue;
        const pKind = places.of(a).kind;
        if (pKind === "main" || pKind === "idea" || pKind === "advisor") continue;

        const alertKey = `${ws.id}:${a.id || paneId}`;
        if (this.handStartedTabAlerted.has(alertKey)) continue;

        const text = `[Agent Manager] ${ws.name}: hand-started ${a.kind} pane ${paneId} (${a.title}) appeared in the "${WORKERS_TAB_LABEL}" tab without op:"dispatch". Close it and start workers only through op:"dispatch".`;
        this.handStartedTabAlerted.add(alertKey);
        if (this.wasRecentlyAlerted(ws, text, now)) continue;
        alerts.push({ workstreamId: ws.id, paneId, text });
        void this.deps.alertMain(s, ws, text);
      }
    }

    return alerts;
  }

  /** Alerts Main once when `op:"assign"` links a worker that dispatch did not start. */
  alertHandStartedAssign(input: {
    snapshot: Snapshot;
    ws: WorkstreamView;
    agent: AgentView;
    label: string | null;
  }): boolean {
    const alertKey = `${input.ws.id}:${input.agent.id || input.agent.key}`;
    if (this.handStartedAssignAlerted.has(alertKey)) return false;
    const ref = livePaneOf(input.agent) ?? input.agent.key;
    const text = `[Agent Manager] ${input.ws.name}: worker ${ref} (${input.agent.title}) was assigned via op:"assign"${input.label ? ` as "${input.label}"` : ""}, but dispatch did not start it. Start workers only through op:"dispatch".`;
    this.handStartedAssignAlerted.add(alertKey);
    if (this.wasRecentlyAlerted(input.ws, text, this.now())) return false;
    void this.deps.alertMain(input.snapshot, input.ws, text);
    return true;
  }
}

export function createDispatchRuntime(deps: DispatchRuntimeDeps): DispatchRuntime {
  return new DispatchRuntime(deps);
}
