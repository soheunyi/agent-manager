import { spawn, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { heldHub, startDesktop } from "./fixtures/heldHub.ts";
import { openHubStore } from "../server/hubStore.ts";
import { checkpointHub, retireHub } from "../server/hubRecovery.ts";
import { transferSource } from "../server/registryCutover.ts";

const clean: (() => void)[] = [];
afterEach(() => {
  for (const fn of clean.splice(0).reverse()) fn();
  vi.unstubAllEnvs();
});
async function fixture(prior = true) {
  vi.stubEnv("AM_REGISTRY", undefined);
  const w = await heldHub(false, prior);
  clean.push(() => rmSync(w.root, { recursive: true, force: true }));
  vi.stubEnv("HOME", w.home);
  const session = randomUUID(),
    pane = "w3:p3";
  const agent = {
    pane_id: pane,
    tab_id: "t1",
    workspace_id: "w3",
    agent: "codex",
    agent_status: "idle",
    interactive_ready: true,
    agent_session: { value: session, source: "herdr:codex" },
    state_change_seq: 1,
    focused: false,
    name: "coord-travel",
    terminal_title_stripped: "Travel coordinator | test",
  };
  writeFileSync(
    join(w.home, ".codex/session_index.jsonl"),
    JSON.stringify({ id: session, thread_name: "Travel coordinator" }) + "\n",
  );
  const agents = [agent];
  const server = createServer((sock) => {
    sock.on("error", () => {});
    sock.on("data", (data) => {
      const { id, method } = JSON.parse(data.toString());
      sock.end(
        JSON.stringify({ id, result: method === "agent.list" ? { agents } : { tabs: [], workspaces: [], panes: [] } }) +
          "\n",
      );
    });
  });
  server.listen(w.env.AM_HERDR_SOCKET);
  await once(server, "listening");
  clean.push(() => server.close());
  const run = async (...args: string[]) =>
    JSON.parse(
      (
        await promisify(execFile)(process.execPath, ["scripts/hub-coordinator.ts", ...args], {
          env: w.env,
          timeout: 9000,
        })
      ).stdout,
    );
  const status = () => run("status", w.ws);
  const { instance } = await status();
  const release = (generation: number, id: string) =>
    run("release", w.ws, instance, String(generation), "--confirmed-stopped", id);
  const bind = (generation: number) => run("bind", w.ws, instance, String(generation), pane, session);
  async function poll(machine: "hub" | "laptop" = "hub", active = true) {
    await new Promise((resolve) => setTimeout(resolve, 4));
    const store = openHubStore();
    try {
      store.configureDirectory(w.index);
      store.poll(
        machine === "hub" ? w.token : w.laptop,
        active
          ? [
              {
                session: machine === "hub" ? session : "laptop-original",
                pane,
                provider: "codex",
                status: "idle",
                revision: "1",
              },
            ]
          : [],
        [],
        () => false,
      );
    } finally {
      store.close();
    }
  }
  const desktop = async (fn: (url: string, token: string) => Promise<void>) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", startDesktop], {
      env: w.env,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let stderr = "";
    child.stderr?.on("data", (b) => (stderr += String(b)));
    const done = once(child, "exit");
    try {
      const [port] = await Promise.race([
        once(child, "message"),
        done.then(() => {
          throw Error("startup failed " + stderr.slice(-960));
        }),
      ]);
      const token = readFileSync(join(w.home, ".config/agent-manager/token"), "utf8").trim();
      await fn("http://127.0.0.1:" + port + "/api/", token);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await done;
    }
  };
  return { ...w, agent, agents, session, pane, run, status, release, bind, instance, poll, desktop };
}

describe.skipIf(!DatabaseSync.prototype.deserialize)("mounted coordinator", () => {
  it("requires explicit release, fresh local and remote identity, and a human decision for proposals", async () => {
    const w = await fixture();
    await w.poll();
    await w.poll("laptop");
    await expect(w.release(0, "prior")).rejects.toThrow(/assignment/);
    await w.poll("laptop", false);
    await expect(w.bind(0)).rejects.toThrow(/assignment/);
    await expect(w.release(0, "incorrect")).rejects.toThrow(/assignment/);
    expect(await w.release(0, "prior")).toMatchObject({ agent: null, generation: 1 });
    const seat = await w.bind(1);
    expect(seat).toMatchObject({ generation: 2, session: w.session, pane: w.pane });
    await expect(w.bind(1)).rejects.toThrow();
    await expect(w.release(2, seat.agent)).rejects.toThrow();
    const mounted = new DatabaseSync(w.graph, { readOnly: true });
    const transferId = String(mounted.prepare("SELECT transfer FROM workstream_binding").get()!.transfer);
    mounted.close();
    await expect(retireHub(w.home, join(w.root, "busy"), transferId)).rejects.toThrow(/coordinator/);
    const selector = {
      instance: w.instance,
      agent: seat.agent,
      actor: w.pane,
      session: w.session,
      generation: 2,
      workstream: w.ws,
    };
    await w.desktop(async (url, token) => {
      const post = (changes = {}, auth = token, path = "act/hub-coordinator") =>
        fetch(url + path, {
          method: "POST",
          headers: { authorization: "Bearer " + auth, "content-type": "application/json" },
          body: JSON.stringify(path.startsWith("act/") ? { ...selector, op: "list", ...changes } : changes),
        });
      expect((await post()).status).toBe(409); // No post-bind report.
      await w.poll();
      await expect(w.status()).rejects.toThrow(/already active/);
      for (const auth of [w.phone, w.token, w.laptop]) expect((await post({}, auth)).status).toBe(401);
      const first = await post();
      expect(first.status).toBe(200);
      let map = await first.json();
      expect(map.ws.coordinatorId).toBe(seat.agent);
      for (const bad of [
        { generation: 1 },
        { instance: randomUUID() },
        { actor: "w3:p9" },
        { session: "old" },
        { agent: "prior" },
      ])
        expect((await post(bad)).status).toBe(409);
      await w.poll("laptop");
      expect((await post()).status).toBe(409);
      const old = new DatabaseSync(w.devices);
      try {
        old.exec(
          "UPDATE devices SET received=received-46000 WHERE machine='laptop'; UPDATE directory_hub_report_cursors SET received=received-46000 WHERE machine='laptop'",
        );
        expect((await post()).status).toBe(409);
      } finally {
        old.close();
      }
      await w.poll("laptop", false);
      w.agent.terminal_title_stripped = "Different | test";
      expect((await post()).status).toBe(409);
      w.agent.terminal_title_stripped = "Travel coordinator | test";
      const write = (edit: unknown) => post({ op: "edit", revision: map.revision, edit });
      expect((await write({ op: "resolve", node: w.idea, accept: true })).status).toBe(400);
      const proposal = { op: "propose", node: w.idea, name: "Check evidence", why: "confirm", plan: "record a note" };
      map = await (await write(proposal)).json();
      const idea = map.ideas.at(-1);
      expect(idea.pending).toBe("new");
      expect(idea.proposedBy).toBe("coordinator:hub:" + seat.agent + ":2");
      expect((await write({ op: "finding", node: idea.id, text: "early" })).status).toBe(409);
      const user = (edit: unknown) => post({ revision: map.revision, edit }, token, "workstreams/" + w.ws + "/hub-map");
      expect((await user({ op: "coordinator", change: proposal })).status).toBe(403);
      map = await (await user({ op: "resolve", node: idea.id, accept: true })).json();
      map = await (await write({ op: "finding", node: idea.id, text: "result" })).json();
      map = await (await write({ op: "status", node: idea.id, status: "done", why: "evidence" })).json();
      expect(map.ideas.at(-1)).toMatchObject({ status: "open", pending: "done", latestFinding: { text: "result" } });
    });
    await w.poll();
    await w.desktop(async (url, token) => {
      const r = await fetch(url + "act/hub-coordinator", {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ ...selector, op: "list" }),
      });
      expect(r.status).toBe(200);
      expect((await r.json()).ideas.at(-1).latestFinding.text).toBe("result");
    });
    w.agents.length = 0;
    await expect(w.release(2, seat.agent)).rejects.toThrow(/assignment/);
    await w.poll("hub", false);
    expect(await w.release(2, seat.agent)).toMatchObject({ generation: 3, agent: null });
    const ledger = new DatabaseSync(w.owners);
    try {
      const back = randomUUID();
      ledger.prepare("INSERT INTO transfers VALUES(?,?,1,'hub','laptop','r','ref','accepted')").run(back, w.tree);
      ledger
        .prepare(
          "INSERT INTO relay_chat_links(idea,worktree,machine,pane,binding) VALUES(?,?,'laptop','codex-app:back',?)",
        )
        .run(w.idea, w.tree, back);
      ledger.prepare("UPDATE owners SET owner='laptop',generation=2 WHERE worktree=?").run(w.tree);
    } finally {
      ledger.close();
    }
    const graph = new DatabaseSync(w.graph, { readOnly: true });
    const { transfer, backup } = graph.prepare("SELECT * FROM workstream_binding").get()!;
    graph.close();
    const save = join(w.root, "saved");
    const { receipt } = await retireHub(w.home, save, String(transfer));
    const source = join(w.root, "source");
    vi.stubEnv("HOME", source);
    transferSource(source, join(w.root, "a"), String(backup), String(transfer), {
      op: "restore",
      image: join(save, "workstreams.db"),
      receipt,
    });
    const local = new DatabaseSync(join(source, ".config/agent-manager/registry.db"), { readOnly: true });
    try {
      expect(local.prepare("SELECT coordinator_id FROM workstreams").get()?.coordinator_id).toBe("prior");
      expect(local.prepare("SELECT text FROM idea_findings").get()?.text).toBe("result");
      expect(local.prepare("SELECT pending FROM ideas WHERE name='Check evidence'").get()?.pending).toBe("done");
    } finally {
      local.close();
    }
  }, 40000);

  it("blocks stale reports, identity collisions, pending work, replay and a mismatched profile pin", async () => {
    const w = await fixture(false);
    await expect(w.bind(0)).rejects.toThrow(/assignment/);
    await w.poll();
    w.agents.push({ ...w.agent, pane_id: "w4:p4" });
    await expect(w.bind(0)).rejects.toThrow(/assignment/);
    w.agents.pop();
    const db = new DatabaseSync(w.devices);
    try {
      db.exec(
        "UPDATE devices SET received=received-46000 WHERE machine='hub';UPDATE directory_hub_report_cursors SET received=received-46000 WHERE machine='hub'",
      );
      await expect(w.bind(0)).rejects.toThrow(/assignment/);
    } finally {
      db.close();
    }
    await w.poll();
    const ledger = new DatabaseSync(w.owners);
    try {
      ledger.prepare("INSERT INTO transfers VALUES('busy',?,1,'hub','laptop','r','ref','pending')").run(w.tree);
      await expect(w.bind(0)).rejects.toThrow(/handoffs/);
      ledger.exec("UPDATE transfers SET state='cancelled' WHERE id='busy'");
    } finally {
      ledger.close();
    }
    const results = await Promise.allSettled([w.bind(0), w.bind(0)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await w.status()).generation).toBe(1);
    await checkpointHub(w.home, join(w.root, "snapshot"));
    const graph = new DatabaseSync(w.graph);
    try {
      graph.exec("UPDATE hub_coordinators SET generation=10");
    } finally {
      graph.close();
    }
    await expect(w.status()).rejects.toThrow(/assignment/);
    await expect(checkpointHub(w.home, join(w.root, "invalid"))).rejects.toThrow(/assignment/);
  }, 30000);
  it("recovers the same seat after process death and refuses a stale release after rebinding", async () => {
    const w = await fixture(false);
    await w.poll();
    for (const timing of ["before", "after"]) {
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import {DatabaseSync} from "node:sqlite";
        const exec=DatabaseSync.prototype.exec;
        DatabaseSync.prototype.exec=function(sql){
          if(sql==="COMMIT" && this.location()?.endsWith("/writer/authority.db")){
            if(process.env.TIMING==="after")exec.call(this,sql);
            process.kill(process.pid,"SIGKILL");
          }
          return exec.call(this,sql);
        };
        process.argv.splice(1,0,"scripts/hub-coordinator.ts");
        await import("./scripts/hub-coordinator.ts");
      `,
          "bind",
          w.ws,
          w.instance,
          "0",
          w.pane,
          w.session,
        ],
        { env: { ...w.env, TIMING: timing }, stdio: "ignore", timeout: 8000 },
      );
      const [, signal] = await once(child, "exit");
      expect(signal).toBe("SIGKILL");
      expect((await w.status()).generation).toBe(timing === "before" ? 0 : 1);
    }
    const first = await w.status();
    w.agents.length = 0;
    await w.poll("hub", false);
    await w.release(first.generation, first.agent);
    await w.poll();
    w.agents.push(w.agent);
    expect(await w.bind(2)).toMatchObject({ agent: first.agent, generation: 3 });
    await expect(w.release(1, first.agent)).rejects.toThrow(/assignment/);
    expect((await w.status()).generation).toBe(3);
  }, 30000);

  it("does not seat a dispatch worker or reuse the same seat in another workstream", async () => {
    const w = await fixture(false);
    await w.poll();
    const db = new DatabaseSync(w.graph);
    const other = randomUUID();
    try {
      db.prepare("INSERT INTO workstreams(id,name,created_at) VALUES(?,'other',1)").run(other);
      db.prepare(
        "INSERT INTO dispatch_workers(agent_id,workstream_id,started_at,last_task_at) VALUES('original',?,1,1)",
      ).run(w.ws);
      await expect(w.bind(0)).rejects.toThrow(/workers/);
      db.exec("UPDATE dispatch_workers SET closed_at=2");
    } finally {
      db.close();
    }
    const ledger = new DatabaseSync(w.owners);
    try {
      ledger.exec(
        "CREATE TABLE dispatch_local_slots(workstream TEXT,released INTEGER); CREATE TABLE dispatch_operations(workstream TEXT,state TEXT)",
      );
      ledger.prepare("INSERT INTO dispatch_local_slots VALUES(?,0)").run(w.ws);
      await expect(w.bind(0)).rejects.toThrow(/workers/);
      ledger.exec("UPDATE dispatch_local_slots SET released=1");
      ledger.prepare("INSERT INTO dispatch_operations VALUES(?,'uncertain')").run(w.ws);
      await expect(w.bind(0)).rejects.toThrow(/workers/);
      ledger.exec("UPDATE dispatch_operations SET state='released'");
    } finally {
      ledger.close();
    }
    const seat = await w.bind(0);
    await expect(w.run("bind", other, w.instance, "0", w.pane, w.session)).rejects.toThrow(/UNIQUE/);
    expect(await w.status()).toEqual(seat);
  }, 30000);
});
