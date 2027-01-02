import fs from "node:fs";
import fsp from "node:fs/promises";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLaptopFallbackHandler, type LaptopFallbackProjectEntry } from "../server/laptopFallback.ts";
import { encodeMap, loadMap, mapPath } from "../server/researchMap.ts";

const notes = (text: string) => ({
  notes: [{ id: "n", text, x: 1, y: 1, color: "", group: null, files: [], history: [] }],
  edges: [],
});
const bytes = (text: string) => encodeMap({ ...notes(text), view: { x: 0, y: 0, zoom: 1 } });
const scratch: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// Exercise the real handler with a mutable index and a synthetic seal. No app or listener.
function fixture() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fallback-drift-")));
  scratch.push(home);
  const project = (name: string): LaptopFallbackProjectEntry => {
    const root = path.join(home, name);
    const historyPath = path.join(root, "project-history");
    fs.mkdirSync(historyPath, { recursive: true });
    const { dev, ino } = fs.lstatSync(root, { bigint: true });
    return { projectId: "p", root, rootIdentity: { dev: String(dev), ino: String(ino) }, notePath: mapPath(root, home), historyPath };
  };
  const a = project("a");
  const b = project("b");
  const source = path.join(a.root, "source.md");
  fs.writeFileSync(source, "only in A");
  fs.mkdirSync(path.dirname(a.notePath), { recursive: true });
  fs.writeFileSync(a.notePath, bytes("only in A"));
  const state = {
    current: a as LaptopFallbackProjectEntry | null,
    beforeReplace: vi.fn<() => void>(),
    open: vi.fn(async () => {}),
  };
  const token = "a".repeat(64);
  const host = "127.0.0.1:1234";
  const handler = createLaptopFallbackHandler({
    home, token, allowedHosts: new Set([host]), platform: "darwin",
    projectIndex: { list: () => state.current ? [state.current] : [], get: () => state.current },
    open: state.open,
    onBeforeMapReplace: state.beforeReplace,
    syntheticSealForTests() {
      return {
        kind: "sealed", holdId: "test", backupSha256: "b".repeat(64), stateDigest: "c".repeat(64),
        seedSha256: "d".repeat(64), challenge: "e".repeat(64), sourceMarker: "f".repeat(64),
      };
    },
  });
  const request = async (suffix = "", method = "GET", body?: unknown) => {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      url: "/api/fallback/atlas/p" + suffix, method, socket: { remoteAddress: "127.0.0.1" },
      headers: { host, authorization: "Bearer " + token, "content-type": "application/json" },
    });
    let status = 0;
    let text = "";
    const res = {
      writeHead(code: number) { status = code; return this; },
      end(chunk: string) { text = chunk; },
    };
    await handler(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
    return { status, json: JSON.parse(text) };
  };
  const save = (revision: string) => request("/map", "PUT", { root: a.root, revision, map: notes("from page") });
  return { a, b, source, state, request, save };
}

it.each(["Notes", "unreadable Notes", "source"])("withholds %s when the index changes during the read", async (kind) => {
  const { a, b, source, state, request } = fixture();
  if (kind === "unreadable Notes") fs.writeFileSync(a.notePath, "invalid map");
  const open = fsp.open;
  vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
    const file = await open(...args);
    if (args[0] === (kind === "source" ? source : a.notePath)) state.current = b;
    return file;
  });
  const res = await request(kind === "source" ? "/source?" + new URLSearchParams({ root: a.root, path: "source.md" }) : "");
  expect(state.current).toBe(b);
  expect(res.status).toBe(409);
  expect(JSON.stringify(res.json)).not.toContain("only in A");
  expect(JSON.stringify(res.json)).not.toContain(a.root);
});

it("checks the binding before invoking the opener, including its Finder retry", async () => {
  const { a, b, source, state, request } = fixture();
  const lstat = fsp.lstat;
  vi.spyOn(fsp, "lstat").mockImplementation(async (...args) => {
    const stat = await lstat(...args);
    if (args[0] === source) state.current = b;
    return stat;
  });
  const result = await request("/source/open", "POST", { root: a.root, path: "source.md" });
  expect(state.current).toBe(b);
  expect(result.status).toBe(409);
  expect(state.open).not.toHaveBeenCalled();
});

it("withholds the old path if the binding changes while the opener returns", async () => {
  const { a, b, state, request } = fixture();
  state.open.mockImplementation(async () => { state.current = b; });
  const result = await request("/source/open", "POST", { root: a.root, path: "source.md" });
  expect(state.open).toHaveBeenCalledTimes(1);
  expect(result.status).toBe(409);
  expect(result.json).not.toHaveProperty("path");
});

describe.runIf(process.platform === "darwin")("guarded map replacement", () => {
  it("checks the binding after a locked read even when the requested bytes are unchanged", async () => {
    const { a, b, state, request } = fixture();
    const { revision, map } = await loadMap(a.notePath);
    const open = fsp.open;
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      const file = await open(...args);
      if (args[0] === a.notePath && fs.existsSync(a.notePath + ".lock")) state.current = b;
      return file;
    });
    const result = await request("/map", "PUT", { root: a.root, revision, map });
    expect(state.current).toBe(b);
    expect(state.beforeReplace).not.toHaveBeenCalled();
    expect(result.status).toBe(409);
  });

  it("rejects a rebind while waiting for map.md.lock before preparing a replacement", async () => {
    const { a, b, state, save } = fixture();
    const { revision } = await loadMap(a.notePath);
    const open = fsp.open;
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      if (args[0] === a.notePath + ".lock" && state.current === a) {
        state.current = b;
        throw Object.assign(new Error("busy"), { code: "EAGAIN" });
      }
      return open(...args);
    });
    expect((await save(revision)).status).toBe(409);
    expect(state.beforeReplace).not.toHaveBeenCalled();
    expect(fs.readFileSync(a.notePath)).toEqual(bytes("only in A"));
    expect(fs.existsSync(b.notePath)).toBe(false);
  });

  it.each(["root", "identity", "notes", "history", "removed"] as const)("rejects a last-minute binding change (%s)", async (change) => {
    const { a, b, state, save } = fixture();
    const { revision } = await loadMap(a.notePath);
    state.beforeReplace.mockImplementation(() => {
      state.current = ({
        root: b, identity: { ...a, rootIdentity: b.rootIdentity },
        notes: { ...a, notePath: b.notePath }, history: { ...a, historyPath: null }, removed: null,
      } as const)[change];
    });
    expect((await save(revision)).status).toBe(409);
    expect(fs.readFileSync(a.notePath)).toEqual(bytes("only in A"));
    expect(fs.existsSync(b.notePath)).toBe(false);
    expect(fs.readdirSync(path.dirname(a.notePath)).sort()).toEqual(["map.md", "map.md.lock"]);
  });

  it.each(["edited", "created", "deleted"])("preserves an external change after temp sync (%s)", async (change) => {
    const { a, state, save } = fixture();
    if (change === "created") fs.unlinkSync(a.notePath);
    const { revision } = await loadMap(a.notePath);
    state.beforeReplace.mockImplementation(() => {
      if (change === "deleted") fs.unlinkSync(a.notePath);
      else fs.writeFileSync(a.notePath, bytes("from disk"));
    });
    const result = await save(revision);
    expect(result.status).toBe(409);
    expect(result.json.error).toMatch(/map changed elsewhere/i);
    if (change !== "deleted") expect(fs.readFileSync(a.notePath)).toEqual(bytes("from disk"));
    else expect(fs.existsSync(a.notePath)).toBe(false);
    expect(fs.readdirSync(path.dirname(a.notePath)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("keeps Notes editable and explains an unreadable History listing without exposing raw errors", async () => {
    const { a, request, save } = fixture();
    const denied = Object.assign(new Error("private path"), { code: "EACCES" });
    vi.spyOn(fsp, "readdir").mockRejectedValueOnce(denied);
    const view = await request();
    expect(view.json).toMatchObject({ state: "ready", map: notes("only in A"), records: [] });
    expect(view.json.historyUnavailableReason).toMatch(/history.*read/i);
    expect(view.json.skipped).toEqual([view.json.historyUnavailableReason]);
    expect(JSON.stringify(view.json)).not.toContain("private path");
    expect((await save(view.json.revision)).status).toBe(200);
    expect((await loadMap(a.notePath)).map).toEqual(notes("from page"));
    expect((await request()).json.historyUnavailableReason).toBeUndefined();
  });
});
