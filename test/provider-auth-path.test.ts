import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { expect, it } from "vitest";
import type { Snapshot } from "../shared/types.ts";
import { decideDispatch } from "../server/dispatch.ts";
import type { HerdrAgent } from "../server/herdr.ts";
import { Registry } from "../server/registry.ts";
import { herdrAgentToView } from "../server/snapshot.ts";

// The optional native replay uses Claude's --bare mode (no keychain/OAuth)
// and passes neither credentials nor the user's settings to that child.
function rejection(dir: string, session: string) {
  const binary = process.env.AM_TEST_BARE_CLAUDE;
  if (!binary) {
    // Fields captured from Claude Code 2.1.340's actual credential-free rejection.
    return { type: "assistant", isApiErrorMessage: true, error: "authentication_failed",
      sessionId: session, timestamp: new Date().toISOString(),
      message: { content: [{ type: "text", text: "Not logged in · Please run /login" }] } };
  }
  const config = path.join(dir, "bare");
  fs.mkdirSync(config, { recursive: true });
  try {
    execFileSync(binary, ["--bare", "-p", "Reply OK", "--output-format", "json", "--session-id", session,
      "--strict-mcp-config", "--setting-sources", ""], {
      cwd: dir, timeout: 30_000, env: { HOME: dir, CLAUDE_CONFIG_DIR: config, PATH: dir, DISABLE_TELEMETRY: "1" },
      stdio: "pipe",
    });
    throw new Error("Expected credential-free CLI rejection");
  } catch (err) {
    expect(err).toMatchObject({ status: 1 });
  }
  const files = fs.readdirSync(config, { recursive: true, encoding: "utf8" });
  const file = files.find(f => f.endsWith(session + ".jsonl"))!;
  return fs.readFileSync(path.join(config, file), "utf8").trim().split("\n").map(l => JSON.parse(l))
    .find(r => r.type === "assistant" && r.isApiErrorMessage && r.error === "authentication_failed");
}

it("requires worker runtime evidence through the production snapshot, notices and dispatch decision", async () => {
  const home = fs.mkdtempSync("/tmp/am-auth-path-");
  const socket = path.join(home, "herdr.sock");
  const db = path.join(home, "registry.db");
  const token = randomUUID();
  const config = path.join(home, ".config", "agent-manager");
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, "token"), token);
  for (const [name, output] of Object.entries({
    claude: { type: "result", is_error: false, result: "Current session: 5% used" },
    agy: { command: { data: { groups: [] } } },
  })) {
    fs.writeFileSync(path.join(home, name), `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(output))})\n`, { mode: 0o700 });
  }

  const panes: HerdrAgent[] = ["codex", "codex", "claude", "claude"].map((agent, i) => ({
    pane_id: "w1:p" + (i+1), workspace_id: "w1", tab_id: "w1:t1", agent, agent_status: "idle",
    focused: false, cwd: home, name: "fixture-" + i, agent_session: { value: randomUUID() },
  }));
  const [main, coordinator, worker, otherMain] = panes as [HerdrAgent, HerdrAgent, HerdrAgent, HerdrAgent];
  worker.agent_status = "working";
  const reg = new Registry(db);
  const views = panes.map(herdrAgentToView);
  const ids = reg.reconcile(views, Date.now(), true);
  const id = (p: HerdrAgent) => ids.get("herdr:" + p.pane_id)!.id;
  const ws = reg.createWorkstream("Source fixture", id(main));
  reg.setCoordinator(ws.id, id(coordinator));
  reg.setAgentIdea(id(worker), ws.id, id(coordinator), Date.now(), "fixture-worker");
  reg.createWorkstream("Recipient fixture", id(otherMain));
  const idForWorker = id(worker);
  reg.close();

  const session = worker.agent_session!.value;
  const project = path.join(home, ".claude", "projects", "fixture");
  fs.mkdirSync(project, { recursive: true });
  const transcript = path.join(project, session + ".jsonl");
  // The rendered pane is byte-identical in both phases, including an exact diagnostic.
  const tail = 'Quoted 401 in a successful report: /login", 401, expired token) still blocks.\nNot logged in · Please run /login';
  const prompts: { target: string; text: string }[] = [];
  const clients = new Set<net.Socket>();
  const transport = net.createServer(conn => {
    clients.add(conn);
    conn.on("close", () => clients.delete(conn));
    conn.on("error", () => {});
    let pending = "";
    conn.on("data", data => {
      pending += data;
      const pos = pending.indexOf("\n");
      if (pos < 0) return;
      const req = JSON.parse(pending.slice(0, pos));
      pending = pending.slice(pos+1);
      let result: unknown = {};
      if (req.method === "agent.list") result = { agents: panes };
      if (req.method === "agent.get") result = { agent: panes.find(p => p.pane_id === req.params.target) };
      if (req.method === "agent.read") result = { text: req.params.target === worker.pane_id ? tail : "ready" };
      if (req.method === "agent.prompt") prompts.push(req.params);
      if (req.method === "pane.list") result = { panes };
      if (req.method === "workspace.list") result = { workspaces: [] };
      if (req.method === "tab.list") result = { tabs: [] };
      conn.write(JSON.stringify({ id: req.id, result }) + "\n");
    });
  });
  transport.listen(socket);
  await once(transport, "listening");
  const server = spawn(process.execPath, ["server/main.ts"], {
    env: { HOME: home, PATH: home, AM_REGISTRY: db, AM_PORT: "0", AM_HERDR_SOCKET: socket },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(server, "close");
  let output = "";
  server.stdout.on("data", data => { output += data; });
  server.stderr.resume();
  const poll = { timeout: 18_000, interval: 100 };
  try {
    await expect.poll(() => output.includes("agent-manager on "), poll).toBe(true);
    const base = /agent-manager on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)![1]!;
    const snapshot = async (): Promise<Snapshot> => (await fetch(base + "/api/snapshot", { headers: { Authorization: "Bearer " + token } })).json();
    const alerts = () => prompts.filter(p => p.text.includes("needs you to sign in again"));
    const notices = () => prompts.filter(p => p.target === coordinator.pane_id && p.text.includes("finished a turn"));
    const provider = (s: Snapshot) => decideDispatch({ slots: [], usage: s.usage!, now: Date.now(), request: {
      kind: "claude", label: "health test", idea: ws.id, brief: "test",
    } });
    const report = { type: "assistant", sessionId: session, timestamp: new Date().toISOString(),
      message: { type: "message", model: "fixture", content: [{ type: "text", text: tail }] } };
    fs.writeFileSync(transcript, JSON.stringify(report) + "\n");
    worker.agent_status = "done";
    await expect.poll(() => notices().length, poll).toBe(1);
    expect(notices()[0]!.text).toContain("Quoted 401");
    expect(notices()[0]!.text).not.toContain("cannot sign in");
    expect(alerts()).toHaveLength(0);
    const healthy = await snapshot();
    expect(healthy.usage!.find(u => u.provider === "claude")!.authError).toBeNull();
    expect(provider(healthy)).toMatchObject({ kind: "claude" });

    worker.agent_status = "working";
    await expect.poll(async () => (await snapshot()).agents.find(a => a.id === idForWorker)?.status, poll).toBe("working");
    fs.appendFileSync(transcript, JSON.stringify(rejection(home, session)) + "\n");
    worker.agent_status = "done";
    await expect.poll(() => alerts().length, poll).toBe(2);
    const failed = await snapshot();
    expect(failed.usage!.find(u => u.provider === "claude")!.authError).toContain(worker.pane_id);
    expect(provider(failed)).not.toMatchObject({ kind: "claude" });
    expect(alerts().map(p => p.target).sort()).toEqual([main.pane_id, otherMain.pane_id].sort());
    for (const alert of alerts()) expect(alert.text).toContain("pane " + worker.pane_id + ", workstream Source fixture");
    await expect.poll(() => notices().length, poll).toBe(2);
    expect(notices()[1]!.text).toContain("cannot sign in");
    expect(alerts()).toHaveLength(2);
    fs.appendFileSync(transcript, JSON.stringify({ ...report, timestamp: new Date().toISOString() }) + "\n");
    await expect.poll(async () => provider(await snapshot()), poll).toMatchObject({ kind: "claude" });

    // Match dispatch ordering: refresh the unassigned pane, record its
    // assignment, then let its first CLI call reject before the worker poll.
    const newSession = randomUUID();
    const newWorker: HerdrAgent = { ...worker, pane_id: "w1:p5", agent_status: "working", agent_session: { value: newSession } };
    panes.push(newWorker);
    const fixture = new Registry(db);
    try {
      await expect.poll(async () => (await snapshot()).agents.some(a => a.session?.id === newSession), poll).toBe(true);
      const newId = (await snapshot()).agents.find(a => a.session?.id === newSession)!.id;
      fixture.setAgentIdea(newId, ws.id, id(coordinator), Date.now(), "first-call");
      fixture.markDispatched(newId, ws.id, "first-call", "first call");
      const firstCall = rejection(home, newSession);
      fs.writeFileSync(path.join(project, newSession + ".jsonl"), JSON.stringify(firstCall) + "\n");
      await expect.poll(async () => (await snapshot()).usage!.find(u => u.provider === "claude")?.authError, poll)
        .toContain("pane w1:p5, workstream Source fixture");
      expect(provider(await snapshot())).not.toMatchObject({ kind: "claude" });

      panes.splice(panes.indexOf(newWorker), 1);
      const stopped = () => prompts.find(p => p.target === coordinator.pane_id && p.text.includes(newId) && p.text.includes("stopped"));
      await expect.poll(() => stopped()?.text, poll).toContain("w1:p5 cannot sign in to claude");
      expect(stopped()!.text).toContain("workstream Source fixture");

      // A successful response fixture from a different verified session
      // restores eligibility without changing the usage-command reading.
      fs.appendFileSync(transcript, JSON.stringify({ ...report, timestamp: new Date().toISOString() }) + "\n");
      await expect.poll(async () => provider(await snapshot()), poll).toMatchObject({ kind: "claude" });
    } finally {
      fixture.close();
    }
  } finally {
    server.kill();
    await closed;
    for (const client of clients) client.destroy();
    await new Promise<void>(resolve => transport.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 125_000);
