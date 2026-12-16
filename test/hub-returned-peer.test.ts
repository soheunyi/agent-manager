import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, expect, vi, afterEach, describe } from "vitest";
import { hubEnvironment } from "../scripts/hub.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { createHubControl } from "../server/hubControl.ts";
import { Registry } from "../server/registry.ts";
import { backupRegistry } from "../server/registryBackup.ts";
import { pairGenerations, prepareGeneration, validateGeneration } from "../server/offlineMachineRegistry.ts";
import { sourceHold, transferSource } from "../server/registryCutover.ts";
import { exportDirectory, hubDecision } from "../server/registryTransfer.ts";
import { reserveServiceProfile } from "../server/registryWriter.ts";
import { openHubStore } from "../server/hubStore.ts";
import { installWorkstreams, openWorkstreams } from "../server/hubWorkstreams.ts";
import { checkpointDigest, checksum } from "../server/relayCheckpoint.ts";
import { enrollmentKey } from "../server/machineRegistry.ts";
import { writePaired } from "../server/pairedSend.ts";
import { peerFields } from "../server/peerMailboxActions.ts";
import { checkPairedBindings } from "../server/pairedPeerHistory.ts";

const clean: (() => void)[] = [];
afterEach(() => {
  for (const f of clean.splice(0).reverse()) f();
  vi.unstubAllEnvs();
});
async function fixture(enabled = true) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "am-handback-"));
  clean.push(() => rmSync(root, { recursive: true, force: true }));
  const path = (name: string) => join(root, name),
    home = path("hub"),
    source = path("laptop");
  for (const key of [
    "AM_REGISTRY",
    "AM_HUB_DIRECTORY_SHA256",
    "AM_HUB_LOCAL_ENROLLMENT",
    "AM_HUB_WORKSTREAMS_SHA256",
    "AM_HUB_RETURN_ENROLLMENT",
  ])
    vi.stubEnv(key, undefined);
  const use = (dir: string) => vi.stubEnv("HOME", dir);
  for (const dir of [home, source]) {
    mkdirSync(dir, { mode: 0o700 });
    use(dir);
    reserveServiceProfile().close();
  }
  const registryAt = (dir: string) =>
    new Registry(join(dir, ".config/agent-manager/registry.db"), { cacheFile: ":memory:" });
  const reg = registryAt(source),
    db = reg.getDatabase();
  expect(db.location()).toBe(join(source, ".config/agent-manager/registry.db"));
  db.exec(
    "PRAGMA journal_mode=DELETE; INSERT INTO agents(id,source,kind,product,external_id,created_at,last_seen_at) VALUES('main','codex-app','codex','codex-app','main',1,1),('old','codex-app','codex','codex-app','old',1,1)",
  );
  const ws = reg.createWorkstream("ws", "main", 1).id,
    idea = reg.addIdea(ws, "source", "", "user", false).id,
    target = reg.addIdea(idea, "peer", "", "user", false).id;
  reg.setAgentIdea("old", idea, "user");
  db.prepare("VACUUM INTO ?").run(path("copy"));
  reg.close();
  chmodSync(path("copy"), 0o600);
  chmodSync(join(source, ".config/agent-manager/registry.db"), 0o600);
  const empty = new Registry(path("empty"), { cacheFile: ":memory:" });
  empty.getDatabase().exec("PRAGMA journal_mode=DELETE");
  empty.close();
  const one = await backupRegistry(path("copy"), path("a")),
    two = await backupRegistry(path("empty"), path("b"));
  const pair = pairGenerations(
    prepareGeneration(one.backupDir, one.sha256, "laptop", path("one")),
    prepareGeneration(two.backupDir, two.sha256, "hub", path("two")),
    path("pair"),
  );
  const index = exportDirectory(pair, path("index"));
  const { id } = sourceHold(source, one.backupDir, one.sha256);
  const offer = transferSource(source, one.backupDir, one.sha256, id, { op: "offer", pair });
  use(home);
  const local = registryAt(home),
    first = openHubStore();
  const phone = local.phoneCredentials.issue({ label: "test" });
  const laptop = first.enroll("laptop"),
    hub = first.enroll("hub");
  first.grant(phone.credential.id, "laptop");
  first.close();
  local.close();
  chmodSync(join(home, ".config/agent-manager/registry.db"), 0o600);
  for (const name of ["devices.db", "relay-owners.db"]) chmodSync(join(home, ".config/agent-manager/hub", name), 0o600);
  const receipt = hubDecision(home, "reserve", offer, index);
  use(source);
  const seal = transferSource(source, one.backupDir, one.sha256, id, { op: "seal", receipt });
  use(home);
  hubDecision(home, "activate", seal, index);
  installWorkstreams(home, index, pair);
  for (const [key, val] of Object.entries({
    AM_HUB_MODE: "1",
    AM_HUB_CONTROL: "1",
    AM_HUB_DIRECTORY_SHA256: index.sha256,
    AM_HUB_WORKSTREAMS_SHA256: pair.sha256,
    AM_HUB_LOCAL_ENROLLMENT: enrollmentKey(checksum(hub)),
  }))
    vi.stubEnv(key, val);
  if (enabled) vi.stubEnv("AM_HUB_RETURN_ENROLLMENT", enrollmentKey(checksum(laptop)));
  const profile = reserveServiceProfile(),
    registry = registryAt(home),
    store = openHubStore();
  clean.push(
    () => profile.close(),
    () => registry.close(),
    () => store.close(),
  );
  store.configureDirectory(index);
  const mounted = openWorkstreams(profile, registry.getDatabase(), store)!;
  clean.push(() => mounted.close());
  const { graph, relay } = mounted;
  const run = (script: string, ...args: string[]) => {
    const child = spawnSync(process.execPath, ["scripts/" + script + ".ts", ...args], {
      env: { HOME: home },
      encoding: "utf8",
    });
    if (child.status !== 0) throw new Error(child.stderr + child.stdout);
    return JSON.parse(child.stdout);
  };
  const op = (...args: string[]) => run("hub-relay-owner", ...args);
  const tree = randomUUID(),
    peer = randomUUID(),
    from = randomUUID(),
    thread = randomUUID(),
    transfer = randomUUID();
  const dest = "codex-app:peer";
  op("register", tree, idea, "laptop");
  op("bind", tree, "0", "laptop", "codex-app:old");
  op("register", peer, target, "laptop");
  op("bind", peer, "0", "laptop", dest);
  function poll(token: string, session: string) {
    store.poll(
      token,
      [{ pane: "codex-app:" + session, session, provider: "codex-app", revision: "rev", status: "active" }],
      [],
      () => false,
    );
  }
  const report = {
    revision: "1".repeat(40),
    base: "2".repeat(40),
    relayRef: "refs/relay/test",
    changed: [],
    skipped: [],
    handoff: { task: "a", done: "b", next: "c" },
  };
  const checkpointSha256 = checkpointDigest(report);
  writeFileSync(path("snapshot"), JSON.stringify({ ...report, checkpointSha256 }));
  const move = (transferId: string, session: string, back: boolean) => {
    const pane = "codex-app:" + session;
    const [a, b] = back ? (["hub", "laptop"] as const) : (["laptop", "hub"] as const);
    poll(back ? laptop : hub, session);
    op("begin", tree, transferId, back ? "1" : "0", a, b, path("snapshot"));
    writeFileSync(path("receipt"), JSON.stringify({ ...report, checkpointSha256, transferId, checkout: "/temp" }));
    const result = op("accept", tree, transferId, b, path("receipt"), pane);
    writeFileSync(
      path("ack"),
      JSON.stringify({
        ...result.confirmation,
        chat: pane,
        revision: report.revision,
        checkoutSha256: checksum("/temp"),
      }),
    );
    op("confirm", tree, transferId, b, path("ack"));
  };
  move(randomUUID(), from, false);
  poll(hub, from);
  const sendHome = (text: string) => {
    const body = { actor: "codex-app:" + from, toIdea: target, text, noReply: true, idempotencyKey: randomUUID() };
    return writePaired(mounted, peerFields(body), body, () => relay.localSender(body.actor), Date.now);
  };
  const back = () => move(transfer, thread, true);
  const history = { thread, idea, transfer, op: "history" },
    send = { ...history, op: "send", toIdea: target, text: "returned", id: randomUUID(), wake: true, noReply: true };
  const call = (body: unknown) => store.returnedPeer!(laptop, body);
  return {
    store,
    registry,
    phone,
    laptop,
    hub,
    idea,
    thread,
    transfer,
    graph,
    relay,
    history,
    send,
    call,
    back,
    sendHome,
    report: () => poll(laptop, thread),
    dest,
    preview: () =>
      run(
        "check-relay-chat",
        idea,
        "hub",
        "laptop",
        tree,
        transfer,
        "codex-app:" + thread,
        "--confirmed",
        checkpointSha256,
        "--peer-workstream",
        ws,
        "--phone",
        phone.credential.id,
      ),
  };
}
describe.skipIf(!DatabaseSync.prototype.serialize || !DatabaseSync.prototype.deserialize)("laptop peer return", () => {
  it("retains picked-up messages and one sender across a real owner round trip", async () => {
    const w = await fixture();
    const sent = w.sendHome("first").exchange.id;
    expect(w.relay.poll("laptop", w.laptop, [w.dest], []).messages[0]?.id).toBe(sent);
    w.relay.pickups("laptop", w.laptop, [sent]);
    for (let n = 0; n < 10; n++) w.sendHome("another " + n);
    expect(() => w.call(w.history)).toThrow();
    w.back();
    expect(() => w.call(w.history)).toThrow();
    w.report();
    expect(w.preview()).toMatchObject({ peerRequested: true, phoneRequested: true, blockers: [] });
    expect(() => w.sendHome("stale")).toThrow();
    const page = w.call(w.history) as { messages: unknown[]; next: string };
    expect(page.messages).toHaveLength(10);
    expect(w.call({ ...w.history, before: page.next })).toMatchObject({
      next: null,
      messages: [{ id: sent, text: "first", pickedUpAt: expect.any(Number) }],
    });
    expect(validateGeneration(w.graph).agents).toBe(3);
    const passive = { ...w.send, id: randomUUID(), text: "FYI", wake: false, noReply: false };
    const stored = w.call(passive);
    expect(stored).toMatchObject({ held: false, wakeCount: null });
    expect(w.call(passive)).toEqual(stored);
    expect(w.graph.prepare("SELECT wake,no_reply FROM peer_exchanges WHERE text='FYI'").all()).toEqual([
      { wake: 0, no_reply: 0 },
    ]);
    expect(w.graph.prepare("SELECT 1 FROM peer_wake_chains").get()).toBeUndefined();
    const a = w.call(w.send);
    expect(a).toMatchObject({ held: false, wakeCount: 1 });
    expect(w.call(w.send)).toEqual(a);
    expect(validateGeneration(w.graph).agents).toBe(4);
    for (let n = 2; n <= 6; n++)
      expect(w.call({ ...w.send, id: randomUUID() })).toMatchObject({ held: false, wakeCount: n });
    expect(w.call({ ...w.send, text: "held", id: randomUUID() })).toMatchObject({ held: true, wakeCount: 6 });
    expect(JSON.stringify(w.call(w.history))).not.toContain('"held"');
    checkPairedBindings(w.graph);
    expect(w.graph.prepare("SELECT COUNT(*) n FROM hub_relay_senders WHERE binding=?").get(w.transfer)?.n).toBe(8);
    for (const delta of [
      { noReply: false },
      { text: "wrong" },
      { transfer: randomUUID() },
      { thread: randomUUID() },
      { idea: randomUUID() },
      { exchangeId: randomUUID() },
    ])
      expect(() => w.call({ ...w.send, ...delta })).toThrow();
    expect(w.graph.prepare("SELECT wake_count FROM peer_wake_chains").get()?.wake_count).toBe(6);
    w.graph.exec(
      "INSERT INTO peer_owners.transfers SELECT 'pending',worktree,generation,'laptop','hub','rev','refs/relay/branch','pending' FROM peer_owners.owners WHERE generation=2",
    );
    expect(() => w.call(w.history)).toThrow();
    expect(() => w.call(w.send)).toThrow();
    w.graph.exec(
      "UPDATE peer_owners.transfers SET state='cancelled' WHERE id='pending'; UPDATE peer_owners.owners SET generation=3 WHERE generation=2",
    );
    expect(w.call(w.send)).toMatchObject({ held: false, wakeCount: 6 });
    w.graph.exec(
      "UPDATE peer_owners.relay_checkpoints SET confirmed_at=NULL WHERE transfer_id IN (SELECT id FROM peer_owners.transfers WHERE source='laptop')",
    );
    expect(() => w.call(w.history)).toThrow();
    expect(() => w.call(w.send)).toThrow();
  }, 30000);
  it("requires distinct enabled authority and rejects browser or unrelated credentials", async () => {
    const w = await fixture();
    w.back();
    w.report();
    const host = "fixture.test.ts.net",
      user = "tester@example.invalid";
    const server = createHubControl(
      loadPhoneProjectionConfig(
        hubEnvironment({ BackendState: "Running", Self: { DNSName: host, Online: true } }, user, true),
      ),
      w.registry.phoneCredentials,
      w.store,
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("No port");
      const status = (token: string, extra = {}, body: unknown = w.history) =>
        new Promise<number | undefined>((resolve, reject) => {
          const req = request(
            {
              host: "127.0.0.1",
              port: addr.port,
              path: "/device/relay-peer/v1",
              method: "POST",
              headers: {
                host: host + ":8443",
                "tailscale-user-login": user,
                "content-type": "application/json",
                authorization: "Bearer " + token,
                ...extra,
              },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode);
            },
          );
          req.on("error", reject);
          req.end(JSON.stringify(body));
        });
      expect(await status(w.phone.token)).toBe(401);
      expect(await status(w.hub)).toBe(403);
      expect(await status(w.laptop, { origin: "https://example.com" })).toBe(401);
      expect(await status(w.laptop, { cookie: "session=none" })).toBe(401);
      expect(await status(w.laptop)).toBe(200);
      expect(await status(w.laptop, {}, w.send)).toBe(200);
      expect(await status(w.laptop, {}, w.send)).toBe(200);
      expect(w.relay.poll("laptop", w.laptop, [w.dest], []).messages).toHaveLength(1);
      w.store.revoke("laptop");
      expect(await status(w.laptop)).toBe(403);
    } finally {
      server.close();
      await once(server, "close");
    }
  }, 30000);
  it("is absent by default even with a mounted graph", async () => {
    const w = await fixture(false);
    expect(w.store.returnedPeer).toBeUndefined();
  }, 30000);
});

it("runs the selected Codex CLI, rejects unselected or ordinary threads and validates each response", () => {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "am-peer-cli-"));
  clean.push(() => rmSync(home, { recursive: true, force: true }));
  const token = "amd_" + "1".repeat(64),
    file = join(home, "device"),
    shim = join(home, "client.mjs");
  const host = "mock.test.ts.net",
    thread = randomUUID(),
    idea = randomUUID(),
    transfer = randomUUID();
  mkdirSync(join(home, ".codex"), { mode: 0o700 });
  writeFileSync(file, token, { mode: 0o600 });
  const db = new DatabaseSync(join(home, ".codex", "state_5.sqlite"));
  clean.push(() => db.close());
  db.exec(
    "CREATE TABLE threads(id,archived,originator,thread_source,source,agent_nickname); CREATE TABLE thread_spawn_edges(child_thread_id)",
  );
  db.prepare("INSERT INTO threads VALUES(?,0,'Codex Desktop','agent_created_thread','vscode',NULL)").run(thread);
  writeFileSync(
    shim,
    `
 import assert from "node:assert/strict";
 globalThis.fetch=async (url,opts)=>{
   console.error("fetch");
   assert.equal(url,"https://mock.test.ts.net:8443/device/relay-peer/v1");
   assert.equal(opts.redirect,"error");
   assert.equal(opts.headers.authorization,"Bearer amd_"+"1".repeat(64));
   const r=JSON.parse(opts.body);
   assert.equal(r.thread,process.env.CODEX_THREAD_ID);
   if(r.op==="send") {assert.equal(r.noReply,false);assert.equal(r.wake,false)}
   return Response.json(JSON.parse(process.env.FIXTURE_REPLY));
 };`,
  );
  const env = { HOME: home, CODEX_THREAD_ID: thread };
  const page = { idea, transfer, messages: [], next: null };
  const run = (args: string[], input = "", response: object = page, id: string = thread) => {
    const proc = spawnSync(
      process.execPath,
      ["--import", shim, "scripts/relay-peer.ts", host, file, idea, transfer, ...args],
      {
        encoding: "utf8",
        env: { ...env, CODEX_THREAD_ID: id, FIXTURE_REPLY: JSON.stringify(response) },
        input,
        timeout: 5000,
      },
    );
    expect(proc.stdout + proc.stderr).not.toContain(token);
    return proc;
  };
  const denied = (proc: ReturnType<typeof run>) => {
    expect(proc.status).toBe(1);
    expect(proc.stderr).not.toContain("fetch");
  };
  denied(run(["history"]));
  expect(
    spawnSync(process.execPath, ["scripts/hub-node.ts", host, "laptop", file, "--include-relay", thread], { env })
      .status,
  ).toBe(0);
  expect(JSON.parse(run(["history"]).stdout)).toEqual(page);
  const msg = { id: randomUUID(), toIdea: randomUUID(), text: "passive", wake: false, noReply: false };
  const result = { idea, transfer, id: msg.id, exchange: randomUUID(), held: false, wakeCount: null };
  expect(JSON.parse(run(["send"], JSON.stringify(msg), result).stdout)).toEqual(result);
  expect(run(["send"], JSON.stringify(msg), { ...result, id: randomUUID() }).status).toBe(1);
  expect(run(["history"], "", { ...page, transfer: randomUUID() }).status).toBe(1);
  denied(run(["send"], "{invalid"));
  denied(run(["send"], JSON.stringify({ ...msg, thread })));
  denied(run(["history", "not-a-uuid"]));
  denied(run(["history"], "", page, ""));
  chmodSync(file, 0o644);
  denied(run(["history"]));
  chmodSync(file, 0o600);
  db.exec("UPDATE threads SET thread_source='user'");
  denied(run(["history"]));
}, 30000);
