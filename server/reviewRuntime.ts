// A private child per pass. The Python helper owns the same lock and
// authoritative ticket/receipt state as the legacy coordinator.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("../plugin/skills/agent-manager/pr_runtime.py", import.meta.url));

export interface ReviewBinding {
  /** Stable profile instance ID, preserved across restarts. */
  instance: string;
  workstream: string;
  generation: number;
}

export interface ReviewInventory {
  baseline: boolean;
  /** True when a large list was reconciled without replacing the bounded snapshot. */
  limited: boolean;
  fingerprint: string;
  open: number;
  counts: Record<string, number>;
}

export interface ReviewHost {
  current(binding: Readonly<ReviewBinding>): boolean;
  health(signal: AbortSignal): Promise<object>;
  list(signal: AbortSignal): Promise<object>;
  // A definite capacity refusal may return deferred. Ambiguous failures
  // must throw so the helper retains the original reservation.
  dispatch(fields: Record<string, unknown>, signal: AbortSignal): Promise<object>;
  deliver(fields: Record<string, unknown>, signal: AbortSignal): Promise<object>;
}

function current(host: ReviewHost, binding: ReviewBinding) {
  if (!host.current(binding)) throw new Error("Review runtime no longer owns this workstream");
}

type Command = { input:object; current():boolean; result?:object };
function pass(binding: ReviewBinding, host: ReviewHost, timeoutMs: number): Promise<ReviewInventory>;
function pass(binding: ReviewBinding, host: ReviewHost, timeoutMs: number, command: Command): Promise<void>;
async function pass(binding: ReviewBinding, host: ReviewHost, timeoutMs: number, command?: Command): Promise<ReviewInventory|void> {
  current(host, binding);
  const child = spawn("python3", ["-I", "-B", helper], { stdio: ["pipe", "pipe", "ignore"] });
  const exit = new Promise<number | null>(resolve => {
    child.once("error", () => resolve(null));
    child.once("close", code => resolve(code));
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const controller = new AbortController();
  const { signal } = controller;
  const timeout = setTimeout(() => {
    controller.abort();
    child.kill();
  }, timeoutMs);
  let result: ReviewInventory | undefined;
  child.stdin.on("error", () => child.kill());
  try {
    child.stdin.write(JSON.stringify(command ? {...binding,command:command.input} : binding) + "\n");
    for await (const line of lines) {
      current(host, binding);
      if (result || line.length > 1_000_000) throw new Error("Unexpected review frame");
      const frame = JSON.parse(line);
      if (command && frame.done === true) {
        if (!command.result || await exit!==0 || !command.current()) throw Error("Incomplete command");
        return;
      }
      if (frame.done === true) {
        if (typeof frame.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(frame.fingerprint) || !Number.isSafeInteger(frame.open) ||
            frame.open < 0 || typeof frame.baseline !== "boolean" || typeof frame.limited !== "boolean" ||
            !frame.counts || typeof frame.counts !== "object" || Array.isArray(frame.counts) ||
            Object.keys(frame.counts).some(k => !["opened", "closed", "draft-to-ready", "ready-to-draft", "head-changed"].includes(k)) ||
            Object.values(frame.counts).some(n => !Number.isSafeInteger(n) || Number(n) < 0))
          throw new Error("Invalid review inventory");
        result = { limited: frame.limited, baseline: frame.baseline, open: frame.open, fingerprint: frame.fingerprint, counts: frame.counts };
        continue;
      }
      const fields = frame.fields;
      if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error("Invalid review request");
      // An interrupted callback must never convert an uncertain dispatch
      // into a retryable refusal. Preserve the ticket and abort further work.
      if (signal.aborted || child.exitCode !== null) throw new Error("Review runtime interrupted");
      let request: Promise<object>;
      if (command && (!command.current() || !["owner","receipt","dispatch"].includes(frame.op))) throw Error("Owner changed during request");
      switch (frame.op) {
        case "owner":
          if (!command) throw Error("Missing verified owner");
          request=Promise.resolve({ok:true});
          break;
        case "receipt":
          if (!command || command.result) throw Error("Unexpected review receipt");
          command.result=fields;
          request=Promise.resolve({});
          break;
        case "health": request = host.health(signal); break;
        case "list": request = host.list(signal); break;
        case "dispatch": request = host.dispatch(fields, signal); break;
        case "review-delivery": request = host.deliver(fields, signal); break;
        default: throw new Error("Unsupported review operation");
      }
      const response = await Promise.race([
        request,
        exit.then(() => { throw new Error("Review runtime interrupted"); }),
      ]);
      current(host, binding);
      if (signal.aborted) throw new Error("Review runtime interrupted");
      child.stdin.write(JSON.stringify(response) + "\n");
    }
    if (await exit !== 0 || !result) throw new Error("Review reconciliation incomplete");
    return result;
  } finally {
    clearTimeout(timeout);
    controller.abort();
    lines.close();
    child.stdin.destroy();
    if (child.exitCode === null && !child.killed) child.kill();
    await exit;
  }
}

/** Coalesce concurrent polls. A worker completion arriving during a pass
 * requests one trailing pass after success, even if inventory is unchanged.
 * On failure the next poll reconciles durable claims without an immediate retry. */
export class ReviewRuntime {
  private readonly binding: ReviewBinding;
  private readonly host: ReviewHost;
  private running?: Promise<ReviewInventory>;
  private dirty = false;
  private readonly timeoutMs: number;

  constructor(binding: ReviewBinding, host: ReviewHost, timeoutMs = 300_000) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) throw new RangeError("Invalid review deadline");
    this.timeoutMs = timeoutMs;
    this.binding = Object.freeze({ ...binding });
    this.host = host;
  }

  async command(input:object, current:()=>boolean, host:ReviewHost) {
    const command:Command={input,current};
    if (!current()) throw Error("Owner changed");
    await pass(this.binding,host,this.timeoutMs,command);
    if (!current() || !command.result) throw Error("Unconfirmed review command");
    return command.result;
  }

  reconcile(reason: "poll" | "worker" = "poll"): Promise<ReviewInventory> {
    if (this.running) {
      if (reason === "worker") this.dirty = true;
      return this.running;
    }
    this.running = this.run();
    return this.running;
  }

  private async run() {
    try {
      let result: ReviewInventory;
      do {
        this.dirty = false;
        result = await pass(this.binding, this.host, this.timeoutMs);
      } while (this.dirty);
      return result;
    } finally {
      this.running = undefined;
    }
  }
}
