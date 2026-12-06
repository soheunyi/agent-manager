// A pane can accept normal prompts or rotate. Keep that decision synchronous before any herdr I/O.
import { RegistryError } from "./registry.ts";

export class RotationPanes {
  private readonly rotating = new Set<string>();
  private readonly pending = new Map<string, number>();

  begin(pane: string): void {
    if (this.rotating.has(pane) || this.pending.has(pane)) {
      throw new RegistryError(409, "a rotation or prompt is in progress in this pane");
    }
    this.rotating.add(pane);
  }

  end(pane: string): void {
    this.rotating.delete(pane);
  }

  async send(pane: string, submit: () => Promise<void>): Promise<void> {
    if (this.rotating.has(pane)) throw new RegistryError(409, "coordinator handoff is in progress");
    this.pending.set(pane, (this.pending.get(pane) ?? 0) + 1);
    try {
      await submit();
    } finally {
      const remaining = this.pending.get(pane)! - 1;
      if (remaining) this.pending.set(pane, remaining);
      else this.pending.delete(pane);
    }
  }
}

/** Bind and prompt only after the new launch is ready and reconcile sees a different live row. */
export async function finishRotation(opts: {
  previousId: string;
  ready: () => Promise<void>;
  findReplacement: () => Promise<string | null>;
  bind: (id: string) => void;
  boot: (id: string) => Promise<void>;
  pause: () => Promise<void>;
}): Promise<void> {
  await opts.ready();
  for (let attempt = 0; attempt < 12; attempt++) {
    const id = await opts.findReplacement();
    if (id && id !== opts.previousId) {
      opts.bind(id);
      await opts.boot(id);
      return;
    }
    if (attempt < 11) await opts.pause();
  }
  throw new RegistryError(409, "could not verify the fresh coordinator in its pane. Inspect the pane and workstream binding.");
}
