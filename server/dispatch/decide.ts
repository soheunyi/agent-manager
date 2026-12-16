// Step 6 dispatch core & runtime: pure worker slot decision, handoff builder, queue,
// slot-building from registry/status_events, herdr executor wiring, queue draining, and alerts.

import type { AgentStatus, AgentView, ProviderUsage } from "../../shared/types.ts";
import type { AccountKey } from "../codexWorkerAccounts/accounts.ts";
import { evaluateUsage, shouldDowngradeHeavy, type UsageEvaluation } from "../../shared/usageScore.ts";
import { finalReplyFromTail, safeResumeSession } from "../health.ts";
import { resumeArgs } from "../open.ts";
import { herdrProduct } from "../snapshot.ts";
import type { PaneRejection } from "../workerReadiness.ts";
import type { DispatchedWorkerRow } from "./slots.ts";
export const WORKER_KINDS = ["claude", "codex", "agy"] as const;
export type WorkerKind = (typeof WORKER_KINDS)[number];

export const DEFAULT_DISPATCH_CAP = 6;
export const DEFAULT_WARM_WINDOW_MS = 15 * 60_000;
export const WORKERS_TAB_LABEL = "workers";
// Used only when no model is asked for and config/worker-defaults.json gives none; matches the light tier there.
export const DEFAULT_AGY_MODEL = "gemini-4-hydrogen-high";
export const SESSION_ROTATE_SKEW_MS = 5_000;
export const HAND_STARTED_ALERT_DEDUPE_MS = 24 * 60 * 60 * 1000;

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
  accountKey?: AccountKey;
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
  /** Internal only. Verified against the original local Codex worker. */
  pinnedCodex?: boolean;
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

export function tokenizeLaunchArgs(raw: string): string[] {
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

/** Builds CLI launch args for `herdr agent.start`. */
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

export function normalizeFollowUp(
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

/**
 * The slot that describes a pane's current occupant. A reused pane also keeps stopped records of earlier
 * workers (for example an agy worker before the codex one now running there); those must not decide the
 * expected occupant, or the restart refuses the live agent as a mismatch.
 */
export function slotForPane(slots: readonly DispatchSlot[], pane: string): DispatchSlot | undefined {
  const inPane = slots.filter((s) => s.pane === pane);
  return inPane.find((s) => s.state !== "stopped") ?? inPane[0];
}

function matchesSession(target: string, kind: string | null | undefined, session?: string | null): boolean {
  if (!session) return false;
  const product = herdrProduct(kind ?? null);
  return target === session || target === `${product}:${session}` || (product === "agy-cli" && target === `agy:${session}`);
}

export function findFollowUpSlot(slots: readonly DispatchSlot[], f: DispatchFollowUp): DispatchSlot | null {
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
  names?: ReadonlyMap<string, string>,
): DispatchRequest["restore"] {
  const follow = normalizeFollowUp(request.followUp);
  if (!follow) return;
  const target = (follow.sessionId || follow.target || follow.pane || follow.label || follow.task)?.trim();
  if (!target) return;
  const live = findFollowUpSlot(slots.filter(slot => slot.state !== "stopped"), follow);
  if (live) return;
  const ids = new Set(history.filter(row => row.workstream_id === workstreamId).map(row => row.agent_id));
  const stopped = agents.filter(a => a.stopped && ids.has(a.id));
  const exact = stopped.filter(a => a.id === target || a.key === target || matchesSession(target, a.kind, safeResumeSession(a, names)));
  const matches = exact.length ? exact : stopped.filter(a => a.ideaLabel === request.label &&
    (a.ideaId ?? workstreamId) === request.idea && (a.ideaLabel === target || a.stopped!.paneId === target));
  if (!matches.length) return;
  if (matches.length !== 1) throw new DispatchError(409, "ambiguous_restore", "use the specific stopped worker ID");
  const original = matches[0]!;
  const kind = normalizeWorkerKind(original.kind);
  const sessionId = safeResumeSession(original, names);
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
  const implementer = input.request.reviewImplementer;
  const authorSessions = new Set(dispatchSlots.filter(s => implementer && s.agentId === implementer && s.sessionId)
    .map(s => s.sessionId));
  const independent = (slot: DispatchSlot) => !implementer ||
    (slot.agentId !== implementer && !authorSessions.has(slot.sessionId));
  const availableSlots = liveSlots.filter(s => isSlotAvailable(s) && independent(s));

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

  // Fresh quota must never redirect an existing conversation. An explicit
  // request to hand work to a different provider still uses the normal policy.
  const pinned = input.pinnedCodex && followUpIdentity?.kind === "codex" && (!askedKind || askedKind === "codex");
  const targetKind = pinned ? "codex" : input.request.reviewAuthor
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
    .filter(independent)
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
