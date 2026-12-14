import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ReceiptBuffer } from "../server/hubReceipts.ts";
import { syncDevice } from "../server/hubSync.ts";
import { view } from "./helpers.ts";

const mocks = vi.hoisted(() => ({ inventory: vi.fn(), deliver: vi.fn() }));
vi.mock("../server/hubDesktop.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../server/hubDesktop.ts")>(),
  desktopViews: mocks.inventory, desktopPeerMail: mocks.deliver,
}));

it("keeps peer receipts separate across restart and uses lookup hints for an aged-out chat", async () => {
  const dir = mkdtempSync(join(tmpdir(), "am-peer-reporter-"));
  const host = "hub.sample.ts.net", machine = "laptop", token = "amd_" + "1".repeat(64);
  const app = view({ key: "codex-app:older", source: "codex-app", app: { id: "older", model: null } });
  const id = randomUUID();
  const mail = { id, pane: app.key, text: "peer note", sourceIdea: randomUUID(), sourceName: "Research",
    chain: null, noReply: true, wake: false };
  mocks.inventory.mockImplementation(async (_now: number, hints: Set<string>) => hints.has(app.key) ? [app] : []);
  mocks.deliver.mockResolvedValue({ id, result: "buffered" });
  const phone = new ReceiptBuffer(host, machine, token, join(dir, "phone"));
  let peers = new ReceiptBuffer(host, machine, token, join(dir, "peer"));
  const io = { list: async () => [], send: vi.fn(), read: vi.fn(), screen: vi.fn(), approvals: false,
    stop: vi.fn(), approve: vi.fn() };
  const session = { host, machine, token, io, desktop: true, results: false, buffer: phone, peerBuffer: peers };
  let peerPolls = 0, lostAck = false;
  const transport: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith("/device/poll")) {
      expect(body.receipts).toEqual([]);
      return Response.json({ machine, commands: [] });
    }
    expect(String(url)).toBe("https://" + host + ":8443/device/peer-mail");
    peerPolls++;
    if (peerPolls === 1) return Response.json({ machine, lookup: [app.key], messages: [] });
    if (peerPolls === 2) {
      expect(body.panes).toContain(app.key);
      return Response.json({ machine, lookup: [], messages: [mail] });
    }
    expect(body.receipts).toEqual([{ id, result: "buffered" }]);
    if (!lostAck) { lostAck = true; throw new Error("lost acknowledgment"); }
    return Response.json({ machine, lookup: [], messages: [] });
  };
  try {
    await syncDevice({ ...session, peerBuffer: undefined }, transport);
    expect(peerPolls).toBe(0);
    await syncDevice(session, transport);
    await syncDevice(session, transport);
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
    await expect(syncDevice(session, transport)).rejects.toThrow("lost acknowledgment");
    peers.close();
    peers = new ReceiptBuffer(host, machine, token, join(dir, "peer"));
    await syncDevice({ ...session, peerBuffer: peers }, transport);
    expect(peers.pending()).toEqual([]);
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  } finally { peers.close(); phone.close(); rmSync(dir, { recursive: true, force: true }); }
});
