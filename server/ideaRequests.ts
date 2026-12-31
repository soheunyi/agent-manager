import { agyId, agyPeer } from "./agyIdea.ts";
import { claudeHost } from "./claudeIdea.ts";
import { createHash } from "node:crypto";
import { boundToRoot, mapAllowed, mapCommand, type ideaMapRequests } from "./ideaMapRequests.ts";
import type { workerDecisions } from "./workerDecisions.ts";
import { tokenMatches } from "./auth.ts";
import { prepareIdeaProof, type IdeaBinding, type VerifiedIntent } from "./ideaCaller.ts";
import { ideaScope, LOCAL_PROTOCOL, type Attempt, type DeliveryTarget, type ExecutionStore } from "./executionStore.ts";
import { completion, type Completion } from "./resultRouting.ts";
import { WORKER_KINDS, type WorkerKind } from "./dispatch/decide.ts";

type Job = { idea: string; label: string; brief: string; followUp?: string; kind?: WorkerKind;
  model?: string; tier?: "light" | "heavy"; tierReason?: string };
export type ReviewCommand = { pr: number; head: string; key: string } & (
  | { op: "review-plan"; depth: "light" | "full"; tier: "light" | "heavy" }
  | { op: "dispute" | "merge-request" | "deployment-request" });
type Operation = ReviewCommand | { op: "map"; key: string } | { op: "dispatch"; key: string; job: Job; mode: Completion } |
  { op: "answer"; key: string; fingerprint: string; choice: number } |
  { op: "status"; key: string } | { op: "cancel"; key: string };

export type WorkerOpAvailability = "ready" | "herdr-disconnected" | "unavailable";
type WorkerOp = "dispatch" | "answer" | "status" | "cancel";

export interface RequestHost {
  lookup(thread: string): IdeaBinding | null;
  store: ExecutionStore;
  codex?: "off" | "fresh" | "resume";
  review?(b:IdeaBinding, command:ReviewCommand, current:()=>boolean):Promise<object>;
  map?: ReturnType<typeof ideaMapRequests>;
  // Only a provider with atomic, request-bound decisions opts in.
  decisions?: ReturnType<typeof workerDecisions>;
  local: {
    submit(owner: DeliveryTarget, key: string, input: Job, mode: Completion): Attempt;
    cancel(owner: DeliveryTarget, attemptId: string): Attempt;
  };
  /** Separates non-worker map/ledger ops from live-Herdr worker execution. */
  workersAvailable?(ws: string, op: WorkerOp): WorkerOpAvailability;
  // Signal only. The workstream scheduler drains durable records.
  schedule(ws: string): void;
  // Only the native owner receives the reply. Never return it to the HTTP caller.
  reply(intent: VerifiedIntent, output: object, current: () => boolean): Promise<boolean>;
  issue(reason: "unconfirmed-proof" | "unconfirmed-reply" | "scheduler-error"): void;
}

export type MapOnlyRequestHost = Omit<RequestHost, "store" | "local"> & {
  store?: undefined;
  local?: undefined;
  map: ReturnType<typeof ideaMapRequests>;
  workersAvailable(ws: string, op: WorkerOp): "unavailable";
};

type AnyRequestHost = RequestHost | MapOnlyRequestHost;

function requireInput(ok: unknown): asserts ok {
  if (!ok) throw new TypeError("Invalid Idea request");
}
function line(s: unknown, n: number): s is string {
  return typeof s === "string" && !!s.trim() && s.length <= n && !/[\x00-\x1f\x7f]/.test(s);
}
function parse(raw: string, idea: string): Operation {
  requireInput(Buffer.byteLength(raw) <= 16384);
  const r = JSON.parse(raw);
  // Require a single canonical interpretation, including duplicate object keys.
  requireInput(r && typeof r === "object" && !Array.isArray(r) &&
    JSON.stringify(r).replaceAll("'", "\\u0027") === raw);
  const { op, key } = r;
  if (["propose-child","record-finding","propose-status","propose-idea","move-proposal"].includes(op))
    return { op: "map", key: mapCommand(raw).key };
  requireInput(line(key, 96) && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key));
  if (op === "review-plan" || op === "dispute" || op === "merge-request" || op === "deployment-request") {
    requireInput(Object.keys(r).length===(op==="review-plan"?6:4) && Number.isSafeInteger(r.pr) && r.pr > 0 &&
      typeof r.head==="string" && /^[a-f0-9]{40}$/.test(r.head));
    if (op === "review-plan") {
      requireInput(["light","full"].includes(r.depth) && ["light","heavy"].includes(r.tier));
      return {op,key,pr:r.pr,head:r.head,depth:r.depth,tier:r.tier};
    }
    return {op,key,pr:r.pr,head:r.head};
  }
  if (op === "status" || op === "cancel") {
    requireInput(Object.keys(r).length === 2);
    return { op, key };
  }
  if (op === "answer") {
    const { fingerprint, choice } = r;
    requireInput(Object.keys(r).length === 4 && typeof fingerprint === "string" &&
      /^[a-f0-9]{64}$/.test(fingerprint) && Number.isSafeInteger(choice) && choice >= 1);
    return { op, key, fingerprint, choice };
  }
  const permitted = ["op","key","brief","label","kind","model","tier","tierReason","completion","followUp"];
  requireInput(op === "dispatch" && Object.keys(r).every(k => permitted.includes(k)));
  const { brief, label, kind, model, tier, tierReason, followUp } = r;
  requireInput(line(label, 40) && typeof brief === "string" && !!brief.trim() &&
    !/[\x00-\x08\x0b-\x1f\x7f]/.test(brief) && !/(?:review|fix)-pr-/i.test(label + "\n" + brief));
  requireInput(kind === undefined || WORKER_KINDS.includes(kind));
  requireInput(model === undefined || (kind && line(model, 128) && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(model)));
  requireInput(tier === undefined || tier === "light" || tier === "heavy");
  requireInput(tierReason === undefined && tier !== "heavy" || line(tierReason, 300));
  requireInput(followUp === undefined || (line(followUp, 36) && /^att_[0-9a-f]{32}$/.test(followUp)));
  const mode = completion(r) ?? "individual";
  if (typeof mode === "object") requireInput(Object.keys(r.completion).length === 2 && line(mode.batch, 128));
  return { op, key, job: { idea, label, brief, kind, model, tier, tierReason, followUp }, mode };
}

// Main can only suggest an Idea or move a waiting one. Every other request belongs to an Idea chat.
const allowedFor = (r: Operation, raw: string, b: IdeaBinding) =>
  r.op === "map" ? mapAllowed(raw, b) : !boundToRoot(b);

const scopedKey = (idea: string, key: string) =>
  "idea-" + createHash("sha256").update(JSON.stringify([idea, key])).digest("hex");

function current(host: AnyRequestHost, b: IdeaBinding) {
  const live = host.lookup(b.threadId);
  return !!live && live.agent === b.agent && live.workstream === b.workstream && live.generation === b.generation &&
    live.idea === b.idea && live.threadId === b.threadId;
}

const HERDR_DISCONNECTED_ERROR = "Herdr is disconnected; worker dispatch is unavailable until Herdr reconnects.";

function workerOpAvailability(host: AnyRequestHost, ws: string, op: WorkerOp): WorkerOpAvailability {
  if (host.workersAvailable) return host.workersAvailable(ws, op);
  return host.store && host.local ? "ready" : "unavailable";
}

async function execute(host: AnyRequestHost, intent: VerifiedIntent) {
  const { binding: b, raw } = intent;
  const r = parse(raw, b.idea);
  requireInput(allowedFor(r, raw, b));
  const key = scopedKey(b.idea, r.key);
  const scope = ideaScope(b.idea);
  const owner = { workstream: b.workstream, agent: b.agent, generation: b.generation, scope };
  requireInput(current(host, b));
  if ("pr" in r) {
    requireInput(host.review);
    return host.review(b,r,()=>current(host,b));
  }
  if (r.op === "map") {
    requireInput(host.map);
    return host.map.record(intent);
  }
  const availability = workerOpAvailability(host, b.workstream, r.op);
  if (availability === "herdr-disconnected") {
    return { op: r.op, key: r.key, error: HERDR_DISCONNECTED_ERROR };
  }
  requireInput(availability === "ready" && host.store && host.local);
  const store = host.store;
  const local = host.local;
  let attempt: Attempt;
  if (r.op === "dispatch") {
    if (r.job.followUp) {
      const previous = store.getAttempt(r.job.followUp);
      requireInput(previous?.worker?.assignment && typeof previous.result?.result === "string");
      const task = store.getTask(previous.taskId);
      requireInput(task && task.workstream === owner.workstream && task.scope === scope &&
        task.payload && typeof task.payload === "object" && !Array.isArray(task.payload) &&
        task.payload.protocol === LOCAL_PROTOCOL && task.payload.agent === owner.agent &&
        task.payload.generation === owner.generation);
    }
    attempt = local.submit(owner, key, r.job, r.mode);
  } else {
    const task = store.getTaskByKey(b.workstream, key);
    if (!task && r.op === "status") return { op: r.op, key: r.key, state: "not-found" };
    requireInput(task && task.scope === scope && task.payload && typeof task.payload === "object" &&
      !Array.isArray(task.payload) && task.payload.protocol === LOCAL_PROTOCOL);
    const attempts = store.listAttempts(task.taskId);
    if (r.op === "status" && attempts.length === 0)
      return { op: r.op, key: r.key, state: "not-queued" };
    const existing = attempts[0];
    requireInput(existing && attempts.length === 1);
    if (r.op !== "cancel" && host.decisions && existing.state === "running" &&
        task.payload.agent === b.agent && task.payload.generation === b.generation) {
      const route = host.decisions.route(existing.attemptId);
      if (route.to === "idea") {
        const { request, fingerprint, owner: expected } = route;
        requireInput(expected.agent === owner.agent && expected.generation === owner.generation &&
          expected.scope === owner.scope && expected.workstream === owner.workstream &&
          request.attemptId === existing.attemptId && current(host, b));
        // The fingerprint covers the exact ordered options, owner, assignment
        // and user directive. No provider IDs or terminal text in commands.
        if (r.op === "status") return { op: r.op, key: r.key, attempt: existing.attemptId,
          state: existing.state, result: null, reason: existing.reason,
          decision: { kind: request.kind, fingerprint, prompt: request.prompt,
            options: request.options.map((option, i) => ({ choice: i + 1, label: option.label })) } };
        const option = request.options[r.choice - 1];
        requireInput(option && fingerprint === r.fingerprint);
        const outcome = await host.decisions.answer(owner, existing.attemptId, fingerprint, option.id);
        return { op: r.op, key: r.key, attempt: existing.attemptId, outcome };
      }
      if (route.to === "reconcile" && r.op === "status")
        return { op: r.op, key: r.key, attempt: existing.attemptId, state: existing.state,
          result: null, reason: existing.reason, decisionState: route.state };
    }
    requireInput(r.op !== "answer");
    attempt = r.op === "cancel" ? local.cancel(owner, existing.attemptId) : existing;
  }
  if (r.op !== "status") {
    try { host.schedule(b.workstream); } catch { host.issue("scheduler-error"); }
  }
  return { op: r.op, key: r.key, attempt: attempt.attemptId, state: attempt.state,
    ...(r.op === "status" ? { result: attempt.result?.result ?? null, reason: attempt.reason } : {}) };
}

type ProofRead = Parameters<typeof prepareIdeaProof>[3];
export class IdeaRequests {
  private readonly hooks = new Map<string,(input:unknown)=>boolean>();
  async confirm(socket:import("node:net").Socket,thread:unknown,input:unknown) {
    if(typeof thread!=="string" || !agyId(thread))return false;
    const accept=this.hooks.get(thread);
    return !!accept && await agyPeer(socket) && this.hooks.get(thread)===accept && accept(input);
  }
  private readonly pending = new Set<string>();
  private readonly host: AnyRequestHost;
  private readonly read?: ProofRead;
  constructor(host: AnyRequestHost, read?: ProofRead) { this.host = host; this.read = read; }

  // Only a trusted loopback HTTP server passes its configured token. A valid
  // header can start verification. It can neither start a job nor read a result.
  async receive(token: string, auth: string | undefined, body: Record<string, unknown>) {
    if (!tokenMatches("Bearer " + token, auth) || !token) return { status: 401, error: "unauthorized" } as const;
    const { thread, raw } = body;
    if (Object.keys(body).length !== 2 || !line(thread, 128) || typeof raw !== "string")
      return { status: 400, error: "invalid request" } as const;
    if (this.pending.size >= 16 || this.pending.has(thread)) return { status: 409, error: "busy" } as const;
    this.pending.add(thread);
    try {
      const b = this.host.lookup(thread);
      requireInput(b);
      const command = parse(raw, b.idea);
      requireInput(allowedFor(command, raw, b));
      if ("pr" in command) requireInput(this.host.review);
      if (claudeHost(thread) || agyId(thread)) {
        requireInput(["dispatch", "status", "cancel", "review-plan", "map"].includes(command.op));
      }
      if (command.op === "dispatch" || command.op === "answer" || command.op === "status" || command.op === "cancel") {
        const availability = workerOpAvailability(this.host, b.workstream, command.op);
        if (availability !== "ready") {
          this.pending.delete(thread);
          return {
            status: 409,
            error: availability === "herdr-disconnected" ? HERDR_DISCONNECTED_ERROR : "direct workers unavailable",
          } as const;
        }
      }
      if (command.op === "dispatch" && command.job.kind === "codex" && this.host.codex &&
          (this.host.codex === "off" || (this.host.codex === "fresh" && command.job.followUp))) {
        this.pending.delete(thread);
        if (this.host.codex === "fresh") return { status:409, error:"Codex workers accept fresh jobs only." } as const;
        return { status:409, error:"Codex workers are disabled and require verified account bindings. This trial supports claude and agy." } as const;
      }
      const proof = await prepareIdeaProof(thread, raw, id => this.host.lookup(id), this.read);
      // The helper must return before its command is visible. Never await
      // confirmation from within the HTTP request that supplies the challenge.
      if(agyId(thread))this.hooks.set(thread,proof.acceptHook);
      const settled = this.consume(proof).finally(() => {
        this.hooks.delete(thread);
        this.pending.delete(thread);
      });
      // Logging failures must not become unhandled asynchronous rejections.
      void settled.catch(() => console.error("Idea request diagnostics unavailable"));
      return { status: 202, marker: proof.marker, settled } as const;
    } catch {
      this.pending.delete(thread);
      return { status: 403, error: "unverified or invalid request" } as const;
    }
  }

  private async consume(proof: Awaited<ReturnType<typeof prepareIdeaProof>>) {
    const host = this.host;
    let intent: VerifiedIntent | null = null;
    try {
      for (const delay of [100, 250, 500, 1000, 2000, 4000, 5000]) {
        await new Promise(resolve => setTimeout(resolve, delay));
        intent = await proof.verify();
        if (intent) break;
      }
    } catch { /* stop at the first uncertain read */ }
    if (!intent) return host.issue("unconfirmed-proof");
    const b = intent.binding;
    let output: object;
    try { output = await execute(host, intent); }
    catch {
      const request = JSON.parse(intent.raw);
      output = host.codex === "resume" && request.op === "dispatch" && request.followUp
        ? { error: "Follow-up not confirmed. Check the original job status. Can you confirm the same task label and latest completed attempt before retrying?" }
        : boundToRoot(b)
        ? { error: "Request not confirmed. Check the map before repeating the identical request with the same key. Never use a new key for it." }
        : { error: "Request not confirmed. Check status by the original key before retrying." };
    }
    try {
      const proof = intent;
      const recipient = () => current(host, b) ||
        ("recorded" in output && output.recorded === "proposal" && host.map?.pendingReceipt(proof) === true);
      if (recipient() && await host.reply(intent, output, recipient) === true) return;
    } catch { /* do not retry an uncertain append */ }
    host.issue("unconfirmed-reply");
  }
}

// The endpoint has no result-reading variant. A marker only binds the command
// being verified. Keep its server-side promise out of the HTTP response.
export async function ideaWorkerRequest(service: IdeaRequests | undefined, token: string,
    authorization: string | undefined, body: Record<string, unknown>) {
  if (!token || !tokenMatches("Bearer " + token, authorization))
    return { status: 401, body: { error: "unauthorized" } };
  if (!service) return { status: 409, body: { error: "direct workers unavailable" } };
  const answer = await service.receive(token, authorization, body);
  return { status: answer.status,
    body: answer.status === 202 ? { marker: answer.marker } : { error: answer.error } };
}
