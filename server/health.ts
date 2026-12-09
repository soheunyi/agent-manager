// Workstream health for coordinators (user request 2026-12-03).
//
// Why: a worker cannot always report back. Antigravity's terminal sandbox denies every outbound
// connection (HTTP and the herdr socket), so a worker's own report (skill section 5) never arrived and
// the coordinator was never woken. The server already sees each worker's herdr state, so it tells the
// coordinator itself (push), and the coordinator can ask for the whole picture at any time (pull).

import type { AgentView, IdeaView, ProviderUsage, WorkstreamView } from "../shared/types.ts";
import { placeIndex } from "../shared/places.ts";
import { codexPaneSession, codexThreadIdsByName, codexThreadNames, titleName } from "./codexThreads.ts";
import { resumeArgs } from "./open.ts";
import { herdrProduct, livePaneOf } from "./snapshot.ts";
import { lastPaneAuthError } from "./usage.ts";

/** The command line that resumes a stopped worker's session in a fresh pane, or null (start it fresh and resend the brief). */
export function resumeCommand(a: AgentView, names: ReadonlyMap<string, string> = codexThreadNames()): string | null {
  const sid = safeResumeSession(a, names);
  const args = sid ? resumeArgs(a.kind, sid) : null;
  return args ? [a.kind, ...args].join(" ") : null;
}

export type ResumeMatchVia = "session" | "title" | "launchArgs";

export interface ResumeMatchCandidate {
  pane: string;
  via: ResumeMatchVia[];
  conflictedWith: string | null;
}

export type ResumeMatchResult =
  | { kind: "none" }
  | { kind: "unique"; pane: string; via: ResumeMatchVia[] }
  | { kind: "ambiguous"; panes: string[]; candidates: ResumeMatchCandidate[]; detail: string };

const NON_SESSION_FLAGS = new Set(["--model", "-m", "--cwd", "--name", "--title", "--mode", "--pane", "--workspace", "--tab"]);

function tokenizeArgsText(raw: string): string[] {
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

function unwrapEdge(tok: string): string {
  let out = tok;
  while (out.length > 0 && /^["'()[\]{},;]/.test(out)) out = out.slice(1);
  while (out.length > 0 && /["'()[\]{},;]$/.test(out)) out = out.slice(0, -1);
  return out;
}

/** True when `raw` (a pane title or launch argv) contains `sid` as an exact token or `--flag=<sid>` value. */
export function hasSessionToken(raw: string | readonly string[] | null | undefined, sid: string): boolean {
  if (!raw || !sid) return false;
  const parts = typeof raw === "string" ? tokenizeArgsText(raw) : [...raw];
  for (const part of parts) {
    for (const seg of part.split("|")) {
      const clean = unwrapEdge(seg);
      if (!clean) continue;
      if (clean === sid) return true;
      const eq = clean.indexOf("=");
      if (eq > 0) {
        const flag = clean.slice(0, eq);
        const val = unwrapEdge(clean.slice(eq + 1));
        if (/^--?[A-Za-z0-9][A-Za-z0-9_-]*$/.test(flag) && !NON_SESSION_FLAGS.has(flag.toLowerCase()) && val === sid) {
          return true;
        }
      }
    }
  }
  return false;
}

function commandKindHint(raw: string | readonly string[] | null | undefined): string | null {
  if (!raw) return null;
  const tokens = typeof raw === "string" ? tokenizeArgsText(raw) : [...raw];
  const first = tokens.find((t) => t.trim().length > 0);
  if (!first || first.startsWith("-")) return null;
  const base = (first.split("/").pop() ?? first).trim().toLowerCase();
  return base === "claude" || base === "codex" || base === "agy" || base === "agy-cli" ? base : null;
}

function isCompatibleLivePane(
  stoppedKind: string,
  live: AgentView,
  launchArgs?: string | readonly string[],
): boolean {
  const stoppedProd = herdrProduct(stoppedKind);
  const liveProd = herdrProduct(live.kind);
  if (stoppedProd && liveProd) return stoppedProd === liveProd;
  // Unknown-kind panes still match if launch args / title don't clearly name a different agent binary.
  const hint = commandKindHint(launchArgs) ?? commandKindHint(live.title);
  const hintProd = hint ? herdrProduct(hint) : null;
  if (stoppedProd && hintProd && hintProd !== stoppedProd) return false;
  return true;
}

function activeSessionOf(
  live: AgentView,
  agents: readonly AgentView[],
  names: ReadonlyMap<string, string>,
): string | null {
  if (live.session?.id) return live.session.id;
  if (live.kind === "codex") {
    const m = codexPaneSession(live, agents, names);
    if (m.status === "matched") return m.sessionId;
    const rawSid = live.herdr?.agentSession ?? null;
    if (rawSid && names.get(rawSid)?.trim() === titleName(live.title).trim()) return rawSid;
    return null;
  }
  if (live.session !== undefined) return null;
  return live.herdr?.agentSession ?? null;
}

/**
 * Checks live herdr panes for an already-running instance of a stopped worker's resume session
 * via live session ID, exact session token in pane title/name, or exact token in launch args.
 */
export function matchLiveResumeSession(
  stoppedWorker: AgentView,
  agents: readonly AgentView[],
  names: ReadonlyMap<string, string> = codexThreadNames(),
  launchArgsByPane?: ReadonlyMap<string, string | readonly string[]>,
  label: string | null = stoppedWorker.ideaLabel ?? null,
): ResumeMatchResult {
  const sid = safeResumeSession(stoppedWorker, names);
  if (!sid) return { kind: "none" };
  const codexByName = stoppedWorker.kind === "codex" ? codexThreadIdsByName(names) : null;

  const byPane = new Map<string, { candidate: ResumeMatchCandidate; ambiguousReason?: string }>();
  for (const x of agents) {
    if (x === stoppedWorker || (stoppedWorker.id && x.id === stoppedWorker.id)) continue;
    if (x.stopped) continue;
    const pane = livePaneOf(x);
    if (!pane) continue;
    const launchArgs = launchArgsByPane?.get(pane);
    if (!isCompatibleLivePane(stoppedWorker.kind, x, launchArgs)) continue;

    const active = activeSessionOf(x, agents, names);
    const via: ResumeMatchVia[] = [];
    let ambiguousReason: string | undefined;
    if (active === sid) via.push("session");
    if (hasSessionToken(x.title, sid) || (x.herdr?.name ? hasSessionToken(x.herdr.name, sid) : false)) {
      via.push("title");
    }
    if (launchArgs && hasSessionToken(launchArgs, sid)) via.push("launchArgs");
    if (codexByName && !x.session?.id && x.kind === "codex") {
      const cm = codexPaneSession(x, agents, names);
      if (cm.status === "ambiguous") {
        const ids = codexByName.get(titleName(x.title).trim()) ?? [];
        if (ids.includes(sid)) {
          if (!via.includes("title")) via.push("title");
          ambiguousReason = cm.reason;
        }
      }
    }
    if (via.length === 0) continue;

    const existing = byPane.get(pane);
    const mergedVia = existing ? [...new Set([...existing.candidate.via, ...via])] : via;
    const conflictedWith = active && active !== sid ? active : (existing?.candidate.conflictedWith ?? null);
    byPane.set(pane, {
      candidate: { pane, via: mergedVia, conflictedWith },
      ambiguousReason: ambiguousReason ?? existing?.ambiguousReason,
    });
  }

  const entries = [...byPane.values()];
  if (entries.length === 0) return { kind: "none" };
  const candidates = entries.map((e) => e.candidate);

  const labelHint = label ? ` with the same idea and label ("${label}")` : "";
  if (entries.length === 1) {
    const entry = entries[0]!;
    const c = entry.candidate;
    if (!c.conflictedWith && !entry.ambiguousReason) return { kind: "unique", pane: c.pane, via: c.via };
    const reasonText = c.conflictedWith
      ? `mentions session ${sid} (${c.via.join("/")}), but currently reports active session ${c.conflictedWith}`
      : `matches ${sid} ambiguously (${entry.ambiguousReason})`;
    return {
      kind: "ambiguous",
      panes: [c.pane],
      candidates,
      detail: `ambiguous: live pane ${c.pane} ${reasonText}. Do not revive blindly or open a new pane; inspect ${c.pane} (herdr agent get ${c.pane}) and reassign it${labelHint} if it still owns ${sid}.`,
    };
  }

  const described = candidates
    .map((c) => `${c.pane} (${c.via.join("/")}${c.conflictedWith ? `; active session=${c.conflictedWith}` : ""})`)
    .join(", ");
  return {
    kind: "ambiguous",
    panes: candidates.map((c) => c.pane),
    candidates,
    detail: `ambiguous: multiple live panes match session ${sid} (${described}). Do not revive or start a duplicate pane; inspect those panes (herdr agent get / read) and reassign (op:"assign"${labelHint}) the pane running ${sid}.`,
  };
}

/**
 * How to revive or reassign a stopped worker (live test 2026-12-03: the coordinator resumed a worker in a new pane,
 * which left the old pane empty and two records with the same label; 2026-12-04 pE/pF: opening a duplicate pane when
 * the session already runs live elsewhere).
 */
function reviveDetail(
  a: AgentView,
  label: string | null,
  cmd: string | null,
  sid: string | null,
  match: ResumeMatchResult,
  paneTaken = false,
): string {
  if (match.kind === "unique" && sid) {
    return `session ${sid} appears to be running already in live pane ${match.pane} (matched via ${match.via.join("/")}); do not revive or start a new pane. Reassign ${match.pane} instead (op:"assign" with the same idea and label${label ? ` ("${label}")` : ""}) to take this stopped record off the map.`;
  }
  if (match.kind === "ambiguous") return match.detail;
  // When another live agent holds the old pane, naming it as a revive target would point at that agent.
  const pane = paneTaken ? undefined : a.stopped?.paneId;
  const args = cmd ? cmd.slice(a.kind.length + 1) : null;
  const start = args && pane ? `herdr agent start ${label ?? "worker"} --kind ${a.kind} --pane ${pane} -- ${args}` : null;
  const where = pane
    ? `Reuse its old pane ${pane} if it is still open (herdr pane get ${pane}); else split a new pane and use that pane ID.`
    : "Split a new pane for it.";
  const what = cmd
    ? `revive it once with: ${cmd}${start ? ` (in its old pane: ${start})` : ""}`
    : "no verified session to resume, so start it fresh and resend the brief";
  const labelText = label ? ` ("${label}")` : "";
  // Dispatch-only: the coordinator does not start or split panes. The manual revive stays as a user-requested fallback.
  const dispatchFirst = `herdr no longer lists it. Do not run herdr pane split or herdr agent start yourself: to continue its task, call op:"dispatch" with the same idea and label${labelText} and followUp:${JSON.stringify(a.id)}; if no continuation is needed, op:"unassign" it.`;
  return `${dispatchFirst} Only if the user asks for a manual revive: ${what}. ${where} Then assign the revived agent with the same idea and label${labelText}; that takes this stopped record off the map.`;
}

/**
 * The session ID to resume a stopped herdr agent with, or null. For Codex, herdr's session ID can name
 * another thread (all Codex agents share one daemon; see codexThreads.ts), so it is used only when that
 * thread's name matches the agent's last pane terminal title (or its title when none was stored).
 */
export function safeResumeSession(a: AgentView, names: ReadonlyMap<string, string> = codexThreadNames()): string | null {
  const sid = a.stopped?.agentSession ?? null;
  if (!sid) return null;
  if (a.kind !== "codex") return sid;
  const expected = names.get(sid)?.trim();
  const rawTitle = a.stopped?.terminalTitle?.trim() ? a.stopped.terminalTitle : a.title;
  const actual = titleName(rawTitle).trim();
  return expected && expected === actual ? sid : null;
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
  agentId?: string;
  ref: string;
  label: string | null;
  idea: string | null;
  kind: "finished" | "blocked" | "stopped";
  status: string;
}

export interface CoordinatorNotice {
  coordinator: AgentView;
  wsId: string;
  events: WorkerEvent[];
  text: string;
}

const refOf = (a: AgentView): string => livePaneOf(a) ?? a.stopped?.paneId ?? a.key;

/** Extra advice for a stopped record whose old pane now holds another agent; empty otherwise. */
function reusedPaneNote(a: AgentView, agents: readonly AgentView[]): string {
  if (!paneHeldByLive(a, agents) || !a.stopped?.paneId) return "";
  return ` Its old pane ${a.stopped.paneId} now holds another live agent: refer to this stopped record only by its key ${a.key} (for example op:"unassign" with agent ${a.key}), never by the pane ID.`;
}

/**
 * The ref to show for an agent in a health report. A stopped record normally keeps its old pane ID, but once
 * another live agent holds that pane the ID names the live agent, so the record's snapshot key is used instead.
 * `op:"unassign"` accepts that key and never resolves it to the live agent.
 */
export function healthRefOf(a: AgentView, agents: readonly AgentView[]): string {
  const pane = a.stopped?.paneId;
  if (!livePaneOf(a) && pane && agents.some((o) => o !== a && (livePaneOf(o) === pane || o.stopped?.paneId === pane))) return a.key;
  return refOf(a);
}

/** True when `a` is a stopped record and another live agent now holds its old pane. */
export function paneHeldByLive(a: AgentView, agents: readonly AgentView[]): boolean {
  const pane = a.stopped?.paneId;
  return Boolean(!livePaneOf(a) && pane && agents.some((o) => o !== a && livePaneOf(o) === pane));
}

/**
 * Compares the workers of every workstream that has a coordinator with what was seen before.
 * Returns the new memory and one notice per coordinator. The first sight of a worker sends nothing.
 * A worker that left the snapshot, or shows as stopped, is reported once as stopped.
 */
export function workerChanges(
  prev: Map<string, WorkerMemo>,
  agents: AgentView[],
  workstreams: WorkstreamView[],
  ideas: IdeaView[],
  now: number,
  settleMs = SETTLE_MS,
): { memo: Map<string, WorkerMemo>; notices: CoordinatorNotice[]; events: Map<string, WorkerEvent[]> } {
  const places = placeIndex(agents, workstreams, ideas);
  const byId = new Map(agents.filter((a) => a.id).map((a) => [a.id, a]));
  const memo = new Map<string, WorkerMemo>();
  const events = new Map<string, WorkerEvent[]>();
  const add = (wsId: string, e: WorkerEvent) => events.set(wsId, [...(events.get(wsId) ?? []), e]);

  for (const a of agents) {
    if (!a.id || !(livePaneOf(a) || a.stopped)) continue;
    const place = places.of(a);
    if (place.kind !== "worker" || !place.ws.coordinatorId) continue;
    const status = a.stopped ? "stopped" : a.status;
    const old = prev.get(a.id);
    const base = { ref: healthRefOf(a, agents), label: place.label, idea: place.idea, wsId: place.ws.id };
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
        add(m.wsId, { ...base, agentId: a.id, kind: "stopped", status });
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
    if (old.status !== "stopped") add(old.wsId, { agentId: id, ref: old.ref, label: old.label, idea: old.idea, kind: "stopped", status: "gone" });
  }

  const notices: CoordinatorNotice[] = [];
  for (const [wsId, evs] of events) {
    if (!evs.length) continue;
    const ws = workstreams.find((w) => w.id === wsId);
    const orch = ws?.coordinatorId ? byId.get(ws.coordinatorId) : undefined;
    if (!orch || !livePaneOf(orch) || orch.stopped) continue;
    notices.push({ coordinator: orch, wsId, events: evs, text: noticeText(evs) });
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
  /^\s*(?:(?:5h|7d)\s+\d+%(?:\s*·\s*)?)+$/i, // Claude Code usage line ("5h 37% · 7d 6%")
  /^\s*[⏵⏸▶]{1,2}\s+.*(?:shift\+tab|mode on|bypass permissions|accept edits)/i, // Claude Code mode line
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

const BLOCK_ART_RE = /[\u2580-\u259F]/;
const TAIL_DIVIDER_RE = /^\s*(?:[─━═╌┄]{2,}|-{8,})\s*$/;
const EMPTY_PROMPT_RE = /^\s*[>›❯]\s*$/;
const CODEX_PLACEHOLDER_RE = /^\s*›\s+Ask Codex to do anything\s*$/;
const USER_PROMPT_RE = /^[>›❯]\s+\S/;
const SHORTCUT_CHROME_RE = /\?\s+for shortcuts|←\s+for agents/;

const AGY_TOKEN_STATUS_RE =
  /^\s*\d+(?:\.\d+)?k?\s+in\s*\|\s*\d+(?:\.\d+)?k?\s+out(?:\s*\|\s*\d+(?:\.\d+)?k?\s+thinking)?\s*$/i;
const AGY_TOOL_RE = /^\s*●\s+(?:[A-Za-z_][A-Za-z0-9_.:-]*\(|.*\(ctrl\+o to expand\)\s*$)/;
const AGY_FOOTER_RE = /^\s*(?:accept-edits|auto|plan|default)\s+·\s+Gemini\b/i;

const CLAUDE_TOOL_RE = /^⏺\s+[A-Za-z_][A-Za-z0-9_.:-]*\(/;
const CLAUDE_COLLAPSED_TOOL_RE =
  /^\s{1,4}(?:Ran|Read|Edited|Updated|Created|Wrote|Searched|Listed|Checked|Fetched|Deleted|Moved)\s+\d+\s+(?:shell command|bash command|command|file|pattern|director|line|item|match|search)/i;
const CLAUDE_DURATION_RE = /^\s*[✻✽✶✳✢*]\s+\p{L}+\s+for\s+\d+[smhd]\b/iu; // \p{L}: verbs like "Sautéed"
const CLAUDE_USAGE_RE = /^\s*(?:(?:5h|7d)\s+\d+%(?:\s*·\s*)?)+$/i;
const CLAUDE_MODE_RE = /^\s*[⏵⏸▶]{1,2}\s+.*(?:shift\+tab|mode on|bypass permissions|accept edits)/i;

const CODEX_WORKED_RE = /^\s*[▸▹•]?\s*Worked for\s+\d+[smhd]\b/i;
const CODEX_TOOL_PREFIX_RE =
  /^•\s+(?:Ran\s|Explored\b|Used computer\b|Called\s|Searched\s|Listed\s|Waited\s|::[\w-]+[{:])/;
const TOOL_TREE_LINE_RE = /^\s+(?:[└├│](?!──)\s|⎿\s|\+\s+Show details\b|\+\s+\d+\s+lines?\s*\()/;
const CODEX_MODEL_FOOTER_RE =
  /^\s*(?:gpt-[\w.-]+|o[1-9][\w.-]*|codex[\w.-]*)\s+(?:(?:low|medium|high|xhigh)\s+)?·\s+(?:~\/|\/)/i;
const CODEX_RECAP_RE = /^\s*↳\s+Recap:/i;
const CODEX_WARNING_RE = /^\s*⚠\s+\d+\s+warning\b/i;

function isBottomChromeLine(line: string): boolean {
  return (
    !line.trim() ||
    TAIL_DIVIDER_RE.test(line) ||
    EMPTY_PROMPT_RE.test(line) ||
    CODEX_PLACEHOLDER_RE.test(line) ||
    SHORTCUT_CHROME_RE.test(line) ||
    AGY_FOOTER_RE.test(line) ||
    CLAUDE_USAGE_RE.test(line) ||
    CLAUDE_MODE_RE.test(line) ||
    CODEX_MODEL_FOOTER_RE.test(line) ||
    CODEX_WARNING_RE.test(line)
  );
}

function stripTrailingPromptChrome(lines: string[]): string[] {
  const limit = Math.max(0, lines.length - 10);
  for (let i = lines.length - 1; i >= limit; i--) {
    const line = lines[i]!;
    if (!EMPTY_PROMPT_RE.test(line) && !CODEX_PLACEHOLDER_RE.test(line)) continue;
    const below = lines.slice(i + 1);
    let sawModelFooter = false;
    let sawKnownChrome = below.every((l) => !l.trim());
    let allChromeBelow = true;
    for (const b of below) {
      if (isBottomChromeLine(b)) {
        if (b.trim()) sawKnownChrome = true;
        if (CODEX_MODEL_FOOTER_RE.test(b)) sawModelFooter = true;
        continue;
      }
      // Allow short wrapped workspace/title continuation lines immediately below the Codex model footer.
      if (sawModelFooter && !/^\s*[•●⏺>›❯]/.test(b) && !SHORTCUT_CHROME_RE.test(b)) {
        continue;
      }
      allChromeBelow = false;
      break;
    }
    if (allChromeBelow && (sawKnownChrome || below.length === 0)) {
      return lines.slice(0, i);
    }
  }
  return lines;
}

function stripTrailingStatusAndFooters(rawLines: string[]): string[] {
  const lines = rawLines.filter(
    (l) =>
      !TAIL_DIVIDER_RE.test(l) &&
      !EMPTY_PROMPT_RE.test(l) &&
      !CODEX_PLACEHOLDER_RE.test(l) &&
      !SHORTCUT_CHROME_RE.test(l) &&
      !AGY_FOOTER_RE.test(l) &&
      !CLAUDE_USAGE_RE.test(l) &&
      !CLAUDE_MODE_RE.test(l) &&
      !CODEX_WARNING_RE.test(l),
  );

  const trimTrailingBlanks = () => {
    while (lines.length > 0 && !lines[lines.length - 1]!.trim()) lines.pop();
  };

  trimTrailingBlanks();

  // Drop trailing Codex model/cwd footer (+ up to 2 wrapped title lines) when cleanTail already removed `› Ask Codex`.
  const nonEmptyTailStart = Math.max(0, lines.length - 3);
  for (let i = lines.length - 1; i >= nonEmptyTailStart; i--) {
    if (!CODEX_MODEL_FOOTER_RE.test(lines[i]!)) continue;
    const after = lines.slice(i + 1);
    if (after.every((l) => !/^\s*[•●⏺>›❯\-*#]/.test(l))) {
      lines.splice(i);
      trimTrailingBlanks();
    }
    break;
  }

  // Drop trailing Codex `↳ Recap:` block.
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (!l.trim() || /^[•●⏺>›❯]/.test(l)) break;
    if (CODEX_RECAP_RE.test(l)) {
      lines.splice(i);
      trimTrailingBlanks();
      break;
    }
  }

  // Drop trailing turn duration lines (`Worked for 7s • 10:51 PM`, `✻ Baked for 12s · done 4:19 PM`).
  while (lines.length > 0) {
    const last = lines[lines.length - 1]!;
    if (CODEX_WORKED_RE.test(last) || CLAUDE_DURATION_RE.test(last)) {
      lines.pop();
      trimTrailingBlanks();
      continue;
    }
    break;
  }

  return lines;
}

function hasTreeChildInBlock(lines: readonly string[], startIdx: number): boolean {
  for (let k = startIdx + 1; k < lines.length; k++) {
    const l = lines[k]!;
    if (!l.trim() || /^[•●⏺>›❯]/.test(l)) return false;
    if (TOOL_TREE_LINE_RE.test(l)) return true;
  }
  return false;
}

function findLastBannerIndex(lines: readonly string[]): number {
  let last = -1;
  let codexBoxStart = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (BLOCK_ART_RE.test(line)) last = i;
    if (/^\s*╭─+.*OpenAI Codex\b/i.test(line)) codexBoxStart = i;
    if (codexBoxStart >= 0 && /^\s*╰─+╯?\s*$/.test(line)) {
      last = Math.max(last, i);
      codexBoxStart = -1;
    }
  }
  return last;
}

function dedentAndFormat(lines: readonly string[]): string | null {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start]!.trim()) start++;
  while (end > start && !lines[end - 1]!.trim()) end--;
  if (start >= end) return null;

  const slice = lines.slice(start, end);
  let minIndent = Infinity;
  for (const l of slice) {
    if (!l.trim()) continue;
    const indent = l.match(/^ */)![0].length;
    if (indent < minIndent) minIndent = indent;
  }
  const strip = Number.isFinite(minIndent) ? minIndent : 0;

  const out: string[] = [];
  for (const l of slice) {
    if (!l.trim()) {
      if (out.length > 0 && out[out.length - 1]!.trim()) out.push("");
      continue;
    }
    out.push(l.slice(strip).trimEnd());
  }
  const joined = out.join("\n").trim();
  return joined.length > 0 ? joined : null;
}

/**
 * Extracts only the worker's last reply from a raw or cleaned pane tail:
 * the text after the worker's last tool-call/status line, without the user's brief,
 * banner art, prompt lines, or TUI chrome. Returns `null` when no reply can be isolated.
 */
export function finalReplyFromTail(tail: string): string | null {
  if (!tail || !tail.trim()) return null;
  const normalized = tail.replace(/\r\n/g, "\n").split("\n").map((l) => l.trimEnd());
  const withoutBottom = stripTrailingPromptChrome(normalized);
  const lines = stripTrailingStatusAndFooters(withoutBottom);
  if (lines.length === 0) return null;

  const lastBannerIdx = findLastBannerIndex(lines);
  let lastPromptIdx = -1;
  let lastToolEnd = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (USER_PROMPT_RE.test(line)) {
      lastPromptIdx = i;
      continue;
    }
    if (AGY_TOKEN_STATUS_RE.test(line) || CODEX_WORKED_RE.test(line) || CLAUDE_COLLAPSED_TOOL_RE.test(line)) {
      lastToolEnd = i;
      continue;
    }
    if (AGY_TOOL_RE.test(line)) {
      let j = i;
      while (j + 1 < lines.length) {
        const next = lines[j + 1]!;
        if (TOOL_TREE_LINE_RE.test(next) || /\(ctrl\+o to expand\)\s*$/.test(next)) {
          j++;
          continue;
        }
        break;
      }
      lastToolEnd = j;
      i = j;
      continue;
    }
    if (CLAUDE_TOOL_RE.test(line)) {
      let j = i;
      while (j + 1 < lines.length) {
        const next = lines[j + 1]!;
        if (!next.trim() || /^[⏺>›❯]/.test(next)) break;
        j++;
      }
      lastToolEnd = j;
      i = j;
      continue;
    }
    if (/^•\s+\S/.test(line) && (CODEX_TOOL_PREFIX_RE.test(line) || hasTreeChildInBlock(lines, i))) {
      let j = i;
      while (j + 1 < lines.length) {
        const next = lines[j + 1]!;
        if (!next.trim() || /^[•>›❯]/.test(next) || CODEX_WORKED_RE.test(next)) break;
        j++;
      }
      lastToolEnd = j;
      i = j;
      continue;
    }
    if (TOOL_TREE_LINE_RE.test(line)) {
      let j = i;
      while (j + 1 < lines.length) {
        const next = lines[j + 1]!;
        if (!next.trim() || /^[•●⏺>›❯]/.test(next) || CODEX_WORKED_RE.test(next)) break;
        j++;
      }
      lastToolEnd = j;
      i = j;
    }
  }

  let replyLines: string[] | null = null;
  if (lastToolEnd >= 0 && lastToolEnd >= lastPromptIdx && lastToolEnd >= lastBannerIdx) {
    replyLines = lines.slice(lastToolEnd + 1);
  } else if (lastPromptIdx > lastToolEnd && lastPromptIdx >= lastBannerIdx) {
    const replyStart = lines.findIndex((l, idx) => idx > lastPromptIdx && /^[•⏺]\s+\S/.test(l));
    if (replyStart >= 0) replyLines = lines.slice(replyStart);
  } else if (lastBannerIdx >= 0) {
    const replyStart = lines.findIndex((l, idx) => idx > lastBannerIdx && /^[•⏺]\s+\S/.test(l));
    if (replyStart >= 0) replyLines = lines.slice(replyStart);
  } else {
    replyLines = lines;
  }

  return replyLines ? dedentAndFormat(replyLines) : null;
}

/** Only an empty visible composer and a completed reply allow automatic worker reuse.
 * Herdr's plain text cannot distinguish a suggestion from a typed draft. Treat both as occupied.
 */
export function readyWorkerReply(screen: string, recent: string): string | null {
  const lines = screen.trimEnd().split(/\r?\n/);
  const prompt = lines.findLastIndex(line => /^\s*[>›❯](?:\s|$)/.test(line));
  if (prompt < 0) return null;
  const composer = lines.slice(prompt);
  if (stripTrailingPromptChrome(composer) === composer) return null;
  const reply = finalReplyFromTail(recent);
  return reply && !/[?？](?=\s|$|["'”’*)\]])/u.test(reply) ? reply : null;
}

export function workerPaneNeedsInput(screen: string, recent: string): boolean {
  return readyWorkerReply(screen, recent) === null;
}

/**
 * Removes a filled input box at the bottom of the pane: a prompt line ("❯ commit the run folder")
 * with only screen chrome below it. When a turn ends, Claude Code shows a suggested next prompt there.
 * It is not the worker's reply, and in a notice it reads like a user instruction.
 */
function dropTrailingInputLine(lines: string[]): string[] {
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 6); i--) {
    if (!USER_PROMPT_RE.test(lines[i]!)) continue;
    return lines.slice(i + 1).every(isBottomChromeLine) ? lines.slice(0, i) : lines;
  }
  return lines;
}

/**
 * What a notice carries from a finished worker's pane tail. `reply` is the worker's last reply when it can
 * be isolated (no brief echo, tool calls, token counters or footers); else `text` is the tail without
 * screen chrome. On 253 live notices (2026-12-06) the reply was 43% shorter than the cleaned tail.
 */
export function noticeReply(rawTail: string): { text: string; reply: boolean } {
  const lines = dropTrailingInputLine(rawTail.replace(/\r\n/g, "\n").split("\n").map((l) => l.trimEnd()));
  const cleaned = cleanTail(lines.join("\n"));
  const reply = cleaned ? finalReplyFromTail(cleaned) : null;
  return reply ? { text: reply, reply: true } : { text: cleaned, reply: false };
}

/**
 * The coordinator's notice. `tails` maps a worker ref to the last lines of its pane, read by the caller
 * (a finished worker's brief ends with a short summary, so the tail usually holds its result).
 */
export function noticeText(
  events: WorkerEvent[],
  tails: Map<string, string> = new Map(),
  auth: ReadonlyMap<WorkerEvent | string, { provider: string; reason: string }> = new Map(),
): string {
  const blocks = events.flatMap((e) => {
    const a = auth.get(e) ?? auth.get(e.ref);
    const extra = a ? [authNoticeLine(e.ref, a.provider, a.reason)] : [];
    return [noticeBlock(e), ...extra];
  });
  return `[Agent Manager] worker status:\n${blocks.join("\n")}\nRun the every-wake procedure in coordinator.md (includes op:"health").`;

  function noticeBlock(e: WorkerEvent): string {
    if (e.kind === "blocked")
      return `- ${who(e)} is blocked at an approval or a question in its pane. Only the user answers approvals; the Agent Manager has alerted the user. Do not answer it.`;
    if (e.kind === "stopped")
      return `- ${who(e)} stopped (${e.status === "gone" ? "its pane closed" : "herdr no longer lists it"}). To continue its task, call op:"dispatch" with the same idea and label and followUp:${JSON.stringify(e.agentId ?? e.label ?? e.ref)}, or op:"unassign" it. Do not start or split panes yourself.`;
    const raw = tails.get(e.ref);
    const tail = raw ? noticeReply(raw) : { text: "", reply: false };
    if (!tail.text) return `- ${who(e)} finished a turn (now ${e.status}). Read its result: herdr agent read ${e.ref} --lines 60`;
    const what = tail.reply ? "cut to its final reply" : "screen chrome removed";
    return `- ${who(e)} finished a turn (now ${e.status}). Last ${TAIL_LINES} lines of its pane, ${what}:\n${tail.text}`;
  }
}

/** Line of the coordinator's notice for a worker that cannot sign in. */
export function authNoticeLine(ref: string, provider: string, reason: string): string {
  return `- ${ref} cannot sign in to ${provider}: ${reason}. Only the user can sign in; the Agent Manager has alerted the user. Do not start new workers on ${provider}.`;
}

interface FenceMarker {
  idx: number;
  char: "`" | "~";
  len: number;
  hasInfo: boolean;
  hasBullet: boolean;
}

const PANE_PROMPT_RE = /^[>›❯](?:\s|$)/;
const TUI_TURN_BOUNDARY_RE = /^[›❯](?:\s|$)/;

function isFenceBoundaryLine(line: string): boolean {
  return PANE_PROMPT_RE.test(line.trim()) || /^[●⏺•]\s/.test(line);
}

function parseFenceMarker(line: string, idx: number): FenceMarker | null {
  const m = /^\s*(?:([│|┃║●⏺•])\s*)?(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const prefix = m[1] ?? "";
  const seq = m[2]!;
  const char = seq[0] as "`" | "~";
  const rest = m[3]!.replace(/[│|┃║]\s*$/, "").trim();
  // CommonMark: backtick fence info strings cannot contain backticks (avoids matching inline ```code```).
  if (char === "`" && rest.includes("`")) return null;
  return {
    idx,
    char,
    len: seq.length,
    hasInfo: rest.length > 0,
    hasBullet: prefix === "●" || prefix === "⏺" || prefix === "•",
  };
}

function closesFence(marker: FenceMarker, opener: FenceMarker): boolean {
  return !marker.hasInfo && !marker.hasBullet && marker.char === opener.char && marker.len >= opener.len;
}

// Parse each complete pair using the opener's character and minimum length.
// Any remaining opener might instead be a closer whose opener is off screen.
function unmatchedFence(markers: readonly FenceMarker[]): FenceMarker | null {
  let open: FenceMarker | null = null;
  for (const marker of markers) {
    if (!open) open = marker;
    else if (closesFence(marker, open)) open = null;
  }
  return open;
}

function firstBareFenceClosesTail(markers: readonly FenceMarker[]): boolean {
  const [first, ...rest] = markers;
  if (!first || first.hasInfo || first.hasBullet) return false;
  const next = rest.find((m) => m.char === first.char && m.len >= first.len);
  if (!next || !closesFence(next, first)) return true;
  // A later tagged example begins its own run and may still be unfinished.
  const nextExample = markers.findIndex((m, i) => i >= 2 && (m.hasInfo || m.hasBullet));
  const run = nextExample < 0 ? markers : markers.slice(0, nextExample);
  return unmatchedFence(run) !== null && unmatchedFence(run.slice(1)) === null;
}

function markFencedSegment(
  start: number,
  end: number,
  markers: readonly FenceMarker[],
  truncatedStart: boolean,
  fenced: Set<number>,
): void {
  let open: FenceMarker | null = null;
  for (const marker of markers) {
    if (open) {
      if (!closesFence(marker, open)) continue;
      for (let i = open.idx; i <= marker.idx; i++) fenced.add(i);
      open = null;
    } else if (
      marker === markers[0] && truncatedStart && (marker.idx > start || markers.length > 1) &&
      firstBareFenceClosesTail(markers)
    ) {
      for (let i = start; i <= marker.idx; i++) fenced.add(i);
    } else {
      open = marker;
    }
  }
  if (open) for (let i = open.idx; i < end; i++) fenced.add(i);
}

// An ASCII prompt is also valid Markdown blockquote syntax. First account for
// complete examples to its right. Only an unmatched bare marker there can close
// a fence from the preceding text.
function promptInsideFence(
  lines: readonly string[],
  prompt: number,
  end: number,
  before: readonly FenceMarker[],
  after: readonly FenceMarker[],
  mayStartInside: boolean,
): boolean | "ambiguous" {
  const closer = unmatchedFence(after);
  if (!closer || closer.hasBullet || closer.hasInfo) return false;
  const pending = unmatchedFence(before);
  if (pending && closesFence(closer, pending)) return true;
  if (!mayStartInside) return false;
  const shifted = unmatchedFence(before.slice(1));
  if (!shifted || !closesFence(closer, shifted)) return false;
  if (shifted.hasInfo || shifted.hasBullet || firstBareFenceClosesTail(before)) return true;
  // A final marker after blockquote content can close a clipped example.
  // When text follows the marker it may instead open a new fenced example,
  // even when the assistant wrote an introduction after the prompt.
  if (!lines.slice(closer.idx + 1, end).some(line => line.trim()) &&
      lines.slice(prompt + 1, closer.idx).some(line => line.trim())) return true;
  return "ambiguous";
}

function fencedLineSet(lines: readonly string[], assumeClipped: boolean) {
  const fenced = new Set<number>();
  let ambiguous = false;
  let turn: FenceMarker[] = [];
  // Resolve ASCII prompts from the right so a later turn cannot lend its
  // closing marker to a preceding turn's unclosed fence.
  let turnStart = 0;
  for (let i = 0; i <= lines.length; i++) {
    if (i < lines.length && !TUI_TURN_BOUNDARY_RE.test(lines[i]!)) {
      const marker = parseFenceMarker(lines[i]!, i);
      if (marker) turn.push(marker);
      continue;
    }
    let end = i;
    const first = turn[0];
    const mayStartInside = turnStart === 0 && first !== undefined && !first.hasInfo && !first.hasBullet &&
      !lines.slice(0, first.idx).some(isFenceBoundaryLine);
    for (let prompt = end - 1; prompt >= turnStart; prompt--) {
      if (!PANE_PROMPT_RE.test(lines[prompt]!.trim())) continue;
      const after = turn.filter((m) => m.idx > prompt && m.idx < end);
      const before = turn.filter((m) => m.idx < prompt);
      const inside = promptInsideFence(lines, prompt, end, before, after, mayStartInside);
      if (inside === "ambiguous") ambiguous = true;
      if (inside === true || (inside === "ambiguous" && assumeClipped)) continue;
      markFencedSegment(prompt + 1, end, after, false, fenced);
      end = prompt;
    }
    markFencedSegment(turnStart, end, turn.filter((m) => m.idx < end), mayStartInside, fenced);
    turnStart = i + 1;
    turn = [];
  }
  return { fenced, ambiguous };
}

/**
 * A short reason when pane text says the agent must sign in again; otherwise null.
 * Classifies lines top-to-bottom first to exclude markdown fenced code blocks and prompt lines, strips
 * expiry warnings across contiguous non-fenced runs (also when wrapped over two lines), then scans bottom
 * to top for real CLI auth lines (see isCliAuthLine).
 */
export function authErrorIn(text: string): string | null {
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  const turn = fencedLineSet(rawLines, false);
  const reason = authInUnfencedLines(rawLines, turn.fenced);
  if (!turn.ambiguous || reason === null) return reason;
  // An ambiguous layout alone must not create a provider-wide alert. Require
  // evidence in both readings; use the clipped reading to avoid reporting a
  // stale fenced example before the first marker as the reason.
  return authInUnfencedLines(rawLines, fencedLineSet(rawLines, true).fenced);
}

function authInUnfencedLines(rawLines: readonly string[], fenced: ReadonlySet<number>): string | null {
  let end = rawLines.length;
  // Visit runs newest first while preserving line order inside each record.
  for (let i = end - 1; i >= -1; i--) {
    if (i >= 0 && !fenced.has(i) && !PANE_PROMPT_RE.test(rawLines[i]!.trim())) continue;
    if (i + 1 < end) {
      const reason = lastPaneAuthError(rawLines.slice(i + 1, end).join("\n"));
      if (reason) return reason;
    }
    end = i;
  }
  return null;
}

/**
 * Lines Codex's terminal shows when it opened a chat read-only. Taken from the strings of the Codex 0.175
 * binary; the on-screen layout is not confirmed. The first two belong to the writer-lock state (another
 * app, such as Codex Desktop, holds the thread's writer lock); the last is the model-provider mismatch.
 * Anchored at the line start so a model reply that quotes them mid-sentence does not match.
 */
const CODEX_READ_ONLY_LINES = [
  /^This conversation is open in another app\b/i,
  /^Close it there and press R to continue here\b/i,
  /^This chat uses .+, so this chat is read-only\.?$/i,
];

/**
 * The banner line when a Codex pane shows a read-only chat; otherwise null. Looks only at the last
 * `lines` non-empty lines, skips prompt lines like `authErrorIn`, and strips leading box borders.
 */
export function codexReadOnlyIn(text: string, lines = 20): string | null {
  const tail = text.split("\n").map((l) => l.trim()).filter(Boolean).slice(-lines).reverse();
  for (const raw of tail) {
    if (/^[>›]\s/.test(raw) || raw === ">" || raw === "›") continue;
    const line = raw.replace(/^[│┃║▌▎▏]\s*/, "").replace(/\s*[│┃║]$/, "");
    if (CODEX_READ_ONLY_LINES.some((re) => re.test(line))) return line.slice(0, 120);
  }
  return null;
}

/** A coordinator pane seen showing a read-only banner: agent id -> its pane and the banner line. */
export type ReadOnlyCoordinators = ReadonlyMap<string, { pane: string; reason: string }>;

/**
 * Shows a coordinator whose pane is read-only as stopped, so the stopped alert fires, worker notices are
 * not typed into it and Start coordinator may replace it. Only the snapshot changes; the registry keeps
 * the status herdr reported. The entry applies only while the agent is still in the same pane.
 */
export function applyReadOnlyCoordinators(agents: AgentView[], readOnly: ReadOnlyCoordinators): AgentView[] {
  if (readOnly.size === 0) return agents;
  return agents.map((a) => {
    const entry = a.id ? readOnly.get(a.id) : undefined;
    return entry && !a.stopped && livePaneOf(a) === entry.pane ? { ...a, status: "stopped" } : a;
  });
}

/**
 * Why the server must not resume this stopped coordinator in a terminal, or null to try. `desktopLoaded`
 * is whether the local Codex app server has the coordinator's thread loaded (null when unknown): then it
 * holds the writer lock and a resume would open read-only again.
 */
export function coordinatorReviveBlocker(kind: string, readOnly: string | null, desktopLoaded: boolean | null): string | null {
  if (readOnly) return `shows Codex's read-only banner ("${readOnly}"), so it cannot take prompts`;
  if (kind === "codex" && desktopLoaded === true)
    return "was not resumed: another Codex app, such as Codex Desktop, has its conversation open, so a terminal resume would open it read-only";
  return null;
}

/** The workstream whose coordinator runs the independent PR review wake (pr_review.py checks the same name). */
export const PR_REVIEW_WORKSTREAM = "Agent Manager";

/** The alert to Main when the server will not (or could not) bring a stopped coordinator back. */
export function coordinatorStoppedAlert(wsName: string, ref: string, why: string): string {
  const text = `[Agent Manager] ${wsName}: the coordinator ${ref} stopped and ${why}. Tell the user to start it again on the workstream card (Start coordinator).`;
  if (wsName !== PR_REVIEW_WORKSTREAM) return text;
  return (
    text +
    ` Ready PRs are not reviewed until a coordinator runs its wake check. To list the PR heads that wait for a review, run python3 "\${SKILL_DIR:-$HOME/.agents/skills/agent-manager}/pr_review.py" status (read-only) and tell the user.`
  );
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
 * - Ordinary ("finished") events flush at once when the coordinator is not working (e.g. idle, done, blocked).
 * - While the coordinator is working, ordinary events are held per workstream and flushed together
 *   as soon as the coordinator leaves working, even when there are no fresh worker events.
 */
export function idleNoticeEvents(
  held: Batch,
  fresh: Map<string, WorkerEvent[]>,
  agents: AgentView[],
  workstreams: WorkstreamView[],
  now: number,
  excludeRefs?: ReadonlySet<string>,
): { held: Batch; ready: Map<string, WorkerEvent[]>; dispatchOnly: Map<string, WorkerEvent[]> } {
  const byId = new Map(agents.filter((a) => a.id).map((a) => [a.id, a]));
  const wsById = new Map(workstreams.map((w) => [w.id, w]));
  const wsIds = new Set([...held.keys(), ...fresh.keys()]);
  // Fresh events outside a ready notice still need dispatch bookkeeping (handoffs and queue drain).
  const dispatchOnly = new Map(fresh);
  const nextHeld: Batch = new Map();
  const ready = new Map<string, WorkerEvent[]>();

  for (const wsId of wsIds) {
    const ws = wsById.get(wsId);
    const orch = ws?.coordinatorId ? byId.get(ws.coordinatorId) : undefined;
    if (!orch || orch.stopped || orch.status === "stopped" || !livePaneOf(orch)) continue;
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

    const hasUrgent = events.some((e) => e.kind !== "finished");
    if (hasUrgent || orch.status !== "working") {
      ready.set(wsId, events);
      dispatchOnly.delete(wsId);
    } else {
      nextHeld.set(wsId, { since: held.get(wsId)?.since ?? now, events });
    }
  }
  return { held: nextHeld, ready, dispatchOnly };
}

/** The user-facing alert text for a blocked worker or coordinator (sent to the workstream's Main). */
export function userAlertText(wsName: string, ref: string, what: string): string {
  return `[Agent Manager] ${wsName}: ${what} ${ref} waits at an approval or a question in its herdr pane. Only the user answers it. Tell the user to answer it in pane ${ref} (the page's "Go to pane" button focuses it).`;
}

/** Remembered coordinator state, for "blocked" and "stopped" alerts and the one server revive. */
export interface CoordMemo {
  status: string;
  since: number;
  told: boolean;
  revived: boolean;
}

export interface OrchEvent {
  ws: WorkstreamView;
  coordinator: AgentView;
  kind: "blocked" | "stopped";
  /** For "stopped": true when this is the first stop since the server last revived it. */
  revive: boolean;
}

/** Watches each workstream's coordinator. A state must hold `settleMs`; each episode is told once. */
export function coordinatorChanges(
  prev: Map<string, CoordMemo>,
  agents: AgentView[],
  workstreams: WorkstreamView[],
  now: number,
  settleMs = SETTLE_MS,
): { memo: Map<string, CoordMemo>; events: OrchEvent[] } {
  const memo = new Map<string, CoordMemo>();
  const events: OrchEvent[] = [];
  for (const ws of workstreams) {
    if (!ws.coordinatorId) continue;
    const o = agents.find((a) => a.id === ws.coordinatorId);
    if (!o || !(livePaneOf(o) || o.stopped)) continue;
    const status = o.stopped ? "stopped" : o.status;
    const old = prev.get(o.id);
    if (!old) {
      memo.set(o.id, { status, since: now, told: true, revived: false });
      continue;
    }
    const changed = old.status !== status;
    // A revive counts until the coordinator has worked again for a while (then a new crash gets a new revive).
    const since = changed ? now : old.since;
    // Measured from when the current status began, so a long stop does not count as working time.
    const m: CoordMemo = { status, since, told: changed ? false : old.told, revived: old.revived && !(status === "working" && now - since > 60_000) };
    if (!m.told && now - m.since >= settleMs && (status === "blocked" || status === "stopped")) {
      events.push({ ws, coordinator: o, kind: status, revive: status === "stopped" && !m.revived });
      m.told = true;
      if (status === "stopped") m.revived = true;
    }
    memo.set(o.id, m);
  }
  return { memo, events };
}

/** One problem the coordinator should look at. */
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
  /** Optional launch command/args per live pane ID for stopped-worker duplicate detection. */
  launchArgsByPane?: ReadonlyMap<string, string | readonly string[]>;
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
  const name = (id: string | null) => (id ? (agents.find((a) => a.id === id) ? healthRefOf(agents.find((a) => a.id === id)!, agents) : id.slice(0, 8)) : "user");
  const problems: HealthProblem[] = [];
  const workers = [];
  const threads = [];
  for (const a of members) {
    const p = places.of(a);
    const status = a.stopped ? "stopped" : a.status;
    if (p.kind === "worker") {
      const sid = status === "stopped" ? safeResumeSession(a, names) : null;
      const cmd = status === "stopped" ? resumeCommand(a, names) : null;
      const resumeMatch =
        status === "stopped" ? matchLiveResumeSession(a, agents, names, input.launchArgsByPane, p.label) : ({ kind: "none" } as const);
      const paneTaken = status === "stopped" && paneHeldByLive(a, agents);
      workers.push({
        id: a.id,
        ref: healthRefOf(a, agents),
        kind: a.kind,
        label: p.label,
        idea: p.idea,
        status,
        lastActivityAt: a.lastActivityAt ?? null,
        resume: status === "stopped" && resumeMatch.kind === "none" ? cmd : null,
        ...(resumeMatch.kind === "unique" ? { existingPane: resumeMatch.pane } : {}),
        ...(resumeMatch.kind === "ambiguous" ? { candidatePanes: resumeMatch.panes } : {}),
        // A stopped worker can reuse its old pane if it is still open and unoccupied.
        pane: status === "stopped" && !paneTaken ? (a.stopped?.paneId ?? null) : null,
      });
      if (status === "blocked") problems.push({ kind: "worker-blocked", agent: healthRefOf(a, agents), detail: "waits at an approval or a question in its pane" });
      else if (status === "stopped") {
        problems.push({
          kind: "worker-stopped",
          agent: healthRefOf(a, agents),
          detail: reviveDetail(a, p.label, cmd, sid, resumeMatch, paneTaken) + reusedPaneNote(a, agents),
        });
      }
      else if (status === "idle" || status === "done") {
        // Only a worker borrowed with op:"assign" is released here. Unassigning a server-dispatched
        // worker closes its dispatch record, which drops the pane from the warm pool and makes the
        // hand-started check alert Main about it.
        const release = a.dispatch ? "" : "; if its job is done, op:\"unassign\" it";
        problems.push({ kind: "worker-idle", agent: healthRefOf(a, agents), detail: `not working; if you gave it a task, read its pane for the result${release}` });
      }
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
