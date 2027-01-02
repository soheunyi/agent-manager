// The only way out of the page for a laptop without its Hub. It knows seven routes and refuses all others before they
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
  state: "new" | "checking" | "open" | "stopped";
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
/** The apps that the server can open. It takes one of these words and nothing else, so no chat, file or address. */
export const APPS = [{ id: "codex", name: "Codex" }, { id: "claude", name: "Claude" }, { id: "agy", name: "Antigravity" }] as const;
export type AppId = (typeof APPS)[number]["id"];
/** `unsure`: the request went out, and no answer says what came of it. */
export type Opening = { result: "opened" } | { result: "unsure" } | { result: "no"; why: string };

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
  // Object identity distinguishes attempts even when the user reuses the same key.
  type Attempt = { readonly key: string };
  let current: Attempt = { key: "" };
  const requireCurrent = (attempt: Attempt, saveSent = false) => {
    if (attempt !== current) throw Object.assign(failure("the laptop connection changed", 503), { saveUncertain: saveSent });
  };
  let status: FallbackStatus = { state: "new", why: null, projects: null, canSave: false, canOpen: false, session: 0 };
  const listeners = new Set<() => void>();
  const set = (next: Partial<FallbackStatus>) => {
    status = { ...status, ...next };
    for (const run of listeners) run();
  };
  class Refused extends Error { readonly status = 503; }
  const stop = (attempt: Attempt, why: Stop): Error => {
    requireCurrent(attempt);
    current = { key: attempt.key };
    set({ state: "stopped", why, canSave: false, canOpen: false });
    return new Refused(SAID[why]);
  };

  /** Without an answer the page stops, unless there is an `openId`, which marks one click on an app. */
  const send = async (attempt: Attempt, method: string, path: string, body?: unknown, openId?: string): Promise<{ ok: boolean; code: number; data: Record<string, unknown>; json: boolean }> => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    requireCurrent(attempt);
    let res: Response, text: string;
    try {
      res = await ask(path, {
        method, headers: { authorization: `Bearer ${attempt.key}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...(openId && { "x-atlas-open-id": openId }) },
        body: payload, cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(ANSWER_MS),
      });
      requireCurrent(attempt, method === "PUT");
      text = await res.text();
    } catch (err) {
      // A PUT that reached fetch may have committed, even if its answer was lost.
      requireCurrent(attempt, method === "PUT");
      if (openId) throw err;
      throw Object.assign(stop(attempt, "silent"), { saveUncertain: method === "PUT" });
    }
    requireCurrent(attempt, method === "PUT");
    const answer = parsed(text);
    const data = fields(answer);
    if (res.status === 401) throw stop(attempt, "key");
    if (data.code === "legacy_registry_unsealed") throw stop(attempt, "unsealed");
    return { ok: res.ok, code: res.status, data, json: answer === data };
  };
  /** Asked before each request, and after each refusal, because the normal server can take over this address. */
  const check = async (attempt: Attempt) => {
    const { ok, data } = await send(attempt, "GET", "/api/fallback/health");
    requireCurrent(attempt);
    if (data.mode !== "laptop-fallback" || data.authority !== "hub-sealed") throw stop(attempt, "other");
    if (!ok || data.ok !== true) throw stop(attempt, "unsealed");
    const can = fields(data.capabilities);
    return { canSave: can.notesWrite === true, canOpen: can.sourceOpen === true };
  };

  const request = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const route = routeOf(method, path);
    if (!route) throw failure("this is not available without the Hub", 403);
    if (status.state !== "open") throw failure(status.why ? SAID[status.why] : "there is no access key yet", 503);
    const attempt = current;
    const can = await check(attempt);
    requireCurrent(attempt);
    if (method === "PUT" && !can.canSave) throw failure("notes cannot be saved on this computer", 501);
    const { ok, code, data, json } = await send(attempt, method, route, body);
    requireCurrent(attempt, method === "PUT");
    if (!ok) {
      // A map lock (503) or a rejected request did not write. An unexpected server
      // error may follow a commit, even if the health recheck fails as well.
      const saveUncertain = method === "PUT" && code >= 500 && code !== 503;
      try {
        await check(attempt);
        requireCurrent(attempt);
      } catch (err) {
        if (saveUncertain && err instanceof Error) Object.assign(err, { saveUncertain });
        throw err;
      }
      const error = failure(typeof data.error === "string" ? data.error : `request failed (${code})`, code);
      throw Object.assign(error, { saveUncertain });
    }
    // Words count as saved only when this server says so.
    if (!json || (method === "PUT" && typeof data.revision !== "string")) {
      throw Object.assign(stop(attempt, "other"), { saveUncertain: method === "PUT" });
    }
    return data;
  };
  /**
   * Opens one app, once. It is not part of `request`, so no shared component can reach it. A lost answer stops the page
   * only if the server itself is gone, because an app that opens slowly is no reason to stop saving.
   *
   * Chrome repeats a request by itself when a connection ends without an answer. The repeat has the same ID, so the
   * server can tell it from another click. It then says 409, which does not tell whether the app opened.
   */
  const openApp = async (app: AppId): Promise<Opening> => {
    const no = (err: unknown): Opening => ({ result: "no", why: (err as Error).message });
    if (!APPS.some((a) => a.id === app)) return no(failure("this app is not on the list", 403));
    if (status.state !== "open") return no(failure(status.why ? SAID[status.why] : "there is no access key yet", 503));
    const attempt = current;
    let id: string;
    try {
      id = crypto.randomUUID();
      await check(attempt);
      requireCurrent(attempt);
    } catch (err) {
      return no(err);
    }
    // After dispatch, neither a changed session nor a missing reply proves that the app stayed closed.
    const unsure: Opening = { result: "unsure" };
    let response;
    try {
      response = await send(attempt, "POST", "/api/fallback/open-app", { app }, id);
      requireCurrent(attempt);
    } catch (err) {
      if (err instanceof Refused) return no(err);
      if (current === attempt) await check(attempt).catch(() => {});
      return unsure;
    }
    const { ok, code, data, json } = response;
    if (ok && json && data.ok === true) return { result: "opened" };
    const ambiguous = ok || code === 409 || (code >= 500 && data.code !== "app_unavailable");
    try {
      await check(attempt);
      requireCurrent(attempt);
    } catch (err) {
      return !ambiguous && err instanceof Refused ? no(err) : unsure;
    }
    if (ambiguous) return unsure;
    if (data.code === "app_unavailable") return no(failure("it is not available on this laptop", code));
    return no(failure(typeof data.error === "string" ? data.error : `request failed (${code})`, code));
  };
  return {
    get: () => status,
    subscribe: (run: () => void) => {
      listeners.add(run);
      return () => void listeners.delete(run);
    },
    request: request as Transport,
    openApp,
    /** Looks at the server again, with a new key if there is one. Only the user starts this. */
    async connect(next?: string): Promise<void> {
      const attempt = { key: next === undefined ? current.key : next.trim() };
      current = attempt;
      if (!/^[!-~]+$/.test(attempt.key)) return void stop(attempt, "key");
      set({ state: "checking", why: null, canSave: false, canOpen: false });
      try {
        const can = await check(attempt);
        requireCurrent(attempt);
        const { ok, data } = await send(attempt, "GET", "/api/fallback/projects");
        requireCurrent(attempt);
        if (!ok || !Array.isArray(data.projects)) throw stop(attempt, "other");
        const projects = data.projects.filter(isProject).map(({ projectId, name, root }) => ({ projectId, name, root }));
        const kept = (status.projects ?? []).filter((p) => unsaved().includes(p.projectId) && !projects.some((q) => q.projectId === p.projectId));
        requireCurrent(attempt);
        set({ state: "open", ...can, projects: [...projects, ...kept], session: status.session + 1 });
      } catch {
        if (current === attempt) stop(attempt, "other");
      }
    },
  };
}
export type FallbackClient = ReturnType<typeof createFallbackClient>;
