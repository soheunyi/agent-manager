import { reserveServiceProfile } from "../server/registryWriter.ts";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { dispatchDigest, type Grant, type Task } from "../server/dispatch/remoteAuthority.ts";
import { RemoteExecutor } from "../server/dispatch/remoteExecutor.ts";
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
    agent_status: "idle" as const,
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

async function dispatchFixture(role: "hub" | "cpu" = "cpu", initialPoll = true) {
  const w = await fixture(true);
  await w.poll("laptop", false);
  await w.poll();
  await w.release(0, "prior");
  const seat = await w.bind(1);
  await w.poll();
  for (const [k, v] of Object.entries(w.env)) if (k.startsWith("AM_HUB_") || k === "CODEX_HOME") vi.stubEnv(k, v);
  // Codex resolves its index path when the module loads. Use only this fixture.
  vi.resetModules();
  const { openWorkstreams } = await import("../server/hubWorkstreams.ts");
  const ledger = new DatabaseSync(w.owners);
  const local = new DatabaseSync(w.local);
  clean.push(() => {
    ledger.close();
    local.close();
  });
  const idea = randomUUID(),
    worktree = randomUUID(),
    id = randomUUID();
  const runner = { machine: role, enrollment: randomUUID(), executor: randomUUID(), herdr: randomUUID() };
  const scope = { runner, role, workstream: w.ws };
  const transferId = randomUUID();
  relayOwnerCommand(ledger, ["register", worktree, idea, role === "cpu" ? "cpu" : "laptop"]);
  if (role === "hub") {
    ledger
      .prepare("INSERT INTO transfers VALUES(?,?,0,'laptop','hub',?,'refs/relay/case','accepted')")
      .run(transferId, worktree, "b".repeat(40));
    ledger.prepare("UPDATE owners SET owner='hub',generation=1 WHERE worktree=?").run(worktree);
  }
  const grant: Grant = {
    ...scope,
    task: {
      id,
      idea,
      worktree,
      generation: role === "cpu" ? 0 : 1,
      coordinator: seat.agent,
      coordinatorGeneration: 2,
      revision: "b".repeat(40),
      provider: "codex",
      brief: "fixture",
      purpose: role === "cpu" ? "cpu-task" : "emergency-relay",
      ...(role === "hub" ? { transferId } : {}),
    },
  };
  const digest = dispatchDigest(grant);
  const coordinator = { instance: w.instance, agent: seat.agent, actor: w.pane, session: w.session, generation: 2 };
  const observation = { received: Date.now(), agents: [w.agent], allowed: ["codex"] as Task["provider"][] };
  const insert = (a: typeof w.agent) =>
    local
      .prepare(
        `INSERT INTO agents(id,source,kind,product,agent_session,pane_id,created_at,last_seen_at)
    VALUES(?,'herdr','codex','codex',?,?,1,?)`,
      )
      .run(randomUUID(), a.agent_session.value, a.pane_id, observation.received);
  insert(w.agent);
  const open = () => {
    const guard = reserveServiceProfile(),
      store = openHubStore();
    clean.push(() => {
      store.close();
      if (guard.isOpen) guard.close();
    });
    store.configureDirectory(w.index);
    const mounted = openWorkstreams(guard, local, store)!;
    let closed = false;
    const close = () => {
      if (!closed) {
        mounted.close();
        closed = true;
        expect(store.dispatch).toBeUndefined();
      }
    };
    clean.push(close);
    expect(store.dispatch).toBeUndefined();
    const config = { scope, coordinator, observe: () => observation };
    const operator = mounted.connectDispatch(config);
    expect(() => mounted.connectDispatch(config)).toThrow();
    return {
      operator,
      store,
      graph: mounted.graph,
      close: () => {
        close();
        guard.close();
      },
    };
  };
  let service = open();
  service.graph
    .prepare("INSERT INTO ideas(id,workstream_id,name,created_at,updated_at) VALUES(?,?,'Task',1,1)")
    .run(idea, w.ws);
  const token = service.operator.enroll();
  let seq = 0;
  const send = (op: string, extra = {}, key = token) =>
    service.store.dispatch!.exchange(key, {
      runner,
      op,
      seq: ++seq,
      ...(op === "poll" ? {} : { id, digest }),
      ...extra,
    });
  const decision = { source: "user" as const, digest, approvedAt: Date.now() };
  const approve = () => service.operator.approve(grant, decision);
  const reserve = () => service.operator.reserve(grant);
  const restart = () => {
    service.close();
    service = open();
  };
  if (initialPoll) send("poll");
  return {
    scope,
    call: async (body: Record<string, unknown>) => {
      const reply = service.store.dispatch!.exchange(token, body);
      if ("offer" in reply) {
        const offer = reply.offer;
        if (!offer) return { seq: reply.seq, offer: null };
        if (typeof offer.id !== "string" || typeof offer.digest !== "string") throw Error("Invalid offer");
        return { seq: reply.seq, offer: { id: offer.id, digest: offer.digest } };
      }
      return reply;
    },
    w,
    ledger,
    local,
    grant,
    runner,
    digest,
    decision,
    approve,
    reserve,
    send,
    insert,
    observation,
    coordinator,
    restart,
    get service() {
      return service;
    },
  };
}

describe.skipIf(!DatabaseSync.prototype.deserialize)("mounted dispatch", () => {
  it.each(["hub", "cpu"] as const)("rechecks a verified seat and retains the %s hold through restart", async (role) => {
    const t = await dispatchFixture(role);
    const { id, idea, worktree } = t.grant.task;
    expect(() => t.reserve()).toThrow();
    t.approve();
    expect(t.reserve()).toBe("reserved");
    const old = t.service.operator;
    t.restart();
    expect(() => old.reserve(t.grant)).toThrow();
    expect(t.send("poll")).toMatchObject({ offer: { id, digest: t.digest } });
    expect(() => t.send("claim", {}, t.w.token)).toThrow();
    expect(() => t.send("claim", {}, t.w.phone)).toThrow();
    expect(t.send("claim")).toMatchObject({ grant: t.grant });
    expect(t.send("begin")).toMatchObject({ begin: id });
    expect(() => relayOwnerCommand(t.ledger, ["register", randomUUID(), idea, "laptop"])).toThrow(/Reconcile/);
    expect(() =>
      relayOwnerCommand(t.ledger, ["bind", worktree, String(t.grant.task.generation), role, "codex-app:fallback"]),
    ).toThrow();
    const outcome = { result: "uncertain" };
    expect(t.send("report", { outcome })).toMatchObject({ ack: id });
    t.restart();
    expect(t.service.operator.status(id)?.state).toBe("uncertain");
    t.service.operator.resolve(id, t.digest, "confirmed-stopped");
    expect(t.service.operator.status(id)?.state).toBe("released");
    expect(() => relayOwnerCommand(t.ledger, ["register", randomUUID(), idea, "laptop"])).not.toThrow();
  });
  it("refuses incomplete, outdated and full local observations and a provider loss at claim", async () => {
    const t = await dispatchFixture();
    t.approve();
    const at = t.observation.received;
    t.observation.received = at - 46000;
    t.local.exec("UPDATE agents SET last_seen_at=last_seen_at-46000");
    expect(t.reserve).toThrow();
    t.local.exec("UPDATE agents SET last_seen_at=last_seen_at+46000");
    t.observation.received = at;
    for (let n = 0; n < 6; n++) {
      const agent = {
        ...t.w.agent,
        pane_id: "w2:p" + n,
        terminal_title_stripped: "Other " + n + " | test",
        agent_session: { value: randomUUID(), source: "herdr:codex" },
      };
      t.insert(agent);
      if (!n) expect(t.reserve).toThrow();
      t.observation.agents.push(agent);
    }
    expect(t.reserve).toThrow();
    const last = t.observation.agents.pop()!;
    t.local.prepare("UPDATE agents SET ended_at=? WHERE pane_id=?").run(Date.now(), last.pane_id);
    expect(t.reserve()).toBe("reserved");
    t.observation.allowed = [];
    expect(t.send("claim")).toMatchObject({ grant: null });
  });
  it("refuses unapproved ideas, other trees and a changed assignment", async () => {
    const t = await dispatchFixture();
    const { graph, operator } = t.service;
    const idea = t.grant.task.idea;
    expect(() => operator.approve({ ...t.grant, workstream: randomUUID() }, t.decision)).toThrow();
    t.approve();
    const edit = (pending: string | null, status: string, ws = t.w.ws) =>
      graph.prepare("UPDATE ideas SET pending=?,status=?,workstream_id=? WHERE id=?").run(pending, status, ws, idea);
    edit("new", "open");
    expect(t.reserve).toThrow();
    edit(null, "done");
    expect(t.reserve).toThrow();
    edit(null, "open", randomUUID());
    expect(t.reserve).toThrow();
    edit(null, "active");
    t.coordinator.generation++;
    t.restart();
    expect(t.reserve).toThrow();
    t.coordinator.generation--;
    t.restart();
    relayOwnerCommand(t.ledger, ["register", randomUUID(), idea, "laptop"]);
    expect(t.reserve).toThrow();
  });
  it("recovers the lost receipt without a second start", async () => {
    const t = await dispatchFixture("hub", false);
    const journal = new DatabaseSync(":memory:");
    clean.push(() => journal.close());
    const runner = new RemoteExecutor(journal, t.scope);
    const effects = {
      prepare: vi.fn(async (grant: Grant) => dispatchDigest(grant) === t.digest),
      start: vi.fn(async () => ({ ...t.runner, pane: "w8:p1", provider: "codex" as const, session: "demo" })),
    };
    expect(await runner.step(t.call, effects)).toBe("idle");
    t.approve();
    t.reserve();
    await expect(
      runner.step(async (body) => {
        const result = await t.call(body);
        if (body.op === "report") throw Error("lost");
        return result;
      }, effects),
    ).rejects.toThrow("lost");
    t.restart();
    expect(await new RemoteExecutor(journal, t.scope).step(t.call, effects)).toBe("reported");
    expect(effects.start).toHaveBeenCalledTimes(1);
    expect(t.service.operator.status(t.grant.task.id)?.state).toBe("started");
  });
  it.each(["laptop", "hub", "pending"])("cancels after claim on %s conflict", async (reason) => {
    const t = await dispatchFixture();
    t.approve();
    t.reserve();
    expect(t.send("claim")).toMatchObject({ grant: t.grant });
    if (reason === "laptop") await t.w.poll("laptop");
    if (reason === "pending")
      t.service.graph.prepare("UPDATE ideas SET pending='done' WHERE id=?").run(t.grant.task.idea);
    if (reason === "hub") t.observation.agents[0]!.agent_session.value = randomUUID();
    expect(t.send("begin")).toMatchObject({ begin: null });
  });
});
