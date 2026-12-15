import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { hubEnvironment } from "../scripts/hub.ts";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { createHubControl } from "../server/hubControl.ts";
import { bufferMail, confirmPickups, pendingPickups, pickupMail, pickupScope } from "../server/hubMail.ts";
import { HubPeerRelay } from "../server/hubPeerRelay.ts";
import { ReceiptBuffer } from "../server/hubReceipts.ts";
import { HubStore } from "../server/hubStore.ts";
import { reportBody, syncDevice } from "../server/hubSync.ts";
import { peerSendAction, peerSendWithWakeAction } from "../server/peerMailboxActions.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { Registry } from "../server/registry.ts";
import { view } from "./helpers.ts";

const inventory = vi.hoisted(() => vi.fn());
vi.mock("../server/hubDesktop.ts", async (load) => ({
  ...(await load<typeof import("../server/hubDesktop.ts")>()),
  desktopViews: inventory,
}));
vi.mock("../server/desktopNotice.ts", () => ({ wakeBufferedPeerMail: vi.fn() }));
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture() {
  const home = mkdtempSync(join(tmpdir(), "pickup-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  vi.stubEnv("HOME", home);
  const file = join(home, "registry.db");
  const devices = join(home, "devices.db"),
    owners = join(home, "owners.db");
  const store = new HubStore(devices, { relayFile: owners });
  const hub = store.enroll("hub"),
    laptop = store.enroll("laptop");
  const ownDb = new DatabaseSync(owners);
  const registry = new Registry(file, { cacheFile: ":memory:" });
  cleanup.push(
    () => store.close(),
    () => ownDb.close(),
    () => registry.close(),
  );
  const db = registry.getDatabase();
  const relay = (store.peerRelay = registry.peerMailbox.relay = new HubPeerRelay(db, owners, devices));
  const main = view({ key: "codex-app:main", source: "codex-app", app: { id: "main", model: null } });
  main.id = registry.reconcile([main], 1, true).get(main.key)!.id;
  const ws = registry.createWorkstream("example", main.id, 1);
  const idea = registry.addIdea(ws.id, "child", "", "user", false);
  const ctx = {
    registry,
    agents: [main],
    parentOf: new Map(),
    prompt: vi.fn(),
    now: Date.now,
    workstreams: [{ id: ws.id, name: ws.name, mainId: main.id, threadIds: [main.id], coordinatorId: null }],
  };
  const pane = "codex-app:receiver",
    tree = randomUUID();
  const own = (op: string, ...args: string[]) => relayOwnerCommand(ownDb, [op, tree, ...args]);
  own("register", idea.id, "hub");
  own("bind", "0", "hub", pane);
  const send = { actor: main.key, toIdea: idea.id, text: "fixture body", noReply: true };
  const post = () => peerSendAction(ctx, send).exchange.id;
  const record = (id: string) =>
    db
      .prepare(
        `SELECT m.id,m.read_at,m.outcome,q.state FROM peer_exchanges e
    JOIN messages m ON m.id=e.message_id JOIN relay_peer_delivery q ON q.id=e.id WHERE e.id=?`,
      )
      .get(id);
  function transfer() {
    const report = join(home, "report"),
      receipt = join(home, "receipt"),
      id = randomUUID();
    const snap = { revision: "b".repeat(40), relayRef: "refs/relay/example" };
    writeFileSync(report, JSON.stringify(snap));
    writeFileSync(receipt, JSON.stringify({ ...snap, transferId: id, checkout: "/synthetic" }));
    own("begin", id, "0", "hub", "laptop", report);
    own("accept", id, "laptop", receipt, pane);
  }

  const host = "hub.example.ts.net",
    user = "fixture@example.invalid";
  const config = loadPhoneProjectionConfig(
    hubEnvironment({ BackendState: "Running", Self: { DNSName: host, Online: true } }, user, true),
  );
  const server = createHubControl(config, registry.phoneCredentials, store);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => new Promise<void>((done) => server.close(() => done())));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("missing port");
  const calls: string[] = [],
    reports: Record<string, unknown>[] = [];
  const transport: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    if (path === "/device/poll") reports.push(JSON.parse(String(init?.body)));
    return new Promise<Response>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: addr.port,
          path,
          method: "POST",
          headers: {
            ...Object.fromEntries(new Headers(init?.headers)),
            host: host + ":8443",
            "tailscale-user-login": user,
          },
        },
        (res) => {
          let body = "";
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () => resolve(new Response(body, { status: res.statusCode })));
        },
      );
      req.on("error", reject);
      req.end(init?.body);
    });
  };
  const peerMailbox = join(home, ".config/agent-manager/node/peer-mail.db");
  const scope = pickupScope({ host, machine: "hub", token: hub });
  function reporter() {
    const buffer = new ReceiptBuffer(host, "hub", hub, join(home, "phone"));
    const peerBuffer = new ReceiptBuffer(host, "hub", hub, join(home, "peer"));
    cleanup.push(
      () => buffer.close(),
      () => peerBuffer.close(),
    );
    const io = {
      list: async () => [],
      send: vi.fn(),
      read: vi.fn(),
      screen: vi.fn(),
      approvals: false,
      stop: vi.fn(),
      approve: vi.fn(),
    };
    return { host, machine: "hub", token: hub, desktop: true, results: false, buffer, peerBuffer, peerMailbox, io };
  }
  const hook = (session: string) =>
    execFileSync(process.execPath, ["scripts/inbox-hook.ts", "codex"], {
      env: { HOME: home, PATH: home },
      input: JSON.stringify({ session_id: session, hook_event_name: "PostToolUse" }),
      encoding: "utf8",
    });
  inventory.mockResolvedValue([view({ key: pane, source: "codex-app", app: { id: "receiver", model: null } })]);
  return {
    home,
    registry,
    relay,
    hub,
    laptop,
    db,
    pane,
    store,
    post,
    record,
    transfer,
    send,
    ctx,
    transport,
    reporter,
    hook,
    calls,
    reports,
    peerMailbox,
    scope,
    file,
  };
}

it("keeps an offline pickup on the original chat through return, reporter restart and a lost response", async () => {
  const w = await fixture();
  const id = w.post();
  const session = w.reporter();
  await syncDevice(session, w.transport);
  await syncDevice(session, w.transport);
  expect(w.record(id)).toMatchObject({ state: "buffered", read_at: null });
  expect(w.hook("other")).toBe("");
  expect(pendingPickups(w.peerMailbox, w.scope)).toEqual([]);
  expect(w.hook("receiver")).toContain("fixture body");
  expect(w.hook("receiver")).toBe("");
  expect(w.record(id)?.read_at).toBeNull();
  expect(pendingPickups(w.peerMailbox, w.scope)).toEqual([id]);
  for (const close of cleanup.splice(-2)) await close();
  w.transfer();
  const next = w.post();
  inventory.mockResolvedValue([]);
  const restarted = w.reporter();
  await expect(
    syncDevice(restarted, async (url, init) => {
      await w.transport(url, init);
      throw Error("lost response");
    }),
  ).rejects.toThrow("lost response");
  const first = w.record(id);
  expect(first).toMatchObject({ state: "picked-up", read_at: expect.any(Number) });
  expect(pendingPickups(w.peerMailbox, w.scope)).toEqual([id]);
  w.calls.length = 0;
  await syncDevice(restarted, w.transport);
  await syncDevice(restarted, w.transport);
  expect(w.calls).toEqual(["/device/poll", "/device/poll"]);
  expect(w.reports.at(-2)?.peerPickups).toEqual([id]);
  expect(w.reports.at(-1)).not.toHaveProperty("peerPickups");
  expect(JSON.stringify(w.reports)).not.toContain("fixture body");
  expect(w.record(id)).toEqual(first);
  expect(w.record(next)).toMatchObject({ state: "queued", read_at: null });
  expect(w.registry.inboxCounts().get("machine:hub:" + w.pane)).toBeUndefined();
  expect(w.registry.inboxCounts().get("machine:laptop:" + w.pane)).toBe(1);
  expect(pendingPickups(w.peerMailbox, w.scope)).toEqual([]);
  const copy = new DatabaseSync(w.file, { readOnly: true });
  try {
    expect(copy.prepare("SELECT read_at FROM messages WHERE id=?").get(first!.id!)?.read_at).toBe(first!.read_at);
  } finally {
    copy.close();
  }
});

it("accepts pickup before a buffer receipt and ignores late or repeated outcomes without claiming a wake", async () => {
  const w = await fixture();
  const id = (await peerSendWithWakeAction(w.ctx, { ...w.send, wake: true, idempotencyKey: randomUUID() })).exchange.id;
  const session = w.reporter();
  await syncDevice(session, w.transport);
  expect(w.record(id)?.state).toBe("offered");
  expect(w.hook("receiver")).toContain("fixture body");
  await syncDevice(session, w.transport);
  const first = w.record(id);
  expect(first).toMatchObject({ read_at: expect.any(Number), outcome: "queued", state: "picked-up" });
  w.relay.poll(
    "hub",
    w.hub,
    [],
    [
      { id, result: "uncertain" },
      { id, result: "failed" },
    ],
  );
  expect(w.relay.pickups("hub", w.hub, [id, id])).toEqual([id]);
  expect(w.record(id)).toEqual(first);
  expect(w.db.prepare("SELECT wake_outcome FROM peer_exchanges WHERE id=?").get(id)?.wake_outcome).toBe("unconfirmed");
  expect(w.db.prepare("SELECT total_wakes FROM peer_wake_chains").get()?.total_wakes).toBe(1);
  expect(w.db.prepare("SELECT 1 FROM peer_edge_cursors").get()).toBeUndefined();
});

it("does not read unoffered, held, wrongly addressed, foreign or re-enrolled mail", async () => {
  const w = await fixture();
  const id = w.post(),
    other = w.post();
  expect(w.relay.pickups("hub", w.hub, [id])).toEqual([]);
  w.db.prepare("UPDATE relay_peer_delivery SET state='held' WHERE id=?").run(other);
  w.relay.poll("hub", w.hub, [w.pane], []);
  expect(w.relay.pickups("hub", w.hub, [other])).toEqual([]);
  expect(w.relay.pickups("laptop", w.laptop, [id])).toEqual([]);
  expect(() => w.relay.pickups("hub", w.laptop, [id])).toThrow();
  expect(() => w.relay.pickups("hub", w.hub, [id, "bad"])).toThrow();
  expect(() => w.relay.pickups("hub", w.hub, Array(65).fill(id))).toThrow();
  w.db.prepare("UPDATE relay_peer_delivery SET pane='codex-app:other' WHERE id=?").run(id);
  expect(w.relay.pickups("hub", w.hub, [id])).toEqual([]);
  w.db.prepare("UPDATE relay_peer_delivery SET pane=? WHERE id=?").run(w.pane, id);
  w.store.revoke("hub");
  expect(w.relay.pickups("hub", w.store.enroll("hub"), [id])).toEqual([]);
  expect(w.record(id)?.read_at).toBeNull();
});

it("retains a pending pickup when the adapter is busy or older, without suppressing normal polls", async () => {
  const w = await fixture(),
    id = w.post(),
    session = w.reporter();
  await syncDevice(session, w.transport);
  w.hook("receiver");
  const adapter = vi.spyOn(w.relay, "pickups").mockImplementationOnce(() => {
    throw Error("busy");
  });
  await syncDevice(session, w.transport);
  expect(adapter).toHaveBeenCalledOnce();
  w.store.peerRelay = { poll: w.relay.poll.bind(w.relay), idle: w.relay.idle.bind(w.relay) };
  await syncDevice(session, w.transport);
  expect(pendingPickups(w.peerMailbox, w.scope)).toEqual([id]);
  expect(w.record(id)?.read_at).toBeNull();
  w.store.peerRelay = w.relay;
  await syncDevice(session, w.transport);
  expect(w.record(id)?.read_at).toEqual(expect.any(Number));
});

it("keeps scopes separate, rotates unrecognized IDs and ignores malformed acknowledgments", async () => {
  const w = await fixture();
  const ids = Array.from({ length: 65 }, () => randomUUID());
  for (const id of ids) bufferMail("claude", "one", "peer:" + w.scope + ":" + id, "synthetic", w.peerMailbox);
  for (let i = 0; i < 7; i++) pickupMail("claude", "one", w.peerMailbox);
  const sent = pendingPickups(w.peerMailbox, w.scope);
  expect(sent).toEqual(ids.slice(0, 64));
  expect(pendingPickups(w.peerMailbox, pickupScope({ ...w.reporter(), token: w.laptop }))).toEqual([]);
  confirmPickups(w.peerMailbox, w.scope, sent, [randomUUID()]);
  expect(pendingPickups(w.peerMailbox, w.scope)).toEqual(sent);
  confirmPickups(w.peerMailbox, w.scope, sent, []);
  expect(pendingPickups(w.peerMailbox, w.scope)[0]).toBe(ids.at(-1));
  confirmPickups(w.peerMailbox, w.scope, sent, sent);
  expect(pendingPickups(w.peerMailbox, w.scope)).toEqual(ids.slice(-1));
});

it("rolls back the local dequeue if recording the pickup fails and leaves old formats unchanged", async () => {
  const w = await fixture();
  bufferMail("codex", "one", "peer:" + w.scope + ":" + randomUUID(), "protected", w.peerMailbox);
  const db = new DatabaseSync(w.peerMailbox);
  try {
    db.exec("CREATE TABLE pickups(broken)");
    expect(() => pickupMail("codex", "one", w.peerMailbox)).toThrow();
    expect(db.prepare("SELECT COUNT(*) AS n FROM mail").get()?.n).toBe(1);
    db.exec("DROP TABLE pickups");
  } finally {
    db.close();
  }
  expect(pickupMail("codex", "one", w.peerMailbox)).toBe("protected");
  bufferMail("codex", "one", "peer:" + randomUUID(), "legacy", w.peerMailbox);
  bufferMail("codex", "one", randomUUID(), "phone", w.peerMailbox);
  expect(pickupMail("codex", "one", w.peerMailbox)).toBe("legacy\n\n[Agent Manager] Phone instruction: phone");
  expect(pendingPickups(w.peerMailbox, w.scope)).toHaveLength(1);
});

it("keeps pickup receipts and full approval fields within the normal report budget", () => {
  const ids = Array.from({ length: 64 }, () => randomUUID());
  const text = "線".repeat(4000);
  const agents = Array.from({ length: 256 }, (_, i) => ({
    pane: "w1:p" + i,
    session: "s" + i,
    revision: "a",
    provider: "codex",
    status: "blocked" as const,
    approval: text,
    summary: text,
  }));
  const receipts = [{ id: randomUUID(), result: "submitted" as const }];
  const body = reportBody("hub", agents, receipts, ids);
  const batch = JSON.parse(body);
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(1024 * 1024);
  expect(batch.peerPickups).toEqual(ids);
  expect(batch.receipts).toEqual(receipts);
  expect(batch.agents).toHaveLength(256);
  expect(batch.agents.every((a: { approval?: string }) => !a.approval || a.approval === text)).toBe(true);
});

it("recovers a pickup after the reporter crashed before recording the buffer result", async () => {
  const w = await fixture(),
    id = w.post(),
    session = w.reporter();
  await syncDevice(session, w.transport);
  w.relay.poll("hub", w.hub, [], [{ id, result: "uncertain" }]);
  expect(w.record(id)).toMatchObject({ state: "uncertain", read_at: null });
  expect(w.hook("receiver")).toContain("fixture body");
  await syncDevice(session, w.transport);
  expect(w.record(id)).toMatchObject({ state: "picked-up", read_at: expect.any(Number) });
  expect(w.relay.poll("hub", w.hub, [w.pane], []).messages).toEqual([]);
});

it("does not let a failed pickup update partially commit or consume a phone command", async () => {
  const w = await fixture(),
    id = w.post(),
    session = w.reporter();
  await syncDevice(session, w.transport);
  w.hook("receiver");
  w.db.exec("CREATE TRIGGER abortAck BEFORE UPDATE OF read_at ON messages BEGIN SELECT RAISE(ABORT,'injected'); END");
  const phone = w.registry.phoneCredentials.issue({ label: "synthetic" }).credential.id;
  w.store.grant(phone, "hub");
  const target = w.store.view(phone)[0]!.agents[0]!;
  const command = randomUUID();
  w.store.queue(phone, "hub", {
    id: command,
    action: "send",
    text: "test",
    pane: target.pane,
    session: target.session,
    revision: target.revision,
  });
  const response = await w.transport("https://unused/device/poll", {
    method: "POST",
    headers: { authorization: "Bearer " + w.hub, "content-type": "application/json", "x-am-peer-status": "1" },
    body: JSON.stringify({ ...w.reports[0], peerPickups: [id] }),
  });
  const batch = await response.json();
  expect(batch.commands.map((c: { id: string }) => c.id)).toEqual([command]);
  expect(batch.peerPickups).toBeUndefined();
  expect(w.record(id)).toMatchObject({ state: "offered", read_at: null });
  w.db.exec("DROP TRIGGER abortAck");
  expect(w.relay.pickups("hub", w.hub, [id])).toEqual([id]);
});
