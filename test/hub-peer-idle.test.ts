import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { hubEnvironment } from "../scripts/hub.ts";
import { createHubControl } from "../server/hubControl.ts";
import { HubPeerRelay } from "../server/hubPeerRelay.ts";
import { ReceiptBuffer } from "../server/hubReceipts.ts";
import { HubStore } from "../server/hubStore.ts";
import { syncDevice } from "../server/hubSync.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { migratePhoneCredentialTables, PhoneCredentialStore } from "../server/phoneCredentials.ts";
import { view } from "./helpers.ts";

const mocks = vi.hoisted(() => ({ inventory: vi.fn(), deliver: vi.fn(), command: vi.fn() }));
vi.mock("../server/hubDesktop.ts", async (load) => ({
  ...(await load<typeof import("../server/hubDesktop.ts")>()),
  desktopViews: mocks.inventory,
  desktopPeerMail: mocks.deliver,
  desktopCommand: mocks.command,
}));
vi.mock("../server/hubRelayVisibility.ts", () => ({ relayChats: () => new Set() }));

const close: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of close.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
  mocks.deliver.mockReset();
  mocks.command.mockReset();
});

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "am-idle-"));
  close.push(() => rmSync(dir, { recursive: true, force: true }));
  const devices = join(dir, "devices.db"),
    owners = join(dir, "owners.db");
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE peer_exchanges(id TEXT PRIMARY KEY, text TEXT, from_idea_name TEXT, from_idea_id TEXT,
    exchange_id TEXT, wake INTEGER, no_reply INTEGER, message_id INTEGER, created_at INTEGER,wake_error TEXT,wake_outcome TEXT);
    CREATE TABLE messages(id INTEGER PRIMARY KEY,outcome TEXT,error TEXT)`);
  const hub = new HubStore(devices, { relayFile: owners });
  const relay = new HubPeerRelay(db, owners, devices);
  hub.peerRelay = relay;
  const host = "hub.example.ts.net",
    user = "fixture@example.invalid",
    machine = "laptop";
  const token = hub.enroll(machine);
  const other = hub.enroll("other");
  const config = loadPhoneProjectionConfig(
    hubEnvironment({ BackendState: "Running", Self: { DNSName: host, Online: true } }, user, true),
  );
  migratePhoneCredentialTables(db);
  const phones = new PhoneCredentialStore(db);
  const server = createHubControl(config, phones, hub);
  const buffer = new ReceiptBuffer(host, machine, token, join(dir, "phone"));
  const peerBuffer = new ReceiptBuffer(host, machine, token, join(dir, "peer"));
  close.push(
    () => db.close(),
    () => hub.close(),
    () => buffer.close(),
    () => peerBuffer.close(),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  close.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("no listener");
  const calls: string[] = [];
  const send: typeof fetch = async (url, init) => {
    const route = new URL(String(url)).pathname;
    calls.push(route);
    return new Promise<Response>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: addr.port,
          path: route,
          method: "POST",
          headers: {
            ...Object.fromEntries(new Headers(init?.headers)),
            host: host + ":8443",
            "tailscale-user-login": user,
          },
        },
        (res) => {
          let data = "";
          res.on("data", (chunk) => {
            data += chunk;
          });
          res.on("end", () => resolve(new Response(data, { status: res.statusCode })));
        },
      );
      req.on("error", reject);
      req.end(init?.body);
    });
  };
  const agent = view({ key: "codex-app:receiver", source: "codex-app", app: { id: "receiver", model: null } });
  mocks.inventory.mockResolvedValue([agent]);
  const io = {
    list: async () => [],
    send: vi.fn(),
    read: vi.fn(),
    screen: vi.fn(),
    approvals: false,
    stop: vi.fn(),
    approve: vi.fn(),
  };
  const session = { host, machine, token, buffer, peerBuffer, desktop: true, results: false, io };
  const id = randomUUID(),
    idea = randomUUID(),
    tree = randomUUID();
  db.prepare("INSERT INTO peer_owners.owners VALUES(?,?,?,0)").run(tree, idea, machine);
  db.prepare("INSERT INTO peer_owners.relay_chat_links(idea,worktree,machine,pane,binding) VALUES(?,?,?,?,?)").run(
    idea,
    tree,
    machine,
    agent.key,
    "initial-" + tree,
  );
  const queue = (held = false) => {
    db.prepare("INSERT INTO peer_exchanges VALUES(?, 'hello','source',?,NULL,1,1,1,1,NULL,NULL)").run(id, randomUUID());
    relay.record(id, idea, relay.target(idea)!.id, held);
    mocks.deliver.mockResolvedValue({ id, result: "buffered" });
  };
  return { calls, session, agent, send, queue, db, id, relay, token, other, hub, tree, phones };
}

it("makes only one authenticated request per empty pass and preserves legacy and non-peer sessions", async () => {
  const w = await fixture();
  for (let i = 0; i < 20; i++) await syncDevice(w.session, w.send);
  expect(w.calls).toEqual(Array(20).fill("/device/poll"));
  const check = vi.spyOn(w.relay, "idle");
  await syncDevice({ ...w.session, peerBuffer: undefined }, w.send);
  expect(check).not.toHaveBeenCalled();
  w.hub.peerRelay = { poll: w.relay.poll.bind(w.relay) };
  for (let i = 0; i < 20; i++) await syncDevice(w.session, w.send);
  expect(w.calls.slice(21)).toEqual(Array(20).fill(["/device/poll", "/device/peer-mail"]).flat());
});

it("keeps pending lookups and offers alive, handles a lost receipt and stops polling after confirmation", async () => {
  const w = await fixture();
  w.queue();
  mocks.inventory.mockImplementation(async (_at: number, hints: Set<string>) =>
    hints.has(w.agent.key) ? [w.agent] : [],
  );
  expect(w.relay.idle("other", w.other)).toBe(true);
  expect(w.relay.idle("laptop", w.other)).toBe(false);
  expect(w.relay.idle("laptop", w.token)).toBe(false);
  expect(await syncDevice(w.session, w.send)).toBe(0);
  expect(await syncDevice(w.session, w.send)).toBe(1);
  expect(w.relay.idle("laptop", w.token)).toBe(false);
  const lose: typeof fetch = async (url, init) => {
    const r = await w.send(url, init);
    if (String(url).endsWith("/peer-mail")) throw Error("lost receipt");
    return r;
  };
  await expect(syncDevice(w.session, lose)).rejects.toThrow("lost receipt");
  expect(w.relay.idle("laptop", w.token)).toBe(true);
  expect(w.session.peerBuffer.pending()).toEqual([{ id: w.id, result: "buffered" }]);
  w.calls.length = 0;
  expect(await syncDevice(w.session, w.send)).toBe(0);
  expect(await syncDevice(w.session, w.send)).toBe(0);
  expect(w.calls).toEqual(["/device/poll", "/device/peer-mail", "/device/poll"]);
  expect(mocks.deliver).toHaveBeenCalledOnce();
});

it("defers held and paused recipients, then notices a release on the next pass", async () => {
  const w = await fixture();
  w.queue(true);
  await syncDevice(w.session, w.send);
  w.relay.release(w.id);
  w.db
    .prepare("INSERT INTO peer_owners.transfers VALUES(?,?,0,'laptop','hub','rev','ref','pending')")
    .run(randomUUID(), w.tree);
  await syncDevice(w.session, w.send);
  expect(w.calls).toEqual(["/device/poll", "/device/poll"]);
  w.db.exec("UPDATE peer_owners.transfers SET state='cancelled'");
  expect(await syncDevice(w.session, w.send)).toBe(1);
  expect(mocks.deliver).toHaveBeenCalledOnce();
});

it("falls back on a failed hint query and rejects a mismatched machine before querying the queue", async () => {
  const w = await fixture();
  const check = vi.spyOn(w.relay, "idle").mockImplementation(() => {
    throw Error("busy");
  });
  await expect(syncDevice({ ...w.session, token: w.other }, w.send)).rejects.toThrow("Report rejected");
  expect(check).not.toHaveBeenCalled();
  w.queue();
  expect(await syncDevice(w.session, w.send)).toBe(1);
  expect(check).toHaveBeenCalledOnce();
  expect(mocks.deliver).toHaveBeenCalledOnce();
});

it("keeps phone claims intact across optional hint failures", async () => {
  const w = await fixture();
  await syncDevice(w.session, w.send);
  const phone = w.phones.issue({ label: "synthetic" }).credential.id;
  w.hub.grant(phone, "laptop");
  const target = w.hub.view(phone)[0]!.agents[0]!;
  const id = randomUUID();
  w.hub.queue(phone, "laptop", {
    id,
    action: "send",
    text: "fixture",
    pane: target.pane,
    session: target.session,
    revision: target.revision,
  });
  vi.spyOn(w.relay, "idle").mockImplementation(() => {
    throw Error("busy");
  });
  mocks.command.mockResolvedValue({ id, result: "submitted" });
  expect(await syncDevice(w.session, w.send)).toBe(1);
  expect(await syncDevice(w.session, w.send)).toBe(0);
  expect(mocks.command).toHaveBeenCalledOnce();
  expect(w.hub.view(phone)[0]!.recent[0]!.state).toBe("submitted");
});
