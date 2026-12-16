// Each fresh transition owns its reply. A held notification is only a reader.
import type { AgentView, Snapshot, WorkstreamView } from "../shared/types.ts";
import { workerChanges, type Batch, type WorkerEvent, type WorkerMemo } from "./health.ts";
import { herdrProduct, livePaneOf } from "./snapshot.ts";
import type { HerdrAgent } from "./herdr.ts";
import { resolveLiveHerdrPaneSession } from "./routerActions.ts";

type Capture = { inspect?(tail: string): Promise<void>; accepts(rows: HerdrAgent[]): boolean; record(tail: string | null): void };
export interface WorkerLifecycleIO {
  current(): Snapshot;
  // Bind the attempt before any asynchronous capture can outlive its worker.
  terminal?(s: Snapshot, ws: string, e: WorkerEvent): Capture | undefined;
  list(): Promise<HerdrAgent[]>;
  read(pane: string): Promise<string>;
  dispatch(s: Snapshot, ws: string, events: WorkerEvent[], now: number, replies: Map<string, string>): Promise<unknown>;
  publish(workstream: string, event: WorkerEvent): Promise<void>;
  blocked(s: Snapshot, ws: WorkstreamView, event: WorkerEvent): Promise<void>;
  error(operation: string, error: unknown): void;
}

function matches(a: AgentView, pane: string, live: HerdrAgent[]) {
  const occupants = live.filter(row => row.pane_id === pane);
  const row = occupants[0];
  if (occupants.length !== 1 || !row || !["idle", "done"].includes(row.agent_status)) return;
  const resolved = resolveLiveHerdrPaneSession(pane, live);
  if (resolved.kind !== a.kind || !resolved.sessionId || resolved.sessionId !== a.session?.id) return;
  return row;
}

export class WorkerLifecycle {
  private memo = new Map<string, WorkerMemo>();
  private readonly replies = new WeakMap<WorkerEvent, Promise<string | null>>();
  private readonly delivering = new Set<string>();
  private readonly io: WorkerLifecycleIO;

  constructor(io: WorkerLifecycleIO) { this.io = io; }

  // A warm assignment can reuse the exact agent, session, label and pane.
  private lastPoll: HerdrAgent[] = [];
  private observedAt = -1;
  private readonly pending = new Map<string, {
    at: number; session: string | null; pane: string; status: string; seq?: number | null; sent: boolean;
  }>();

  /** Trusted restart evidence only. An ordinary pre-existing idle pane is
   * silent. A recovered assignment still requires settled, verified capture. */
  restored(id: string, wsId: string, pane: string) {
    if (this.memo.has(id)) return;
    this.memo.set(id, { status: "assigned", worked: true, told: true, since: 0, wsId,
      label: null, idea: null, ref: pane });
  }

  assigned(id: string): void {
    this.pending.delete(id);
    // Discard the old turn without losing the occupant. A pane can close
    // during prompt delivery, before the next poll or acknowledgment.
    const prior = this.memo.get(id);
    if (prior) this.memo.set(id, { ...prior, status: "assigned", worked: false, told: true });
  }

  beforePrompt(a: AgentView, at: number) {
    const pane = livePaneOf(a);
    if (!pane) return () => {};
    // A fresh CLI can create its first session only after the first prompt.
    // Allow a sessionless idle baseline, never a sessionless result read.
    const rows = this.lastPoll.filter(row => row.pane_id === pane);
    const baseline = a.session ? !a.sessionUnknown && matches(a, pane, this.lastPoll) :
      rows.length === 1 && rows[0]?.agent === a.kind && !rows[0].agent_session?.value &&
        rows[0].agent_status === "idle" && rows[0];
    if (!baseline) return () => {};
    const assignment = { at, session: a.session?.id ?? null, pane, status: baseline.agent_status,
      seq: baseline.completion_seq, sent: false };
    this.pending.set(a.id, assignment);
    return () => { assignment.sent = true; };
  }

  // Seed a missed working edge only with positive evidence from the assigned session.
  // Historical idle/done snapshots on startup and unconfirmed prompts are silent.
  private fastTurns(s: Snapshot, now: number, raw: HerdrAgent[]) {
    for (const [id, pending] of this.pending) {
      if (now <= pending.at) continue;
      const a = s.agents.find(row => row.id === id);
      if (!a || (pending.session && (a.session?.id !== pending.session || a.sessionUnknown)) ||
          (!a.stopped && livePaneOf(a) !== pending.pane) || a.status === "working") {
        this.pending.delete(id);
        continue;
      }
      if (!pending.sent) continue;
      const live = matches(a, pending.pane, raw);
      if (!a.stopped && a.status !== "blocked" && !(live &&
          ((pending.status === "idle" && live.agent_status === "done") ||
           (pending.seq != null && live.completion_seq != null && live.completion_seq > pending.seq)))) continue;
      this.pending.delete(id);
      this.memo.set(id, { status: "working", worked: true, told: true, since: pending.at,
        ref: pending.pane, wsId: "", label: null, idea: null });
    }
  }

  private async capture(s: Snapshot, event: WorkerEvent, beforeList: () => Promise<HerdrAgent[]>, bound?: Capture): Promise<string | null> {
    const pane = event.ref;
    const a = s.agents.find(agent => agent.id === event.agentId);
    const turn = a && this.memo.get(a.id);
    if (!a || !turn || !a.session || a.sessionUnknown || livePaneOf(a) !== pane ||
        a.session.product !== herdrProduct(a.kind)) return null;
    const current = () => {
      const agents = this.io.current().agents;
      const row = agents.find(agent => agent.id === a.id);
      const latest = this.memo.get(a.id);
      return row && row.status === event.status && row.kind === a.kind &&
        !agents.some(other => other !== row && other.session?.product === a.session?.product &&
          other.session?.id === a.session?.id && livePaneOf(other)) &&
        latest && latest.since === turn.since && latest.wsId === turn.wsId &&
        latest.status === event.status && row.ideaId === a.ideaId && row.ideaLabel === a.ideaLabel &&
        !row.sessionUnknown && row.session?.id === a.session?.id && livePaneOf(row) === pane;
    };
    const check = (rows: HerdrAgent[]) => {
      if (!bound) return matches(a,pane,rows);
      const row = rows.find(r => r.pane_id === pane);
      return row && ["idle","done"].includes(row.agent_status) && bound.accepts(rows) ? row : undefined;
    };
    const before = check(await beforeList());
    if (!before || !current()) return null;
    const reply = await this.io.read(pane);
    await bound?.inspect?.(reply);
    const after = check(await this.io.list());
    if (!after || !current() || after.completion_seq !== before.completion_seq ||
        after.state_change_seq !== before.state_change_seq) return null;
    return reply;
  }

  async repliesFor(events: readonly WorkerEvent[]): Promise<Map<WorkerEvent, string>> {
    const tails = new Map<WorkerEvent, string>();
    await Promise.all(events.map(async event => {
      const reply = await this.replies.get(event);
      if (reply != null) tails.set(event, reply);
    }));
    return tails;
  }

  recipient(wsId: string, original: AgentView) {
    const s = this.io.current();
    const owner = s.workstreams?.find(w => w.id === wsId)?.coordinatorId;
    const current = s.agents.find(a => a.id === owner);
    if (!current || current.id !== original.id || !livePaneOf(current) || livePaneOf(current) !== livePaneOf(original) ||
        current.session?.id !== original.session?.id || current.stopped || current.status === "stopped") return;
    return current;
  }

  isDelivering(id: string) { return this.delivering.has(id); }

  // Retries and rotation only affect notification. Never feed held events back to dispatch.
  notify(ready: Map<string, WorkerEvent[]>, held: Batch, now: number,
         rotating: (id: string) => boolean, send: (id: string, events: WorkerEvent[]) => Promise<void>) {
    for (const [id, events] of ready) {
      if (rotating(id) || this.delivering.has(id)) {
        held.set(id, { since: now, events });
        continue;
      }
      this.delivering.add(id);
      void send(id, events).catch(err => this.io.error("worker notice", err))
        .finally(() => this.delivering.delete(id));
    }
  }

  observe(s: Snapshot, now: number, raw: HerdrAgent[] = []) {
    if (now < this.observedAt || s.health.some(h => h.source === "herdr" && !h.ok)) {
      return new Map<string, WorkerEvent[]>();
    }
    this.observedAt = now;
    this.fastTurns(s, now, raw);
    this.lastPoll = raw;
    const streams = s.workstreams ?? [];
    const changes = workerChanges(this.memo, s.agents, streams, s.ideas ?? [], now);
    this.memo = changes.memo;
    // All captures in a poll can share the initial identity check.
    let initial: Promise<HerdrAgent[]> | undefined;
    const beforeList = () => initial ??= this.io.list();
    for (const [id, events] of changes.events) {
      const ws = streams.find(w => w.id === id);
      if (!ws) continue;
      const terminals = new Map<WorkerEvent, Capture>();
      for (const event of events) {
        if (event.kind === "finished" && event.agentId) event.finishedAt = this.memo.get(event.agentId)?.since;
        if (event.kind !== "blocked" && this.io.terminal) {
          try {
            const capture = this.io.terminal(s, id, event);
            if (capture) terminals.set(event, capture);
          } catch (err) { this.io.error("assignment lookup", err); }
        }
        if (event.kind === "finished") {
          this.replies.set(event, this.capture(s, event, beforeList, terminals.get(event)).catch(() => null));
          void this.io.publish(ws.name, event).catch(err => this.io.error("review publication", err));
        }
        if (event.kind === "blocked") {
          void this.io.blocked(s, ws, event).catch(err => this.io.error("approval alert", err));
        }
      }
      void this.repliesFor(events).then(tails => {
        for (const [event, record] of terminals) {
          try { record.record(tails.get(event) ?? null); }
          catch (err) { this.io.error("result capture", err); }
        }
        const byPane = new Map<string, string>();
        for (const [event, tail] of tails) byPane.set(event.ref, tail);
        return this.io.dispatch(s, id, events, now, byPane);
      }).catch(err => this.io.error("dispatch drain", err));
    }
    return changes.events;
  }
}
