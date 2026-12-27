// Keeps one workstream's canvas in step with the server. Edits show at once and are saved one after another.
// An edit is a function, so when another window saved first it is simply applied again on top of that version.

import { EMPTY_CANVAS, type IdeaCanvas, type IdeaCanvasSaveRequest, type IdeaCanvasView } from "../../shared/ideaCanvas.ts";

export type CanvasEdit = (canvas: IdeaCanvas) => IdeaCanvas;

/** "unavailable" keeps the automatic tree, for example while the page is newer than the running server. */
export type CanvasStatus = "loading" | "ready" | "unavailable";

export interface CanvasState {
  status: CanvasStatus;
  canvas: IdeaCanvas;
  canUndo: boolean;
}

export interface CanvasTransport {
  load: () => Promise<IdeaCanvasView>;
  save: (body: IdeaCanvasSaveRequest) => Promise<IdeaCanvasView>;
  onError: (message: string) => void;
}

const UNDO_LIMIT = 100;
const MAX_CONFLICTS = 5;

interface QueuedEdit {
  apply: CanvasEdit;
  /** An undo restores one exact earlier canvas, so it must not run over another window's change. */
  isUndo: boolean;
}

const statusOf = (err: unknown): number | undefined => (err as { status?: number } | null)?.status;
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class CanvasSync {
  private readonly transport: CanvasTransport;
  private saved: IdeaCanvasView = { revision: 0, canvas: EMPTY_CANVAS };
  private queue: QueuedEdit[] = [];
  private past: IdeaCanvas[] = [];
  private saving = false;
  private state: CanvasState = { status: "loading", canvas: EMPTY_CANVAS, canUndo: false };
  private readonly listeners = new Set<() => void>();

  constructor(transport: CanvasTransport) {
    this.transport = transport;
  }

  readonly getState = (): CanvasState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Loads the canvas, or picks up another window's changes. Unsaved edits stay on top and are retried. */
  async refresh(): Promise<void> {
    if (this.saving) return;
    try {
      const view = await this.transport.load();
      // An edit may have been saved while this load was on its way.
      if (this.saving || view.revision < this.saved.revision) return;
      if (view.revision !== this.saved.revision) {
        this.adopt(view);
      }
      this.publish("ready");
      void this.flush();
    } catch {
      if (this.state.status === "loading") this.publish("unavailable");
    }
  }

  edit(apply: CanvasEdit): void {
    if (this.state.status !== "ready") return;
    const before = this.state.canvas;
    if (apply(before) === before) return;
    this.past = [...this.past.slice(1 - UNDO_LIMIT), before];
    this.enqueue({ apply, isUndo: false });
  }

  undo(): void {
    const previous = this.past.pop();
    if (previous) this.enqueue({ apply: () => previous, isUndo: true });
  }

  /** For a step that undo cannot reverse, such as turning a note into an idea. */
  forgetHistory(): void {
    this.past = [];
    this.publish();
  }

  /** Takes another window's version. Waiting edits still apply to it, but a waiting undo would erase its changes. */
  private adopt(view: IdeaCanvasView): void {
    this.saved = view;
    this.past = [];
    if (!this.queue.some((edit) => edit.isUndo)) return;
    this.queue = this.queue.filter((edit) => !edit.isUndo);
    this.transport.onError("Not undone: the map changed in another window");
  }

  private enqueue(edit: QueuedEdit): void {
    this.queue.push(edit);
    this.publish();
    void this.flush();
  }

  private publish(status: CanvasStatus = this.state.status): void {
    const canvas = this.queue.reduce((current, edit) => edit.apply(current), this.saved.canvas);
    this.state = { status, canvas, canUndo: this.past.length > 0 };
    for (const listener of this.listeners) listener();
  }

  private async flush(): Promise<void> {
    if (this.saving) return;
    this.saving = true;
    let conflicts = 0;
    try {
      while (this.queue.length > 0) {
        const count = this.queue.length;
        try {
          this.saved = await this.transport.save({ expectedRevision: this.saved.revision, canvas: this.state.canvas });
          this.queue.splice(0, count);
          conflicts = 0;
        } catch (err) {
          const status = statusOf(err);
          if (status === 409 && ++conflicts <= MAX_CONFLICTS) {
            this.adopt(await this.transport.load());
          } else if (status !== undefined && status >= 400 && status < 500 && status !== 401) {
            // The server refused these edits for good. Keeping them would block every later save.
            this.queue.splice(0, count);
            this.past = [];
            this.transport.onError(`Map change not saved: ${messageOf(err)}`);
          } else {
            throw err;
          }
        }
        this.publish();
      }
    } catch (err) {
      // The server is unreachable. The edits stay queued and go out with the next edit or refresh.
      this.transport.onError(`Map not saved yet: ${messageOf(err)}`);
    } finally {
      this.saving = false;
    }
  }
}
