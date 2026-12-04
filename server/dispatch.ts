// Step 6 dispatch core: pure worker slot decision, handoff builder, queue, and executor abstraction.
// No actions.ts or main.ts integration in this step; callers inject herdr/registry executors.

import type { AgentStatus, ProviderUsage } from "../shared/types.ts";

export const WORKER_KINDS = ["claude", "codex", "agy"] as const;
export type WorkerKind = (typeof WORKER_KINDS)[number];

export const DEFAULT_DISPATCH_CAP = 6;
export const DEFAULT_WARM_WINDOW_MS = 15 * 60_000;
export const WORKERS_TAB_LABEL = "workers";
export const DEFAULT_AGY_MODEL = "gemini-4-hydrogen-medium";
const NULL_HEADROOM_SCORE = 50;
const LOW_HEADROOM_THRESHOLD = 10;

export class DispatchError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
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
  kind?: WorkerKind | string | null;
  model?: string | null;
}

export interface DecideDispatchInput {
  slots: readonly DispatchSlot[];
  request: DispatchRequest;
  usage: readonly ProviderUsage[];
  cap?: number;
  warmWindowMs?: number;
  now: number;
}

export type DispatchDecision =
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
      reason: string;
      handoff?: string;
    };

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
  if (slot.waitingMessage || (slot.waitingMessages ?? 0) > 0) return false;
  return true;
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
  sections.push(`Final summary:\n${summary || "(no final summary recorded)"}`);
  sections.push(`Changed files (git diff --stat):\n${diffStat || "(no changed files reported)"}`);
  return sections.join("\n\n");
}

/** Appends a handoff block to the task brief when present. */
export function buildDispatchPrompt(brief: string, handoff?: string | null): string {
  const b = brief.trim();
  const h = typeof handoff === "string" ? handoff.trim() : "";
  return h ? `${b}\n\n${h}` : b;
}

function effectiveHeadroom(u: ProviderUsage | undefined): number | null {
  if (!u || u.stale) return null;
  return typeof u.headroom === "number" && Number.isFinite(u.headroom) ? u.headroom : null;
}

function usageScore(u: ProviderUsage | undefined): number {
  const h = effectiveHeadroom(u);
  return h ?? NULL_HEADROOM_SCORE;
}

function selectProvider(
  askedKind: WorkerKind | null,
  usage: readonly ProviderUsage[],
  preferredTieKinds: readonly WorkerKind[],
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

  const bestAlternative = (preferred: readonly WorkerKind[]): WorkerKind => {
    const sorted = [...eligible].sort((a, b) => {
      const diff = usageScore(byProvider.get(b)) - usageScore(byProvider.get(a));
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
    const askedHeadroom = effectiveHeadroom(askedUsage);
    const underTen = askedHeadroom !== null && askedHeadroom < LOW_HEADROOM_THRESHOLD;
    if (!askedAuth && !underTen) {
      return askedKind;
    }
    return bestAlternative([askedKind, ...preferredTieKinds]);
  }

  return bestAlternative(preferredTieKinds);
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

function findFollowUpSlot(slots: readonly DispatchSlot[], f: DispatchFollowUp): DispatchSlot | null {
  const byExact = (needle: string | null | undefined): DispatchSlot | null => {
    if (!needle) return null;
    const t = needle.trim();
    if (!t) return null;
    return (
      slots.find((s) => s.pane === t) ??
      slots.find((s) => s.sessionId && s.sessionId === t) ??
      slots.find((s) => s.agentId && s.agentId === t) ??
      slots.find((s) => {
        const meta = slotLastTaskMeta(s);
        return meta.id === t || meta.label === t;
      }) ??
      null
    );
  };

  if (f.pane) {
    const m = slots.find((s) => s.pane === f.pane);
    if (m) return m;
  }
  if (f.sessionId) {
    const m = slots.find((s) => s.sessionId === f.sessionId);
    if (m) return m;
  }
  if (f.task) {
    const m = slots.find((s) => {
      const meta = slotLastTaskMeta(s);
      return meta.id === f.task || meta.label === f.task;
    });
    if (m) return m;
  }
  if (f.label) {
    const m = slots.find((s) => slotLastTaskMeta(s).label === f.label);
    if (m) return m;
  }
  return byExact(f.target);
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

/**
 * Pure Step 6 dispatch decision.
 * Enforces: fresh for new tasks, availability before allocation, warm follow-up (<15m) chat reuse,
 * cold/busy follow-up fresh session + handoff, mismatched model restart in place, <10% headroom override,
 * auth-error exclusion, and workstream cap=6 queueing.
 */
export function decideDispatch(input: DecideDispatchInput): DispatchDecision {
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
  const askedModel = normalizeModel(input.request.model);

  const dispatchSlots = input.slots.filter((s) => s.dispatchStarted !== false);
  const liveSlots = dispatchSlots.filter((s) => s.state !== "stopped");
  const availableSlots = liveSlots.filter(isSlotAvailable);

  const followUp = normalizeFollowUp(input.request.followUp);
  const followUpSlot = followUp ? findFollowUpSlot(dispatchSlots, followUp) : null;
  const followUpIdentity = followUpSlot ? slotIdentity(followUpSlot) : null;

  // Check warm follow-up first: available, idle < 15 min, healthy provider, and no kind/model mismatch.
  if (followUp && followUpSlot && isSlotAvailable(followUpSlot) && followUpSlot.idleSince !== null) {
    const elapsed = Math.max(0, input.now - followUpSlot.idleSince);
    if (elapsed < warmWindowMs && followUpIdentity?.kind) {
      const slotKind = followUpIdentity.kind;
      const byProvider = new Map(input.usage.map((u) => [u.provider, u]));
      const slotUsage = byProvider.get(slotKind);
      const slotAuthError = Boolean(slotUsage?.authError);
      const slotHeadroom = effectiveHeadroom(slotUsage);
      const slotUnderTen = slotHeadroom !== null && slotHeadroom < LOW_HEADROOM_THRESHOLD;

      // If no kind was asked and the warm slot's provider is healthy, keep its kind (preserve warm cache).
      const effectiveAskedKind = askedKind ?? slotKind;
      const selectedKind = selectProvider(effectiveAskedKind, input.usage, [slotKind]);
      const kindMatches = selectedKind === slotKind;
      const modelMatches = askedModel === null || followUpIdentity.model === askedModel;

      // Keep warm chat only when provider is usable (no authError, and if under 10% no better override won).
      if (!slotAuthError && !(slotUnderTen && selectedKind !== slotKind) && kindMatches && modelMatches) {
        return {
          action: "reuse-chat",
          pane: followUpSlot.pane,
          kind: slotKind,
          model: followUpIdentity.model,
        };
      }
    }
  }

  // Fresh session path (new task, cold follow-up, busy follow-up, or warm follow-up with mismatch/override).
  const availableKinds = availableSlots
    .map((s) => slotIdentity(s).kind)
    .filter((k): k is WorkerKind => k !== null);
  const preferredTieKinds: WorkerKind[] = [
    ...(followUpIdentity?.kind ? [followUpIdentity.kind] : []),
    ...availableKinds,
  ];

  const targetKind = selectProvider(askedKind, input.usage, preferredTieKinds);
  // Do not carry an asked model across a provider override (e.g. Claude model name onto Codex).
  const providerOverridden = askedKind !== null && targetKind !== askedKind;
  const targetModel = providerOverridden ? null : askedModel;

  let handoff: string | undefined;
  if (followUp) {
    const taskMeta = followUpSlot ? slotLastTaskMeta(followUpSlot) : null;
    const summary = followUp.summary ?? followUpSlot?.lastSummary ?? taskMeta?.summary ?? null;
    const diffStat = followUp.diffStat ?? followUpSlot?.lastDiffStat ?? taskMeta?.diffStat ?? null;
    let reason: string = "follow-up";
    if (!followUpSlot || followUpSlot.state === "stopped") {
      reason = "prior worker stopped or missing";
    } else if (!isSlotAvailable(followUpSlot)) {
      reason = `prior worker busy (${followUpSlot.state})`;
    } else if (followUpSlot.idleSince === null || Math.max(0, input.now - followUpSlot.idleSince) >= warmWindowMs) {
      reason = "cold follow-up (>= 15 min)";
    } else if (askedModel && followUpIdentity?.model !== askedModel) {
      reason = "model change";
    } else if (askedKind && targetKind !== followUpIdentity?.kind) {
      reason = "provider change";
    }
    handoff = buildHandoff({
      summary,
      diffStat,
      fromPane: followUpSlot?.pane ?? followUp.pane ?? null,
      fromLabel: taskMeta?.label ?? followUp.label ?? null,
      fromSession: followUpSlot?.sessionId ?? followUp.sessionId ?? null,
      reason,
    });
  }

  const chosen = chooseAvailableSlot(
    availableSlots,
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
    reason: `workstream at worker cap (${cap}) with no free slot`,
    ...(handoff !== undefined ? { handoff } : {}),
  };
}

// ---------- Small Queue ----------

export interface QueuedDispatch {
  id: string;
  workstreamId: string;
  request: DispatchRequest;
  handoff?: string;
  enqueuedAt: number;
}

export class DispatchQueue {
  private readonly queues = new Map<string, QueuedDispatch[]>();
  private seq = 0;

  enqueue(workstreamId: string, request: DispatchRequest, now: number, handoff?: string): QueuedDispatch {
    const item: QueuedDispatch = {
      id: `dq-${++this.seq}`,
      workstreamId,
      request,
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
    const anchor = tabPanes[tabPanes.length - 1]!;
    const split = await herdr.splitTargetPane(anchor.pane_id, cwd, "right", false, input.socketPath);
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
  provenance: "dispatch";
}

export interface StartInPaneResult {
  paneId: string;
  agentId?: string | null;
  sessionId?: string | null;
}

export interface AssignWorkerInput {
  paneId: string;
  agentId?: string | null;
  sessionId?: string | null;
  workstreamId: string;
  ideaId: string;
  label: string;
  provenance: "dispatch";
  followUp: boolean;
}

export interface DispatchExecutor {
  splitWorkerPane(input: SplitWorkerPaneInput): Promise<{ paneId: string } | string>;
  startInPane(input: StartInPaneInput): Promise<StartInPaneResult | void>;
  prompt(paneId: string, text: string): Promise<void>;
  assign(input: AssignWorkerInput): Promise<void>;
}

export function workerNameForLabel(label: string, paneId: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20) || "worker";
  const paneSlug = paneId.replace(/[^a-zA-Z0-9]+/g, "").slice(-6) || "pane";
  return `wrk-${slug}-${paneSlug}`;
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
 *      `idleSince` strictly advances past `baseline.idleSince` (or `>= reservedAt` when `baseline.idleSince`
 *      was null / it is a `new-slot`).
 * 3. Conservative `"failed_occupied"` reservations from partial executor failures follow the same fresh
 *    observation release rules (recovery to post-failure idle/done, stopped, or closed), or can be
 *    cleared explicitly via `release(workstreamId, paneId)` after external pane cleanup.
 */
export class DispatchCoordinator {
  readonly executor: DispatchExecutor;
  readonly queue: DispatchQueue;
  private readonly workstreamReservations = new Map<string, Map<string, SlotReservation>>();
  private readonly locks = new Map<string, Promise<void>>();

  constructor(executor: DispatchExecutor, queue: DispatchQueue = new DispatchQueue()) {
    this.executor = executor;
    this.queue = queue;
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

  /**
   * Reconciles stored reservations for `workstreamId` against `freshSlots` and returns the effective
   * slot list (releasing completed/stopped/closed reservations and overlaying active/failed ones).
   */
  reconcile(workstreamId: string, freshSlots: readonly DispatchSlot[]): DispatchSlot[] {
    const map = this.workstreamReservations.get(workstreamId);
    if (!map || map.size === 0) {
      return freshSlots.map((s) => ({ ...s }));
    }

    const byPane = new Map(freshSlots.map((s) => [s.pane, s]));
    const overlaid = new Map<string, DispatchSlot>();

    for (const [pane, res] of [...map.entries()]) {
      const snap = byPane.get(pane);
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
        const advancedPastBaseline =
          res.baseline?.idleSince != null
            ? snap.idleSince !== null && snap.idleSince > res.baseline.idleSince
            : snap.idleSince !== null && snap.idleSince >= res.reservedAt;

        if (turnReady && (res.observedWorking || advancedPastBaseline)) {
          map.delete(pane);
          continue;
        }
      }

      // Stale snapshot (or unknown/booting state before turn completes): preserve reservation overlay.
      overlaid.set(pane, this.reservationAsSlot(res, snap));
    }

    if (map.size === 0) this.workstreamReservations.delete(workstreamId);

    const effective: DispatchSlot[] = freshSlots.map((s) => overlaid.get(s.pane) ?? { ...s });
    for (const [pane, slot] of overlaid) {
      if (!byPane.has(pane)) effective.push(slot);
    }
    return effective;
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
  ): Promise<string> {
    if (decision.action === "reuse-chat") {
      const raw = ctx.rawSlots.find((s) => s.pane === decision.pane);
      const baseline = raw
        ? { state: raw.state, idleSince: raw.idleSince, sessionId: raw.sessionId ?? null }
        : null;
      const launchArgs = raw?.launchArgs
        ? Array.isArray(raw.launchArgs)
          ? [...raw.launchArgs]
          : [raw.launchArgs]
        : workerLaunchArgs(decision.kind, decision.model);

      await this.executor.assign({
        paneId: decision.pane,
        agentId: raw?.agentId ?? null,
        sessionId: raw?.sessionId ?? null,
        workstreamId: ctx.workstreamId,
        ideaId: ctx.request.idea,
        label: ctx.request.label,
        provenance: "dispatch",
        followUp: true,
      });

      try {
        await this.executor.prompt(decision.pane, ctx.request.brief.trim());
      } catch (err) {
        // Prompt may have timed out after partial delivery; hold pane conservatively.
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
      return decision.pane;
    }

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

    const raw = ctx.rawSlots.find((s) => s.pane === paneId);
    const baseline = raw
      ? { state: raw.state, idleSince: raw.idleSince, sessionId: raw.sessionId ?? null }
      : null;
    const args = workerLaunchArgs(decision.kind, decision.model);
    let started: StartInPaneResult | void = undefined;

    try {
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
        provenance: "dispatch",
      });

      await this.executor.assign({
        paneId,
        agentId: started?.agentId ?? null,
        sessionId: started?.sessionId ?? null,
        workstreamId: ctx.workstreamId,
        ideaId: ctx.request.idea,
        label: ctx.request.label,
        provenance: "dispatch",
        followUp: Boolean(ctx.request.followUp),
      });

      const promptText = buildDispatchPrompt(ctx.request.brief, decision.handoff);
      await this.executor.prompt(paneId, promptText);
    } catch (err) {
      // Split already created a pane or startInPane already disrupted the existing pane:
      // hold a conservative reservation so concurrent/subsequent calls neither reuse it nor exceed cap.
      this.recordReservation({
        pane: paneId,
        workstreamId: ctx.workstreamId,
        status: "failed_occupied",
        kind: decision.kind,
        model: decision.model,
        launchArgs: args,
        label: ctx.request.label,
        idea: ctx.request.idea,
        agentId: started?.agentId ?? null,
        sessionId: started?.sessionId ?? null,
        reservedAt: ctx.now,
        isNewSlot,
        observedInSnapshot: Boolean(raw),
        observedWorking: false,
        baseline,
      });
      throw err;
    }

    this.recordReservation({
      pane: paneId,
      workstreamId: ctx.workstreamId,
      status: "busy",
      kind: decision.kind,
      model: decision.model,
      launchArgs: args,
      label: ctx.request.label,
      idea: ctx.request.idea,
      agentId: started?.agentId ?? null,
      sessionId: started?.sessionId ?? null,
      reservedAt: ctx.now,
      isNewSlot,
      observedInSnapshot: Boolean(raw),
      observedWorking: false,
      baseline,
    });

    return paneId;
  }

  private async drainUnlocked(input: DrainInput): Promise<DrainResult> {
    const dispatched: DrainResult["dispatched"] = [];
    let failed: DrainResult["failed"] = null;

    while (true) {
      const head = this.queue.peek(input.workstreamId);
      if (!head) break;

      const effectiveSlots = this.reconcile(input.workstreamId, input.slots);
      const decision = decideDispatch({
        slots: effectiveSlots,
        request: head.request,
        usage: input.usage,
        cap: input.cap,
        warmWindowMs: input.warmWindowMs,
        now: input.now,
      });

      if (decision.action === "queue") break;

      // Preserve pre-computed handoff if the queued item already built one and the live follow-up path needed one.
      const effectiveDecision =
        decision.action !== "reuse-chat" && !decision.handoff && head.handoff
          ? { ...decision, handoff: head.handoff }
          : decision;

      try {
        const paneId = await this.executeDecision(effectiveDecision, {
          workstreamId: input.workstreamId,
          workspaceId: input.workspaceId,
          workspaceName: input.workspaceName,
          cwd: input.cwd,
          rawSlots: input.slots,
          request: head.request,
          now: input.now,
        });
        this.queue.shift(input.workstreamId);
        dispatched.push({ item: head, paneId, decision: effectiveDecision });
      } catch (err) {
        failed = { item: head, error: err instanceof Error ? err.message : String(err) };
        break;
      }
    }

    return {
      dispatched,
      failed,
      remaining: this.queue.size(input.workstreamId),
    };
  }

  async dispatch(input: DispatchRunInput): Promise<DispatchRunResult> {
    return await this.withWorkstreamLock(input.workstreamId, async () => {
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
        });
      }

      const effectiveSlots = this.reconcile(input.workstreamId, input.slots);
      const decision = decideDispatch({
        slots: effectiveSlots,
        request: input.request,
        usage: input.usage,
        cap: input.cap,
        warmWindowMs: input.warmWindowMs,
        now: input.now,
      });

      // Keep strict FIFO order if prior queued items are still waiting ahead of this arrival.
      if (decision.action === "queue" || this.queue.size(input.workstreamId) > 0) {
        const queuedDecision: Extract<DispatchDecision, { action: "queue" }> =
          decision.action === "queue"
            ? decision
            : {
                action: "queue",
                reason: "waiting behind earlier queued workstream tasks",
                ...("handoff" in decision && decision.handoff !== undefined ? { handoff: decision.handoff } : {}),
              };
        const queued = this.queue.enqueue(input.workstreamId, input.request, input.now, queuedDecision.handoff);
        return { status: "queued", decision: queuedDecision, queued };
      }

      const paneId = await this.executeDecision(decision, {
        workstreamId: input.workstreamId,
        workspaceId: input.workspaceId,
        workspaceName: input.workspaceName,
        cwd: input.cwd,
        rawSlots: input.slots,
        request: input.request,
        now: input.now,
      });
      return { status: "dispatched", paneId, decision };
    });
  }

  async drain(input: DrainInput): Promise<DrainResult> {
    return await this.withWorkstreamLock(input.workstreamId, () => this.drainUnlocked(input));
  }
}
