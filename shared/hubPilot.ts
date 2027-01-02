// Contracts of the Hub pilot (docs/hub-pilot.md): a one-way copy of a project on the Hub, private requests from
// the phone, one temporary assistant and its handback to the laptop's Main.
//
// Nothing here runs by itself. There is no route, store, timer or setting, and the page can import this file.
// The laptop registry stays authoritative. No type here changes a Main, a note or a History record.

import { uniqueId, validText } from "./hubProtocol.ts";

export const HUB_PILOT = "atlas-hub-pilot-v1";

// ---- Who may do what --------------------------------------------------------------------------------------

/** The server builds this from a verified credential. Never read it from a request body. */
export type PilotPrincipal =
  /** A phone with a live credential and its own pilot grant. A machine control grant is not enough. */
  | { kind: "owner"; phoneId: string }
  /** The laptop, by its device credential. */
  | { kind: "source"; machine: string }
  | { kind: "assistant"; sessionId: string; projectId: string };

const ACTIONS = {
  owner: ["context:read", "conversation:read", "request:write"],
  source: ["context:write", "handback:accept"],
  assistant: ["context:read", "conversation:read", "reply:write", "task:write", "handback:write"],
} as const;
export type PilotAction = (typeof ACTIONS)[keyof typeof ACTIONS][number];

/** For "source", also compare the machine with the project's `source` (acceptContext does). */
export function mayPilot(who: PilotPrincipal, action: PilotAction, projectId: string): boolean {
  return (ACTIONS[who.kind] as readonly string[]).includes(action) && (who.kind !== "assistant" || who.projectId === projectId);
}

// ---- The copy of a project, laptop to Hub -----------------------------------------------------------------

/** `seq` orders the versions of one project. `digest` is contextDigest(), or REVOKED. */
export interface ContextVersion {
  seq: number;
  digest: string;
}
export const REVOKED = "revoked";

export interface ContextFile {
  kind: "history" | "current" | "notes";
  /** A History file name, "CURRENT.md" or "map.md". Never a path. */
  name: string;
  bytes: number;
  /** Of the exact bytes. For Notes this is also the map revision of server/researchMap.ts. */
  sha256: string;
}

/** A file that can never be copied as it is. A file that failed to read for now stops the whole update instead. */
export interface ContextOmission {
  name: string;
  reason: "too-large" | "link" | "not-text";
}

interface ContextChange {
  protocol: typeof HUB_PILOT;
  /** The registry ID of the workstream. It survives a folder move, a rename and a new Main. */
  projectId: string;
  /** The Hub's version that this replaces. Null only when the Hub has never seen the project. */
  base: ContextVersion | null;
  seq: number;
}
export interface ContextSnapshot extends ContextChange {
  kind: "snapshot";
  title: string;
  digest: string;
  files: ContextFile[];
  omitted: ContextOmission[];
}
/** The user turned the copy off. The Hub deletes the content and keeps only this marker. */
export interface ContextRevocation extends ContextChange {
  kind: "revoke";
}
export type ContextUpdate = ContextSnapshot | ContextRevocation;

export interface ContextHead {
  projectId: string;
  /** The one machine that may update this project. Only an operator may change it. */
  source: string;
  version: ContextVersion;
  /** Hub clock. When this version arrived. */
  receivedAt: number;
  /** Hub clock. When the laptop last said that this is still its newest version. */
  confirmedAt: number;
}

export type ContextOutcome =
  | { outcome: "accepted" | "duplicate"; head: ContextHead }
  /** Read the head and the user's opt-out again before building a new update. Never only change `base`. */
  | { outcome: "stale"; head: ContextHead | null }
  | { outcome: "wrong-source" };

export const sameVersion = (a: ContextVersion | null, b: ContextVersion | null): boolean =>
  a === b || (a !== null && b !== null && a.seq === b.seq && a.digest === b.digest);

/** The Hub's decision. Run it in the transaction that stores the head, after every file of the update is stored. */
export function acceptContext(head: ContextHead | null, update: ContextUpdate, source: string, now: number): ContextOutcome {
  if (head && (head.projectId !== update.projectId || head.source !== source)) return { outcome: "wrong-source" };
  const version = { seq: update.seq, digest: update.kind === "revoke" ? REVOKED : update.digest };
  // A lost reply: the laptop sends the same update again.
  if (head && sameVersion(head.version, version)) return { outcome: "duplicate", head: { ...head, confirmedAt: now } };
  if (!sameVersion(head?.version ?? null, update.base)) return { outcome: "stale", head };
  return { outcome: "accepted", head: { projectId: update.projectId, source, version, receivedAt: now, confirmedAt: now } };
}

/** "Nothing changed" from the laptop. Null when the Hub holds another version, so the laptop must look again. */
export function confirmContext(head: ContextHead | null, version: ContextVersion, source: string, now: number): ContextHead | null {
  return head && head.source === source && sameVersion(head.version, version) ? { ...head, confirmedAt: now } : null;
}

export const CONTEXT_FRESH_MS = 120_000;
export type Freshness = "none" | "revoked" | "current" | "last-known";

/** "last-known" is still readable. Show `confirmedAt` with it, because the laptop can have newer edits. */
export function contextFreshness(head: ContextHead | null, now: number): Freshness {
  if (!head) return "none";
  if (head.version.digest === REVOKED) return "revoked";
  const age = now - head.confirmedAt;
  return age >= 0 && age <= CONTEXT_FRESH_MS ? "current" : "last-known";
}

// ---- Phone requests and the assistant ----------------------------------------------------------------------

/** What the phone sends. The phone makes `requestId` once and keeps it for every retry. */
export interface PhoneRequest {
  protocol: typeof HUB_PILOT;
  requestId: string;
  projectId: string;
  conversationId: string;
  text: string;
  /** The version on the screen when the user wrote this. */
  seen: ContextVersion | null;
}

export interface ConversationMessage {
  messageId: string;
  conversationId: string;
  from: "owner" | "assistant" | "system";
  text: string;
  /** Hub clock. */
  at: number;
  /** The request that this is, or that it answers. */
  requestId: string | null;
}

export interface AssistantSession {
  sessionId: string;
  projectId: string;
  conversationId: string;
  /** The user's message that started it. Opening a page never starts one. */
  openedBy: string;
  /** Fixed for the life of the session. */
  context: ContextVersion;
  /** "sealed": nothing may be submitted any more, and the handback waits for the laptop. It never opens again. */
  state: "open" | "sealed" | "handed-back";
}

/** Null when a request may start a session. `open` is the project's open session, if it has one. */
export function sessionBlock(head: ContextHead | null, request: PhoneRequest, open: AssistantSession | null): "no-context" | "revoked" | "session-open" | null {
  if (!head || head.projectId !== request.projectId) return "no-context";
  if (head.version.digest === REVOKED) return "revoked";
  return open?.state === "open" ? "session-open" : null;
}

// ---- Remote jobs -------------------------------------------------------------------------------------------

/** What allowed this one job. The record names the basis. It does not prove that the basis is enough. */
export type ComputeAuthority =
  /** The user's own message, about exactly this script on this host. */
  | { kind: "user-message"; requestId: string; scriptSha256: string; host: string }
  /** A standing rule in a History file or CURRENT.md of the session's copy. Notes are tentative and never count. */
  | { kind: "project-rule"; file: string; sha256: string };

export type TaskState = "prepared" | "submitting" | "uncertain" | "submitted" | "not-submitted" | "finished";

export interface TaskReceipt {
  protocol: typeof HUB_PILOT;
  taskId: string;
  sessionId: string;
  projectId: string;
  /** The request that this job serves. */
  requestId: string;
  /** Starts at 1 and grows by 1 with each change. */
  revision: number;
  /** An SSH alias of the Hub, never an address or a user name. */
  host: string;
  /** `path` is on `host`. */
  script: { path: string; sha256: string };
  authority: ComputeAuthority;
  state: TaskState;
  jobId: string | null;
  outcome: "succeeded" | "failed" | "cancelled" | null;
  /** Required for "not-submitted": how someone checked that no job exists, or why it was dropped. */
  note: string | null;
}

/** Give the job this name, so that a submission with a lost reply can be found on the host. */
export const jobName = (taskId: string): string => `atlas-${taskId}`;

const NEXT: Record<TaskState, readonly TaskState[]> = {
  prepared: ["submitting", "not-submitted"],
  submitting: ["submitted", "uncertain", "not-submitted"],
  uncertain: ["submitted", "not-submitted"],
  submitted: ["finished"],
  "not-submitted": [],
  finished: [],
};

/**
 * Store "submitting" before the SSH call starts. After a crash or a lost reply it becomes "uncertain", and no state
 * leads back to "submitting", so one task is submitted at most once. A retry is a new task.
 */
export function advanceTask(session: AssistantSession, before: TaskReceipt | null, next: TaskReceipt): Admission | "refused" {
  if (next.sessionId !== session.sessionId || next.projectId !== session.projectId) return "refused";
  if (before && admit(before, next) === "duplicate") return "duplicate";
  if (session.state !== "open") return "refused";
  if (!before) return next.revision === 1 && next.state === "prepared" ? "new" : "refused";
  const fixed = ({ revision: _r, state: _s, jobId: _j, outcome: _o, note: _n, ...rest }: TaskReceipt) => canonical(rest);
  const jobKept = before.jobId === null || before.jobId === next.jobId;
  return next.revision === before.revision + 1 && NEXT[before.state].includes(next.state) && fixed(before) === fixed(next) && jobKept ? "new" : "refused";
}

/**
 * Whether the named basis exists: a message of the user in this conversation, or a file of the session's copy.
 * Check it before "submitting". The assistant must still judge whether the rule covers this job.
 */
export function authorityFound(task: TaskReceipt, copy: ContextSnapshot, userRequests: ReadonlySet<string>): boolean {
  const basis = task.authority;
  if (basis.kind === "user-message") return userRequests.has(basis.requestId);
  return copy.projectId === task.projectId && copy.files.some((f) => f.kind !== "notes" && f.name === basis.file && f.sha256 === basis.sha256);
}

/**
 * The safe point. Null while a submission has no known end: first record it as "uncertain". Run this in the
 * transaction that stores the session, with the tasks read in the same transaction.
 */
export function sealSession(session: AssistantSession, tasks: readonly TaskReceipt[]): AssistantSession | null {
  return session.state === "open" && tasks.every((t) => t.state !== "submitting") ? { ...session, state: "sealed" } : null;
}

// ---- Handback, Hub to laptop -------------------------------------------------------------------------------

/** Something the assistant claims. Main checks it before anything enters History. */
export interface ReportedFinding {
  text: string;
  taskId: string | null;
  /** Where to look, for example a file on the host. */
  evidence: string[];
}

/** One per session, so `sessionId` is its ID. Its content never changes after the session is sealed. */
export interface Handback {
  protocol: typeof HUB_PILOT;
  sessionId: string;
  projectId: string;
  conversationId: string;
  context: ContextVersion;
  summary: string;
  tasks: TaskReceipt[];
  findings: ReportedFinding[];
  outstanding: string[];
}

/** "conflict": the laptop holds another handback with this ID. Stop and show both. */
export type HandbackOutcome = "accepted" | "duplicate" | "conflict";

// ---- What each part implements. Each can sit behind any transport. --------------------------------------------

/** Hub side of the copy. The laptop is the only caller that writes. */
export interface ContextReceiver {
  head(projectId: string): Promise<ContextHead | null>;
  /** Stores one file by its hash. Readers see it only after a commit that names it. */
  putFile(projectId: string, sha256: string, text: string): Promise<void>;
  /** All or nothing. Fails if a file is missing or a digest is wrong, and then the last complete version stays. */
  commit(update: ContextUpdate): Promise<ContextOutcome>;
  confirm(projectId: string, version: ContextVersion): Promise<ContextHead | null>;
}

/** What the phone page and the assistant read. */
export interface ContextReader {
  projects(): Promise<{ head: ContextHead; title: string }[]>;
  /** Null when that version is gone, also because the copy was revoked. */
  manifest(projectId: string, version: ContextVersion): Promise<ContextSnapshot | null>;
  file(projectId: string, version: ContextVersion, name: string): Promise<string | null>;
}

export interface RequestDesk {
  submit(request: PhoneRequest): Promise<Admission>;
  messages(projectId: string, conversationId: string): Promise<ConversationMessage[]>;
}

/** Hub side. `save` must be on disk before it resolves. */
export interface TaskLedger {
  save(receipt: TaskReceipt): Promise<Admission | "refused">;
  list(sessionId: string): Promise<TaskReceipt[]>;
}

/** Laptop side. Stores the handback and one message to Main in the same transaction. */
export interface HandbackReceiver {
  receive(handback: Handback): Promise<HandbackOutcome>;
}

/** Laptop side. Today the laptop registry answers. A central registry can answer later with the same IDs. */
export interface ProjectDirectory {
  /** Every connected project. `shared` is false after the user's opt-out. */
  projects(): Promise<{ projectId: string; title: string; shared: boolean }[]>;
}

// ---- Same ID, same content ---------------------------------------------------------------------------------

/** Sorted keys, so equal content gives equal text on both machines. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "null";
  const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

/** "duplicate": answer as the first time and do nothing. "conflict": refuse. */
export type Admission = "new" | "duplicate" | "conflict";

/** Compare what arrived with what is stored under the same ID. */
export function admit<T>(stored: T | null, incoming: T): Admission {
  return stored === null ? "new" : canonical(stored) === canonical(incoming) ? "duplicate" : "conflict";
}

// ---- Checks for everything that arrives from another machine or from the phone -----------------------------------

type Fields = Record<string, unknown>;
const LIMITS = { history: 2_000_000, current: 2_000_000, notes: 12 * 1024 * 1024 };
const MAX_FILES = 5000;
const historyName = /^\d{4}-\d\d-\d\d_[^/\\\x00-\x1f\x7f]*\.md$/;
const sha = /^[0-9a-f]{64}$/;
const hostAlias = /^[a-z0-9][a-z0-9-]{0,62}$/;

function need(ok: boolean, what: string): asserts ok {
  if (!ok) throw new TypeError(`Invalid ${what}`);
}
/** Unknown keys are refused, so a newer sender cannot lose a field without notice. */
function fields(value: unknown, keys: string, what: string): Fields {
  need(typeof value === "object" && value !== null && !Array.isArray(value), what);
  need(Object.keys(value).sort().join() === keys.split(" ").sort().join(), `${what} fields`);
  return value as Fields;
}
const isText = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.trim() !== "" && v.length <= max && !/[\x00-\x08\x0b-\x1f\x7f]/.test(v);
const isId = (v: unknown): v is string => typeof v === "string" && uniqueId.test(v);
const isSha = (v: unknown): v is string => typeof v === "string" && sha.test(v);
const isCount = (v: unknown, min: number): v is number => Number.isSafeInteger(v) && (v as number) >= min;
function list<T>(value: unknown, max: number, what: string, read: (v: unknown) => T): T[] {
  need(Array.isArray(value) && value.length <= max, what);
  return Array.from(value, read);
}

function version(value: unknown): ContextVersion {
  const v = fields(value, "seq digest", "version");
  need(isCount(v.seq, 1) && (v.digest === REVOKED || isSha(v.digest)), "version");
  return { seq: v.seq, digest: v.digest as string };
}

function contextFile(value: unknown): ContextFile {
  const f = fields(value, "kind name bytes sha256", "file");
  const { kind, name, bytes, sha256 } = f;
  need(kind === "history" || kind === "current" || kind === "notes", "file kind");
  need(typeof name === "string" && name.length <= 255, "file name");
  need(kind === "history" ? historyName.test(name) : name === (kind === "current" ? "CURRENT.md" : "map.md"), "file name");
  need(isCount(bytes, 0) && bytes <= LIMITS[kind] && isSha(sha256), "file");
  return { kind, name, bytes, sha256 };
}

function omission(value: unknown): ContextOmission {
  const { name, reason } = fields(value, "name reason", "omission");
  need(typeof name === "string" && name.length <= 255 && (historyName.test(name) || name === "CURRENT.md" || name === "map.md"), "omission name");
  need(reason === "too-large" || reason === "link" || reason === "not-text", "omission reason");
  return { name, reason };
}

/** Does not check digests, because the page has no synchronous hash. The receiver compares contextDigest() and textDigest(). */
export function parseContextUpdate(value: unknown): ContextUpdate {
  const snapshot = (value as Fields | null)?.kind === "snapshot";
  const u = fields(value, `protocol projectId base seq kind${snapshot ? " title digest files omitted" : ""}`, "update");
  need(u.protocol === HUB_PILOT && (snapshot || u.kind === "revoke") && isId(u.projectId), "update");
  const base = u.base === null ? null : version(u.base);
  need(isCount(u.seq, 1) && u.seq === (base?.seq ?? 0) + 1, "update order");
  const change = { protocol: HUB_PILOT, projectId: u.projectId, base, seq: u.seq } as const;
  if (!snapshot) return { ...change, kind: "revoke" };
  need(isText(u.title, 200) && isSha(u.digest), "snapshot");
  const files = list(u.files, MAX_FILES, "files", contextFile);
  const omitted = list(u.omitted, MAX_FILES, "omissions", omission);
  const names = [...files, ...omitted].map((f) => f.name);
  need(new Set(names).size === names.length, "file list");
  return { ...change, kind: "snapshot", title: u.title, digest: u.digest, files, omitted };
}

export function parsePhoneRequest(value: unknown): PhoneRequest {
  const r = fields(value, "protocol requestId projectId conversationId text seen", "request");
  need(r.protocol === HUB_PILOT && isId(r.requestId) && isId(r.projectId) && isId(r.conversationId) && validText(r.text), "request");
  const { requestId, projectId, conversationId, text } = r as unknown as PhoneRequest;
  return { protocol: HUB_PILOT, requestId, projectId, conversationId, text, seen: r.seen === null ? null : version(r.seen) };
}

function authority(value: unknown, host: string, scriptSha256: string): ComputeAuthority {
  if ((value as Fields | null)?.kind === "user-message") {
    const a = fields(value, "kind requestId scriptSha256 host", "authority");
    need(isId(a.requestId) && a.scriptSha256 === scriptSha256 && a.host === host, "authority for this script and host");
    return { kind: "user-message", requestId: a.requestId, scriptSha256, host };
  }
  const a = fields(value, "kind file sha256", "authority");
  need(a.kind === "project-rule" && isSha(a.sha256) && typeof a.file === "string" && a.file.length <= 255, "authority");
  need(historyName.test(a.file) || a.file === "CURRENT.md", "authority file");
  return { kind: "project-rule", file: a.file, sha256: a.sha256 };
}

export function parseTaskReceipt(value: unknown): TaskReceipt {
  const t = fields(value, "protocol taskId sessionId projectId requestId revision host script authority state jobId outcome note", "task");
  need(t.protocol === HUB_PILOT && isId(t.taskId) && isId(t.sessionId) && isId(t.projectId) && isId(t.requestId), "task");
  need(isCount(t.revision, 1) && typeof t.host === "string" && hostAlias.test(t.host), "task");
  const script = fields(t.script, "path sha256", "script");
  need(isText(script.path, 1000) && isSha(script.sha256), "script");
  need(typeof t.state === "string" && Object.hasOwn(NEXT, t.state), "task state");
  const state = t.state as TaskState;
  const { jobId, outcome, note } = t;
  need(jobId === null || (typeof jobId === "string" && /^[A-Za-z0-9_.+-]{1,64}$/.test(jobId)), "job ID");
  need((jobId !== null) === (state === "submitted" || state === "finished"), "job ID for this state");
  need(outcome === null || outcome === "succeeded" || outcome === "failed" || outcome === "cancelled", "task outcome");
  need((outcome !== null) === (state === "finished"), "task outcome for this state");
  need(note === null || isText(note, 4000), "task note");
  need(note !== null || state !== "not-submitted", "task without a note");
  return {
    protocol: HUB_PILOT, taskId: t.taskId, sessionId: t.sessionId, projectId: t.projectId, requestId: t.requestId,
    revision: t.revision, host: t.host, script: { path: script.path, sha256: script.sha256 },
    authority: authority(t.authority, t.host, script.sha256), state, jobId, outcome, note,
  };
}

export function parseHandback(value: unknown): Handback {
  const h = fields(value, "protocol sessionId projectId conversationId context summary tasks findings outstanding", "handback");
  need(h.protocol === HUB_PILOT && isId(h.sessionId) && isId(h.projectId) && isId(h.conversationId) && isText(h.summary, 20_000), "handback");
  const { sessionId, projectId, conversationId, summary } = h;
  const context = version(h.context);
  need(context.digest !== REVOKED, "handback context");
  const tasks = list(h.tasks, 500, "tasks", parseTaskReceipt);
  const ids = new Set(tasks.map((t) => t.taskId));
  need(ids.size === tasks.length && tasks.every((t) => t.sessionId === sessionId && t.projectId === projectId), "handback tasks");
  // Nobody may still be waiting for an SSH reply. Record it as uncertain first.
  need(tasks.every((t) => t.state !== "submitting"), "handback with a submission in progress");
  const findings = list(h.findings, 500, "findings", (v): ReportedFinding => {
    const f = fields(v, "text taskId evidence", "finding");
    const taskId = f.taskId as string | null;
    need(isText(f.text, 20_000) && (taskId === null || ids.has(taskId)), "finding");
    return { text: f.text, taskId, evidence: list(f.evidence, 50, "evidence", textItem) };
  });
  const outstanding = list(h.outstanding, 500, "outstanding", textItem);
  return { protocol: HUB_PILOT, sessionId, projectId, conversationId, context, summary, tasks, findings, outstanding };
}
function textItem(value: unknown): string {
  need(isText(value, 4000), "text");
  return value;
}
