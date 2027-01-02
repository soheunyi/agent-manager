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
  owner: ["context:read", "conversation:read", "handback:read", "request:write", "task:approve"],
  source: ["context:write", "handback:accept"],
  assistant: ["context:read", "conversation:read", "handback:read", "reply:write", "task:write", "handback:write"],
} as const;
export type PilotAction = (typeof ACTIONS)[keyof typeof ACTIONS][number];

/** What the action touches. Look it up in stored records, never in the request body. */
export interface PilotTarget {
  projectId: string;
  /** The session that owns the record, or null if none does. */
  sessionId: string | null;
  /** The laptop that the operator allowed on this Hub, or null before that. It does not come from a ContextHead. */
  source: string | null;
}

/** An assistant can read its project, including a handback that waits, but writes only in its own session. */
export function mayPilot(who: PilotPrincipal, action: PilotAction, target: PilotTarget): boolean {
  if (!(ACTIONS[who.kind] as readonly string[]).includes(action)) return false;
  if (who.kind === "source") return who.machine === target.source;
  if (who.kind === "owner") return true;
  return who.projectId === target.projectId && (action.endsWith(":read") || who.sessionId === target.sessionId);
}

// ---- The copy of a project, laptop to Hub -----------------------------------------------------------------
//
// The Hub gets a projection, never a source file. The bytes, names, paths, revisions and digests of the sources stay
// on the laptop. There is no raw form to fall back to.

/** `seq` orders the versions of one project. `digest` is contextDigest(), or REVOKED. */
export interface ContextVersion {
  seq: number;
  digest: string;
}
export const REVOKED = "revoked";

/** One projected text. IDs are those of the laptop's source reader, so no file name or note field is needed. */
export interface ContextItem {
  kind: "history" | "current" | "note";
  /** "record-" or "note-" and a hash, or "current". The same through edits. */
  id: string;
  /** Of the projected text in UTF-8, as projectText() returned it. */
  bytes: number;
  sha256: string;
  /** How many local paths and names projectText() replaced. The page shows this. */
  cuts: number;
  /** IDs of History items that this one names. */
  links: string[];
  /** For History only, otherwise null. */
  record: { date: string; significance: "major" | "standard" | "minor" | ""; superseded: boolean } | null;
}

/** Sources that cannot be projected. It has no names, because a name can be private too. The laptop shows which ones. */
export interface ContextOmission {
  kind: "history" | "current" | "notes";
  reason: "too-large" | "link" | "not-text" | "secret-like";
  count: number;
}

export const PATH_CUT = "[local path left out]";
export const NAME_CUT = "[History name left out]";
/** In a projected text, a reference to a History item of the same copy: this and its ID. */
export const RECORD_REF = "atlas-record:";
// A path in quotes, backticks or brackets can have spaces. A bare one ends at the first space or bracket.
const PLACE = "(?:(?:file:\\/\\/)?\\/(?:Users|home|private|Volumes|var|tmp|root|opt|mnt|data|scratch)\\/|~\\/|(?:\\.\\.\\/){2,})";
const LOCAL_PATH = new RegExp(
  `(?<=\`)${PLACE}[^\`\\n]*|(?<=")${PLACE}[^"\\n]*|(?<=')${PLACE}[^'\\n]*|(?<=\\()${PLACE}[^)\\n]*|(?<=<)${PLACE}[^>\\n]*|(?<![\\w.~/-])${PLACE}(?:\\\\ |[^\\s\`"'()<>\\]])*`,
  "gi",
);
const SECRET_LIKE = new RegExp(
  [
    "-----BEGIN [A-Z ]*PRIVATE KEY",
    "\\b(?:am[dpr]_[0-9a-f]{64}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\\w{30,}|sk-[\\w-]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[\\w-]{10,}|hf_[A-Za-z0-9]{30,}|AIza[\\w-]{35})",
    "\\bBearer\\s+[\\w.~+/-]{8,}",
    // The desktop sign-in of Atlas is "?token=" and 64 hex characters, with no prefix of its own.
    "token[\"']?\\s*(?:[:=]|%3D)\\s*[\"']?[\\w.~+/%-]{16,}",
    "\\b(?:password|passwd|api[_-]?key|secret[_-]?key|access[_-]?token)[\"']?\\s*[:=]\\s*[\"']?[^\\s\"']{8,}",
  ].join("|"),
  "i",
);

// The name of a dated record, also percent-encoded or with Markdown escapes. First one without spaces, then one with
// spaces up to the next ".md" of the line, which can cut too much but leaves no part of a name. The last form has no
// ".md". It can be a run or a folder as well, so it counts only if it is a record of this copy.
const DAY = String.raw`\d{4}-\d\d-\d\d(?:\\?_|%5F)`;
const SIGN = String.raw`[^\s/\\]|\\[^0-9a-z\s]`;
const END = String.raw`(?:\.|%2E)md(?![0-9a-z])`;
const DATED = new RegExp(
  `${DAY}(?:(?:${SIGN}){0,2400}?${END}|(?:(?!${DAY})(?:${SIGN}|[^\\S\\n])){0,2400}?${END}|(?<stem>(?:\\[superseded\\]_?|[^\\s/\\\\\`"'<>()[\\],;:#?.])+))`,
  "gi",
);
const ANCHOR = /^[#?][^\s`"'<>)\]]*/;
const OWN_FOLDER = /^(?:\.\/)?(?:project-history\/)?$/;

/** What only the laptop knows. Nothing in it is sent. */
export interface ProjectionInput {
  /** The item ID of a record in this copy, by its file name, or null. See recordResolver(). */
  record: (name: string) => string | null;
  /** Exact credentials of this machine. A bare one in a text looks like any hash, so only its value finds it. */
  secrets: readonly string[];
}

/**
 * The only way from a source text to the Hub. A reference to a record of this copy becomes RECORD_REF and its ID.
 * Any other local path or dated file name becomes PATH_CUT or NAME_CUT, which the reader sees. Null if the text looks
 * like it holds a credential: then nothing of it is sent, because a cut could leave a part behind.
 * It knows common forms only, so a clean result does not prove that a text is harmless.
 */
export function projectText(source: string, { record, secrets }: ProjectionInput): { text: string; cuts: number } | null {
  if (SECRET_LIKE.test(source) || secrets.some((secret) => secret !== "" && source.includes(secret))) return null;
  let cuts = 0;
  // A cut can uncover a path that touched it, so go on until nothing changes. Each round shortens what is left to find.
  for (let text = source; ; ) {
    const next = projectOnce(text, record);
    cuts += next.cuts;
    if (next.text === text) return { text, cuts };
    text = next.text;
  }
}
function projectOnce(source: string, record: ProjectionInput["record"]): { text: string; cuts: number } {
  let cuts = 0;
  const open = source.replace(LOCAL_PATH, () => (cuts++, PATH_CUT));
  let text = "";
  let end = 0;
  for (const found of open.matchAll(DATED)) {
    // The folders before the name belong to it: "./" or "project-history/" here, or a private name.
    let start = found.index;
    if (/(?:[/\\]|%2F)$/i.test(open.slice(Math.max(end, start - 3), start))) while (start > end && !/[\s`"'<>()[\]]/.test(open[start - 1]!)) start--;
    const stem = found.groups?.stem !== undefined;
    const id = OWN_FOLDER.test(open.slice(start, found.index)) ? record(plainName(found[0]) + (stem ? ".md" : "")) : null;
    if (id === null && stem) continue;
    if (id === null) cuts++;
    text += open.slice(end, start) + (id === null ? NAME_CUT : RECORD_REF + id);
    end = found.index + found[0].length;
    end += ANCHOR.exec(open.slice(end, end + 2400))?.[0].length ?? 0;
  }
  return { text: text + open.slice(end), cuts };
}
function plainName(written: string): string {
  const name = written.replace(/\\(?=[^0-9a-z])/gi, "");
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** The Hub's own check. It refuses a text that projectText() would still change. `secrets` are those of the Hub. */
export function isProjected(text: string, secrets: readonly string[]): boolean {
  return projectText(text, { record: () => null, secrets })?.cuts === 0;
}

interface ContextChange {
  protocol: typeof HUB_PILOT;
  /** The registry ID of the workstream. It survives a folder move, a rename and a new Main. */
  projectId: string;
  /** The Hub's version that this replaces. Null only when the Hub has never seen the project. */
  base: ContextVersion | null;
  seq: number;
}
/** A complete copy. If a source cannot be projected, the laptop sends no snapshot but a ContextCheck with `held`. */
export interface ContextSnapshot extends ContextChange {
  kind: "snapshot";
  title: string;
  digest: string;
  items: ContextItem[];
  /** Lines between notes. */
  edges: { from: string; to: string }[];
  /** What the user decided on the laptop to leave out of this copy. The page always shows it. */
  leftOut: ContextOmission[];
}
/** The user turned the copy off. The Hub deletes the content and keeps only this marker. */
export interface ContextRevocation extends ContextChange {
  kind: "revoke";
}
export type ContextUpdate = ContextSnapshot | ContextRevocation;

export interface ContextHead {
  projectId: string;
  /** The machine that sent it. Only an operator may move a project to another one. */
  source: string;
  version: ContextVersion;
  /** Hub clock. When this version arrived. */
  receivedAt: number;
  /** Hub clock. When the laptop last showed that this is its newest version. A repeated update does not change it. */
  confirmedAt: number;
  /** Counts accepted updates and checks, so that each check is used once and in order. Times can be equal. */
  checks: number;
  /** Why the laptop's newer version is not here. Empty if nothing holds it back. */
  held: ContextOmission[];
}

export type ContextOutcome =
  | { outcome: "accepted" | "duplicate"; head: ContextHead }
  /** Read the head and the user's opt-out again before building a new update. Never only change `base`. */
  | { outcome: "stale"; head: ContextHead | null }
  | { outcome: "wrong-source" };

export const sameVersion = (a: ContextVersion | null, b: ContextVersion | null): boolean =>
  a === b || (a !== null && b !== null && a.seq === b.seq && a.digest === b.digest);

/**
 * The Hub's decision. Run it in the transaction that stores the head, after every text of the update is stored.
 * `allowed` is the laptop that the operator set. It must exist before the first update, also after the Hub was lost.
 */
export function acceptContext(who: PilotPrincipal, allowed: string | null, head: ContextHead | null, update: ContextUpdate, now: number): ContextOutcome {
  if (!maySend(who, allowed, head, update.projectId)) return { outcome: "wrong-source" };
  const version = { seq: update.seq, digest: update.kind === "revoke" ? REVOKED : update.digest };
  // A lost reply, or an old packet that arrives late. It says nothing about the laptop now.
  if (head && sameVersion(head.version, version)) return { outcome: "duplicate", head };
  if (!sameVersion(head?.version ?? null, update.base)) return { outcome: "stale", head };
  return { outcome: "accepted", head: { projectId: update.projectId, source: who.machine, version, receivedAt: now, confirmedAt: now, checks: (head?.checks ?? 0) + 1, held: [] } };
}

/** Also check this before storing a text. */
export function maySend(who: PilotPrincipal, allowed: string | null, head: ContextHead | null, projectId: string): who is Extract<PilotPrincipal, { kind: "source" }> {
  return mayPilot(who, "context:write", { projectId, sessionId: null, source: allowed }) && (!head || (head.projectId === projectId && head.source === allowed));
}

/** The laptop reads the head, then checks its own files, then sends this. */
export interface ContextCheck {
  protocol: typeof HUB_PILOT;
  projectId: string;
  version: ContextVersion;
  /** The head's `checks` that the laptop read before it looked at its files. */
  after: number;
  /** Empty: nothing changed. Otherwise a newer version exists, and this is why it cannot be sent. */
  held: ContextOmission[];
}

/** Null when the Hub holds another version or took another check first. Then the laptop reads the head and its files again. */
export function confirmContext(who: PilotPrincipal, allowed: string | null, head: ContextHead | null, check: ContextCheck, now: number): ContextHead | null {
  if (!head || !maySend(who, allowed, head, check.projectId)) return null;
  if (!sameVersion(head.version, check.version) || head.checks !== check.after) return null;
  const checks = head.checks + 1;
  return check.held.length ? { ...head, checks, held: check.held } : { ...head, checks, confirmedAt: now, held: [] };
}

export const CONTEXT_FRESH_MS = 120_000;
export type Freshness = "none" | "revoked" | "current" | "last-known";

/** "last-known" is still readable. Show `confirmedAt` and `held` with it, because the laptop can have newer edits. */
export function contextFreshness(head: ContextHead | null, now: number): Freshness {
  if (!head) return "none";
  if (head.version.digest === REVOKED) return "revoked";
  const age = now - head.confirmedAt;
  return head.held.length === 0 && age >= 0 && age <= CONTEXT_FRESH_MS ? "current" : "last-known";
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
  /**
   * "idle": no turn was given, or the last one has certainly ended. "unknown": it may still run. Silence proves nothing.
   */
  turn: "idle" | "running" | "unknown";
  /**
   * "closing": the laptop is back. No turn and no submission starts, and what runs may end. It can go back to "open"
   * if the laptop leaves first. "sealed": the handback waits for the laptop. It never opens again.
   */
  state: "open" | "closing" | "sealed" | "handed-back";
}

const isLive = (session: AssistantSession): boolean => session.state === "open" || session.state === "closing";

/** Null when a request may start a session. `last` is the project's latest session, if it has one. */
export function sessionBlock(head: ContextHead | null, request: PhoneRequest, last: AssistantSession | null): "no-context" | "revoked" | "session-open" | null {
  if (!head || head.projectId !== request.projectId) return "no-context";
  if (head.version.digest === REVOKED) return "revoked";
  return last && isLive(last) ? "session-open" : null;
}

// ---- Remote jobs -------------------------------------------------------------------------------------------

/** Totals for the whole submission. Null means the cluster's default, and the page must say that. */
export interface ComputeResources {
  partition: string | null;
  account: string | null;
  qos: string | null;
  /** More than 1 for a job array. */
  jobs: number;
  nodes: number;
  cpus: number;
  gpus: number;
  memoryGb: number;
  minutes: number;
}

/** Exactly what may run, once. None of it changes after the task is prepared. */
export interface ComputeScope {
  taskId: string;
  sessionId: string;
  projectId: string;
  /** The user's request that this job serves. */
  requestId: string;
  /** An SSH alias of the Hub, never an address or a user name. */
  host: string;
  /** `path` is on `host`. The hash covers this file, not what it loads. */
  script: { path: string; sha256: string; args: string[] };
  resources: ComputeResources;
}

/**
 * Evidence that this one scope may run. The server makes it with grantFromUser() or grantFromPolicy() and keeps it.
 * An assistant cannot make one. Text from History, CURRENT.md or Notes is never a basis.
 */
export interface ComputeGrant {
  scope: ComputeScope;
  basis:
    /** The user saw this scope and allowed it. */
    | { kind: "user"; phoneId: string; approvalId: string }
    /** An existing rule of the user for Main, from a place that neither the copy nor an assistant can write. */
    | { kind: "policy"; policyId: string; sha256: string };
  /** Hub clock. */
  grantedAt: number;
}

/** What the phone sends when the user allows a job: the scope that was on the screen. */
export interface TaskApproval {
  protocol: typeof HUB_PILOT;
  approvalId: string;
  scope: ComputeScope;
}

/** Finds a rule that covers this exact scope. Null means ask the user and hold the job. No rule is built in. */
export interface ComputePolicy {
  permit(scope: ComputeScope): Promise<{ policyId: string; sha256: string } | null>;
}

export type TaskState = "prepared" | "submitting" | "uncertain" | "submitted" | "not-submitted" | "finished";

export interface TaskReceipt extends ComputeScope {
  protocol: typeof HUB_PILOT;
  /** Starts at 1 and grows by 1 with each change. */
  revision: number;
  state: TaskState;
  /** Null until the job is submitted. Then the stored grant, unchanged, so that it reaches Main. */
  grant: ComputeGrant | null;
  jobId: string | null;
  outcome: "succeeded" | "failed" | "cancelled" | null;
  /** Required for "not-submitted": how someone checked that no job exists, or why it was dropped. */
  note: string | null;
}

/** Give the job this name, so that a submission with a lost reply can be found on the host. */
export const jobName = (taskId: string): string => `atlas-${taskId}`;

/** A copy of its own, so that a later change of the task cannot change a grant or an approval. */
export const scopeOf = ({ taskId, sessionId, projectId, requestId, host, script, resources }: ComputeScope): ComputeScope =>
  structuredClone({ taskId, sessionId, projectId, requestId, host, script, resources });
const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

/** `task` is the stored one. Null if the user saw another scope, or the job no longer waits. */
export function grantFromUser(who: PilotPrincipal, task: TaskReceipt, approval: TaskApproval, now: number): ComputeGrant | null {
  const { projectId, sessionId } = task;
  if (who.kind !== "owner" || !mayPilot(who, "task:approve", { projectId, sessionId, source: null })) return null;
  if (task.state !== "prepared" || !same(scopeOf(task), approval.scope)) return null;
  return { scope: scopeOf(task), basis: { kind: "user", phoneId: who.phoneId, approvalId: approval.approvalId }, grantedAt: now };
}

/** `match` is the answer of ComputePolicy for this stored task. Ask it again right before the submission. */
export function grantFromPolicy(task: TaskReceipt, match: { policyId: string; sha256: string } | null, now: number): ComputeGrant | null {
  if (!match || task.state !== "prepared") return null;
  return { scope: scopeOf(task), basis: { kind: "policy", policyId: match.policyId, sha256: match.sha256 }, grantedAt: now };
}

const NEXT: Record<TaskState, readonly TaskState[]> = {
  prepared: ["submitting", "not-submitted"],
  submitting: ["submitted", "uncertain", "not-submitted"],
  uncertain: ["submitted", "not-submitted"],
  submitted: ["finished"],
  "not-submitted": [],
  finished: [],
};

/** Stored records, all read in the transaction that saves the next one. Nothing here comes from the request body. */
export interface TaskRecords {
  session: AssistantSession;
  /** Every task of the session. */
  tasks: readonly TaskReceipt[];
  /** The user's requests in the session's conversation. */
  requests: readonly PhoneRequest[];
  /** The grant for the task that changes, if there is one. */
  grant: ComputeGrant | null;
}

/**
 * Store "submitting" before the SSH call starts. After a crash or a lost reply it becomes "uncertain", and no state
 * leads back to "submitting", so one task is submitted at most once. A retry is a new task.
 * "full": the session has MAX_TASKS. Its existing tasks can still change, so the handback always fits.
 */
export function advanceTask(who: PilotPrincipal, { session, tasks, requests, grant }: TaskRecords, next: TaskReceipt): Admission | "refused" | "full" {
  const { sessionId, projectId, conversationId } = session;
  if (!mayPilot(who, "task:write", { projectId, sessionId, source: null })) return "refused";
  if ([next, ...tasks].some((t) => t.sessionId !== sessionId || t.projectId !== projectId)) return "refused";
  const before = tasks.find((t) => t.taskId === next.taskId);
  if (before && same(before, next)) return "duplicate";
  if (!isLive(session) || (session.state === "closing" && (!before || next.state === "submitting"))) return "refused";
  if (!before) {
    const asked = requests.some((r) => r.requestId === next.requestId && r.projectId === projectId && r.conversationId === conversationId);
    if (!asked || next.revision !== 1 || next.state !== "prepared") return "refused";
    return tasks.length < MAX_TASKS ? "new" : "full";
  }
  if (next.revision !== before.revision + 1 || !NEXT[before.state].includes(next.state) || !same(scopeOf(before), scopeOf(next))) return "refused";
  if (before.jobId !== null && before.jobId !== next.jobId) return "refused";
  if (next.state !== "submitting") return same(before.grant, next.grant) ? "new" : "refused";
  return grant && same(grant.scope, scopeOf(before)) && same(grant, next.grant) ? "new" : "refused";
}

// ---- Handback, Hub to laptop -------------------------------------------------------------------------------

/** Something the assistant claims. Main checks it before anything enters History. */
export interface ReportedFinding {
  text: string;
  taskId: string | null;
  /** Where to look, for example a file on the host. */
  evidence: string[];
}

/** What the assistant writes. It can replace its draft until the session is sealed. */
export interface HandbackDraft {
  protocol: typeof HUB_PILOT;
  sessionId: string;
  summary: string;
  findings: ReportedFinding[];
  outstanding: string[];
}

/** Whether to store this draft. Tasks are never deleted, so a stored draft still fits when the session is sealed. */
export function mayDraft(who: PilotPrincipal, session: AssistantSession, tasks: readonly TaskReceipt[], draft: HandbackDraft): boolean {
  const { projectId, sessionId } = session;
  return mayPilot(who, "handback:write", { projectId, sessionId, source: null }) && isLive(session) && draft.sessionId === sessionId &&
    draft.findings.every((f) => f.taskId === null || tasks.some((t) => t.taskId === f.taskId));
}

/** One per session, so `sessionId` is its ID. The Hub builds it from stored tasks. Its content never changes after the session is sealed. */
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

/**
 * The safe point. The Hub runs this, not an assistant, in one transaction that reads the tasks and the draft and
 * stores both results. It seals only if the complete handback passes the laptop's own parser.
 * "turn": the assistant's turn has not certainly ended. "submitting": first record each one as "uncertain". "invalid": nothing was sealed, so keep everything and show it.
 */
export function sealSession(session: AssistantSession, tasks: readonly TaskReceipt[], draft: HandbackDraft | null):
  | { sealed: AssistantSession; handback: Handback }
  | { blocked: "not-open" | "turn" | "submitting" | "invalid" } {
  if (!isLive(session)) return { blocked: "not-open" };
  if (session.turn !== "idle") return { blocked: "turn" };
  if (tasks.some((t) => t.state === "submitting")) return { blocked: "submitting" };
  if (draft && draft.sessionId !== session.sessionId) return { blocked: "invalid" };
  const { sessionId, projectId, conversationId, context } = session;
  const { summary, findings, outstanding } = draft ?? { summary: "The assistant left no summary.", findings: [], outstanding: [] };
  try {
    const handback = parseHandback({ protocol: HUB_PILOT, sessionId, projectId, conversationId, context, summary, tasks, findings, outstanding });
    return { sealed: { ...session, state: "sealed" }, handback };
  } catch {
    return { blocked: "invalid" };
  }
}

/** "conflict": the laptop holds another handback with this ID. Stop and show both. */
export type HandbackOutcome = "accepted" | "duplicate" | "conflict";

// ---- What each part implements. Each can sit behind any transport. --------------------------------------------
// The Hub makes each of these for one verified caller and checks that caller on every call.

/** Hub side of the copy. The laptop is the only caller that writes. */
export interface ContextReceiver {
  head(projectId: string): Promise<ContextHead | null>;
  /** Checks maySend() and isProjected(), then stores one text by its hash. Readers see it only after a commit names it. */
  putText(projectId: string, sha256: string, text: string): Promise<void>;
  /** All or nothing. Fails if a text is missing or a digest is wrong. Then the last complete version stays. */
  commit(update: ContextUpdate): Promise<ContextOutcome>;
  confirm(check: ContextCheck): Promise<ContextHead | null>;
}

/** What the phone page and the assistant read. */
export interface ContextReader {
  projects(): Promise<{ head: ContextHead; title: string }[]>;
  /** Null when that version is gone, also because the copy was revoked. */
  manifest(projectId: string, version: ContextVersion): Promise<ContextSnapshot | null>;
  text(projectId: string, version: ContextVersion, id: string): Promise<string | null>;
}

export interface RequestDesk {
  submit(request: PhoneRequest): Promise<Admission>;
  messages(projectId: string, conversationId: string): Promise<ConversationMessage[]>;
  /** "changed": the job is not the one on the screen, or no longer waits. Show it again. */
  approve(approval: TaskApproval): Promise<Admission | "changed">;
}

/** Hub side. `save` must be on disk before it resolves. */
export interface TaskLedger {
  save(receipt: TaskReceipt): Promise<Admission | "refused" | "full">;
  list(sessionId: string): Promise<TaskReceipt[]>;
  saveDraft(draft: HandbackDraft): Promise<"saved" | "refused">;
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
const MAX_TEXT_BYTES = 12 * 1024 * 1024;
const MAX_ITEMS = 10_000;
/** Together these keep every handback under the 1 MB that one request may have: 100 x 8,000 + 190,000 and its frame. */
export const MAX_TASKS = 100;
export const MAX_TASK_BYTES = 8_000;
export const MAX_DRAFT_BYTES = 190_000;
export const MAX_HANDBACK_BYTES = 1_000_000;
/** A task holds its scope twice, the second time in its grant. So a prepared task always has room for its later states. */
const MAX_SCOPE_BYTES = 2_600;
const MAX_NOTE_BYTES = 2_000;
const jsonBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;
const itemId = { history: /^record-[0-9a-f]{64}$/, current: /^current$/, note: /^note-[0-9a-f]{64}$/ };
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

function contextItem(value: unknown): ContextItem {
  const { kind, id, bytes, sha256, cuts, links, record } = fields(value, "kind id bytes sha256 cuts links record", "item");
  need(kind === "history" || kind === "current" || kind === "note", "item kind");
  need(typeof id === "string" && itemId[kind].test(id), "item ID");
  need(isCount(bytes, 0) && bytes <= MAX_TEXT_BYTES && isSha(sha256) && isCount(cuts, 0), "item");
  const named = list(links, MAX_ITEMS, "item links", (v) => {
    need(typeof v === "string" && itemId.history.test(v), "item link");
    return v;
  });
  need((record !== null) === (kind === "history"), "item record");
  if (record === null) return { kind, id, bytes, sha256, cuts, links: named, record };
  const { date, significance, superseded } = fields(record, "date significance superseded", "record");
  need(typeof date === "string" && /^\d{4}(-\d\d(-\d\d)?)?$/.test(date) && typeof superseded === "boolean", "record");
  need(significance === "major" || significance === "standard" || significance === "minor" || significance === "", "record");
  return { kind, id, bytes, sha256, cuts, links: named, record: { date, significance, superseded } };
}

function omissions(value: unknown): ContextOmission[] {
  const all = list(value, 20, "omissions", (v): ContextOmission => {
    const { kind, reason, count } = fields(v, "kind reason count", "omission");
    need(kind === "history" || kind === "current" || kind === "notes", "omission kind");
    need(reason === "too-large" || reason === "link" || reason === "not-text" || reason === "secret-like", "omission reason");
    need(isCount(count, 1), "omission count");
    return { kind, reason, count };
  });
  need(new Set(all.map((o) => `${o.kind} ${o.reason}`)).size === all.length, "omissions");
  return all;
}

/** Does not check digests, because the page has no synchronous hash. The receiver compares contextDigest() and textDigest(). */
export function parseContextUpdate(value: unknown): ContextUpdate {
  const snapshot = (value as Fields | null)?.kind === "snapshot";
  const u = fields(value, `protocol projectId base seq kind${snapshot ? " title digest items edges leftOut" : ""}`, "update");
  need(u.protocol === HUB_PILOT && (snapshot || u.kind === "revoke") && isId(u.projectId), "update");
  const base = u.base === null ? null : version(u.base);
  need(isCount(u.seq, 1) && u.seq === (base?.seq ?? 0) + 1, "update order");
  const change = { protocol: HUB_PILOT, projectId: u.projectId, base, seq: u.seq } as const;
  if (!snapshot) return { ...change, kind: "revoke" };
  need(isText(u.title, 200) && isProjected(u.title, []) && isSha(u.digest), "snapshot");
  const items = list(u.items, MAX_ITEMS, "items", contextItem);
  const ids = new Set(items.map((i) => i.id));
  need(ids.size === items.length && items.every((i) => i.links.every((l) => ids.has(l))), "item list");
  const edges = list(u.edges, MAX_ITEMS, "edges", (v) => {
    const { from, to } = fields(v, "from to", "edge");
    need([from, to].every((id) => typeof id === "string" && itemId.note.test(id) && ids.has(id)), "edge");
    return { from: from as string, to: to as string };
  });
  return { ...change, kind: "snapshot", title: u.title, digest: u.digest, items, edges, leftOut: omissions(u.leftOut) };
}

export function parseContextCheck(value: unknown): ContextCheck {
  const c = fields(value, "protocol projectId version after held", "check");
  need(c.protocol === HUB_PILOT && isId(c.projectId) && isCount(c.after, 1), "check");
  return { protocol: HUB_PILOT, projectId: c.projectId, version: version(c.version), after: c.after, held: omissions(c.held) };
}

export function parsePhoneRequest(value: unknown): PhoneRequest {
  const r = fields(value, "protocol requestId projectId conversationId text seen", "request");
  need(r.protocol === HUB_PILOT && isId(r.requestId) && isId(r.projectId) && isId(r.conversationId) && validText(r.text), "request");
  const { requestId, projectId, conversationId, text } = r as unknown as PhoneRequest;
  return { protocol: HUB_PILOT, requestId, projectId, conversationId, text, seen: r.seen === null ? null : version(r.seen) };
}

const SCOPE = "taskId sessionId projectId requestId host script resources";
const slurmName = (v: unknown): v is string | null => v === null || (typeof v === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(v));

function scope(value: Fields): ComputeScope {
  const { taskId, sessionId, projectId, requestId, host } = value;
  need(isId(taskId) && isId(sessionId) && isId(projectId) && isId(requestId), "scope");
  need(typeof host === "string" && hostAlias.test(host), "host");
  const s = fields(value.script, "path sha256 args", "script");
  need(isText(s.path, 1000) && isSha(s.sha256), "script");
  const args = list(s.args, 50, "script arguments", (v) => {
    need(typeof v === "string" && !/[\x00-\x1f\x7f]/.test(v), "script argument");
    return v;
  });
  const r = fields(value.resources, "partition account qos jobs nodes cpus gpus memoryGb minutes", "resources");
  const { partition, account, qos, jobs, nodes, cpus, gpus, memoryGb, minutes } = r;
  need(slurmName(partition) && slurmName(account) && slurmName(qos), "resources");
  need(isCount(jobs, 1) && isCount(nodes, 1) && isCount(cpus, 1) && isCount(gpus, 0) && isCount(memoryGb, 1) && isCount(minutes, 1), "resources");
  const result = {
    taskId, sessionId, projectId, requestId, host, script: { path: s.path, sha256: s.sha256, args },
    resources: { partition, account, qos, jobs, nodes, cpus, gpus, memoryGb, minutes },
  };
  need(jsonBytes(result) <= MAX_SCOPE_BYTES, "scope size");
  return result;
}

export function parseTaskApproval(value: unknown): TaskApproval {
  const a = fields(value, "protocol approvalId scope", "approval");
  need(a.protocol === HUB_PILOT && isId(a.approvalId), "approval");
  return { protocol: HUB_PILOT, approvalId: a.approvalId, scope: scope(fields(a.scope, SCOPE, "scope")) };
}

/** Checks the shape only. advanceTask() compares it with the grant that the server stored. */
function grantOf(value: unknown): ComputeGrant {
  const g = fields(value, "scope basis grantedAt", "grant");
  need(isCount(g.grantedAt, 0), "grant");
  const user = (g.basis as Fields | null)?.kind === "user";
  const b = fields(g.basis, user ? "kind phoneId approvalId" : "kind policyId sha256", "grant basis");
  const covered = scope(fields(g.scope, SCOPE, "scope"));
  if (user) {
    need(isId(b.phoneId) && isId(b.approvalId), "grant basis");
    return { scope: covered, basis: { kind: "user", phoneId: b.phoneId, approvalId: b.approvalId }, grantedAt: g.grantedAt };
  }
  need(b.kind === "policy" && typeof b.policyId === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/.test(b.policyId) && isSha(b.sha256), "grant basis");
  return { scope: covered, basis: { kind: "policy", policyId: b.policyId, sha256: b.sha256 }, grantedAt: g.grantedAt };
}

export function parseTaskReceipt(value: unknown): TaskReceipt {
  const t = fields(value, `protocol revision state grant jobId outcome note ${SCOPE}`, "task");
  need(t.protocol === HUB_PILOT && isCount(t.revision, 1), "task");
  need(typeof t.state === "string" && Object.hasOwn(NEXT, t.state), "task state");
  const state = t.state as TaskState;
  const { jobId, outcome, note } = t;
  const mine = scope(t);
  const grant = t.grant === null ? null : grantOf(t.grant);
  need(grant === null || same(grant.scope, mine), "grant for this task");
  need(state === "not-submitted" || (grant !== null) === (state !== "prepared"), "grant for this state");
  need(jobId === null || (typeof jobId === "string" && /^[A-Za-z0-9_.+-]{1,64}$/.test(jobId)), "job ID");
  need((jobId !== null) === (state === "submitted" || state === "finished"), "job ID for this state");
  need(outcome === null || outcome === "succeeded" || outcome === "failed" || outcome === "cancelled", "task outcome");
  need((outcome !== null) === (state === "finished"), "task outcome for this state");
  need(note === null || (isText(note, MAX_NOTE_BYTES) && jsonBytes(note) <= MAX_NOTE_BYTES), "task note");
  need(note !== null || state !== "not-submitted", "task without a note");
  const task = { protocol: HUB_PILOT, ...mine, revision: t.revision, state, grant, jobId, outcome, note } as const;
  need(jsonBytes(task) <= MAX_TASK_BYTES, "task size");
  return task;
}

const REPORT = "summary findings outstanding";
function report(h: Fields): Pick<HandbackDraft, "summary" | "findings" | "outstanding"> {
  const { summary } = h;
  need(isText(summary, 20_000), "summary");
  const findings = list(h.findings, 500, "findings", (v): ReportedFinding => {
    const { text, taskId, evidence } = fields(v, "text taskId evidence", "finding");
    need(isText(text, 20_000) && (taskId === null || isId(taskId)), "finding");
    return { text, taskId, evidence: list(evidence, 50, "evidence", textItem) };
  });
  return { summary, findings, outstanding: list(h.outstanding, 500, "outstanding", textItem) };
}

export function parseHandbackDraft(value: unknown): HandbackDraft {
  const d = fields(value, `protocol sessionId ${REPORT}`, "draft");
  need(d.protocol === HUB_PILOT && isId(d.sessionId), "draft");
  const draft = { protocol: HUB_PILOT, sessionId: d.sessionId, ...report(d) } as const;
  need(jsonBytes(draft) <= MAX_DRAFT_BYTES, "draft size");
  return draft;
}

export function parseHandback(value: unknown): Handback {
  const h = fields(value, `protocol sessionId projectId conversationId context tasks ${REPORT}`, "handback");
  need(h.protocol === HUB_PILOT && isId(h.sessionId) && isId(h.projectId) && isId(h.conversationId), "handback");
  const { sessionId, projectId, conversationId } = h;
  const context = version(h.context);
  need(context.digest !== REVOKED, "handback context");
  const tasks = list(h.tasks, MAX_TASKS, "tasks", parseTaskReceipt);
  const ids = new Set(tasks.map((t) => t.taskId));
  need(ids.size === tasks.length && tasks.every((t) => t.sessionId === sessionId && t.projectId === projectId), "handback tasks");
  // Nobody may still be waiting for an SSH reply. Record it as uncertain first.
  need(tasks.every((t) => t.state !== "submitting"), "handback with a submission in progress");
  const { summary, findings, outstanding } = report(h);
  need(findings.every((f) => f.taskId === null || ids.has(f.taskId)), "finding for another task");
  const handback = { protocol: HUB_PILOT, sessionId, projectId, conversationId, context, summary, tasks, findings, outstanding } as const;
  need(jsonBytes(handback) <= MAX_HANDBACK_BYTES, "handback size");
  return handback;
}
function textItem(value: unknown): string {
  need(isText(value, 4000), "text");
  return value;
}
