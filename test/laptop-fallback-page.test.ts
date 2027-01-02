// The page for a laptop without its Hub: what it may ask for, when it stops, and what it leaves out. Invented data only.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { AtlasView } from "../shared/projectAtlas.ts";
import * as api from "../web/src/api.ts";
import { createFallbackClient, routeOf } from "../web/src/laptopFallback/client.ts";
import { LaptopFallback } from "../web/src/laptopFallback/LaptopFallback.tsx";
import { FileReader, OpensFiles, Prose } from "../web/src/overview/Prose.tsx";
import { newNote } from "../web/src/research/notes.ts";
import { Reader } from "../web/src/research/Reader.tsx";
import { ResearchMap } from "../web/src/research/ResearchMap.tsx";
import { ResearchStore, type ResearchApi } from "../web/src/research/store.ts";

const KEY = "invented-key-0123456789-0123456789";
const ROOT = "/work/tides";
const health = (more: object = {}) => ({ ok: true, mode: "laptop-fallback", authority: "hub-sealed", capabilities: { notesRead: true, notesWrite: true, sourceOpen: true }, ...more });
const view = (): Extract<AtlasView, { state: "ready" }> => ({
  state: "ready", root: ROOT, project: "tides", revision: "r1", map: { notes: [{ ...newNote("n1", 0, 0), text: "Cold nights" }], edges: [] }, records: [], skipped: [], links: [],
});
type Answer = [status: number, body: unknown] | Error;

/** A server in memory. `rules` can answer a route in its own way. */
function setup(rules: Record<string, () => Answer> = {}, unsaved: () => string[] = () => []) {
  const asked: { line: string; init: RequestInit }[] = [];
  const at = { view: view(), projects: [{ projectId: "p1", name: "tides", root: ROOT, historyBound: true }] };
  const usual = (line: string, body: string): Answer => {
    if (line === "GET /api/fallback/health") return [200, health()];
    if (line === "GET /api/fallback/projects") return [200, { mode: "laptop-fallback", projects: at.projects }];
    if (line === "GET /api/fallback/atlas/p1") return [200, structuredClone(at.view)];
    if (line === "PUT /api/fallback/atlas/p1/map") {
      const sent = JSON.parse(body);
      if (sent.revision !== at.view.revision) return [409, { error: "the map changed elsewhere" }];
      Object.assign(at.view, { map: sent.map, revision: `${at.view.revision}+` });
      return [200, { revision: at.view.revision }];
    }
    return [404, { error: "unknown" }];
  };
  const client = createFallbackClient(unsaved, async (path, init = {}) => {
    const line = `${init.method} ${path}`;
    asked.push({ line, init });
    const answer = (rules[line] ?? (() => usual(line, String(init.body))))();
    if (answer instanceof Error) throw answer;
    return new Response(JSON.stringify(answer[1]), { status: answer[0] });
  });
  const lines = () => asked.map((a) => a.line);
  return { client, asked, lines, at, rules, puts: () => lines().filter((l) => l.startsWith("PUT")).length };
}
const PUT = ["PUT", "/api/atlas/p1/map", { root: ROOT, revision: "r1", map: view().map }] as const;

afterEach(() => api.setTransport(null));

describe("what the page may ask for", () => {
  it("is six routes and nothing that looks like them", () => {
    for (const [ok, route] of [
      ["GET /api/fallback/health", "/api/fallback/health"], ["GET /api/fallback/projects", "/api/fallback/projects"], ["GET /api/atlas/p1", "/api/fallback/atlas/p1"],
      ["PUT /api/atlas/p1/map", "/api/fallback/atlas/p1/map"], ["POST /api/atlas/p1/source/open", "/api/fallback/atlas/p1/source/open"],
      ["GET /api/atlas/p1/source?root=%2Fwork&path=..%2Fa.md&from=record", "/api/fallback/atlas/p1/source?root=%2Fwork&path=..%2Fa.md&from=record"],
    ] as const) {
      expect(routeOf(...(ok.split(" ") as [string, string])), ok).toBe(route);
    }
    for (const bad of ["GET /api/stream", "GET /api/snapshot", "POST /api/open-file", "GET /api/atlas/p1/choices", "PUT /api/atlas/p1/project", "DELETE /api/atlas/p1/project", "PUT /api/atlas/p1/links", "POST /api/atlas/p1/map", "PUT /api/atlas/p1", "GET /api/atlas/../agents", "GET /api/atlas/p1/source/open", "GET /api/atlas/p1/source", "GET /api/fallback/health?token=x", "PUT /api/fallback/atlas/p1/map", "GET //elsewhere/api/fallback/health", "POST /api/act/send", "GET /api/atlas/p%2F1"]) {
      expect(routeOf(...(bad.split(" ") as [string, string])), bad).toBeNull();
    }
  });

  it("holds for every call of the shared client, before the network", async () => {
    const { client, lines } = setup();
    await client.connect(KEY);
    api.setTransport(client.request);
    const before = lines().length;
    const calls = [
      () => api.openFile("/etc/hosts", null), () => api.atlasChoices("p1"), () => api.chooseAtlasProject("p1", "/x"), () => api.chooseAtlasProject("p1", null),
      () => api.linkAtlasNote("p1", { root: ROOT, noteId: "n1", place: "p1", on: true }), () => api.sendPrompt("a", "hi"), () => api.openAgent("a"), () => api.listMessages("a"),
      () => api.createIdea("p1", "x"), () => api.loadHubChats(), () => api.readTriage(), () => api.loadIdeaCanvas("p1"), () => api.deleteWorkstream("p1"),
    ];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ status: 403 });
    expect(lines()).toHaveLength(before);
    await expect(api.loadAtlas("p1")).resolves.toMatchObject({ state: "ready" });
  });

  it("carries the key in a header only, and never follows a redirect or sends cookies", async () => {
    const { client, asked } = setup();
    await client.connect(`  ${KEY}\n`);
    await client.request(...PUT);
    for (const { line, init } of asked) {
      expect(init.headers).toMatchObject({ authorization: `Bearer ${KEY}` });
      expect(init).toMatchObject({ redirect: "error", credentials: "omit", cache: "no-store" });
      expect(line + String(init.body ?? "")).not.toContain(KEY);
    }
    expect(JSON.stringify(client.get())).not.toContain(KEY);
  });

  it("is nothing without a key, or with one that fits in no header", async () => {
    const { client, lines } = setup();
    await expect(client.request("GET", "/api/atlas/p1")).rejects.toMatchObject({ status: 503 });
    await client.connect("two\nlines");
    expect(client.get()).toMatchObject({ state: "stopped", why: "key", projects: null });
    expect(lines()).toEqual([]);
  });
});

describe("when writing stops", () => {
  const H = "GET /api/fallback/health";
  it.each<[string, string, () => Answer]>([
    ["unsealed", "the seal is gone", () => [503, health({ ok: false })]],
    ["other", "the normal server took over the address", () => [404, { error: "not found" }]],
    ["other", "the normal server answers with its page", () => [200, "<!doctype html>"]],
    ["other", "the mode is another one", () => [200, health({ mode: "normal" })]],
    ["unsealed", "the answer says ok with an error status", () => [500, health()]],
    ["key", "the key was changed", () => [401, { error: "unauthorized" }]],
    ["silent", "nothing answers", () => new TypeError("fetch failed")],
  ])("says %s and sends no note when %s", async (why, _when, answer) => {
    const { client, rules, lines, puts } = setup();
    await client.connect(KEY);
    rules[H] = answer;
    await expect(client.request(...PUT)).rejects.toMatchObject({ status: 503 });
    expect(client.get()).toMatchObject({ state: "stopped", why });
    // It stays so without another question, also when the server is fine again.
    delete rules[H];
    const before = lines().length;
    await expect(client.request(...PUT)).rejects.toThrow();
    await expect(client.request("GET", "/api/atlas/p1")).rejects.toThrow();
    expect([lines().length, puts()]).toEqual([before, 0]);
    await client.connect();
    await client.request(...PUT);
    expect(puts()).toBe(1);
  });

  it("also when the seal is lost between the question and the save", async () => {
    const { client, rules } = setup();
    await client.connect(KEY);
    rules["PUT /api/fallback/atlas/p1/map"] = () => [503, { error: "no longer sealed", code: "legacy_registry_unsealed" }];
    await expect(client.request(...PUT)).rejects.toThrow();
    expect(client.get()).toMatchObject({ state: "stopped", why: "unsealed" });
  });

  it("also when the answer to a save is no answer of this server", async () => {
    const { client, rules } = setup();
    await client.connect(KEY);
    rules["PUT /api/fallback/atlas/p1/map"] = () => [200, "ok"];
    await expect(client.request(...PUT)).rejects.toThrow();
    expect(client.get()).toMatchObject({ state: "stopped", why: "other" });
  });

  it("not when another app holds the map for a moment, or this computer cannot save", async () => {
    const { client, rules, puts } = setup();
    await client.connect(KEY);
    rules["PUT /api/fallback/atlas/p1/map"] = () => [503, { error: "another app is saving this map" }];
    await expect(client.request(...PUT)).rejects.toMatchObject({ status: 503, message: "another app is saving this map" });
    expect(client.get().state).toBe("open");
    rules[H] = () => [200, health({ capabilities: { notesRead: true, notesWrite: false } })];
    await expect(client.request(...PUT)).rejects.toMatchObject({ status: 501 });
    expect([client.get().state, puts()]).toEqual(["open", 1]);
  });

  it("keeps a project with unsaved words on the list when the server drops it", async () => {
    const unsaved: string[] = [];
    const { client, at } = setup({}, () => unsaved);
    await client.connect(KEY);
    at.projects = [];
    unsaved.push("p1");
    await client.connect();
    expect(client.get().projects).toEqual([{ projectId: "p1", name: "tides", root: ROOT }]);
    unsaved.pop();
    await client.connect();
    expect(client.get().projects).toEqual([]);
  });
});

describe("the shared editor behind this client", () => {
  const live: ResearchApi = { load: api.loadAtlas, save: api.saveAtlasMap, link: api.linkAtlasNote };
  let openClient: ReturnType<typeof setup>["client"] | null = null;
  const open = async () => {
    const t = setup();
    openClient = t.client;
    await t.client.connect(KEY);
    api.setTransport(t.client.request);
    const store = new ResearchStore("p1", live);
    await store.load();
    return { ...t, store };
  };
  const text = (store: ResearchStore) => store.get().map.notes[0]!.text;

  it("keeps the words when the seal is lost, and saves them only after the user looked again and tried again", async () => {
    const { client, rules, store, at, puts } = await open();
    rules["GET /api/fallback/health"] = () => [503, health({ ok: false })];
    store.finish("n1", "Warm nights too");
    await store.save();
    expect(store.get().saving).toBe("failed");
    expect([text(store), store.atRisk, puts()]).toEqual(["Warm nights too", true, 0]);
    await store.load();
    expect(text(store)).toBe("Warm nights too");
    delete rules["GET /api/fallback/health"];
    await client.connect();
    await store.load();
    expect([at.view.map.notes[0]!.text, puts()]).toEqual(["Cold nights", 0]);
    await store.save();
    expect([at.view.map.notes[0]!.text, store.get().saving]).toEqual(["Warm nights too", "saved"]);
  });

  it.each<[string, () => Answer, string]>([
    ["404", () => [404, { error: "not found" }], "other"],
    ["401", () => [401, { error: "unauthorized" }], "key"],
    ["its page", () => [200, "<!doctype html>"], "other"],
    ["an answer that is no receipt", () => [200, { ok: true }], "other"],
    ["nothing", () => new TypeError("reset"), "silent"],
  ])("keeps the words when the normal server takes over right after a good health answer and gives %s", async (_name, answer, why) => {
    const { rules, store, lines, asked } = await open();
    // From the save on, the other server answers every address.
    rules["PUT /api/fallback/atlas/p1/map"] = () => {
      rules["GET /api/fallback/health"] = answer;
      rules["GET /api/fallback/atlas/p1"] = answer;
      return answer();
    };
    const before = lines().length;
    store.finish("n1", "Warm nights too");
    await store.save();
    await store.load();
    await store.save();
    expect(lines().slice(before, before + 2)).toEqual(["GET /api/fallback/health", "PUT /api/fallback/atlas/p1/map"]);
    expect(lines().filter((l) => l.startsWith("PUT"))).toHaveLength(1);
    // No address that the normal server would act on was ever asked.
    expect(asked.filter((a) => !/^\w+ \/api\/fallback\//.test(a.line))).toEqual([]);
    expect([store.get().saving, text(store), store.atRisk]).toEqual(["failed", "Warm nights too", true]);
    await expect(api.loadAtlas("p1")).rejects.toThrow();
    const page = renderToStaticMarkup(createElement(ResearchMap, { store, research: store.get(), lead: null, expanded: false, hidden: false, flash: () => {} }));
    expect(page).toContain("Copy my notes");
    expect(why).toBe(openClient?.get().why);
  });

  it("writes over nothing that changed in the meantime", async () => {
    const { client, rules, store, at } = await open();
    rules["GET /api/fallback/health"] = () => new TypeError("gone");
    store.finish("n1", "Mine");
    await store.save();
    Object.assign(at.view, { revision: "r9", map: { notes: [{ ...newNote("n1", 0, 0), text: "Theirs" }], edges: [] } });
    delete rules["GET /api/fallback/health"];
    await client.connect();
    await store.save();
    expect([store.get().saving, text(store), at.view.map.notes[0]!.text]).toEqual(["changed", "Mine", "Theirs"]);
  });
});

describe("what the page leaves out", () => {
  const none: ResearchApi = { load: async () => view(), save: async () => ({ revision: "r2" }), link: async () => ({ links: [] }) };
  const store = async (more: Partial<AtlasView> = {}) => {
    const s = new ResearchStore("p1", { ...none, load: async () => ({ ...view(), ...more }) as AtlasView });
    await s.load();
    return s;
  };
  const map = (s: ResearchStore, more: object = {}) =>
    renderToStaticMarkup(createElement(ResearchMap, { store: s, research: s.get(), lead: null, expanded: true, hidden: false, flash: () => {}, ...more }));
  const normal = { places: [], onExpanded: () => {}, onCarry: () => {}, onMention: () => {}, onProject: () => {} };

  it("is every way to agents, chats and another folder, while the normal page keeps them", async () => {
    const s = await store();
    s.set({ selected: "n1" });
    const words = [">Agents<", "Add to message", "Link this note to", "Show the conversation"];
    for (const w of words) {
      expect(map(s, normal), w).toContain(w);
      expect(map(s), w).not.toContain(w);
    }
    for (const w of ["New note", "Tidy", "Records and sources", "More for this note"]) expect(map(s), w).toContain(w);
    const away = await store({ state: "unavailable", reason: "the folder is gone" } as Partial<AtlasView>);
    for (const w of ["Choose the folder…", "The Agents map works as before."]) {
      expect(map(away, normal)).toContain(w);
      expect(map(away)).not.toContain(w);
    }
    expect(map(away)).toContain("Try again");
  });

  it("is a button for a file that only the unrestricted route could open", () => {
    const prose = (opens: "any" | "project") => renderToStaticMarkup(createElement(OpensFiles.Provider, { value: opens },
      createElement(FileReader.Provider, { value: (path: string) => (path.startsWith(ROOT) ? () => {} : null) }, createElement(Prose, { source: `[in](${ROOT}/a.md) [out](/etc/hosts.md)` }))));
    expect(prose("any").match(/<button/g)).toHaveLength(2);
    expect(prose("project").match(/<button/g)).toHaveLength(1);
    expect(prose("project")).toContain("out");
  });

  it("is the app button for a source that did not load, where the normal page has its other way", async () => {
    const s = await store();
    s.read({ kind: "source", path: "a.xyz" });
    const reader = (opens: "any" | "project" | "none") => renderToStaticMarkup(createElement(OpensFiles.Provider, { value: opens },
      createElement(Reader, { ws: "p1", store: s, research: s.get(), now: 0, placeName: () => null, onLeave: () => {}, leaveLabel: "Notes" })));
    expect(reader("any")).toContain("Open in app");
    expect(reader("project")).not.toContain("Open in app");
    expect(reader("none")).not.toContain("Open in app");
  });

  it("shows nothing of a project before the key is accepted", () => {
    const html = renderToStaticMarkup(createElement(LaptopFallback, { client: setup().client }));
    expect(html).toContain('type="password"');
    expect(html).not.toContain("tides");
  });
});

it("the entry and its own files use no storage, no stream and no other token", () => {
  const dir = join(import.meta.dirname, "../web/src/laptopFallback");
  for (const file of ["client.ts", "LaptopFallback.tsx", "main.tsx"]) {
    expect(readFileSync(join(dir, file), "utf8"), file).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie|BroadcastChannel|EventSource|WebSocket|useSnapshot|token\.ts|App\.tsx/);
  }
});
