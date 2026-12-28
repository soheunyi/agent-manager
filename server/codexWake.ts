import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";

export type WakeReceipt = { threadId: string; queuedSubmissionId: string };
type Notice = { messageId: number; receipt: WakeReceipt };
type CancelWakes = (receipts: WakeReceipt[]) => Promise<void>;

// The CLI prints this after committing the submission. Unknown formats must never
// cause a retry (the wake may be queued) or a guess based on message text.
export function wakeReceipt(threadId: string, stdout: string): WakeReceipt | null {
  const match = /^Queued message ([0-9a-f-]+) for thread ([0-9a-f-]+)\.$/i.exec(stdout.trim());
  return match && match[2] === threadId ? { threadId, queuedSubmissionId: match[1]! } : null;
}

type Queued = { id: string; input: { type: string; text?: string; text_elements?: unknown[] }[] };

/** True when the waiting submission is still the notice as sent. The user can edit a waiting message, and its ID stays the same. */
export function isUneditedNotice(item: Queued, messageId: number): boolean {
  const [part] = item.input;
  if (item.input.length !== 1 || part?.type !== "text" || part.text_elements?.length) return false;
  // A notice queued before the skill got its new name can still wait.
  const base = ["project-atlas", "agent-manager"]
    .map((skill) => `[Agent Manager] Inbox message #${messageId} is waiting. See the ${skill} skill.`)
    .find((line) => part.text?.startsWith(line));
  if (!base) return false;
  const rest = part.text!.slice(base.length);
  return rest === "" || /^ View: https?:\/\/[^/\s?#]+\/\?message=(\d+)$/.exec(rest)?.[1] === String(messageId);
}

// A stdio server sees the same persistent queue as the local "codex queue"
// command, including threads owned by Desktop. Never load or resume the thread.
type QueueRequest = (method: string, params: object) => Promise<any>;
async function withQueue(work: (request: QueueRequest) => Promise<void>): Promise<void> {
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
    try { reply = JSON.parse(line); } catch { /* handled below */ }
    if (!reply || typeof reply !== "object") return stop(new Error("Codex queue sent an unreadable reply"));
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
  if (receipts.length) await withQueue(request => deleteFrom(request, receipts));
}

async function deleteFrom(request: QueueRequest, receipts: WakeReceipt[]): Promise<void> {
  await Promise.all(receipts.map(async receipt => {
    // deleted:false is normal when the wake itself started the turn.
    const { deleted } = await request("thread/queue/delete", receipt);
    if (typeof deleted !== "boolean") throw new Error("Codex queue deletion failed");
  }));
}

const PAGE = 100;
const MAX_PAGES = 20;

/**
 * Removes the notices of one thread that still wait unchanged. One that started a turn is gone already, and an
 * edited one is the user's text. Rejects, and deletes nothing, when the queue cannot be read far enough to tell.
 */
export async function cancelNotices(threadId: string, notices: Notice[]): Promise<void> {
  await withQueue(async request => {
    const unchanged: WakeReceipt[] = [];
    const missing = new Map(notices.map(n => [n.receipt.queuedSubmissionId, n]));
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const reply: { data: Queued[]; nextCursor?: string | null } =
        await request("thread/queue/list", { threadId, limit: PAGE, ...(cursor && { cursor }) });
      for (const item of reply.data) {
        const notice = missing.get(item.id);
        if (notice && isUneditedNotice(item, notice.messageId)) unchanged.push(notice.receipt);
        missing.delete(item.id);
      }
      cursor = reply.nextCursor ?? null;
      // Delete in the same session: the user can edit a notice between the check and the deletion.
      if (!cursor || !missing.size) return deleteFrom(request, unchanged);
    }
    throw new Error("Codex queue is too long to check");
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
  obsolete(): Notice[];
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

  obsolete(): Notice[] {
    return this.db.prepare(`select w.message_id, w.thread_id, w.submission_id from codex_wakes w
        join messages m on m.id = w.message_id where m.read_at is not null order by w.message_id`).all()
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
  /** Threads whose last cancellation failed. One thread never delays another. */
  private failed = new Map<string, { failures: number; retryAt: number }>();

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

  async pickedUp(ids: number[], cancel?: CancelWakes): Promise<void> {
    const pending = [...new Set(ids)].map(async messageId => {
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
  async retryPickedUp(now = Date.now(), cancel?: CancelWakes): Promise<void> {
    const due = (this.store?.obsolete() ?? []).filter(n => now >= (this.failed.get(n.receipt.threadId)?.retryAt ?? 0));
    await this.cancel(due, cancel, now);
  }

  private async cancel(notices: Notice[], cancel?: CancelWakes, now = Date.now()): Promise<void> {
    const errors: unknown[] = [];
    await Promise.all([...new Set(notices.map(n => n.receipt.threadId))].map(async threadId => {
      const mine = notices.filter(n => n.receipt.threadId === threadId && !this.cancelling.has(n.messageId));
      if (!mine.length) return;
      for (const n of mine) this.cancelling.add(n.messageId);
      try {
        await (cancel ? cancel(mine.map(n => n.receipt)) : cancelNotices(threadId, mine));
        for (const n of mine) this.store?.remove(n.messageId);
        this.failed.delete(threadId);
      } catch (error) {
        // The IDs stay in the store for retryPickedUp.
        const failures = this.failed.get(threadId)?.failures ?? 0;
        this.failed.set(threadId, { failures: failures + 1, retryAt: now + Math.min(RETRY_MS * 2 ** failures, MAX_RETRY_MS) });
        errors.push(error);
      } finally {
        for (const n of mine) this.cancelling.delete(n.messageId);
      }
    }));
    if (errors.length) throw errors[0];
  }
}
