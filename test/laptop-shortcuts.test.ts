// Shortcut requests use the page client, without a listener or a native opener.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { APPS, createFallbackClient, type AppId } from "../web/src/laptopFallback/client.ts";
import { LaptopFallback } from "../web/src/laptopFallback/LaptopFallback.tsx";

const KEY = "invented-key-0123456789-0123456789";
const PUT = ["PUT", "/api/atlas/p1/map", { root: "/work/tides", revision: "r1", map: { notes: [], edges: [] } }] as const;
type Answer = [status: number, body: unknown] | Error;

function setup(rules: Record<string, () => Answer>) {
  const asked: { line: string; init: RequestInit }[] = [];
  const defaults: Record<string, () => Answer> = {
    "GET /api/fallback/health": () => [200, { ok: true, mode: "laptop-fallback", authority: "hub-sealed", capabilities: { notesWrite: true } }],
    "GET /api/fallback/projects": () => [200, { projects: [{ projectId: "p1", name: "tides", root: "/work/tides" }] }],
    "PUT /api/fallback/atlas/p1/map": () => [200, { revision: "r2" }],
  };
  const client = createFallbackClient(() => [], async (path, init = {}) => {
    const line = `${init.method} ${path}`;
    asked.push({ line, init });
    const answer = (rules[line] ?? defaults[line])?.();
    if (answer instanceof Error) throw answer;
    if (!answer) throw new Error("Unexpected request " + line);
    return new Response(JSON.stringify(answer[1]), { status: answer[0] });
  });
  const lines = () => asked.map((a) => a.line);
  return { client, asked, lines, rules, puts: () => lines().filter((l) => l.startsWith("PUT")).length };
}

describe("opening an app", () => {
  const H = "GET /api/fallback/health", OPEN = "POST /api/fallback/open-app";
  const opens = (lines: string[]) => lines.filter((l) => l === OPEN).length;
  const ready = async (answer?: () => Answer) => {
    const t = setup(answer ? { [OPEN]: answer } : {});
    await t.client.connect(KEY);
    return t;
  };

  it.each(APPS.map((a) => a.id))("asks once for %s, after the health question, with that word only", async (app) => {
    const { client, asked } = await ready(() => [200, { ok: true }]);
    const before = asked.length;
    expect(await client.openApp(app)).toEqual({ result: "opened" });
    expect(asked.slice(before).map((a) => a.line)).toEqual([H, OPEN]);
    expect(asked.at(-1)!.init).toMatchObject({ body: JSON.stringify({ app }), headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, redirect: "error", credentials: "omit" });
  });

  it("has one new ID for each click, on this request only", async () => {
    const { client, asked } = await ready(() => new TypeError("reset"));
    await client.openApp("codex");
    await client.openApp("codex");
    await client.request(...PUT);
    const ids = asked.map((a) => [a.line, new Headers(a.init.headers).get("x-atlas-open-id")] as const);
    const sent = ids.filter(([line]) => line === OPEN).map(([, id]) => id);
    expect(sent).toHaveLength(2);
    for (const id of sent) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(new Set(sent).size).toBe(2);
    expect(ids.filter(([line, id]) => line !== OPEN && id !== null)).toEqual([]);
  });

  it("cannot be reached with another name, or by a shared component", async () => {
    const { client, lines } = await ready(() => [200, { ok: true }]);
    const before = lines().length;
    for (const bad of ["finder", "/Applications/Codex.app", "codex://threads/1", ""]) expect(await client.openApp(bad as AppId)).toMatchObject({ result: "no" });
    for (const path of ["/api/fallback/open-app", "/api/open-app", "/api/atlas/p1/open-app"]) await expect(client.request("POST", path, { app: "codex" })).rejects.toMatchObject({ status: 403 });
    expect(lines()).toHaveLength(before);
  });

  it("says that an app is not there, and saving goes on", async () => {
    const { client, lines, puts } = await ready(() => [503, { error: "Application unavailable on this laptop", code: "app_unavailable" }]);
    expect(await client.openApp("agy")).toEqual({ result: "no", why: "it is not available on this laptop" });
    expect([client.get().state, opens(lines())]).toEqual(["open", 1]);
    await client.request(...PUT);
    expect(puts()).toBe(1);
  });

  it.each<[string, string, () => Answer]>([
    ["key", "the key is refused", () => [401, { error: "Unauthorized" }]],
    ["unsealed", "the seal is gone", () => [503, { error: "Laptop fallback stopped", code: "legacy_registry_unsealed" }]],
  ])("stops the page (%s) when %s, and asks nothing more", async (why, _when, answer) => {
    for (const at of [H, OPEN]) {
      const { client, rules, lines } = await ready();
      rules[at] = answer;
      expect(await client.openApp("claude")).toMatchObject({ result: "no" });
      expect(client.get()).toMatchObject({ state: "stopped", why });
      const before = lines().length;
      expect(opens(lines())).toBe(at === H ? 0 : 1);
      expect(await client.openApp("claude")).toMatchObject({ result: "no" });
      expect(lines()).toHaveLength(before);
    }
  });

  it("opens nothing when the normal server took over, before or after the health question", async () => {
    const t = await ready(() => {
      t.rules[H] = () => [404, { error: "not found" }];
      return [404, { error: "not found" }];
    });
    expect(await t.client.openApp("codex")).toEqual({ result: "no", why: "another server answers at this address" });
    expect(t.client.get()).toMatchObject({ state: "stopped", why: "other" });
    expect(opens(t.lines())).toBe(1);
  });

  it.each<[string, () => Answer]>([["no answer", () => new TypeError("reset")], ["a late answer", () => new DOMException("late", "TimeoutError")], ["a repeat that the server knows", () => [409, { error: "This open request was already received" }]], ["another answer", () => [200, { ok: "yes" }]], ["a page", () => [200, "<!doctype html>"]]])("is unsure after %s, never asks again by itself, and saving goes on", async (_name, answer) => {
    const { client, lines, puts } = await ready(answer);
    const before = lines().length;
    expect(await client.openApp("codex")).toEqual({ result: "unsure" });
    expect(lines().slice(before)).toEqual([H, OPEN, H]);
    expect(client.get().state).toBe("open");
    await client.request(...PUT);
    expect([opens(lines()), puts()]).toEqual([1, 1]);
  });

  it("is unsure and stops the page when the server is gone too", async () => {
    const t = await ready(() => {
      t.rules[H] = () => new TypeError("gone");
      return new TypeError("gone");
    });
    expect(await t.client.openApp("codex")).toEqual({ result: "unsure" });
    expect(t.client.get()).toMatchObject({ state: "stopped", why: "silent" });
  });

  it("is offered only while the page is open, and drawing it asks nothing", async () => {
    const { client, rules, lines } = await ready();
    const draw = () => renderToStaticMarkup(createElement(LaptopFallback, { client }));
    const before = lines().length;
    expect(draw()).toContain(">Open app<");
    expect(lines()).toHaveLength(before);
    rules[H] = () => [401, {}];
    await client.openApp("codex");
    expect(draw()).not.toContain(">Open app<");
  });
});
