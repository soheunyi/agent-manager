// Use the same built entry and disposable sealed registry as laptop-launcher.test.
// Deliver requests to the listener in memory. Never bind a port or run a Mac app.
import fs from "node:fs";
import http from "node:http";
import { launcherSealTests } from "./laptop-seal-session.ts";
import { Readable } from "node:stream";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi, type Mock } from "vitest";
import * as api from "../web/src/api.ts";
import { createFallbackClient } from "../web/src/laptopFallback/client.ts";
import { LaptopFallback } from "../web/src/laptopFallback/LaptopFallback.tsx";
import * as controls from "../web/src/overview/controls.tsx";
import { newNote } from "../web/src/research/notes.ts";
import { ResearchStore } from "../web/src/research/store.ts";

const route = "/api/fallback/open-app";

function inMemory() {
  let server: http.Server;
  const host = "127.0.0.1:47861";
  vi.spyOn(http.Server.prototype, "listen").mockImplementation(function (this: http.Server, ...args: unknown[]) {
    server = this;
    const ready = args.at(-1);
    if (typeof ready !== "function") throw new Error("Expected a startup callback");
    vi.spyOn(this, "address").mockReturnValue({ address: "127.0.0.1", port: 47861, family: "IPv4" });
    queueMicrotask(() => ready());
    return this;
  });

  const dispatch = (url: string, init: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
    const headers = { host, origin: "http://" + host, ...Object.fromEntries(new Headers(init.headers)) };
    const req = Object.assign(Readable.from(init.body ? [Buffer.from(String(init.body))] : []), {
      url, method: init.method ?? "GET", headers, complete: true, socket: { remoteAddress: "127.0.0.1" },
      headersDistinct: Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, [value]])),
    });
    const res = {
      statusCode: 0,
      headersSent: false,
      writeHead(status: number) { this.statusCode = status; this.headersSent = true; return this; },
      end(body?: string | Buffer) { resolve(new Response(body?.toString(), { status: this.statusCode })); },
      destroy() { reject(new Error("response closed")); },
    };
    server.emit("request", req, res);
  });

  const clicks: RequestInit[] = [];
  const client = createFallbackClient(() => [], async (path, init = {}) => {
    if (path === route) clicks.push(init);
    else expect(new Headers(init.headers).has("x-atlas-open-id")).toBe(false);
    return dispatch(String(path), init);
  });
  return { client, clicks, dispatch };
}

export function launcherPageTests(start: () => Promise<{ token: string; authority: string; open: Mock<(args: string[]) => Promise<unknown>> }>) {
  launcherSealTests(async () => {
    const { dispatch } = inMemory();
    return { dispatch, ...await start() };
  });

  it("offline menu selects exactly one bundle per click and stays idle during Notes edits", async () => {
    const { client, clicks, dispatch } = inMemory();
    const { token, open } = await start();
    const page = await dispatch("/");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("/assets/laptop-fallback-");
    const menu = vi.spyOn(controls, "MenuButton");
    const openApp = vi.spyOn(client, "openApp");
    const render = () => renderToStaticMarkup(createElement(LaptopFallback, { client }));
    expect(render()).not.toContain(">Open app<");
    await client.connect(token);
    expect(render()).toContain(">Open app<");
    api.setTransport(client.request);
    try {
      const store = new ResearchStore("tides", { load: api.loadAtlas, save: api.saveAtlasMap, link: api.linkAtlasNote });
      await store.load();
      expect(store.get().records[0]?.title).toBe("Tide");
      if (process.platform === "darwin") {
        store.addNote(newNote("note", 0, 0));
        store.finish("note", "Ordinary offline edit");
        await store.save();
        expect(store.get().saving).toBe("saved");
        const reloaded = await api.loadAtlas("tides");
        expect(reloaded.state === "ready" && reloaded.map.notes[0]?.text).toBe("Ordinary offline edit");
      }
      expect(openApp).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(clicks).toHaveLength(0);
      const choices = menu.mock.calls.find(([props]) => props.label === "Apps on this laptop")![0].groups.flat();
      expect(choices.map(c => c.label)).toEqual(["Codex", "Claude", "Antigravity"]);
      const events = new EventTarget();
      vi.stubGlobal("window", events);
      for (const choice of choices) {
        expect(choice.disabled).toBe(false);
        choice.onSelect();
        events.dispatchEvent(Object.assign(new Event("mousedown"), { detail: 1 }));
        await expect(openApp.mock.results.at(-1)!.value).resolves.toEqual({ result: "opened" });
      }
      expect(open.mock.calls).toEqual([
        [["-b", "com.openai.codex"]],
        [["-b", "com.anthropic.claudefordesktop"]],
        [["-b", "com.google.antigravity"]],
      ]);
      const ids = clicks.map(click => new Headers(click.headers).get("x-atlas-open-id"));
      expect(ids).toHaveLength(3);
      expect(new Set(ids).size).toBe(3);
      expect((await dispatch(route, clicks[0])).status).toBe(409);
      expect(open).toHaveBeenCalledTimes(3);
    } finally {
      api.setTransport(null);
      vi.unstubAllGlobals();
    }
  });

  it("offline menu refuses invalid requests and stays stopped after the seal disappears", async () => {
    const { client, clicks, dispatch } = inMemory();
    const { token, authority, open } = await start();
    await client.connect(token);
    const headers = { authorization: "Bearer " + token, "content-type": "application/json", "x-atlas-open-id": crypto.randomUUID() };
    const req = { method: "POST", headers, body: '{"app":"claude"}' };
    expect((await dispatch(route, { ...req, headers: { ...headers, authorization: "Bearer invalid" } })).status).toBe(401);
    expect((await dispatch(route, { ...req, headers: { ...headers, origin: "null" } })).status).toBe(403);
    expect((await dispatch(route, { ...req, headers: { ...headers, "x-atlas-open-id": "invalid" } })).status).toBe(400);
    expect((await dispatch(route, { ...req, body: '{"app":"agy","message":"not permitted"}' })).status).toBe(400);
    fs.renameSync(authority, authority + ".away");
    try {
      expect((await client.openApp("claude")).result).toBe("no");
      expect(client.get()).toMatchObject({ state: "stopped", why: "unsealed" });
    } finally {
      fs.renameSync(authority + ".away", authority);
    }
    expect((await dispatch(route, req)).status).toBe(503);
    expect((await dispatch("/")).status).toBe(503);
    expect(clicks).toHaveLength(0);
    expect(open).not.toHaveBeenCalled();
  });

  it("offline menu reserves a pending click and refuses duplicates after an opener error", async () => {
    const { client, clicks, dispatch } = inMemory();
    const { token, open } = await start();
    await client.connect(token);
    let fail!: (reason: Error) => void;
    open.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const first = client.openApp("codex");
    await expect.poll(() => open.mock.calls.length).toBe(1);
    expect((await dispatch(route, clicks[0])).status).toBe(409);
    fail(new Error("synthetic failure"));
    expect(await first).toEqual({ result: "unsure" });
    expect((await dispatch(route, clicks[0])).status).toBe(409);
    expect(open).toHaveBeenCalledTimes(1);
    expect(await client.openApp("codex")).toEqual({ result: "opened" });
    expect(open).toHaveBeenCalledTimes(2);
    expect(clicks).toHaveLength(2);
  });
}
