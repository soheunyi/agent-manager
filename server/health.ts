// Workstream health for orchestrators (user request 2026-12-03).
//
// Why: a worker cannot always report back. Antigravity's terminal sandbox denies every outbound
// connection (HTTP and the herdr socket), so a worker's own report (skill section 5) never arrived and
// the orchestrator was never woken. The server already sees each worker's herdr state, so it tells the
// orchestrator itself (push), and the orchestrator can ask for the whole picture at any time (pull).

import type { AgentView, IdeaView, ProviderUsage, WorkstreamView } from "../shared/types.ts";
import { placeIndex } from "../shared/places.ts";
import { codexThreadNames, titleName } from "./codexThreads.ts";
import { resumeArgs } from "./open.ts";
import { AUTH_PATTERN } from "./usage.ts";

/** The command line that resumes a stopped worker's session in a fresh pane, or null (start it fresh and resend the brief). */
export function resumeCommand(a: AgentView, names = codexThreadNames()): string | null {
  const sid = safeResumeSession(a, names);
  const args = sid ? resumeArgs(a.kind, sid) : null;
  return args ? [a.kind, ...args].join(" ") : null;
}

/**
 * How to revive a stopped worker (live test 2026-12-03: the orchestrator resumed a worker in a new pane,
 * which left the old pane empty and two records with the same label). Reuse the old pane when it is open;
 * assigning the revived agent the same idea and label takes the stopped record off the map.
 */
function reviveDetail(a: AgentView, label: string | null, cmd: string | null): string {
  const pane = a.stopped?.paneId;
  const args = cmd ? cmd.slice(a.kind.length + 1) : null;
  const start = args && pane ? `herdr agent start ${label ?? "worker"} --kind ${a.kind} --pane ${pane} -- ${args}` : null;
  const where = pane
    ? `Reuse its old pane ${pane} if it is still open (herdr pane get ${pane}); else split a new pane and use that pane ID.`
    : "Split a new pane for it.";
  const what = cmd
    ? `revive it once with: ${cmd}${start ? ` (in its old pane: ${start})` : ""}`
    : "no verified session to resume, so start it fresh and resend the brief";
  return `herdr no longer lists it; ${what}. ${where} Then assign the revived agent with the same idea and label${label ? ` ("${label}")` : ""}; that takes this stopped record off the map.`;
}

/**
 * The session ID to resume a stopped herdr agent with, or null. For Codex, herdr's session ID can name
 * another thread (all Codex agents share one daemon; see codexThreads.ts), so it is used only when that
 * thread's name matches the agent's last pane title.
 */
export function safeResumeSession(a: AgentView, names = codexThreadNames()): string | null {
  const sid = a.stopped?.agentSession ?? null;
  if (!sid) return null;
  if (a.kind !== "codex") return sid;
  return names.get(sid) === titleName(a.title) ? sid : null;
}

/** A state must hold this long before a notice, so a flicker inside one turn does not count. */
export const SETTLE_MS = 4000;

/** What the push side remembers about one worker between refreshes. */
export interface WorkerMemo {
  status: string;
  /** When the current status was first seen. */
  since: number;
  /** The worker worked since the last "finished" notice. */
  worked: boolean;
  /** A notice for the current status was already sent. */
  told: boolean;
  ref: string;
  label: string | null;
  idea: string | null;
  wsId: string;
}

export interface WorkerEvent {
  ref: string;
  label: string | null;
  idea: string | null;
  kind: "finished" | "blocked" | "stopped";
  status: string;
}

export interface OrchestratorNotice {
  orchestrator: AgentView;
  wsId: string;
  events: WorkerEvent[];
  text: string;
}

const refOf = (a: AgentView): string => a.herdr?.paneId ?? a.stopped?.paneId ?? a.key;

/**
 * Compares the workers of every workstream that has an orchestrator with what was seen before.
 * Returns the new memory and one notice per orchestrator. The first sight of a worker sends nothing.
 * A worker that left the snapshot, or shows as stopped, is reported once as stopped.
 */
export function workerChanges(
  prev: Map<string, WorkerMemo>,
  agents: AgentView[],
  workstreams: WorkstreamView[],
  ideas: IdeaView[],
  now: number,
  settleMs = SETTLE_MS,
): { memo: Map<string, WorkerMemo>; notices: OrchestratorNotice[]; events: Map<string, WorkerEvent[]> } {
  const places = placeIndex(agents, workstreams, ideas);
  const byId = new Map(agents.filter((a) => a.id).map((a) => [a.id, a]));
  const memo = new Map<string, WorkerMemo>();
  const events = new Map<string, WorkerEvent[]>();
  const add = (wsId: string, e: WorkerEvent) => events.set(wsId, [...(events.get(wsId) ?? []), e]);

  for (const a of agents) {
    if (!a.id || !(a.herdr || a.stopped)) continue;
    const place = places.of(a);
    if (place.kind !== "worker" || !place.ws.orchestratorId) continue;
    const status = a.stopped ? "stopped" : a.status;
    const old = prev.get(a.id);
    const base = { ref: refOf(a), label: place.label, idea: place.idea, wsId: place.ws.id };
    if (!old) {
      memo.set(a.id, { ...base, status, since: now, worked: status === "working", told: true });
      continue;
    }
    const changed = old.status !== status;
    const m: WorkerMemo = {
      ...base,
      status,
      since: changed ? now : old.since,
      worked: old.worked || status === "working",
      told: changed ? false : old.told,
    };
    const settled = now - m.since >= settleMs;
    if (!m.told && settled) {
      if (status === "stopped") {
        add(m.wsId, { ...base, kind: "stopped", status });
        m.told = true;
      } else if (status === "blocked") {
        add(m.wsId, { ...base, kind: "blocked", status });
        m.told = true;
      } else if ((status === "idle" || status === "done") && m.worked) {
        add(m.wsId, { ...base, kind: "finished", status });
        m.told = true;
        m.worked = false;
      }
    }
    memo.set(a.id, m);
  }
  const threadIds = new Set(workstreams.flatMap((w) => [w.mainId, ...w.threadIds].filter((x): x is string => Boolean(x))));
  // A worker that left the snapshot (its pane closed) without a stopped record.
  for (const [id, old] of prev) {
    if (memo.has(id) || byId.has(id) || threadIds.has(id)) continue;
    if (old.status !== "stopped") add(old.wsId, { ref: old.ref, label: old.label, idea: old.idea, kind: "stopped", status: "gone" });
  }

  const notices: OrchestratorNotice[] = [];
  for (const [wsId, evs] of events) {
    if (!evs.length) continue;
    const ws = workstreams.find((w) => w.id === wsId);
    const orch = ws?.orchestratorId ? byId.get(ws.orchestratorId) : undefined;
    if (!orch || !orch.herdr || orch.stopped) continue;
    notices.push({ orchestrator: orch, wsId, events: evs, text: noticeText(evs) });
  }
  return { memo, notices, events };
}

function who(e: WorkerEvent): string {
  const tags = [e.label, e.idea ? `idea "${e.idea}"` : null].filter(Boolean).join(", ");
  return tags ? `${e.ref} (${tags})` : e.ref;
}

/** Lines of a finished worker's pane that a notice carries (the worker's closing summary). */
export const TAIL_LINES = 40;

/**
 * Agent TUI chrome that carries no result: divider rules, the empty input prompt, and the
 * shortcut and status bars of Claude Code, Codex and Antigravity (seen in the 2026-12-03 live test).
 */
const TAIL_NOISE: RegExp[] = [
  /^\s*[─━═╌┄-]{8,}\s*$/, // divider rule
  /^\s*[>›]\s*$/, // empty input prompt
  /^\s*›\s+Ask Codex to do anything\s*$/,
  /\?\s+for shortcuts/,
  /←\s+for agents/,
];

/** The pane tail without TUI chrome; runs of blank lines become one. */
export function cleanTail(tail: string): string {
  const out: string[] = [];
  for (const line of tail.split("\n")) {
    if (TAIL_NOISE.some((re) => re.test(line))) continue;
    if (!line.trim() && (out.length === 0 || !out[out.length - 1]!.trim())) continue;
    out.push(line.trimEnd());
  }
  return out.join("\n").trim();
}

/**
 * The orchestrator's notice. `tails` maps a worker ref to the last lines of its pane, read by the caller
 * (a finished worker's brief ends with a short summary, so the tail usually holds its result).
 */
export function noticeText(
  events: WorkerEvent[],
  tails: Map<string, string> = new Map(),
  auth: Map<string, { provider: string; reason: string }> = new Map(),
): string {
  const blocks = events.flatMap((e) => {
    const a = auth.get(e.ref);
    const extra = a ? [authNoticeLine(e.ref, a.provider, a.reason)] : [];
    return [noticeBlock(e), ...extra];
  });
  return `[Agent Manager] worker status:\n${blocks.join("\n")}\nRun op:"health" for the full picture.`;

  function noticeBlock(e: WorkerEvent): string {
    if (e.kind === "blocked")
      return `- ${who(e)} is blocked at an approval or a question in its pane. Only the user answers approvals; the Agent Manager has alerted the user. Do not answer it.`;
    if (e.kind === "stopped")
      return `- ${who(e)} stopped (${e.status === "gone" ? "its pane closed" : "herdr no longer lists it"}). Revive it once (skill section 3); run op:"health" for its resume command.`;
    const raw = tails.get(e.ref);
    const tail = raw ? cleanTail(raw) : "";
    return tail
      ? `- ${who(e)} finished a turn (now ${e.status}). Last ${TAIL_LINES} lines of its pane (screen chrome removed):\n${tail}`
      : `- ${who(e)} finished a turn (now ${e.status}). Read its result: herdr agent read ${e.ref} --lines 60`;
  }
}

/** Line of the orchestrator's notice for a worker that cannot sign in. */
export function authNoticeLine(ref: string, provider: string, reason: string): string {
  return `- ${ref} cannot sign in to ${provider}: ${reason}. Only the user can sign in; the Agent Manager has alerted the user. Do not start new workers on ${provider}.`;
}

/**
 * A short reason when pane text says the agent must sign in again; otherwise null. Matches single lines
 * and skips prompt lines (those that start with "> " or "› "), which hold the briefs we sent.
 */
export function authErrorIn(text: string): string | null {
  for (const raw of text.split("\n").reverse()) {
    const line = raw.trim();
    if (!line || /^[>›]\s/.test(line) || line === ">" || line === "›") continue;
    if (AUTH_PATTERN.test(line)) return line.slice(0, 120);
  }
  return null;
}

/** Agent kind (herdr kind) -> usage provider, or null for other kinds. */
export function providerOfKind(kind: string): "claude" | "codex" | "agy" | null {
  return kind === "claude" || kind === "codex" || kind === "agy" ? kind : null;
}

export type PaneAuth = Map<string, { reason: string; at: number }>;

/**
 * Merges pane-detected auth errors into usage entries. A pane error clears when a later reading for that
 * provider has windows, no authError, and an updatedAt after the pane error. Returns usage and the kept map.
 */
export function mergeAuth(usage: ProviderUsage[], pane: PaneAuth): { usage: ProviderUsage[]; pane: PaneAuth } {
  const kept: PaneAuth = new Map();
  const merged = usage.map((u) => {
    const p = pane.get(u.provider);
    if (!p) return u;
    if (!u.authError && u.windows.length > 0 && u.updatedAt !== null && u.updatedAt > p.at) return u;
    kept.set(u.provider, p);
    return { ...u, authError: u.authError ?? `${u.provider}: ${p.reason}` };
  });
  return { usage: merged, pane: kept };
}

/**
 * Once per episode: alerts for providers whose authError is new since the last call. `alerted` is the set of
 * providers already alerted; a provider leaves it when its authError clears, so a later error alerts again.
 */
export function authAlerts(alerted: Set<string>, usage: ProviderUsage[]): { alerts: { provider: string; reason: string }[]; alerted: Set<string> } {
  const now = usage.filter((u) => u.authError);
  return {
    alerts: now.filter((u) => !alerted.has(u.provider)).map((u) => ({ provider: u.provider, reason: u.authError! })),
    alerted: new Set(now.map((u) => u.provider)),
  };
}

const SIGN_IN_HOW: Record<string, string> = {
  claude: "claude: `claude` then /login",
  codex: "codex: `codex login`",
  agy: "agy: run `agy` and follow the sign-in prompt",
};

export function authAlertText(provider: string, reason: string): string {
  return `[Agent Manager] ${provider} needs you to sign in again (${reason}). Open a terminal and sign in (${SIGN_IN_HOW[provider] ?? provider}). Workers on ${provider} will fail until then.`;
}

/** Pending turn-end events per workstream, waiting for the batch window. */
export type Batch = Map<string, { since: number; events: WorkerEvent[] }>;

/** Turn ends wait up to this long so several workers make one notice; blocked and stopped go at once. */
export const BATCH_MS = 30_000;

/**
 * Adds new events to the per-workstream batch. Returns the events to send now: a workstream's whole
 * batch goes when it holds a blocked or stopped event, or when its oldest event is `windowMs` old.
 */
export function batchEvents(
  batch: Batch,
  fresh: Map<string, WorkerEvent[]>,
  now: number,
  windowMs = BATCH_MS,
  excludeRefs?: ReadonlySet<string>,
): { batch: Batch; ready: Map<string, WorkerEvent[]> } {
  const keep = (evs: WorkerEvent[]) => (excludeRefs?.size ? evs.filter((e) => !excludeRefs.has(e.ref)) : [...evs]);
  const next: Batch = new Map();
  for (const [k, v] of batch) {
    const events = keep(v.events);
    if (events.length > 0) next.set(k, { since: v.since, events });
  }
  for (const [wsId, evs] of fresh) {
    const events = keep(evs);
    if (events.length === 0) continue;
    const cur = next.get(wsId) ?? { since: now, events: [] };
    cur.events.push(...events);
    next.set(wsId, cur);
  }
  const ready = new Map<string, WorkerEvent[]>();
  for (const [wsId, cur] of next) {
    if (cur.events.some((e) => e.kind !== "finished") || now - cur.since >= windowMs) {
      ready.set(wsId, cur.events);
      next.delete(wsId);
    }
  }
  return { batch: next, ready };
}

/**
 * Send-when-idle worker notice scheduler:
 * - Urgent events (blocked/stopped) flush the workstream's held + fresh events at once.
 * - Ordinary ("finished") events flush at once when the orchestrator is not working (e.g. idle, done, blocked).
 * - While the orchestrator is working, ordinary events are held per workstream and flushed together
 *   as soon as the orchestrator leaves working, even when there are no fresh worker events.
 */
export function idleNoticeEvents(
  held: Batch,
  fresh: Map<string, WorkerEvent[]>,
  agents: AgentView[],
  workstreams: WorkstreamView[],
  now: number,
  excludeRefs?: ReadonlySet<string>,
): { held: Batch; ready: Map<string, WorkerEvent[]> } {
  const byId = new Map(agents.filter((a) => a.id).map((a) => [a.id, a]));
  const wsById = new Map(workstreams.map((w) => [w.id, w]));
  const wsIds = new Set([...held.keys(), ...fresh.keys()]);
  const nextHeld: Batch = new Map();
  const ready = new Map<string, WorkerEvent[]>();

  for (const wsId of wsIds) {
    const ws = wsById.get(wsId);
    if (!ws) continue;
    const events: WorkerEvent[] = [];
    const seen = new Set<string>();
    for (const src of [held.get(wsId)?.events ?? [], fresh.get(wsId) ?? []]) {
      for (const e of src) {
        if (excludeRefs?.has(e.ref)) continue;
        const key = `${e.ref}\0${e.kind}\0${e.status}`;
        if (seen.has(key)) continue;
        seen.add(key);
        events.push(e);
      }
    }
    if (events.length === 0) continue;

    const orch = ws.orchestratorId ? byId.get(ws.orchestratorId) : undefined;
    const hasUrgent = events.some((e) => e.kind !== "finished");
    const orchWorking = !!orch && !orch.stopped && orch.status === "working";
    if (hasUrgent || !orchWorking) {
      ready.set(wsId, events);
    } else {
      nextHeld.set(wsId, { since: held.get(wsId)?.since ?? now, events });
    }
  }
  return { held: nextHeld, ready };
}

/** The user-facing alert text for a blocked worker or orchestrator (sent to the workstream's Main). */
export function userAlertText(wsName: string, ref: string, what: string): string {
  return `[Agent Manager] ${wsName}: ${what} ${ref} waits at an approval or a question in its herdr pane. Only the user answers it. Tell the user to answer it in pane ${ref} (the page's "Go to pane" button focuses it).`;
}

/** Remembered orchestrator state, for "blocked" and "stopped" alerts and the one server revive. */
export interface OrchMemo {
  status: string;
  since: number;
  told: boolean;
  revived: boolean;
}

export interface OrchEvent {
  ws: WorkstreamView;
  orchestrator: AgentView;
  kind: "blocked" | "stopped";
  /** For "stopped": true when this is the first stop since the server last revived it. */
  revive: boolean;
}

/** Watches each workstream's orchestrator. A state must hold `settleMs`; each episode is told once. */
export function orchestratorChanges(
  prev: Map<string, OrchMemo>,
  agents: AgentView[],
  workstreams: WorkstreamView[],
  now: number,
  settleMs = SETTLE_MS,
): { memo: Map<string, OrchMemo>; events: OrchEvent[] } {
  const memo = new Map<string, OrchMemo>();
  const events: OrchEvent[] = [];
  for (const ws of workstreams) {
    if (!ws.orchestratorId) continue;
    const o = agents.find((a) => a.id === ws.orchestratorId);
    if (!o || !(o.herdr || o.stopped)) continue;
    const status = o.stopped ? "stopped" : o.status;
    const old = prev.get(o.id);
    if (!old) {
      memo.set(o.id, { status, since: now, told: true, revived: false });
      continue;
    }
    const changed = old.status !== status;
    // A revive counts until the orchestrator has worked again for a while (then a new crash gets a new revive).
    const since = changed ? now : old.since;
    // Measured from when the current status began, so a long stop does not count as working time.
    const m: OrchMemo = { status, since, told: changed ? false : old.told, revived: old.revived && !(status === "working" && now - since > 60_000) };
    if (!m.told && now - m.since >= settleMs && (status === "blocked" || status === "stopped")) {
      events.push({ ws, orchestrator: o, kind: status, revive: status === "stopped" && !m.revived });
      m.told = true;
      if (status === "stopped") m.revived = true;
    }
    memo.set(o.id, m);
  }
  return { memo, events };
}

/** One problem the orchestrator should look at. */
export interface HealthProblem {
  kind: "worker-blocked" | "worker-stopped" | "worker-idle" | "thread-waiting" | "thread-stopped" | "send-error";
  agent: string;
  detail: string;
}

export interface HealthInput {
  ws: WorkstreamView;
  agents: AgentView[];
  workstreams: WorkstreamView[];
  ideas: IdeaView[];
  now: number;
  /** Agent id -> sent_at of its oldest unread queued message. */
  oldestQueued: Map<string, number>;
  /** Recent messages with outcome "error" that involve this workstream. */
  errors: { from: string | null; to: string | null; error: string | null; sentAt: number }[];
  /** A queued message older than this is a problem. */
  staleMs?: number;
}

/**
 * The pull side: the state of every worker and thread of one workstream, and its problems.
 * "worker-idle" is informational: a worker that is idle may have finished without reporting.
 */
export function healthReport(input: HealthInput, names = codexThreadNames()) {
  const { ws, agents, now } = input;
  const staleMs = input.staleMs ?? 15 * 60_000;
  const places = placeIndex(agents, input.workstreams, input.ideas);
  const members = places.members(ws.id);
  const name = (id: string | null) => (id ? (agents.find((a) => a.id === id) ? refOf(agents.find((a) => a.id === id)!) : id.slice(0, 8)) : "user");
  const problems: HealthProblem[] = [];
  const workers = [];
  const threads = [];
  for (const a of members) {
    const p = places.of(a);
    const status = a.stopped ? "stopped" : a.status;
    if (p.kind === "worker") {
      workers.push({
        ref: refOf(a),
        kind: a.kind,
        label: p.label,
        idea: p.idea,
        status,
        lastActivityAt: a.lastActivityAt ?? null,
        resume: status === "stopped" ? resumeCommand(a, names) : null,
        /** For a stopped worker: its old pane. Reuse it when it is still open, so no empty pane is left behind. */
        pane: status === "stopped" ? (a.stopped?.paneId ?? null) : null,
      });
      if (status === "blocked") problems.push({ kind: "worker-blocked", agent: refOf(a), detail: "waits at an approval or a question in its pane" });
      else if (status === "stopped") {
        const cmd = resumeCommand(a, names);
        problems.push({
          kind: "worker-stopped",
          agent: refOf(a),
          detail: reviveDetail(a, p.label, cmd),
        });
      }
      else if (status === "idle" || status === "done") problems.push({ kind: "worker-idle", agent: refOf(a), detail: "not working; if you gave it a task, read its pane for the result" });
    } else if (p.kind === "main" || p.kind === "idea") {
      const oldest = a.id ? input.oldestQueued.get(a.id) : undefined;
      threads.push({ ref: a.key, title: a.title, place: p.kind, status, queued: a.queued ?? 0, oldestQueuedAt: oldest ?? null });
      if (status === "stopped") problems.push({ kind: "thread-stopped", agent: a.key, detail: "the thread stopped; queued messages wait until it is reopened" });
      if (oldest !== undefined && now - oldest > staleMs)
        problems.push({ kind: "thread-waiting", agent: a.key, detail: `${a.queued ?? 1} message(s) unread for ${Math.round((now - oldest) / 60_000)} min; the wake may have failed` });
    }
  }
  for (const e of input.errors) problems.push({ kind: "send-error", agent: name(e.to), detail: `from ${name(e.from)}: ${e.error ?? "error"}` });
  return { workstream: { id: ws.id, name: ws.name }, workers, threads, problems };
}
