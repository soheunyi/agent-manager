import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EMPTY_CANVAS, MAX_NOTES, readCanvas, type IdeaCanvas, type IdeaCanvasView } from "../shared/ideaCanvas.ts";
import { handleIdeaCanvasRoute, type IdeaCanvasStore } from "../server/ideaCanvasStore.ts";
import { Registry, RegistryError } from "../server/registry.ts";
import { branchLine, freeSpot, placeIdeas, tidyPositions, turnBranch, withDescendants } from "../web/src/canvasLayout.ts";
import { CanvasSync, type CanvasTransport } from "../web/src/canvasSync.ts";

const note = (id: string, text = id, x = 0, y = 0) => ({ id, text, color: "" as const, x, y });

describe("canvas validation", () => {
  it("drops places and connections of deleted ideas and repeated pairs", () => {
    const canvas = readCanvas(
      {
        positions: { a: { x: 1.4, y: 2 }, gone: { x: 0, y: 0 } },
        notes: [note("n1")],
        connections: [{ from: "a", to: "n1" }, { from: "n1", to: "a" }, { from: "gone", to: "n1" }, { from: "a", to: "a" }],
      },
      new Set(["a"]),
    );
    expect(canvas.positions).toEqual({ a: { x: 1, y: 2 } });
    expect(canvas.connections).toEqual([{ from: "a", to: "n1" }]);
  });

  it("refuses malformed, blank and oversized content", () => {
    const read = (part: object) => () => readCanvas({ ...EMPTY_CANVAS, ...part }, new Set(["a"]));
    expect(read({ positions: { a: { x: Infinity, y: 0 } } })).toThrow();
    expect(read({ notes: [note("n", "  ")] })).toThrow();
    expect(read({ notes: [note("a")] })).toThrow();
    expect(read({ notes: [{ ...note("n"), color: "url(x)" }] })).toThrow();
    expect(read({ notes: Array.from({ length: MAX_NOTES + 1 }, (_, i) => note(`n${i}`)) })).toThrow();
  });
});

describe("canvas storage", () => {
  let dir = "";
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("saves per workstream, refuses a stale save and forgets deleted ideas and workstreams", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-canvas-"));
    const file = path.join(dir, "registry.db");
    let registry = new Registry(file);
    const wsId = registry.createWorkstream("One").id;
    const idea = registry.addIdea(wsId, "Idea", "", "user", false).id;

    expect(registry.ideaCanvas.get(wsId)).toEqual({ revision: 0, canvas: EMPTY_CANVAS });
    const canvas: IdeaCanvas = { positions: { [idea]: { x: 5, y: 6 } }, notes: [note("n1", "생각")], connections: [{ from: "n1", to: idea }] };
    expect(registry.ideaCanvas.save(wsId, 0, canvas).revision).toBe(1);
    expect(() => registry.ideaCanvas.save(wsId, 0, EMPTY_CANVAS)).toThrow(/another window/);
    expect(() => registry.ideaCanvas.save(wsId, 7, EMPTY_CANVAS)).toThrow(/another window/);
    expect(() => registry.ideaCanvas.save("00000000-0000-0000-0000-000000000000", 0, EMPTY_CANVAS)).toThrow(/unknown workstream/);
    registry.close();

    registry = new Registry(file);
    expect(registry.ideaCanvas.get(wsId)).toEqual({ revision: 1, canvas });
    registry.deleteIdea(idea);
    expect(registry.ideaCanvas.get(wsId).canvas).toEqual({ positions: {}, notes: canvas.notes, connections: [] });
    registry.deleteWorkstream(wsId);
    expect(() => registry.ideaCanvas.get(wsId)).toThrow(/unknown workstream/);
    registry.close();
  });
});

describe("canvas route", () => {
  const cleanup: (() => void)[] = [];
  afterEach(() => cleanup.splice(0).reverse().forEach((run) => run()));

  async function serve() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-canvas-route-"));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const registry = new Registry(path.join(dir, "registry.db"));
    cleanup.push(() => registry.close());
    const store: IdeaCanvasStore = registry.ideaCanvas;
    const sendJson = (res: http.ServerResponse, status: number, body: unknown) =>
      void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const readJson = async (req: http.IncomingMessage, maxBytes = 0): Promise<unknown> => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      if (text.length > maxBytes) throw new RegistryError(413, "body too large");
      return JSON.parse(text);
    };
    const server = http.createServer((req, res) => {
      const url = new URL(req.url!, "http://local");
      void handleIdeaCanvasRoute({ store, sendJson, readJson }, req, res, url, req.method!).then((handled) => {
        if (!handled) sendJson(res, 418, {});
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => server.close());
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/workstreams`;
    const call = async (id: string, method = "GET", body?: string, type = "application/json") => {
      const res = await fetch(`${base}/${id}/canvas`, { method, body, headers: body === undefined ? {} : { "content-type": type } });
      return { status: res.status, body: await res.json() as unknown };
    };
    return { call, wsId: registry.createWorkstream("One").id };
  }

  it("loads and saves a canvas and reports a stale save", async () => {
    const { call, wsId } = await serve();
    expect(await call(wsId)).toEqual({ status: 200, body: { revision: 0, canvas: EMPTY_CANVAS } });
    const canvas: IdeaCanvas = { ...EMPTY_CANVAS, notes: [note("n1", "생각")] };
    const save = JSON.stringify({ expectedRevision: 0, canvas });
    expect(await call(wsId, "PUT", save)).toEqual({ status: 200, body: { revision: 1, canvas } });
    expect((await call(wsId, "PUT", save)).status).toBe(409);
    expect(await call(wsId)).toEqual({ status: 200, body: { revision: 1, canvas } });
  });

  it("refuses wrong methods, types, bodies and workstreams", async () => {
    const { call, wsId } = await serve();
    const save = JSON.stringify({ expectedRevision: 0, canvas: EMPTY_CANVAS });
    const unknown = "00000000-0000-0000-0000-000000000000";
    expect((await call(wsId, "DELETE")).status).toBe(405);
    expect((await call(wsId, "PUT", save, "text/plain")).status).toBe(415);
    expect((await call(wsId, "PUT", "3")).status).toBe(400);
    expect((await call(wsId, "PUT", "null")).status).toBe(400);
    expect((await call(wsId, "PUT", JSON.stringify({ expectedRevision: 0, canvas: {} }))).status).toBe(400);
    expect((await call(unknown)).status).toBe(404);
    expect((await call(unknown, "PUT", save)).status).toBe(404);
    expect((await call(wsId, "PUT", JSON.stringify({ pad: "x".repeat(2_100_000) }))).status).toBe(413);
    expect((await call("not-an-id")).status).toBe(418);
    expect(await call(wsId)).toEqual({ status: 200, body: { revision: 0, canvas: EMPTY_CANVAS } });
  });
});

describe("free placement", () => {
  const nodes = [
    { id: "root", parentId: null, width: 200, height: 50 },
    { id: "a", parentId: "root", width: 150, height: 40 },
    { id: "b", parentId: "root", width: 150, height: 40 },
    { id: "c", parentId: "a", width: 100, height: 40 },
  ];

  it("keeps the automatic tree until something is placed", () => {
    expect(placeIdeas(nodes, {}, [])).toEqual(tidyPositions(nodes));
  });

  it("never moves a placed idea and puts a new one beside its parent, clear of everything", () => {
    const saved = { root: { x: 0, y: 0 }, a: { x: 264, y: 0 } };
    const block = { x: 264, y: 50, width: 220, height: 100 };
    const placed = placeIdeas(nodes, saved, [block]);
    expect(placed.get("root")).toEqual(saved.root);
    expect(placed.get("a")).toEqual(saved.a);
    expect(placed.get("b")).toEqual({ x: 264, y: 168 });
    expect(placed.get("c")!.x).toBe(264 + 150 + 64);
  });

  it("finds a free spot straight below", () => {
    const card = { x: 0, y: 0, width: 10, height: 10 };
    expect(freeSpot(card, [])).toEqual({ x: 0, y: 0 });
    expect(freeSpot(card, [{ x: 0, y: 40, width: 10, height: 10 }, { x: 5, y: 0, width: 10, height: 10 }])).toEqual({ x: 0, y: 68 });
  });

  it("moves an idea with everything below it", () => {
    expect([...withDescendants(["a"], nodes)].sort()).toEqual(["a", "c"]);
  });

  it("turns a branch around only when it crosses its parent and would point back at it", () => {
    const box = { width: 100, height: 40 };
    const parent = { x: 0, y: 0, ...box };
    const branch = (x: number, childX: number) => new Map([["b", { x, y: 0, ...box }], ["c", { x: childX, y: 60, ...box }]]);
    expect(turnBranch(branch(-300, -140), "b", 200, parent).get("c")).toEqual({ x: -460, y: 60 });
    expect(turnBranch(branch(-300, -140), "b", -400, parent).get("c")).toEqual({ x: -140, y: 60 });
    expect(turnBranch(branch(-300, -460), "b", 200, parent).get("c")).toEqual({ x: -460, y: 60 });
  });

  it("grows a branch on the left further to the left", () => {
    const node = (id: string, parentId: string | null) => ({ id, parentId, width: 100, height: 40 });
    const nodes = [node("root", null), node("b", "root"), node("c", "b"), node("d", "b")];
    const placed = placeIdeas(nodes, { root: { x: 0, y: 0 }, b: { x: -300, y: 0 } }, []);
    expect(placed.get("c")!.x).toBeLessThan(-400);
    expect(placed.get("d")!.x).toBe(placed.get("c")!.x);
    expect(placed.get("d")!.y).toBeGreaterThan(placed.get("c")!.y + 40);
  });

  it("starts a branch from the side that faces the child", () => {
    const parent = { x: 0, y: 0, width: 100, height: 40 };
    expect(branchLine(parent, { x: 200, y: 0, width: 50, height: 40 }).path).toMatch(/^M 100 20 .*H 200$/);
    expect(branchLine(parent, { x: -200, y: 0, width: 50, height: 40 }).path).toMatch(/^M 0 20 .*H -150$/);
    expect(branchLine(parent, { x: 0, y: 200, width: 100, height: 40 }).path).toMatch(/^M 50 40 /);
  });
});

describe("saving edits", () => {
  const add = (id: string) => (c: IdeaCanvas): IdeaCanvas => ({ ...c, notes: [...c.notes, note(id)] });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  function server() {
    let saved: IdeaCanvasView = { revision: 0, canvas: EMPTY_CANVAS };
    let failure: Error | null = null;
    const errors: string[] = [];
    const transport: CanvasTransport = {
      load: async () => saved,
      save: async ({ expectedRevision, canvas }) => {
        await Promise.resolve();
        if (failure) throw failure;
        if (expectedRevision !== saved.revision) throw Object.assign(new Error("changed"), { status: 409 });
        return (saved = { revision: saved.revision + 1, canvas });
      },
      onError: (message) => errors.push(message),
    };
    return { transport, errors, ids: () => saved.canvas.notes.map((n) => n.id), fail: (err: Error | null) => { failure = err; } };
  }

  it("keeps both windows' changes when they edit at once", async () => {
    const s = server();
    const [one, two] = [new CanvasSync(s.transport), new CanvasSync(s.transport)];
    await Promise.all([one.refresh(), two.refresh()]);
    one.edit(add("a"));
    two.edit(add("b"));
    one.edit(add("c"));
    await settle();
    expect(s.ids().sort()).toEqual(["a", "b", "c"]);
    expect(s.errors).toEqual([]);
  });

  it("does not let an undo erase another window's change", async () => {
    const s = server();
    const [one, two] = [new CanvasSync(s.transport), new CanvasSync(s.transport)];
    await Promise.all([one.refresh(), two.refresh()]);
    one.edit(add("a"));
    await settle();
    await two.refresh();
    two.edit(add("b"));
    await settle();
    one.undo();
    await settle();
    expect(s.ids()).toEqual(["a", "b"]);
    expect(s.errors).toHaveLength(1);
  });

  it("drops an undo that waited offline while another window saved", async () => {
    const s = server();
    const [one, two] = [new CanvasSync(s.transport), new CanvasSync(s.transport)];
    await Promise.all([one.refresh(), two.refresh()]);
    one.edit(add("a"));
    await settle();
    await two.refresh();
    s.fail(new Error("Failed to fetch"));
    one.undo();
    await settle();
    s.fail(null);
    two.edit(add("b"));
    await settle();
    await one.refresh();
    await settle();
    expect(s.ids()).toEqual(["a", "b"]);
    expect(one.getState().canvas.notes.map((n) => n.id)).toEqual(["a", "b"]);
    expect(s.errors.at(-1)).toMatch(/Not undone/);
  });

  it("undoes, keeps unsent edits while offline and gives up on a refused one", async () => {
    const s = server();
    const sync = new CanvasSync(s.transport);
    await sync.refresh();
    sync.edit(add("a"));
    sync.edit(add("b"));
    sync.undo();
    await settle();
    expect(s.ids()).toEqual(["a"]);

    s.fail(new Error("Failed to fetch"));
    sync.edit(add("offline"));
    await settle();
    expect(sync.getState().canvas.notes).toHaveLength(2);
    s.fail(null);
    await sync.refresh();
    await settle();
    expect(s.ids()).toEqual(["a", "offline"]);

    s.fail(Object.assign(new Error("too many"), { status: 400 }));
    sync.edit(add("refused"));
    await settle();
    expect(sync.getState().canvas.notes.map((n) => n.id)).toEqual(["a", "offline"]);
  });

  it("falls back to the automatic tree when the server has no canvas", async () => {
    const sync = new CanvasSync({ load: () => Promise.reject(new Error("404")), save: () => Promise.reject(new Error()), onError: () => {} });
    await sync.refresh();
    sync.edit(add("a"));
    expect(sync.getState()).toMatchObject({ status: "unavailable", canvas: EMPTY_CANVAS });
  });
});
