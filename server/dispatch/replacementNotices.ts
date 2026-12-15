import type { AgentView, Snapshot } from "../../shared/types.ts";
import { noticeReply, type WorkerEvent } from "../health.ts";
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

function session(a: AgentView): string | undefined {
  if (a.sessionUnknown || a.stopped) return;
  const id = a.session?.id;
  if (id && id === a.herdr?.agentSession) return id;
}

/** Proof for one planned stop. Losing any in-memory evidence restores ordinary notifications. */
export class ReplacementNotices {
  private readonly finishes = new Map<string, Finish>();
  private readonly submitted = new WeakSet<WorkerEvent>();
  private readonly replacements = new Map<string, Finish & { exit: number; nextId: string; nextSession: string }>();

  delivered(events: readonly WorkerEvent[], tails: ReadonlyMap<string, string>, auth: ReadonlyMap<WorkerEvent, unknown>): void {
    // A fallback directing the coordinator to read the pane is insufficient once the pane is reused.
    for (const e of events) {
      if (e.kind === "finished" && !auth.has(e) && noticeReply(tails.get(e.ref) ?? "").reply) this.submitted.add(e);
    }
  }

  assigned(id: string): void {
    this.finishes.delete(id);
    this.replacements.delete(id);
  }

  /** Called only after an intentional exit updated exactly the old registry row. */
  exited(id: string, pane: string, oldSession: string, ws: string, lastTask: number, exit: number) {
    const f = this.finishes.get(id);
    this.finishes.delete(id);
    if (!f || !this.submitted.has(f.event) || f.workstream !== ws || f.pane !== pane ||
        f.session !== oldSession || !(lastTask < f.observed && f.observed <= exit)) return;
    return (next: AgentView) => {
      const nextSession = session(next);
      if (!next.id || next.id === id || !nextSession || nextSession === oldSession || livePaneOf(next) !== pane) return;
      this.replacements.set(id, { ...f, exit, nextId: next.id, nextSession });
    };
  }

  /** Filter only the outgoing wake. The caller retains all events for dispatch, review and health. */
  observe(s: Snapshot, fresh: Map<string, WorkerEvent[]>, now: number,
          authFailure: (ws: string, event: WorkerEvent) => boolean): Set<WorkerEvent> {
    const skip = new Set<WorkerEvent>();
    if (!fresh.size && !this.finishes.size && !this.replacements.size) return skip;
    const byId = new Map(s.agents.map(a => [a.id, a]));
    const coordinator = (ws: string) => s.workstreams?.find(w => w.id === ws)?.coordinatorId;
    for (const [id, f] of this.finishes) {
      const a = byId.get(id);
      if (!a?.dispatch || a.task?.text || session(a) !== f.session || livePaneOf(a) !== f.pane || a.status !== f.event.status ||
          a.ideaId !== f.idea || coordinator(f.workstream) !== f.coordinator) this.finishes.delete(id);
    }
    for (const [id, r] of this.replacements) {
      const a = byId.get(id);
      const next = byId.get(r.nextId);
      if (now < r.exit || now - r.exit > 30_000 || !a?.stopped || a.stopped.stoppedAt !== r.exit ||
          a.sessionUnknown || a.stopped.paneId !== r.pane || a.stopped.agentSession !== r.session || a.dispatch || a.ideaId !== r.idea ||
          coordinator(r.workstream) !== r.coordinator || !next?.dispatch || session(next) !== r.nextSession ||
          livePaneOf(next) !== r.pane || next.status !== "working" ||
          s.agents.some(other => other !== next && livePaneOf(other) === r.pane)) this.replacements.delete(id);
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
          this.replacements.delete(e.agentId);
          if (r && r.workstream === ws && e.status === "stopped" && byId.get(e.agentId)?.key === e.ref &&
              !authFailure(ws, e)) skip.add(e);
        }
      }
    }
    return skip;
  }
}
