// One laptop project per watch. A directory event is a hint. Only a complete local
// read can announce a change, and no source paths or prose cross the callback boundary.
import fs from "node:fs";
import path from "node:path";
import { mapPath } from "./researchMap.ts";
import { readResearchSource, researchRevision } from "./researchSource.ts";

const settleMs = 200;
const pollMs = 30_000;
const retries = [1_000, 2_000, 4_000];

interface Change {
  revision: string;
  observedAt: number;
}

interface Options {
  /** Canonical local paths, as for readResearchSource. */
  root: string;
  home: string;
  rootCurrent?(capture?: object): boolean;
  /**
   * Accept the signal locally. Resolve once queued, reject for retry. Check signal before
   * committing work. The revision identifies the local observation, never an export digest.
   */
  onChange(change: Readonly<Change>, signal: AbortSignal): void | Promise<void>;
  /** Report only a category. A later complete read confirms recovery even for identical content. */
  onProblem?(problem: "partial" | "incomplete" | "read", signal: AbortSignal): void | Promise<void>;
  /** Queue a revocation locally, even offline. Do not wait for a remote acknowledgment. */
  onRevoke(): void | Promise<void>;
}

interface Sources {
  read: typeof readResearchSource;
  listen(root: string, home: string, changed: () => void): () => void;
}

// Watch directories rather than file inodes so atomic saves survive. Bind again before
// each read to pick up moved directories. Never recursively watch the project or home.
function listen(root: string, home: string, changed: () => void) {
  const handles: fs.FSWatcher[] = [];
  let active = true;
  function attach(dir: string, matches: (name: string) => boolean) {
    try {
      if (fs.realpathSync.native(dir) !== dir || !fs.lstatSync(dir).isDirectory()) return;
      const handle = fs.watch(dir, { persistent: false }, (_event, name) => {
        if (active && (!name || matches(name))) changed();
      });
      // Missing folders, exhausted watch descriptors and failed watches all fall back
      // to the next reconciliation. An error must not cause an immediate re-open loop.
      handle.on("error", () => handle.close());
      handles.push(handle);
    } catch {
      // The source reader determines whether an absent folder is a valid empty source.
    }
  }

  if (root !== home && root !== path.parse(root).root && !home.startsWith(root + path.sep)) {
    attach(root, (name) => name === "project-history");
    attach(path.join(root, "project-history"), (name) =>
      name === "CURRENT.md" || name === "SKILL.md" || /^\d{4}-\d\d-\d\d_.*\.md$/s.test(name));
    const folder = path.dirname(mapPath(root, home));
    attach(path.dirname(folder), (name) => name === path.basename(folder));
    attach(folder, (name) => name === "map.md");
  }
  return () => {
    active = false;
    for (const handle of handles) handle.close();
  };
}

/**
 * Start once per enabled project, independently of browser connections. wake() verifies
 * after sleep. reconnect() also reannounces an unchanged revision to a returning connector.
 * stop() only releases resources. optOut() is terminal and requires a local revocation.
 * Both abort the delivery signal immediately. A read already in progress can finish
 * on disk, but its result cannot be delivered. The connector owns durable queueing.
 */
export function watchResearch(
  { root, home, onChange, onProblem, onRevoke, rootCurrent }: Options,
  sources: Sources = { read: readResearchSource, listen },
) {
  const life = new AbortController();
  const { signal } = life;
  let detach: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  let busy = false;
  let queued: "now" | "soon" | null = null;
  let force = false;
  let failures = 0;
  let last: Readonly<Change> | null = null;
  let problem: "incomplete" | "partial" | "read" | "delivery" | null = null;
  let revocation: Promise<void> | undefined;

  function arm(delay: number) {
    clearTimeout(timer);
    timer = setTimeout(scan, delay);
    timer.unref();
  }

  // A fixed window from the first event bounds the wait even during a stream of saves.
  // There is at most one trailing scan while a read or connector callback is outstanding.
  function request(when: "now" | "soon") {
    if (signal.aborted || queued === "now" || queued === when) return;
    queued = when;
    if (!busy) arm(when === "now" ? 0 : settleMs);
  }

  function scheduleNext() {
    if (signal.aborted) return;
    if (queued) arm(queued === "now" ? 0 : settleMs);
    else if (problem && failures < retries.length) arm(retries[failures++]!);
    else arm(pollMs);
  }

  async function failed(reason: "partial" | "incomplete" | "read") {
    if (signal.aborted || (!force && problem === reason)) return;
    force = false;
    problem = reason;
    try {
      await onProblem?.(reason, signal);
    } catch {
      if (!signal.aborted) problem = "delivery";
    }
  }

  async function scan() {
    if (signal.aborted) return;
    busy = true;
    queued = null;
    try {
      detach?.();
      if (rootCurrent && !rootCurrent()) return await failed("incomplete");
      detach = sources.listen(root, home, () => request("soon"));
      const result = await sources.read(root, home);
      if (signal.aborted) return;
      if (rootCurrent && !rootCurrent(result.state === "incomplete" ? undefined : result)) return await failed("incomplete");
      if (result.state !== "complete") {
        await failed(result.state);
        return;
      }
      // A save, wake or reconnect arrived during the read. Use the queued scan
      // rather than publishing a potentially stale capture or consuming a reconnect.
      if (queued) return;
      const revision = researchRevision(result.metadata);
      if (force || problem !== null || revision !== last?.revision) {
        const change = Object.freeze({ revision, observedAt: Date.now() });
        force = false;
        try {
          await onChange(change, signal);
        } catch {
          if (!signal.aborted) {
            // Delivery might have succeeded before the error. Even a revert to the
            // previous revision must be announced again.
            force = true;
            problem = "delivery";
          }
          return;
        }
        if (signal.aborted) return;
        last = change;
      }
      problem = null;
      failures = 0;
    } catch {
      await failed("read");
    } finally {
      busy = false;
      scheduleNext();
    }
  }

  function stop() {
    if (signal.aborted) return;
    life.abort();
    clearTimeout(timer);
    detach?.();
    detach = undefined;
    queued = null;
  }

  function optOut() {
    stop();
    last = null;
    problem = null;
    // Do not queue behind a stalled scan or delivery. Concurrent requests share one
    // enqueue. If the local enqueue fails, its caller can explicitly retry optOut().
    revocation ??= Promise.resolve().then(onRevoke).catch((err: unknown) => {
      revocation = undefined;
      throw err;
    });
    return revocation;
  }

  request("now");
  return {
    wake: () => request("now"),
    // A delivery check saw different bytes before this watch's next scan.
    // Keep the normal settle window but announce even a revert to the same bytes.
    reconfirm() {
      if (signal.aborted) return;
      force = true;
      request("soon");
    },
    reconnect() {
      if (signal.aborted) return;
      force = true;
      request("now");
    },
    stop,
    optOut,
    get lastComplete() { return last; },
    get problem() { return problem; },
  };
}
