// Explicit pre-cutover composition. Borrow the live Registry connection. The fallback
// index is a different view: it can omit missing folders and cannot prove a detach.
import type { DatabaseSync } from "node:sqlite";
import { requireLocalRegistry } from "./machineRegistry.ts";
import type { Registry } from "./registry.ts";
import { checkLocalStartup } from "./registryWriter.ts";
import { openResearchSync, type DeliverResearch, type ResearchInventory } from "./researchSync.ts";

export type LaptopSyncOptions = { enabled: false } | {
  enabled: true;
  registry: Registry;
  home: string;
  directory: string;
  storePin: string;
  /** Local consumer only. No delivery is installed by the normal server. */
  deliver: DeliverResearch;
};

function checkLaptop(db: DatabaseSync) {
  if (db.isTransaction) throw new Error("Research sync needs committed bindings");
  requireLocalRegistry(db);
  checkLocalStartup(db);
}

function readSelection(db: DatabaseSync) {
  checkLaptop(db);
  // Atlas creates both tables lazily. Absence, schema damage and orphans are not
  // authoritative evidence of an empty selection. Never filter by filesystem access.
  const tables = db.prepare(`SELECT count(*) AS n FROM main.sqlite_schema WHERE type='table'
    AND name IN ('workstreams','atlas_projects','atlas_note_links')`).get();
  if (tables?.n !== 3) return null;
  const rows = db.prepare(`SELECT w.id AS projectId, p.root, p.chosen_at AS chosenAt
    FROM main.atlas_projects p LEFT JOIN main.workstreams w ON w.id=p.workstream_id
    ORDER BY p.workstream_id`).all();
  const projects = [];
  for (const { projectId, root, chosenAt } of rows) {
    if (typeof projectId !== "string" || typeof root !== "string" ||
        typeof chosenAt !== "number" || !Number.isSafeInteger(chosenAt)) return null;
    projects.push({ projectId, root, chosenAt });
  }
  return projects;
}

export async function startLaptopResearchSync(options: LaptopSyncOptions) {
  if (options.enabled !== true) return null;
  const { registry, home, directory, deliver } = options;
  const db = registry.getDatabase();
  checkLaptop(db);
  let closed = false;
  let sleeping = false;
  let scheduled = false;
  let status: "ready" | "paused" | "closed" = "paused";
  let lastSelection: string | undefined;
  let source: number;

  function bindings(): ResearchInventory {
    const projects = readSelection(db);
    if (!projects) return { state: "partial" };
    // Never use chosen_at as a high-water mark. Clocks can move back and
    // removing a row can reduce the maximum. Each boot starts above the last commit.
    const selection = JSON.stringify(projects);
    if (selection !== lastSelection) {
      source++;
      lastSelection = selection;
    }
    return { state: "complete", sourceGeneration: source, projects };
  }

  const sync = openResearchSync({
    home, directory, storePin: options.storePin, bindings, onPending: schedule,
    bindingCurrent({ projectId, root, chosenAt }) {
      if (!usable()) return false;
      try {
        const selected = db.prepare(`SELECT p.root, p.chosen_at FROM main.atlas_projects p
          JOIN main.workstreams w ON p.workstream_id=w.id WHERE w.id=?`).get(projectId);
        if (selected?.root === root && selected.chosen_at === chosenAt) return true;
      } catch { /* A broken or incomplete inventory must pause delivery. */ }
      void refresh();
      return false;
    },
  });
  source = sync.sourceGeneration;

  // An incomplete selection cannot authorize content, but can never undo a
  // committed revocation. Local authority is required for both paths.
  function usable(revoke = false) {
    if (closed || sleeping || (!revoke && status !== "ready")) return false;
    try {
      checkLaptop(db);
      return true;
    } catch {
      suspend();
      return false;
    }
  }

  // Queue events can arrive during a pass. The queue reserves one attempt per
  // project and checks its ticket and abort signal again before discarding it.
  function schedule() {
    if (closed || sleeping || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!usable(true)) return;
      void sync.drain(async (work, signal, checked) => {
        const revoke = work.kind === "revoke";
        if (!usable(revoke) || signal.aborted) return null;
        const reply = await deliver(work, signal, checked);
        return !signal.aborted && usable(revoke) ? reply : null;
      }).catch(() => { if (!closed) suspend(); });
    });
  }

  function suspend() {
    status = "paused";
    sync.suspend();
  }

  let request = 0;
  async function refresh() {
    if (closed) return false;
    const mine = ++request;
    // The provider is synchronous. In particular a detach is persisted before
    // another choose() in the same JavaScript turn, even while the laptop sleeps.
    const result = sync.refresh();
    if (sleeping) suspend();
    const ready = await result.catch(() => false);
    if (closed || sleeping || mine !== request) return false;
    status = ready ? "ready" : "paused";
    schedule();
    return ready;
  }

  function close() {
    if (closed) return;
    closed = true;
    status = "closed";
    unsubscribe();
    sync.close();
  }

  const unsubscribe = registry.atlas.observeBindings(event => {
    if (event === "close") close();
    else void refresh();
  });
  await refresh();
  return {
    get status() { return status; },
    get sourceGeneration() { return sync.sourceGeneration; },
    pending: sync.pending,
    refresh,
    setEnabled(projectId: string, enabled: boolean) {
      sync.setEnabled(projectId, enabled);
      schedule();
    },
    sleep() {
      if (closed) return;
      sleeping = true;
      suspend();
    },
    wake() {
      if (closed) return Promise.resolve(false);
      sleeping = false;
      suspend();
      return refresh();
    },
    reconnect() {
      if (closed || sleeping) return Promise.resolve(false);
      suspend();
      return refresh();
    },
    close,
  };
}
