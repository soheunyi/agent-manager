// The rename that the project page sends, against a real server process with active workers. No network and no real chats.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { reserveServiceProfile } from "../server/registryWriter.ts";
import { trialOperator } from "../server/trialOperator.ts";
import { view } from "./helpers.ts";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllEnvs(); });

async function setup() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "am-rn-")));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  vi.stubEnv("HOME", home);
  for (const key of ["CODEX_HOME", "AM_REGISTRY", "AM_HUB_MODE", "AM_HUB_WORKSTREAMS_SHA256"]) vi.stubEnv(key, undefined);
  const socket = join(home, "t.sock");
  const herdr = createServer(conn => {
    conn.on("error", () => {});
    let buffer = "";
    conn.on("data", data => {
      buffer += data;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const { id, method } = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        conn.write(JSON.stringify({ id, result: method === "agent.list" ? { agents: [] } : { workspaces: [], tabs: [], panes: [] } }) + "\n");
      }
    });
  }).listen(socket);
  await once(herdr, "listening");
  cleanup.push(() => herdr.close());

  mkdirSync(join(home, ".codex/sessions"), { recursive: true });
  const chats = new DatabaseSync(join(home, ".codex/state_5.sqlite"));
  chats.exec(`CREATE TABLE threads(id,cwd,title,name,model,updated_at_ms,updated_at,agent_nickname,source,archived,thread_source,originator,rollout_path);
    CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id,status);`);
  const ids = ["main", "owner", "main2", "owner2"];
  for (const id of ids) {
    const log = join(home, ".codex/sessions", "rollout-" + id + ".jsonl");
    writeFileSync(log, "\n");
    chats.prepare("INSERT INTO threads VALUES (?,?,?,NULL,NULL,?,NULL,NULL,NULL,0,'user','Codex Desktop',?)").run(id, home, id, Date.now(), log);
  }
  chats.close();
  // The server finds Python, and a gh that always fails.
  const bin = join(home, "bin");
  mkdirSync(bin);
  symlinkSync(execFileSync("python3", ["-c", "import sys;print(sys.executable)"], { encoding: "utf8" }).trim(), join(bin, "python3"));
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  execFileSync("python3", ["-I", "-B", "-c",
    "import sys;sys.path.insert(0,'plugin/skills/agent-manager');import pr_review as r\nwith r.ledger() as db: pass"],
    { env: { HOME: home, PATH: process.env.PATH } });

  reserveServiceProfile().close();
  const config = join(home, ".config/agent-manager");
  const registry = new Registry(join(config, "registry.db"));
  cleanup.push(() => registry.close());
  const rows = registry.reconcile(ids.map(id => view({ key: "codex-app:" + id, source: "codex-app", kind: "codex" })), 1, true);
  const agent = (id: string) => rows.get("codex-app:" + id)!.id;
  const project = (name: string, main: string, owner: string) => {
    const workstream = registry.createWorkstream(name, agent(main)).id;
    const idea = registry.addIdea(workstream, "Task", "", "user", false).id;
    registry.setAgentIdea(agent(owner), idea, "user");
    return { workstream, agent: agent(owner), idea, threadId: owner };
  };
  const own = project("Agent Manager", "main", "owner"), other = project("Transport", "main2", "owner2");
  const operator = trialOperator(() => true);
  operator.extend(operator.activate(operator.stage({ workstream: own.workstream }, 0), [own]),
    { workstream: other.workstream, project: "Transport" }, [other]);
  const ledger = new DatabaseSync(join(config, "reviews/pr-review.db"));
  cleanup.push(() => ledger.close());
  const authority = () => JSON.stringify([
    registry.getDatabase().prepare("SELECT * FROM idea_owner_pins ORDER BY generation").all(),
    registry.getDatabase().prepare("SELECT * FROM local_trial").all(),
    registry.getDatabase().prepare("SELECT id,main_agent_id FROM workstreams ORDER BY id").all(),
    registry.getDatabase().prepare("SELECT * FROM agent_ideas ORDER BY agent_id").all(),
    ledger.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all(),
    ledger.prepare("SELECT * FROM heads ORDER BY pr").all(),
  ]);

  const token = "fixture".repeat(6);
  writeFileSync(join(config, "token"), token, { mode: 0o600 });
  const headers = { Authorization: "Bearer " + token, "content-type": "application/json" };
  async function serve() {
    const child = spawn(process.execPath, ["server/main.ts"],
      { env: { HOME: home, PATH: bin, AM_PORT: "0", AM_HERDR_SOCKET: socket }, stdio: ["ignore", "pipe", "pipe"] });
    const exit = once(child, "exit");
    const stop = async () => { child.kill(); await exit; };
    cleanup.push(stop);
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { output += data; });
    await vi.waitFor(() => expect(output).toContain("agent-manager on "), { timeout: 8000 });
    const url = /agent-manager on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)![1];
    const patch = (body: object, id = own.workstream) =>
      fetch(`${url}/api/workstreams/${id}`, { method: "PATCH", headers, body: JSON.stringify(body) });
    /** Each project's name with the state of its worker service, as the page shows it. */
    const shown = async () => Object.fromEntries((await (await fetch(url + "/api/snapshot", { headers })).json()).workstreams
      .map((w: { id: string; name: string; workerRouting?: { state: string } }) => [w.id, [w.name, w.workerRouting?.state]]));
    return { patch, shown, stop };
  }
  return { registry, own, other, authority, serve };
}

it("renames the active project from the page and keeps its workers, owners and existing ledger untouched", async () => {
  const h = await setup();
  const { own, other, registry } = h;
  const before = h.authority();
  let server = await h.serve();
  const expectNames = async (name: string) => vi.waitFor(async () => expect(await server.shown()).toEqual({
    [own.workstream]: [name, "active"], [other.workstream]: ["Transport", "active"] }), { timeout: 8000 });
  await expectNames("Agent Manager");

  const main = registry.getWorkstream(own.workstream)!.main_agent_id;
  for (const body of [{ name: "project-atlas" }, { name: "Atlas" }, { name: "" }, { name: null }, { name: ["Project Atlas"] }, {},
    { name: "Project Atlas", mainAgentId: main }, { name: "Project Atlas", coordinatorId: null }, { name: "Project Atlas", id: other.workstream }])
    expect((await server.patch(body)).status, JSON.stringify(body)).toBe(409);
  for (const name of ["Project Atlas", "Agent Manager", "Transport 2"])
    expect((await server.patch({ name }, other.workstream)).status).toBe(409);
  const copy = registry.createWorkstream("Project Atlas").id;
  const refused = await server.patch({ name: "Project Atlas" });
  expect(refused.status).toBe(409);
  expect(await refused.text()).toContain("Rename that one first");
  registry.deleteWorkstream(copy);
  await expectNames("Agent Manager");
  expect(h.authority()).toBe(before);

  const renamed = await server.patch({ name: "Project Atlas" });
  expect(renamed.status).toBe(200);
  expect(await renamed.json()).toEqual({ id: own.workstream, name: "Project Atlas", mainId: main });
  await expectNames("Project Atlas");
  expect(h.authority()).toBe(before);

  await server.stop();
  server = await h.serve(); // The new name also survives a restart.
  await expectNames("Project Atlas");
  expect((await server.patch({ name: "Agent Manager" })).status).toBe(200);
  await expectNames("Agent Manager");
  expect(h.authority()).toBe(before);
}, 40000);
