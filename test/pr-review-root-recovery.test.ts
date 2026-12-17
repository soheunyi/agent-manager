import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { ideaAction } from "./legacyActions.ts";
import { whoAmI, type ActionContext } from "../server/actions.ts";
import { Registry } from "../server/registry.ts";
import { herdrView, view } from "./helpers.ts";

it("routes promoted Main, attested root, and legacy root receipts through the coordinator", async () => {
  const registry = new Registry(":memory:");
  const coordinator = herdrView("w1:p1", "codex", "coordinator");
  const main = view({ key: "agy-app:promoted", kind: "agy", source: "agy-app", app: { id: "promoted", model: null } });
  const childOwner = view({ key: "agy-app:child", kind: "agy", source: "agy-app", app: { id: "child", model: null } });
  const agents = [main, childOwner, coordinator];
  const ids = registry.reconcile(agents, 1, true);
  for (const a of agents) a.id = ids.get(a.key)!.id;
  const ws = registry.createWorkstream("Agent Manager");
  registry.setCoordinator(ws.id, coordinator.id);
  for (const agent of [main, childOwner]) {
    const idea = registry.addIdea(ws.id, agent.title, "", "user", false);
    registry.setAgentIdea(agent.id, idea.id, "user");
  }
  registry.updateWorkstream(ws.id, { mainAgentId: main.id });
  const links = registry.agentIdeas();
  main.ideaId = links.get(main.id)!;
  childOwner.ideaId = links.get(childOwner.id)!;
  expect(main.ideaId).toBeTruthy();
  expect(main.ideaId).not.toBe(ws.id);

  const dispatched: { pr: string; node: string }[] = [];
  const ctx: ActionContext = {
    registry, agents, parentOf: new Map(), now: Date.now,
    prompt: async () => { throw Error("unexpected pane delivery"); },
    workstreams: registry.listWorkstreams().map(w => ({
      id: w.id, name: w.name, mainId: w.main_agent_id, threadIds: w.thread_ids, coordinatorId: coordinator.id,
    })),
    dispatchWorker: async ({ nodeId, request }) => {
      dispatched.push({ pr: request.label.split("-")[2]!, node: nodeId });
      return { decision: "new-slot", pane: "w1:p2", kind: "claude", model: null, label: request.label, idea: nodeId };
    },
  };
  expect(whoAmI(ctx, main.id)).toMatchObject({ agent: { place: "main" }, idea: { id: ws.id, status: "root" } });
  const server = createServer(async (req, res) => {
    try {
      expect(req.headers.authorization).toBe("Bearer isolated");
      const url = new URL(req.url!, "http://localhost");
      if (url.pathname === "/api/act/whoami") {
        res.end(JSON.stringify(whoAmI(ctx, url.searchParams.get("agent"))));
      } else {
        expect(url.pathname).toBe("/api/act/idea");
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        res.end(JSON.stringify(await ideaAction(ctx, JSON.parse(Buffer.concat(chunks).toString()))));
      }
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });
  const folder = mkdtempSync(join(tmpdir(), "am-root-recovery-"));
  try {
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const config = join(folder, ".config/agent-manager");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "token"), "isolated");
    await promisify(execFile)("python3", [resolve("test/pr_review_root_recovery.py"), ws.id, main.id, childOwner.ideaId], {
      env: { ...process.env, HOME: folder, AM_PORT: String((server.address() as AddressInfo).port),
        PYTHONDONTWRITEBYTECODE: "1", CODEX_THREAD_ID: "", HERDR_PANE_ID: "", CLAUDE_CODE_HOST_SESSION_ID: "",
        ANTIGRAVITY_CONVERSATION_ID: "" },
    });
    expect(dispatched).toEqual([1, 2, 3, 4].map(pr => ({ pr: String(pr), node: ws.id })));
    const keys = registry.messagesTo(main.id).map(m => m.text.split("\n")[0]);
    const sha = "a".repeat(40);
    expect(keys.sort()).toEqual([
      ...[1, 2, 3, 4, 5, 6].map(pr => `[notice-pr-${pr}-${sha}-1]`),
      ...[1, 2, 5].map(pr => `[fix-pr-${pr}-${sha}]`),
    ].sort());
    expect(registry.messagesTo(childOwner.id)).toHaveLength(0);
  } finally {
    await new Promise<void>(done => server.close(() => done()));
    registry.close();
    rmSync(folder, { recursive: true, force: true });
  }
}, 30_000);
