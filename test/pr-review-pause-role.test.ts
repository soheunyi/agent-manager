import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { whoAmI, type ActionContext } from "../server/actions.ts";
import { Registry } from "../server/registry.ts";
import { collect } from "../server/snapshot.ts";
import { handleSnapshotRoute } from "../server/snapshotWire.ts";
import { herdrView, view } from "./helpers.ts";

it("binds the review operator to the unique live role via whoAmI and the snapshot route", async () => {
  const home = mkdtempSync(join(tmpdir(), "am-pause-role-"));
  const registry = new Registry(":memory:", { cacheFile: ":memory:" });
  const coordinator = herdrView("w1:p1", "codex", "coord");
  const other = herdrView("w1:p2", "codex", "other");
  const main = view({ key: "agy-app:fixture", kind: "agy", source: "agy-app", app: { id: "fixture", model: null } });
  const agents = [coordinator, main, other];
  const rows = registry.reconcile(agents, 1, true);
  for (const a of agents) a.id = rows.get(a.key)!.id;
  const owner = registry.createWorkstream("Agent Manager", main.id);
  registry.setCoordinator(owner.id, coordinator.id);
  const snapshot = await collect({}, Date.now());
  snapshot.agents = agents;
  const server = createServer((req, res) => {
    try {
      if (req.headers.authorization !== "Bearer isolated") { res.writeHead(401).end(); return; }
      const url = new URL(req.url!, "http://localhost");
      const workstreams = registry.listWorkstreams().map(w => ({
        id: w.id, name: w.name, mainId: w.main_agent_id, threadIds: w.thread_ids,
        coordinatorId: w.coordinator_id ?? null, orchestratorId: w.coordinator_id ?? null,
      }));
      if (handleSnapshotRoute({ getSnapshot: () => ({ ...snapshot, workstreams }), clients: new Set() },
          req, res, url, req.method!)) return;
      if (url.pathname !== "/api/act/whoami") { res.writeHead(404).end(); return; }
      const ctx: ActionContext = { registry, agents, workstreams, parentOf: new Map(), now: Date.now,
        prompt: async () => { throw Error("unexpected prompt"); } };
      res.end(JSON.stringify(whoAmI(ctx, url.searchParams.get("agent"))));
    } catch (error) { res.writeHead(500).end(String(error)); }
  });
  try {
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const config = join(home, ".config/agent-manager");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "token"), "isolated");
    const pause = (caller: Record<string, string>, pr: string) => promisify(execFile)("python3", [
      "-I", "-B", resolve("plugin/skills/agent-manager/pr_review.py"), "pause", pr, "--reason", "fixture",
    ], { env: { PATH: process.env.PATH, HOME: home, AM_PORT: String((server.address() as AddressInfo).port), ...caller } });
    await expect(pause({ HERDR_PANE_ID: "w1:p1" }, "1")).resolves.toMatchObject({ stdout: expect.stringContaining("Paused PR #1") });
    await expect(pause({ ANTIGRAVITY_CONVERSATION_ID: "fixture" }, "2")).resolves.toMatchObject({ stdout: expect.stringContaining("Paused PR #2") });
    const second = registry.createWorkstream("Agent Manager");
    registry.setCoordinator(second.id, other.id);
    await expect(pause({ HERDR_PANE_ID: "w1:p2" }, "3")).rejects.toThrow(/coordinator or Main/);
  } finally {
    server.close();
    registry.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);
