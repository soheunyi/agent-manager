import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export type WakeReceipt = { threadId: string; queuedSubmissionId: string };

// The CLI prints this after committing the submission. Unknown formats must never
// cause a retry (the wake may be queued) or a guess based on message text.
export function wakeReceipt(threadId: string, stdout: string): WakeReceipt | null {
  const match = /^Queued message ([0-9a-f-]+) for thread ([0-9a-f-]+)\.$/i.exec(stdout.trim());
  return match && match[2] === threadId ? { threadId, queuedSubmissionId: match[1]! } : null;
}

// A stdio server sees the same persistent queue as the local "codex queue"
// command, including threads owned by Desktop. Never load or resume the thread.
export async function deleteWakes(receipts: WakeReceipt[]): Promise<void> {
  if (!receipts.length) return;
  const child = spawn("codex", ["app-server", "--stdio"], { stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout });
  const stop = () => { lines.close(); child.kill(); };
  child.on("error", stop);
  child.stdin.on("error", stop);
  const timeout = setTimeout(stop, 5000);
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
  try {
    send({ id: 1, method: "initialize", params: {
      clientInfo: { name: "agent_manager", version: "1" }, capabilities: { experimentalApi: true },
    } });
    const pending = new Set<number>();
    for await (const line of lines) {
      const reply = JSON.parse(line);
      if (reply.id === 1) {
        if (!reply.result) throw new Error("Codex queue initialization failed");
        send({ method: "initialized" });
        receipts.forEach((params, index) => {
          pending.add(index + 2);
          send({ id: index + 2, method: "thread/queue/delete", params });
        });
      } else if (pending.delete(reply.id)) {
        // deleted:false is normal when the wake itself started the turn.
        if (typeof reply.result?.deleted !== "boolean") throw new Error("Codex queue deletion failed");
        if (!pending.size) return;
      }
    }
    throw new Error("Codex queue connection closed");
  } finally {
    clearTimeout(timeout);
    stop();
  }
}

export class PendingWakes {
  private receipts = new Map<number, Promise<WakeReceipt | null>>();

  async track(messageId: number, receipt: Promise<WakeReceipt | null>): Promise<void> {
    // Register before awaiting stdout. A pickup can race the CLI's exit.
    this.receipts.set(messageId, receipt);
    try {
      if (await receipt) return;
    } catch (error) {
      this.receipts.delete(messageId);
      throw error;
    }
    this.receipts.delete(messageId);
  }

  /** Submission IDs of the notices this server queued for a thread and that were not picked up since. */
  async submissionsFor(threadId: string): Promise<Set<string>> {
    const results = await Promise.allSettled(this.receipts.values());
    return new Set(results.flatMap(r => r.status === "fulfilled" && r.value?.threadId === threadId ? [r.value.queuedSubmissionId] : []));
  }

  async pickedUp(ids: number[], cancel = deleteWakes): Promise<void> {
    const pending = ids.map(id => {
      const receipt = this.receipts.get(id);
      this.receipts.delete(id);
      return receipt;
    });
    const results = await Promise.allSettled(pending);
    const receipts = results.flatMap(r => r.status === "fulfilled" && r.value ? [r.value] : []);
    if (receipts.length) await cancel(receipts);
  }
}
