// Dispatch queue: per-workstream FIFO of dispatches waiting for a free worker slot.

import type { DispatchRequest, WorkerKind } from "./decide.ts";

// ---------- Small Queue ----------

export interface QueuedDispatch {
  id: string;
  workstreamId: string;
  request: DispatchRequest;
  /** A queued follow-up must still identify the same worker when a pane is recycled. */
  codexOrigin?: import("../codexWorkerAccounts/routing.ts").CodexOrigin;
  actorId?: string | null;
  handoff?: string;
  enqueuedAt: number;
  waitingForSignIn?: WorkerKind;
  /** Retried on each healthy refresh: an idle worker could not be reused yet (draft, background work, unread messages, unreadable state). */
  waitingForWorkerInput?: boolean;
  waitingForSharedCapacity?: boolean;
  /** Latest reason it is still waiting (for op:"health"). */
  reason?: string;
}

export class DispatchQueue {
  private readonly queues = new Map<string, QueuedDispatch[]>();
  private seq = 0;

  enqueue(workstreamId: string, request: DispatchRequest, now: number, handoff?: string): QueuedDispatch {
    const item: QueuedDispatch = {
      id: `dq-${++this.seq}`,
      workstreamId,
      request,
      ...(request.actorId !== undefined ? { actorId: request.actorId } : {}),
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
    // A request that was already waiting for another reason can become
    // capacity-blocked during drain. Preserve its retry trigger on cancellation.
    if (list[idx]!.waitingForSharedCapacity && list[idx + 1])
      list[idx + 1]!.waitingForSharedCapacity = true;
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
