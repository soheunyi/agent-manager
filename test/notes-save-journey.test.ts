// Development-only boundary test. Runs in a temporary checkout with invented project folders.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Readable } from "node:stream";
import type http from "node:http";
import { afterEach, expect, it } from "vitest";
import { createLaptopFallbackHandler } from "../server/laptopFallback.ts";
import { encodeMap, loadMap, mapPath } from "../server/researchMap.ts";
import { createFallbackClient } from "../web/src/laptopFallback/client.ts";
import { ResearchStore } from "../web/src/research/store.ts";
import * as api from "../web/src/api.ts";

afterEach(() => api.setTransport(null));
async function start() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "notes-integration-")));
  const project = (name: string) => {
    const root = path.join(home, name);
    const historyPath = path.join(root, "project-history");
    fs.mkdirSync(historyPath, { recursive: true });
    const { dev, ino } = fs.lstatSync(root, { bigint: true });
    const notePath = mapPath(root, home);
    fs.mkdirSync(path.dirname(notePath), { recursive: true });
    const write = (text: string) =>
      fs.writeFileSync(
        notePath,
        encodeMap({
          notes: [{ id: "n", text, x: 12, y: 22, color: "", files: [], history: [], group: null }],
          edges: [],
          view: { x: 0, y: 0, zoom: 1 },
        }),
      );
    write(name);
    fs.writeFileSync(path.join(historyPath, "2026-12-30_methods.md"), "# " + name + " methods\n\nPrevious decision.");
    return {
      root,
      historyPath,
      projectId: "test",
      notePath,
      rootIdentity: { dev: String(dev), ino: String(ino) },
      write,
      text: async () => (await loadMap(notePath)).map.notes[0]!.text,
    };
  };
  const a = project("alpha"),
    b = project("beta");
  const state = { current: a, before: (): void => {}, drop: false, puts: 0 };
  const host = "127.0.0.1:1234",
    token = "a".repeat(64);
  const handler = createLaptopFallbackHandler({
    home,
    token,
    platform: "darwin",
    allowedHosts: new Set([host]),
    projectIndex: { list: () => [state.current], get: (id) => (id === "test" ? state.current : null) },
    onBeforeMapReplace: () => state.before(),
    syntheticSealForTests: () => ({
      kind: "sealed",
      holdId: "test",
      backupSha256: "b".repeat(64),
      stateDigest: "c".repeat(64),
      seedSha256: "d".repeat(64),
      challenge: "e".repeat(64),
      sourceMarker: "f".repeat(64),
    }),
  });
  const client = createFallbackClient(
    () => [],
    async (url, init = {}) => {
      const method = init.method;
      if (method === "PUT") state.puts++;
      const headers = Object.fromEntries(new Headers(init.headers).entries());
      const req = Object.assign(Readable.from(init.body ? [Buffer.from(String(init.body))] : []), {
        url: String(url),
        method,
        socket: { remoteAddress: "127.0.0.1" },
        headers: { ...headers, host },
      });
      let status = 0,
        text = "";
      const res = {
        writeHead(code: number) {
          status = code;
          return this;
        },
        end(s: string) {
          text = String(s);
        },
      };
      await handler(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
      if (method === "PUT" && state.drop && status === 200) {
        state.drop = false;
        throw new Error("lost reply");
      }
      return new Response(text, { status });
    },
  );
  const open = async () => {
    await client.connect(token);
    expect(client.get().state).toBe("open");
    api.setTransport(client.request);
    const s = new ResearchStore("test", { load: api.loadAtlas, save: api.saveAtlasMap, link: api.linkAtlasNote });
    await s.load();
    expect(s.get().state).toBe("ready");
    return s;
  };
  const store = await open();
  expect(store.get().records[0]?.title).toBe("alpha methods");
  return { store, client, open, a, b, state };
}
const text = "**수온** 정정 기록 확인";
it("keeps a draft on project rebind without writing into either folder", async () => {
  const { store, a, b, state } = await start();
  state.before = () => {
    state.current = b;
  };
  store.finish("n", text);
  await store.save();
  expect(store.get().saving).toBe("moved");
  expect(store.atRisk).toBe(true);
  expect(store.get().map.notes[0]?.text).toBe(text);
  await store.save();
  expect([await a.text(), await b.text(), state.puts]).toEqual(["alpha", "beta", 1]);
});
it("preserves both a draft and an editor's newer disk change", async () => {
  const { store, a, state } = await start();
  state.before = () => a.write("independent edit");
  store.finish("n", text);
  await store.save();
  expect(store.get().saving).toBe("changed");
  expect(store.atRisk).toBe(true);
  expect(store.get().map.notes[0]?.text).toBe(text);
  await store.save();
  expect([await a.text(), state.puts]).toEqual(["independent edit", 1]);
});
it("retains offline Notes through an unavailable History and recovery", async () => {
  const { store, a, open } = await start();
  fs.renameSync(a.historyPath, a.historyPath + ".kept");
  fs.writeFileSync(a.historyPath, "temporarily not a directory");
  await store.load();
  expect(store.get().historyAway).toMatch(/unavailable/);
  expect(store.get().records).toEqual([]);
  store.finish("n", text);
  await store.save();
  expect([store.atRisk, await a.text()]).toEqual([false, text]);
  fs.renameSync(a.historyPath, a.historyPath + ".other");
  fs.renameSync(a.historyPath + ".kept", a.historyPath);
  const next = await open();
  expect(next.get().historyAway).toBe(null);
  expect(next.get().records[0]?.title).toBe("alpha methods");
  expect(next.get().map.notes[0]?.text).toBe(text);
});
it("recovers the actual saved text after a lost response", async () => {
  const { store, client, a, state } = await start();
  state.drop = true;
  store.finish("n", text);
  await store.save();
  expect([await a.text(), store.atRisk, client.get().state]).toEqual([text, true, "stopped"]);
  await client.connect();
  await store.load();
  expect([store.atRisk, store.get().saving, await a.text()]).toEqual([false, "saved", text]);
  await store.save();
  expect(state.puts).toBe(1);
});

it("keeps Undo of a committed deletion across reconnect, then restores it on explicit retry", async () => {
  const { store, client, a, state } = await start();
  state.drop = true;
  store.remove("n");
  await store.save();
  expect((await loadMap(a.notePath)).map.notes).toEqual([]);
  store.undo();
  expect(store.get().map.notes[0]?.text).toBe("alpha");
  expect(store.atRisk).toBe(true);
  await client.connect();
  await store.load();
  expect(store.get()).toMatchObject({ saving: "failed", map: { notes: [{ text: "alpha" }] } });
  expect([store.atRisk, state.puts]).toEqual([true, 1]);
  await store.save();
  expect([await a.text(), state.puts, store.atRisk]).toEqual(["alpha", 2, false]);
});

it("preserves a newer edit and its undo history when the older save is found", async () => {
  const { store, client, a, state } = await start();
  state.drop = true;
  store.finish("n", text);
  await store.save();
  store.finish("n", "later");
  await client.connect();
  await store.load();
  expect(store.get()).toMatchObject({ saving: "failed", canUndo: true, map: { notes: [{ text: "later" }] } });
  expect([await a.text(), store.atRisk, state.puts]).toEqual([text, true, 1]);
  await store.save();
  expect([await a.text(), store.atRisk, state.puts]).toEqual(["later", false, 2]);
});

it("never reconciles a matching submission in a different folder", async () => {
  const { store, client, a, b, state } = await start();
  state.drop = true;
  store.finish("n", text);
  await store.save();
  store.undo();
  b.write(text);
  state.current = b;
  await client.connect();
  await store.load();
  await store.save();
  expect(store.get()).toMatchObject({ saving: "moved", root: a.root, map: { notes: [{ text: "alpha" }] } });
  expect([store.atRisk, state.puts]).toEqual([true, 1]);
  state.current = a;
  await store.load();
  expect(store.get().saving).toBe("failed");
  await store.save();
  expect([await a.text(), await b.text(), state.puts]).toEqual(["alpha", text, 2]);
});

it("keeps an independent edit separate even when Undo restored the original object", async () => {
  const { store, client, a, state } = await start();
  state.drop = true;
  store.remove("n");
  await store.save();
  store.undo();
  a.write("independent");
  await client.connect();
  await store.load();
  await store.save();
  expect(store.get()).toMatchObject({ saving: "changed", map: { notes: [{ text: "alpha" }] } });
  expect([store.atRisk, state.puts, await a.text()]).toEqual([true, 1, "independent"]);
  await store.takeNewer();
  expect(store.get().map.notes[0]?.text).toBe("independent");
  expect(store.atRisk).toBe(false);
});

it("checks a lost receipt even when retry precedes the automatic reload", async () => {
  const { store, client, a, state } = await start();
  state.drop = true;
  store.remove("n");
  await store.save();
  store.undo();
  await client.connect();
  await store.save();
  expect([await a.text(), state.puts, store.atRisk]).toEqual(["alpha", 2, false]);
});
