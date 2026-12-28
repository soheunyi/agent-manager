import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";

export type WakeReceipt = { threadId: string; queuedSubmissionId: string };
type CancelWakes = (receipts: WakeReceipt[]) => Promise<void>;

// The CLI prints this after committing the submission. Unknown formats must never
// cause a retry (the wake may be queued) or a guess based on message text.
export function wakeReceipt(threadId: string, stdout: string): WakeReceipt | null {
  const match = /^Queued message ([0-9a-f-]+) for thread ([0-9a-f-]+)\.$/i.exec(stdout.trim());
  return match && match[2] === threadId ? { threadId, queuedSubmissionId: match[1]! } : null;
}

const NOTICE = /^\[Agent Manager\] Inbox message #\d+ is waiting\. See the agent-manager skill\.(?: View: \S+)?$/;

type Queued = { id: string; input: { type: string; text?: string }[] };

/** True when the waiting submission is still the notice as sent. The user can edit a waiting message, and its ID stays the same. */
export function isUneditedNotice(item: Queued): boolean {
  return item.input.length === 1 && item.input[0]!.type === "text" && NOTICE.test(item.input[0]!.text ?? "");
}

// A stdio server sees the same persistent queue as the local "codex queue"
// command, including threads owned by Desktop. Never load or resume the thread.
async function withQueue(work: (request: (method: string, params: object) => Promise<any>) => Promise<void>): Promise<void> {
  const child = spawn("codex", ["app-server", "--stdio"], { stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout });
  const waiting = new Map<number, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
  let failed: Error | null = null;
  const stop = (error: Error) => {
    failed ??= error;
    lines.close();
    child.kill();
    for (const w of waiting.values()) w.reject(failed);
    waiting.clear();
  };
  const closed = () => stop(new Error("Codex queue connection closed"));
  child.on("error", closed);
  child.stdin.on("error", closed);
  lines.on("close", closed);
  lines.on("line", line => {
    let reply: any;
    try { reply = JSON.parse(line); } catch { return stop(new Error("Codex queue sent an unreadable reply")); }
    const w = waiting.get(reply.id);
    if (!w) return;
    waiting.delete(reply.id);
    if (reply.result) w.resolve(reply.result);
    else w.reject(new Error("Codex queue request failed"));
  });
  const timeout = setTimeout(closed, 5000);
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
  let id = 0;
  const request = (method: string, params: object) => new Promise<any>((resolve, reject) => {
    if (failed) return reject(failed);
    waiting.set(++id, { resolve, reject });
    send({ id, method, params });
  });
  try {
    await request("initialize", {
      clientInfo: { name: "agent_manager", version: "1" }, capabilities: { experimentalApi: true },
    });
    send({ method: "initialized" });
    await work(request);
  } finally {
    clearTimeout(timeout);
    closed();
  }
}

export async function deleteWakes(receipts: WakeReceipt[]): Promise<void> {
  if (!receipts.length) return;
  await withQueue(request => remove(request, receipts));
}

async function remove(request: (method: string, params: object) => Promise<any>, receipts: WakeReceipt[]): Promise<void> {
  await Promise.all(receipts.map(async receipt => {
    // deleted:false is normal when the wake itself started the turn.
    const { deleted } = await request("thread/queue/delete", receipt);
    if (typeof deleted !== "boolean") throw new Error("Codex queue deletion failed");
  }));
}

/** Removes the notices that still wait unchanged. One that started a turn is gone already, and an edited one is the user's text. */
export async function cancelNotices(receipts: WakeReceipt[]): Promise<void> {
  if (!receipts.length) return;
  await withQueue(async request => {
    for (const threadId of new Set(receipts.map(r => r.threadId))) {
      const { data, nextCursor } = await request("thread/queue/list", { threadId, limit: 100 }) as { data: Queued[]; nextCursor?: string | null };
      const mine = receipts.filter(r => r.threadId === threadId);
      const items = mine.map(r => data.find(item => item.id === r.queuedSubmissionId));
      if (nextCursor && items.includes(undefined)) throw new Error("Codex queue is too long to check");
      await remove(request, mine.filter((_, i) => items[i] && isUneditedNotice(items[i])));
    }
  });
}

/** Keeps the submission ID of each queued notice until the notice is cancelled or known to be gone. */
export interface WakeStore {
  save(messageId: number, receipt: WakeReceipt): void;
  get(messageId: number): WakeReceipt | undefined;
  remove(messageId: number): void;
  /** Notices of one thread whose message still waits. */
  waiting(threadId: string): WakeReceipt[];
  /** Notices whose message was picked up. */
  obsolete(): { messageId: number; receipt: WakeReceipt }[];
}

/** The store in registry.db, so a restart does not lose the IDs while Codex keeps the notices. */
export class CodexWakeStore implements WakeStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      create table if not exists codex_wakes (
        message_id    integer primary key,
        thread_id     text not null,
        submission_id text not null
      )`);
  }

  save(messageId: number, { threadId, queuedSubmissionId }: WakeReceipt): void {
    this.db.prepare("insert or replace into codex_wakes (message_id, thread_id, submission_id) values (?, ?, ?)")
      .run(messageId, threadId, queuedSubmissionId);
  }

  get(messageId: number): WakeReceipt | undefined {
    const row = this.db.prepare("select thread_id, submission_id from codex_wakes where message_id = ?").get(messageId);
    return row && { threadId: String(row.thread_id), queuedSubmissionId: String(row.submission_id) };
  }

  remove(messageId: number): void {
    this.db.prepare("delete from codex_wakes where message_id = ?").run(messageId);
  }

  waiting(threadId: string): WakeReceipt[] {
    return this.db.prepare(`select w.submission_id from codex_wakes w join messages m on m.id = w.message_id
        where w.thread_id = ? and m.read_at is null`).all(threadId)
      .map(row => ({ threadId, queuedSubmissionId: String(row.submission_id) }));
  }

  obsolete(): { messageId: number; receipt: WakeReceipt }[] {
    return this.db.prepare(`select w.message_id, w.thread_id, w.submission_id from codex_wakes w
        join messages m on m.id = w.message_id where m.read_at is not null order by w.message_id limit 100`).all()
      .map(row => ({
        messageId: Number(row.message_id),
        receipt: { threadId: String(row.thread_id), queuedSubmissionId: String(row.submission_id) },
      }));
  }
}

const RETRY_MS = 5_000;
const MAX_RETRY_MS = 10 * 60_000;

/**
 * The Codex notices this server queued. Only a notice whose exact submission ID is known is ever cancelled, and only
 * after its message was picked up. An unknown ID leaves the notice in Codex.
 */
export class PendingWakes {
  // A notice whose queue command still runs has no ID yet, but a pickup must already find it.
  private receipts = new Map<number, Promise<WakeReceipt | null>>();
  private cancelling = new Set<number>();
  private store: WakeStore | null = null;
  private failures = 0;
  private retryAt = 0;

  keepIn(store: WakeStore): void {
    this.store = store;
  }

  async track(messageId: number, receipt: Promise<WakeReceipt | null>): Promise<void> {
    // Register before awaiting stdout. A pickup can race the CLI's exit.
    this.receipts.set(messageId, receipt);
    try {
      const known = await receipt;
      if (known) {
        this.store?.save(messageId, known);
        return;
      }
    } catch (error) {
      this.receipts.delete(messageId);
      throw error;
    }
    this.receipts.delete(messageId);
  }

  /** Submission IDs of the notices this server queued for a thread and that were not picked up since. */
  async submissionsFor(threadId: string): Promise<Set<string>> {
    const results = await Promise.allSettled(this.receipts.values());
    const known = results.flatMap(r => r.status === "fulfilled" && r.value?.threadId === threadId ? [r.value] : []);
    return new Set([...known, ...(this.store?.waiting(threadId) ?? [])].map(r => r.queuedSubmissionId));
  }

  async pickedUp(ids: number[], cancel: CancelWakes = cancelNotices): Promise<void> {
    const pending = ids.map(async messageId => {
      const receipt = this.receipts.get(messageId);
      this.receipts.delete(messageId);
      return { messageId, receipt: receipt ? await receipt : this.store?.get(messageId) };
    });
    const results = await Promise.allSettled(pending);
    await this.cancel(results.flatMap(r =>
      r.status === "fulfilled" && r.value.receipt ? [{ messageId: r.value.messageId, receipt: r.value.receipt }] : []), cancel);
  }

  /**
   * Cancels the notices of picked-up messages that are still recorded: the server stopped between the pickup and the
   * cancellation, or Codex did not confirm it. Waits longer after each failure.
   */
  async retryPickedUp(now = Date.now(), cancel: CancelWakes = cancelNotices): Promise<void> {
    if (now < this.retryAt) return;
    await this.cancel(this.store?.obsolete() ?? [], cancel, now);
  }

  private async cancel(wakes: { messageId: number; receipt: WakeReceipt }[], cancel: CancelWakes, now = Date.now()): Promise<void> {
    const mine = wakes.filter(w => !this.cancelling.has(w.messageId));
    if (!mine.length) return;
    for (const w of mine) this.cancelling.add(w.messageId);
    try {
      await cancel(mine.map(w => w.receipt));
      for (const w of mine) this.store?.remove(w.messageId);
      this.failures = 0;
      this.retryAt = 0;
    } catch (error) {
      // The IDs stay in the store for retryPickedUp.
      this.retryAt = now + Math.min(RETRY_MS * 2 ** this.failures++, MAX_RETRY_MS);
      throw error;
    } finally {
      for (const w of mine) this.cancelling.delete(w.messageId);
    }
  }
}
