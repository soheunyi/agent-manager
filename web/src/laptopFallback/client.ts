// The only way out of the page for a laptop without its Hub. It knows six routes and refuses all others before they
// reach the network. It writes only while the server says that the registry of this laptop is sealed.
//
// The normal server can take over the address at any moment, also between a question and a save. So every address here
// starts with /api/fallback/, which the normal server does not have.

import type { Transport } from "../api.ts";

export interface FallbackProject {
  projectId: string;
  name: string;
  root: string;
}
/**
 * `key`: the server does not accept the access key. `unsealed`: Atlas on this laptop is not set aside for the Hub.
 * `other`: something else answers at this address. `silent`: nothing answers.
 */
export type Stop = "key" | "unsealed" | "other" | "silent";
export interface FallbackStatus {
  /** `new` has no key yet. After `stopped` nothing goes out until the user asks for a new look. */
  state: "new" | "open" | "stopped";
  why: Stop | null;
  /** null until the first list. */
  projects: FallbackProject[] | null;
  canSave: boolean;
  canOpen: boolean;
  /** Goes up with each successful `connect`. */
  session: number;
}

const ID = "[A-Za-z0-9][A-Za-z0-9._-]{0,127}";
const ALLOWED = [
  /^GET \/api\/fallback\/(?:health|projects)$/,
  new RegExp(`^GET /api/atlas/${ID}$`),
  new RegExp(`^PUT /api/atlas/${ID}/map$`),
  new RegExp(`^GET /api/atlas/${ID}/source\\?[^#]*$`),
  new RegExp(`^POST /api/atlas/${ID}/source/open$`),
];
/** Where a request of the shared components goes in this mode, or null if it goes nowhere. */
export const routeOf = (method: string, path: string): string | null =>
  ALLOWED.some((a) => a.test(`${method} ${path}`)) ? path.replace(/^\/api\/atlas\//, "/api/fallback/atlas/") : null;

const ANSWER_MS = 15_000;
const SAID: Record<Stop, string> = {
  key: "the access key is not accepted",
  unsealed: "this laptop is not set aside for the Hub any more",
  other: "another server answers at this address",
  silent: "the server of this laptop does not answer",
};
const failure = (message: string, status: number) => Object.assign(new Error(message), { status });
const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const fields = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});
const isProject = (v: unknown): v is FallbackProject => ["projectId", "name", "root"].every((k) => typeof fields(v)[k] === "string");

/** `unsaved` names the projects with words that are not in their file, so that a new list never hides them. */
export function createFallbackClient(unsaved: () => readonly string[] = () => [], ask: typeof fetch = (...args) => fetch(...args)) {
  /** Only here, so it ends with the page. */
  let key: string | null = null;
  let status: FallbackStatus = { state: "new", why: null, projects: null, canSave: false, canOpen: false, session: 0 };
  const listeners = new Set<() => void>();
  const set = (next: Partial<FallbackStatus>) => {
    status = { ...status, ...next };
    for (const run of listeners) run();
  };
  const stop = (why: Stop): Error => {
    set({ state: "stopped", why });
    return failure(SAID[why], 503);
  };

  const send = async (method: string, path: string, body?: unknown): Promise<{ ok: boolean; code: number; data: Record<string, unknown>; json: boolean }> => {
    let res: Response;
    try {
      res = await ask(path, {
        method, headers: { authorization: `Bearer ${key ?? ""}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(ANSWER_MS),
      });
      // An answer that breaks off fails here, like one that never came.
      const answer = parsed(await res.text());
      const data = fields(answer);
      if (res.status === 401) throw stop("key");
      if (data.code === "legacy_registry_unsealed") throw stop("unsealed");
      return { ok: res.ok, code: res.status, data, json: answer === data };
    } catch (err) {
      throw status.state === "stopped" ? err : stop("silent");
    }
  };
  /** Asked before each request, and after each refusal, because the normal server can take over this address. */
  const check = async () => {
    const { ok, data } = await send("GET", "/api/fallback/health");
    if (data.mode !== "laptop-fallback" || data.authority !== "hub-sealed") throw stop("other");
    if (!ok || data.ok !== true) throw stop("unsealed");
    const can = fields(data.capabilities);
    return { canSave: can.notesWrite === true, canOpen: can.sourceOpen === true };
  };

  const request = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const route = routeOf(method, path);
    if (!route) throw failure("this is not available without the Hub", 403);
    if (status.state !== "open") throw failure(status.why ? SAID[status.why] : "there is no access key yet", 503);
    const can = await check();
    if (method === "PUT" && !can.canSave) throw failure("notes cannot be saved on this computer", 501);
    // Another request can have found out in between.
    if (status.state !== "open") throw failure(SAID[status.why!], 503);
    const { ok, code, data, json } = await send(method, route, body);
    if (!ok) {
      // A server that does not know this route refuses it too, so first see who that was.
      await check();
      throw failure(typeof data.error === "string" ? data.error : `request failed (${code})`, code);
    }
    // Words count as saved only when this server says so.
    if (!json || (method === "PUT" && typeof data.revision !== "string")) throw stop("other");
    return data;
  };
  return {
    get: () => status,
    subscribe: (run: () => void) => {
      listeners.add(run);
      return () => void listeners.delete(run);
    },
    request: request as Transport,
    /** Looks at the server again, with a new key if there is one. Only the user starts this. */
    async connect(next?: string): Promise<void> {
      if (next !== undefined) key = next.trim();
      // A header cannot hold anything else.
      if (!key || !/^[!-~]+$/.test(key)) return void stop("key");
      set({ state: "open", why: null });
      try {
        const can = await check();
        const { ok, data } = await send("GET", "/api/fallback/projects");
        if (!ok || !Array.isArray(data.projects)) throw stop("other");
        const projects = data.projects.filter(isProject).map(({ projectId, name, root }) => ({ projectId, name, root }));
        const kept = (status.projects ?? []).filter((p) => unsaved().includes(p.projectId) && !projects.some((q) => q.projectId === p.projectId));
        set({ ...can, projects: [...projects, ...kept], session: status.session + 1 });
      } catch {
        // `status` says why.
      }
    },
  };
}
export type FallbackClient = ReturnType<typeof createFallbackClient>;
