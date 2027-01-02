// Run against the compiled launcher with its synthetic sealed profile and no socket.
import fs from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi, type Mock } from "vitest";
import { newNote } from "../web/src/research/notes.ts";
import type { AtlasView } from "../shared/projectAtlas.ts";

type Session = {
  token: string;
  open: Mock<(args: string[]) => Promise<unknown>>;
  dispatch: (url: string, init?: RequestInit) => Promise<Response>;
};
const health = "/api/fallback/health";
const project = "/api/fallback/atlas/tides";
const shortcut = "/api/fallback/open-app";

// Fail one real SQLite read only. The old profile is valid again for the very next check.
function loseSealOnce(at: number) {
  const prepare = DatabaseSync.prototype.prepare;
  let reads = 0;
  vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
    if (sql === "PRAGMA main.user_version" && ++reads === at) throw new Error("Seal temporarily unreadable");
    return prepare.call(this, sql);
  });
  return () => reads;
}

export function launcherSealTests(start: () => Promise<Session>) {
  it.each([
    [health, 2], // Launcher precheck succeeds, then the handler's initial read fails.
    [project, 3], // The project read completes, then the final seal check fails.
  ] as const)("remembers a transient failure within %s", async (url, at) => {
    const { dispatch, token, open } = await start();
    const headers = { authorization: "Bearer " + token };
    const reads = loseSealOnce(at);
    expect((await dispatch(url, { headers })).status).toBe(503);
    expect(reads()).toBeGreaterThanOrEqual(at);
    expect((await dispatch(health, { headers })).status).toBe(503);
    expect((await dispatch("/")).status).toBe(503);
    expect(open).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "darwin").each(["replace", "unchanged"])("remembers a lost seal on save (%s)", async kind => {
    const { dispatch, token } = await start();
    const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
    const read = async () => await (await dispatch(project, { headers })).json() as Extract<AtlasView, { state: "ready" }>;
    const first = await read();
    const save = async (view: typeof first) => dispatch(project + "/map", {
      method: "PUT", headers, body: JSON.stringify({ root: view.root, revision: view.revision, map: view.map }),
    });
    first.map.notes.push({ ...newNote("n", 0, 0), text: "before" });
    expect((await save(first)).status).toBe(200);
    const current = await read();
    if (kind === "replace") current.map.notes[0]!.text = "after";
    // Precheck, handler, body, path, before lock, under lock, then replacement or the no-op receipt.
    const reads = loseSealOnce(7);
    const result = await save(current);
    expect(result.status).toBe(503);
    expect(reads()).toBeGreaterThanOrEqual(7);
    expect((await dispatch(health, { headers })).status).toBe(503);
    expect((await dispatch("/")).status).toBe(503);
  });

  it.runIf(process.platform === "darwin")("keeps ordinary map contention retryable", async () => {
    const { dispatch, token } = await start();
    const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
    const response = await dispatch(project, { headers });
    expect(response.status).toBe(200);
    const { root, revision, map } = await response.json() as Extract<AtlasView, { state: "ready" }>;
    map.notes.push({ ...newNote("n", 0, 0), text: "retry" });
    const save = () => dispatch(project + "/map", { method: "PUT", headers, body: JSON.stringify({ root, revision, map }) });
    // A single busy response must not retire the key.
    const original = fs.open;
    let now = Date.now();
    const time = vi.spyOn(Date, "now").mockImplementation(() => now);
    const busy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      if (String(args[0]).endsWith("map.md.lock")) {
        now += 4000;
        throw Object.assign(new Error("busy"), { code: "EAGAIN" });
      }
      return original(...args);
    });
    const result = await save();
    busy.mockRestore();
    time.mockRestore();
    expect(result.status).toBe(503);
    expect(await result.text()).toContain("another app is saving");
    expect((await dispatch(health, { headers })).status).toBe(200);
    expect((await save()).status).toBe(200);
  });

  it("does not promise an app stayed closed after a timeout and reserves the click", async () => {
    const { dispatch, token, open } = await start();
    open.mockRejectedValueOnce(Object.assign(new Error("private diagnostic"), { killed: true, signal: "SIGTERM" }));
    const headers = { authorization: "Bearer " + token, "content-type": "application/json", "x-atlas-open-id": crypto.randomUUID() };
    const send = () => dispatch(shortcut, { method: "POST", headers, body: '{"app":"agy"}' });
    const result = await send();
    expect(result.status).toBe(503);
    const text = await result.text();
    expect(text).not.toContain("private diagnostic");
    expect(JSON.parse(text).code).toBe("app_open_uncertain");
    expect((await send()).status).toBe(409);
    expect(open).toHaveBeenCalledTimes(1);
  });
}
