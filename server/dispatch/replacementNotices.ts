import type { AgentView, Snapshot } from "../../shared/types.ts";
import { noticeReply, type Batch, type WorkerEvent } from "../health.ts";
import { livePaneOf } from "../snapshot.ts";

interface Finish {
  event: WorkerEvent;
  pane: string;
  session: string;
  workstream: string;
  coordinator: string;
  idea?: string | null;
  observed: number;
}

interface Replacement extends Finish {
  started: number;
  deadline: number;
  exit?: number;
  prompted?: { at: number; id: string; session: string };
  failed?: boolean;
  retiredBy?: string;
  sawWorking?: boolean;
  pending?: WorkerEvent;
}

function session(a: AgentView): string | undefined {
  if (a.sessionUnknown || a.stopped) return;
  const id = a.session?.id;
  if (id && id === a.herdr?.agentSession) return id;
}

/** Proof for one planned stop. A restart clears pending notices just like other in-memory batches. */
export class ReplacementNotices {
  private readonly finishes = new Map<string, Finish>();
  private readonly submitted = new WeakSet<WorkerEvent>();
  private readonly replacements = new Map<string, Replacement>();

  delivered(events: readonly WorkerEvent[], tails: ReadonlyMap<string | WorkerEvent, string>, auth: ReadonlyMap<WorkerEvent, unknown>): void {
    // A fallback directing the coordinator to read the pane is insufficient once the pane is reused.
    for (const e of events) {
      if (e.kind === "finished" && !auth.has(e) && noticeReply(tails.get(e) ?? tails.get(e.ref) ?? "").reply) this.submitted.add(e);
    }
  }

  assigned(id: string): void {
    this.finishes.delete(id);
    this.failed(id);
  }

  /** Only the actual assignment retiring its own stopped twin may clear the old idea. */
  retired(old: AgentView, nextId: string, ws: string, pane: string): void {
    const r = this.replacements.get(old.id);
    if (r && r.workstream === ws && r.pane === pane && old.ideaId === r.idea &&
        old.stopped && old.stopped.stoppedAt === r.exit && old.stopped.agentSession === r.session) r.retiredBy = nextId;
  }

  failed(id: string): void {
    const r = this.replacements.get(id);
    if (r) r.failed = true;
  }

  /** Start before sending /exit. Background reconciliation may observe the exit before reset returns. */
  begin(id: string, pane: string, oldSession: string, ws: string, lastTask: number, started: number) {
    const f = this.finishes.get(id);
    this.finishes.delete(id);
    if (!f || !this.submitted.has(f.event) || f.workstream !== ws || f.pane !== pane ||
        f.session !== oldSession || !(lastTask < f.observed && f.observed <= started) || this.replacements.has(id)) return;
    const attempt: Replacement = { ...f, started, deadline: performance.now() + 30_000 };
    this.replacements.set(id, attempt);
    return {
      exited: (exit: number | null, observed: number) => {
        if (exit === null || exit < started || exit > observed) attempt.failed = true;
        else attempt.exit = exit;
      },
      prompted: (next: AgentView, at: number) => {
        const sid = session(next);
        if (!next.id || next.id === id || !sid || sid === oldSession || livePaneOf(next) !== pane ||
            attempt.exit === undefined || at < attempt.exit) attempt.failed = true;
        else attempt.prompted = { at, id: next.id, session: sid };
      },
    };
  }

  /** A late pre-prompt poll cannot disprove a later assignment. Idle startup is not success. */
  private check(s: Snapshot, r: Replacement, old: AgentView | undefined, now: number) {
    if (r.failed || now - r.started >= 30_000 || performance.now() >= r.deadline) return "alert";
    if (now < (r.prompted?.at ?? r.exit ?? r.started)) return "wait";
    const retired = r.retiredBy && old?.ideaId == null && (!r.prompted || r.prompted.id === r.retiredBy);
    if (!old || old.sessionUnknown || (!retired && old.ideaId !== r.idea) ||
        s.workstreams?.find(w => w.id === r.workstream)?.coordinatorId !== r.coordinator) return "alert";
    if (!old.stopped) {
      return r.exit === undefined && session(old) === r.session && livePaneOf(old) === r.pane &&
        (old.status === "idle" || old.status === "done") ? "wait" : "alert";
    }
    const stopped = old.stopped;
    if (stopped.paneId !== r.pane || stopped.agentSession !== r.session || stopped.stoppedAt < r.started ||
        (r.exit !== undefined && stopped.stoppedAt !== r.exit)) return "alert";
    if (!r.prompted) return "wait";
    const matches = s.agents.filter(a => livePaneOf(a) === r.pane);
    const next = matches.length === 1 ? matches[0] : undefined;
    if (old.dispatch || !next?.dispatch || next.id !== r.prompted.id || session(next) !== r.prompted.session) return "alert";
    if (retired && next.ideaId !== r.idea) return "alert";
    if (next.status === "working") {
      r.sawWorking = true;
      return "confirmed";
    }
    if (r.sawWorking && (next.status === "idle" || next.status === "done")) return "confirmed";
    return next.status === "idle" ? "wait" : "alert";
  }

  /** Filter only the outgoing wake. The caller retains all events for dispatch, review and health. */
  observe(s: Snapshot, fresh: Map<string, WorkerEvent[]>, now: number,
          authFailure: (ws: string, event: WorkerEvent) => boolean, held: Batch): Set<WorkerEvent> {
    const skip = new Set<WorkerEvent>();
    if (!fresh.size && !this.finishes.size && !this.replacements.size) return skip;
    const byId = new Map(s.agents.map(a => [a.id, a]));
    const coordinator = (ws: string) => s.workstreams?.find(w => w.id === ws)?.coordinatorId;
    for (const [id, f] of this.finishes) {
      const a = byId.get(id);
      if (!a?.dispatch || a.task?.text || session(a) !== f.session || livePaneOf(a) !== f.pane || (a.status !== "done" && a.status !== "idle") ||
          a.ideaId !== f.idea || coordinator(f.workstream) !== f.coordinator) this.finishes.delete(id);
    }
    for (const [ws, events] of fresh) {
      for (const e of events) {
        if (e.kind === "finished") {
          const matches = s.agents.filter(worker => livePaneOf(worker) === e.ref);
          const a = matches.length === 1 ? matches[0] : undefined;
          const sid = a && session(a);
          const coord = coordinator(ws);
          if (a?.id && a.dispatch && sid && coord && a.status === e.status && !a.task?.text) {
            this.finishes.set(a.id, { event: e, pane: e.ref, session: sid, workstream: ws,
              coordinator: coord, idea: a.ideaId, observed: now });
          }
        } else if (e.kind === "stopped" && e.agentId) {
          const r = this.replacements.get(e.agentId);
          if (!r) continue;
          if (r.pending || r.workstream !== ws || e.status !== "stopped") r.failed = true;
          else r.pending = e;
        }
      }
    }
    for (const [id, r] of this.replacements) {
      const old = byId.get(id);
      const e = r.pending;
      const decision = e && authFailure(r.workstream, e) ? "alert" : this.check(s, r, old, now);
      if (e) {
        const isFresh = fresh.get(r.workstream)?.includes(e);
        if (decision !== "alert") skip.add(e);
        else if (!isFresh) {
          // The original event already ran bookkeeping. Requeue only its notification, using
          // the stopped record key rather than a pane another session may now own.
          const batch = held.get(r.workstream) ?? { since: now, events: [] };
          batch.events.push({ ...e, ref: old?.stopped ? old.key : id });
          held.set(r.workstream, batch);
        }
      }
      if (decision === "alert" || (e && decision === "confirmed")) this.replacements.delete(id);
    }
    return skip;
  }
}
