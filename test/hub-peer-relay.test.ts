import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { HubPeerRelay } from "../server/hubPeerRelay.ts";
import { HubStore } from "../server/hubStore.ts";
import { peerSendAction, peerSendWithWakeAction, continuePeerExchangeAction } from "../server/peerMailboxActions.ts";
import { Registry } from "../server/registry.ts";
import { desktopPeerMail } from "../server/hubDesktop.ts";
import { pickupMail } from "../server/hubMail.ts";
import { wakeBufferedPeerMail } from "../server/desktopNotice.ts";
import { view } from "./helpers.ts";
vi.mock("../server/desktopNotice.ts", () => ({ wakeBufferedPeerMail: vi.fn(async () => {}) }));

it("pins native peer exchanges, buffers passive mail without waking, and keeps held wakes out of device polls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "am-peer-relay-"));
  const owners = join(dir, "relay.db"), devices = join(dir, "devices.db");
  const store = new HubStore(devices, { relayFile: owners });
  const db = new DatabaseSync(owners);
  const reg = new Registry(":memory:");
  try {
    const relay = reg.peerMailbox.relay = new HubPeerRelay(reg.getDatabase(), owners, devices);
    const laptop = store.enroll("laptop"), hub = store.enroll("hub");
    const main = view({ key: "codex-app:main", source: "codex-app", app: { id: "main", model: null } });
    const old = view({ key: "codex-app:old", source: "codex-app", app: { id: "old", model: null } });
    const rows = reg.reconcile([main, old], 1, true);
    main.id = rows.get(main.key)!.id;
    old.id = rows.get(old.key)!.id;
    const ws = reg.createWorkstream("fixture", main.id, 1);
    const idea = reg.addIdea(ws.id, "bound idea", "", "user", false);
    old.ideaId = idea.id;
    reg.setAgentIdea(old.id, idea.id, "user");
    const ctx = { registry: reg, agents: [main, old], parentOf: new Map(), prompt: vi.fn(async () => {}), now: Date.now,
      workstreams: [{ id: ws.id, name: ws.name, mainId: main.id, threadIds: [main.id, old.id], coordinatorId: null }] };
    const tree = randomUUID(), pane = "codex-app:receiver";
    const own = (op: string, ...args: string[]) => relayOwnerCommand(db, [op, tree, ...args]);
    own("register", idea.id, "laptop");
    own("bind", "0", "laptop", pane);
    const send = { actor: main.key, toIdea: idea.id, text: "Review checkpoint", noReply: true };
    const passive = peerSendAction(ctx, { ...send, idempotencyKey: "one" });
    expect(passive.exchange.toAgentId).toBe("machine:laptop:" + pane);
    expect(relay.poll("laptop", laptop, [], [])).toMatchObject({ messages: [], lookup: [pane] });
    expect(() => relay.poll("laptop", hub, [pane], [])).toThrow();
    const batch = relay.poll("laptop", laptop, [pane], []);
    const mail = batch.messages[0]!;
    expect(mail).toMatchObject({ id: passive.exchange.id, wake: false, noReply: true });
    expect(relay.poll("laptop", laptop, [pane], []).messages).toEqual(batch.messages);
    const target = view({ key: pane, source: "codex-app", app: { id: "receiver", model: null } });
    const file = join(dir, "peer-mail.db");
    const receipt = await desktopPeerMail(mail, [target], file);
    expect(receipt.result).toBe("buffered");
    expect(wakeBufferedPeerMail).not.toHaveBeenCalled();
    expect(pickupMail("codex", "receiver", file)).toContain("Peer FYI · no reply requested");
    expect(pickupMail("codex", "receiver", file)).toBe("");
    expect(relay.poll("laptop", laptop, [pane], [receipt]).messages).toEqual([]);

    const wake = async () => peerSendWithWakeAction(ctx, { ...send, wake: true, idempotencyKey: randomUUID() });
    for (let i = 0; i < 6; i++) expect((await wake()).held).toBe(false);
    const held = await wake();
    expect(held.held).toBe(true);
    const released = relay.poll("laptop", laptop, [pane], []).messages;
    expect(released).toHaveLength(6);
    expect(released.every(m => m.wake && m.id !== held.exchange.id)).toBe(true);

    const continued = await continuePeerExchangeAction(ctx, held.exchange.id, { expectedPausedRevision: held.pausedRevision! });
    expect(continued.exchange.status).toBe("released");
    const approved = relay.poll("laptop", laptop, [pane], []).messages.find(m => m.id === held.exchange.id)!;
    expect(approved.wake).toBe(true);
    expect((await desktopPeerMail(approved, [target], file)).result).toBe("buffered");
    expect(wakeBufferedPeerMail).toHaveBeenCalledTimes(1);
    const nextHeld = await wake();
    expect(nextHeld.held).toBe(true);

    const transfer = randomUUID(), report = join(dir, "report"), check = join(dir, "receipt");
    const snapshot = { revision: "a".repeat(40), relayRef: "refs/relay/topic" };
    writeFileSync(report, JSON.stringify(snapshot));
    writeFileSync(check, JSON.stringify({ ...snapshot, transferId: transfer, checkout: "/receive" }));
    own("begin", transfer, "0", "laptop", "hub", report);
    own("accept", transfer, "hub", check, pane);
    await expect(continuePeerExchangeAction(ctx, nextHeld.exchange.id, { expectedPausedRevision: nextHeld.pausedRevision! }))
      .rejects.toThrow("target thread changed");
    expect(peerSendAction(ctx, { ...send, idempotencyKey: "one" }).exchange.id).toBe(passive.exchange.id);
    expect(relay.poll("hub", hub, [pane], []).messages).toEqual([]);
    const next = peerSendAction(ctx, send);
    expect(next.exchange.toAgentId).toBe("machine:hub:" + pane);
    store.revoke("hub");
    const replacement = store.enroll("hub");
    expect(relay.poll("hub", replacement, [pane], []).messages).toEqual([]);
    expect(ctx.prompt).not.toHaveBeenCalled();
  } finally { reg.close(); db.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});
