// Gets the copies for the page, and decides what may stay on the screen. Research text is only in this state, never in
// the storage of the browser. Each text belongs to one version of one overview, and the two are never mixed.

import { CURRENT, readItem, readOverview, type PhoneOverview } from "../../../shared/phoneResearch.ts";

export const ROOT = "/phone/research/";
/** `waiting`: a newer copy is there, so the Hub does not give this text of the shown one any more. */
export type ItemState = { state: "loading" | "failed" | "missing" | "waiting" } | { state: "ready"; text: string };
export interface ReaderState {
  /** `ended`: access is gone, and with it all that was shown. */
  phase: "loading" | "failed" | "ready" | "ended";
  /** Only after `ended`: the sign-in does not count any more, or it does not open this. */
  why: "sign-in" | "access" | null;
  projects: readonly string[];
  /** Titles of the projects, as far as they are known. */
  names: Readonly<Record<string, string>>;
  chosen: string | null;
  /** The copy on the screen, with the version as the server wrote it. */
  view: { version: string; overview: PhoneOverview } | null;
  /** Why there is no `view`. */
  blank: "loading" | "none" | "failed" | "unreadable" | null;
  items: Readonly<Record<string, ItemState>>;
  /** A newer copy is there. The user decides when to show it. */
  newer: boolean;
  /** The newer copy is on its way. */
  busy: boolean;
  /** The last look at the Hub failed. What was loaded before stays. */
  away: boolean;
}

type Answer =
  | { kind: "ok"; json: unknown; version: string | null }
  | { kind: "sign-in" | "access" | "none" | "changed" | "away" | "unreadable" | "stopped" };
const KINDS: Record<number, "sign-in" | "access" | "none" | "changed"> = { 401: "sign-in", 403: "access", 404: "none", 412: "changed" };
const ANSWER_MS = 20_000;
// One strong version. A weak one could stand for another copy, so nothing can be asked with it.
const VERSION = /^"[\w.-]{1,128}"$/;
const PROJECT = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

const EMPTY: ReaderState = {
  phase: "loading", why: null, projects: [], names: {}, chosen: null, view: null, blank: null, items: {}, newer: false, busy: false, away: false,
};

export function createReader(ask: typeof fetch = (...args) => fetch(...args)) {
  let state = EMPTY;
  const listeners = new Set<() => void>();
  const set = (next: Partial<ReaderState>) => {
    state = { ...state, ...next };
    for (const run of listeners) run();
  };
  /** Ends with the access. */
  const life = new AbortController();
  /** Ends when another project, or another copy of it, comes on the screen. */
  let turn = new AbortController();

  async function get(path: string, signal: AbortSignal, version?: string): Promise<Answer> {
    const own = new AbortController();
    const stop = () => own.abort();
    const timer = setTimeout(stop, ANSWER_MS);
    signal.addEventListener("abort", stop);
    try {
      if (signal.aborted) return { kind: "stopped" };
      const res = await ask(`${ROOT}api/projects${path}`, {
        headers: version === undefined ? {} : { "if-match": version },
        cache: "no-store", credentials: "same-origin", redirect: "error", referrerPolicy: "no-referrer", signal: own.signal,
      });
      const text = res.ok ? await res.text() : "";
      if (signal.aborted) return { kind: "stopped" };
      if (!res.ok) return { kind: KINDS[res.status] ?? "away" };
      try {
        return { kind: "ok", json: JSON.parse(text), version: res.headers.get("etag") };
      } catch {
        return { kind: "unreadable" };
      }
    } catch {
      return { kind: signal.aborted ? "stopped" : "away" };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }

  /** Drops everything that was protected, also what is still on its way. */
  const end = (why: "sign-in" | "access") => {
    life.abort();
    turn.abort();
    set({ ...EMPTY, phase: "ended", why });
  };
  const nextTurn = () => {
    turn.abort();
    return (turn = new AbortController()).signal;
  };
  const read = (answer: Answer, project: string) => {
    if (answer.kind !== "ok") return null;
    const overview = readOverview(answer.json, project);
    return overview && answer.version && VERSION.test(answer.version) ? { version: answer.version, overview } : null;
  };

  /** Asks for the overview. `take` puts a newer copy on the screen. Without it, the newer copy is only offered. */
  async function look(take: boolean): Promise<void> {
    const project = state.chosen;
    if (state.phase !== "ready" || project === null || state.busy) return;
    const { signal } = turn;
    if (!state.view) set({ blank: "loading" });
    set({ busy: take });
    const answer = await get(`/${project}`, signal);
    if (signal.aborted || answer.kind === "stopped") return;
    if (answer.kind === "sign-in" || answer.kind === "access") return end(answer.kind);
    const was = state.view;
    if (answer.kind === "none") {
      nextTurn();
      return set({ view: null, blank: "none", items: {}, newer: false, busy: false, away: false });
    }
    const view = read(answer, project);
    if (!view) return set({ busy: false, away: was !== null, blank: was ? null : answer.kind === "away" ? "failed" : "unreadable" });
    const names = { ...state.names, [project]: view.overview.title };
    if (was && was.version === view.version) {
      // The same copy. Only what the Hub knows about the laptop can be new.
      const items = Object.fromEntries(Object.entries(state.items).filter(([, item]) => item.state !== "waiting"));
      return set({ names, view: { ...was, overview: { ...was.overview, sync: view.overview.sync } }, items, newer: false, busy: false, away: false });
    }
    if (was && !take) return set({ newer: true, busy: false, away: false });
    nextTurn();
    set({ names, view, blank: null, items: {}, newer: false, busy: false, away: false });
  }

  /** The list has IDs only. So the page asks once for each other overview, and keeps the title alone. */
  async function nameOthers(): Promise<void> {
    for (const id of state.projects) {
      if (life.signal.aborted) return;
      if (state.names[id] !== undefined) continue;
      const answer = await get(`/${id}`, life.signal);
      if (answer.kind === "stopped") return;
      if (answer.kind === "sign-in") return end("sign-in");
      if (answer.kind === "access" && id === state.chosen) return end("access");
      if (answer.kind === "access") set({ projects: state.projects.filter((p) => p !== id) });
      const view = read(answer, id);
      if (view) set({ names: { ...state.names, [id]: view.overview.title } });
    }
  }

  return {
    get: () => state,
    subscribe: (run: () => void) => {
      listeners.add(run);
      return () => void listeners.delete(run);
    },
    async start(): Promise<void> {
      if (life.signal.aborted) return;
      set(EMPTY);
      const answer = await get("", life.signal);
      if (answer.kind === "stopped") return;
      if (answer.kind === "sign-in" || answer.kind === "access") return end(answer.kind);
      const projects = answer.kind === "ok" ? (answer.json as { projects?: unknown } | null)?.projects : null;
      if (!Array.isArray(projects) || !projects.every((p) => typeof p === "string" && PROJECT.test(p))) return set({ phase: "failed" });
      set({ phase: "ready", projects, chosen: projects[0] ?? null });
      await look(true);
      await nameOthers();
    },
    async choose(project: string): Promise<void> {
      if (state.phase !== "ready" || project === state.chosen || !state.projects.includes(project)) return;
      nextTurn();
      set({ chosen: project, view: null, blank: "loading", items: {}, newer: false, busy: false, away: false });
      await look(true);
    },
    /** Shows the newest copy. */
    refresh: () => look(true),
    /** Looks if there is a newer copy, and changes nothing that is on the screen. */
    check: () => look(false),
    /** Loads one text of the copy on the screen. */
    async open(id: string): Promise<void> {
      const { view, chosen } = state;
      if (!view || state.items[id]?.state === "ready" || state.items[id]?.state === "loading") return;
      const { copy } = view.overview;
      if (id === CURRENT ? !copy.current : !copy.records.some((r) => r.id === id) && !copy.notes.some((n) => n.id === id)) return;
      const { signal } = turn;
      const put = (item: ItemState, more: Partial<ReaderState> = {}) => set({ ...more, items: { ...state.items, [id]: item } });
      // The Hub has another copy by now and would refuse.
      if (state.newer) return put({ state: "waiting" });
      put({ state: "loading" });
      const answer = await get(`/${chosen}/items/${id}`, signal, view.version);
      if (signal.aborted || answer.kind === "stopped") return;
      if (answer.kind === "sign-in" || answer.kind === "access") return end(answer.kind);
      if (answer.kind === "changed" || (answer.kind === "ok" && answer.version !== view.version)) return put({ state: "waiting" }, { newer: true });
      if (answer.kind === "none") return put({ state: "missing" });
      const item = answer.kind === "ok" ? readItem(answer.json, id) : null;
      put(item ? { state: "ready", text: item.text } : { state: "failed" });
    },
  };
}
export type Reader = ReturnType<typeof createReader>;
