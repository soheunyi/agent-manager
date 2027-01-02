// Force changes of session at each network boundary without timers or a listener.
import { afterEach, expect, it } from "vitest";
import * as api from "../web/src/api.ts";
import { createFallbackClient } from "../web/src/laptopFallback/client.ts";
import { newNote } from "../web/src/research/notes.ts";
import { ResearchStore } from "../web/src/research/store.ts";

const health = "/api/fallback/health";
const projects = "/api/fallback/projects";
const view = "/api/fallback/atlas/p";
const app = "/api/fallback/open-app";
const map = view + "/map";
const ok = { ok: true, mode: "laptop-fallback", authority: "hub-sealed", capabilities: { notesWrite: true } };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function delayed<T>() {
  let resolve!: (value: T) => void;
  const wait = new Promise<T>(done => { resolve = done; });
  return { resolve, wait };
}

function fixture() {
  const calls: { path: string; auth: string; body: string }[] = [];
  const next = new Map<string, () => Response | Promise<Response>>();
  const client = createFallbackClient(() => [], async (url, init = {}) => {
    const path = String(url), auth = new Headers(init.headers).get("authorization")!;
    calls.push({ path, auth, body: String(init.body ?? "") });
    const planned = next.get(path);
    if (planned) { next.delete(path); return planned(); }
    if (path === health) return reply(ok);
    if (path === projects) return reply({ projects: [{ projectId: "p", name: auth.endsWith("B") ? "New" : "Old", root: "/demo" }] });
    if (path === app) return reply({ ok: true });
    if (path === map) return reply({ revision: "r2" });
    if (path !== view) throw Error("Unexpected route");
    return reply({ state: "ready", root: "/demo", project: "p", revision: "r1", records: [], skipped: [], links: [],
      map: { notes: [{ ...newNote("n", 0, 0), text: "on disk" }], edges: [] } });
  });
  api.setTransport(client.request);
  const store = new ResearchStore("p", { load: api.loadAtlas, save: api.saveAtlasMap, link: api.linkAtlasNote });
  const pause = (path: string, inBody = false) => {
    const started = delayed<void>(), release = delayed<Response>();
    next.set(path, () => {
      if (!inBody) { started.resolve(); return release.wait; }
      const answer = reply({});
      answer.text = async () => { started.resolve(); return (await release.wait).text(); };
      return answer;
    });
    return { started: started.wait, resume: release.resolve };
  };
  const stop = async () => {
    next.set(health, () => reply({}, 401));
    await expect(api.loadAtlas("p")).rejects.toMatchObject({ status: 503 });
    expect(client.get().state).toBe("stopped");
  };
  return { client, calls, store, next, pause, stop };
}

afterEach(() => api.setTransport(null));

it.each([health, projects])("publishes no access until %s finishes and ignores a superseded connect", async path => {
  const { client, pause, calls } = fixture();
  const gate = pause(path);
  const old = client.connect("A");
  await gate.started;
  expect(client.get().state).not.toBe("open");
  await expect(api.loadAtlas("p")).rejects.toMatchObject({ status: 503 });
  expect((await client.openApp("codex")).result).toBe("no");
  await client.connect("B");
  const count = calls.length;
  gate.resume(reply(path === health ? ok : { projects: [] }));
  await old;
  expect(calls).toHaveLength(count);
  expect(client.get()).toMatchObject({ state: "open", session: 1, projects: [{ name: "New" }] });
});

it.each([health, map])("keeps both edits unsaved across a key change during %s until explicit retry", async path => {
  const { client, pause, calls, store, stop } = fixture();
  await client.connect("A");
  await store.load();
  const gate = pause(path, path === map);
  store.finish("n", "first edit");
  const saving = store.save();
  await gate.started;
  await stop();
  store.finish("n", "newer edit");
  await client.connect("B");
  gate.resume(reply(path === health ? ok : { revision: "r2" }));
  await saving;
  const puts = () => calls.filter(c => c.path === map);
  expect(puts().map(c => c.auth)).toEqual(path === map ? ["Bearer A"] : []);
  expect(store.get().saving).toBe("failed");
  expect(store.atRisk).toBe(true);
  expect(store.get().map.notes[0]?.text).toBe("newer edit");
  await store.save();
  expect(puts().at(-1)).toMatchObject({ auth: "Bearer B", body: expect.stringContaining("newer edit") });
  expect(store.atRisk).toBe(false);
});

it.each(["A", "B"])("does not dispatch a pending click after a reconnect to %s", async key => {
  const { client, pause, calls, stop } = fixture();
  await client.connect("A");
  const gate = pause(health);
  const opening = client.openApp("claude");
  await gate.started;
  await stop();
  await client.connect(key);
  gate.resume(reply(ok));
  expect((await opening).result).toBe("no");
  expect(calls.filter(c => c.path === app)).toHaveLength(0);
});

it.each([200, 401, 409, 503])("ignores a late %i response from the old session without checking the replacement", async status => {
  const { client, pause, calls } = fixture();
  await client.connect("A");
  const gate = pause(view);
  const pending = api.loadAtlas("p");
  await gate.started;
  await client.connect("B");
  const count = calls.length;
  gate.resume(reply({ code: status === 503 ? "legacy_registry_unsealed" : undefined }, status));
  await expect(pending).rejects.toMatchObject({ status: 503 });
  expect(calls).toHaveLength(count);
  expect(client.get()).toMatchObject({ state: "open", session: 2 });
});

it("ignores a stale error recheck and preserves the new connection", async () => {
  const { client, next, pause } = fixture();
  await client.connect("A");
  const checked = delayed<void>();
  let gate!: ReturnType<typeof pause>;
  next.set(view, () => { gate = pause(health); checked.resolve(); return reply({}, 409); });
  const read = api.loadAtlas("p");
  await checked.wait;
  await gate.started;
  await client.connect("B");
  gate.resume(reply({}, 401));
  await expect(read).rejects.toMatchObject({ status: 503 });
  expect(client.get().state).toBe("open");
});

it("reports a stale app receipt as uncertain", async () => {
  const { client, pause } = fixture();
  await client.connect("A");
  const gate = pause(app, true);
  const old = client.openApp("agy");
  await gate.started;
  await client.connect("B");
  gate.resume(reply({ ok: true }));
  expect(await old).toEqual({ result: "unsure" });
});

it("reports an uncertain handoff without retrying or stopping the page", async () => {
  const { client, next, calls } = fixture();
  await client.connect("A");
  next.set(app, () => reply({ code: "app_open_uncertain" }, 503));
  expect(await client.openApp("agy")).toEqual({ result: "unsure" });
  expect(calls.filter(c => c.path === app)).toHaveLength(1);
  expect(client.get().state).toBe("open");
});

it("does not let an old network error stop a fresh session", async () => {
  const { client, pause, calls } = fixture();
  await client.connect("A");
  const gate = pause(view, true);
  const old = api.loadAtlas("p");
  await gate.started;
  await client.connect("B");
  const count = calls.length;
  const broken = reply({});
  broken.text = async () => { throw new TypeError("lost response"); };
  gate.resume(broken);
  await expect(old).rejects.toMatchObject({ status: 503 });
  expect(client.get().state).toBe("open");
  expect(calls).toHaveLength(count);
});

it("never dispatches a save if the session changes during serialization", async () => {
  const { client, calls } = fixture();
  await client.connect("A");
  let connecting!: Promise<void>;
  const body = { toJSON() { connecting = client.connect("B"); return {}; } };
  await expect(client.request("PUT", "/api/atlas/p/map", body)).rejects.toMatchObject({ status: 503 });
  await connecting;
  expect(calls.some(c => c.path === map)).toBe(false);
  expect(client.get().state).toBe("open");
});

it("protects Undo during a delayed deletion receipt and a reconnect reload", async () => {
  const { client, calls, pause, next, store } = fixture();
  await client.connect("A");
  await store.load();
  const gate = pause(map, true);
  store.remove("n");
  const writing = store.save();
  await gate.started;
  store.undo();
  expect(store.atRisk).toBe(true);
  await client.connect("B");
  const deleted = () => reply({ state: "ready", root: "/demo", project: "p", revision: "r2", records: [], skipped: [], links: [],
    map: { notes: [], edges: [] } });
  next.set(view, deleted);
  await store.load();
  next.set(view, deleted);
  gate.resume(reply({ revision: "r2" }));
  await writing;
  await expect.poll(() => store.get().saving).toBe("failed");
  await expect.poll(() => next.has(view)).toBe(false);
  expect(store.get()).toMatchObject({ saving: "failed", map: { notes: [{ text: "on disk" }] } });
  expect(store.atRisk).toBe(true);
  expect(calls.filter(c => c.path === map)).toHaveLength(1);
  await store.save();
  const puts = calls.filter(c => c.path === map);
  expect(puts).toHaveLength(2);
  expect(JSON.parse(puts[1]!.body)).toMatchObject({ revision: "r2", map: { notes: [{ text: "on disk" }] } });
  expect(store.atRisk).toBe(false);
});

it("does not treat a refused save as an uncertain write when it was never sent", async () => {
  const { client, next, calls, store } = fixture();
  await client.connect("A");
  await store.load();
  next.set(health, () => reply({}, 401));
  store.remove("n");
  await store.save();
  store.undo();
  await store.save();
  expect(calls.filter(c => c.path === map)).toHaveLength(0);
  expect(store.atRisk).toBe(false);
  await client.connect("B");
  await store.load();
  expect(store.get().saving).toBe("saved");
});

it("keeps Undo if the health recheck fails after an inconclusive save response", async () => {
  const { client, next, store, calls } = fixture();
  await client.connect("A");
  await store.load();
  next.set(map, () => {
    next.set(health, () => reply({}, 401));
    return reply({}, 500);
  });
  store.remove("n");
  await store.save();
  store.undo();
  expect(store.atRisk).toBe(true);
  expect(client.get().state).toBe("stopped");
  await client.connect("B");
  next.set(view, () => reply({ state: "ready", root: "/demo", project: "p", revision: "r2", records: [], skipped: [], links: [],
    map: { notes: [], edges: [] } }));
  await store.load();
  expect(store.get()).toMatchObject({ saving: "failed", map: { notes: [{ text: "on disk" }] } });
  expect(calls.filter(c => c.path === map)).toHaveLength(1);
});
