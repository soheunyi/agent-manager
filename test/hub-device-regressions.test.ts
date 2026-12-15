import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { hubRuntime, refreshHubAlerts } from "../server/hubAlerts.ts";
import { bufferMail, pickupMail } from "../server/hubMail.ts";
import { HubStore } from "../server/hubStore.ts";
import { reportBody } from "../server/hubSync.ts";
import { NotificationDispatcher } from "../server/notificationDispatcher.ts";
import { Registry } from "../server/registry.ts";
import type { HubAgent } from "../shared/hubProtocol.ts";
import type { Snapshot } from "../shared/types.ts";

const roots: string[] = [];
function temp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-tests-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const snapshot: Snapshot = { agents: [], generatedAt: 0, health: [] };
function runtime() {
  const root = temp();
  fs.writeFileSync(path.join(root, "hub-alerts.json"), JSON.stringify({
    clusters: [], alertMachines: ["laptop"], pushEnabled: true, webhookUrl: "https://example.invalid/",
  }), { mode: 0o600 });
  return hubRuntime({ AM_HUB_MODE: "1", AM_PHONE_ALLOWED_HOSTS: "hub.tail.ts.net" }, root)!;
}

it("keeps blocked and unread alerts across offline reports, a failed refresh and a dispatcher restart", async () => {
  const hub = runtime();
  const reg = new Registry(":memory:");
  const store = new HubStore(":memory:");
  const send = vi.fn(async () => new Response("ok"));
  const dispatcher = () => new NotificationDispatcher({ config: hub.config, hubMode: true, store: reg.notifications, fetchImpl: send });
  const device = store.enroll("laptop");
  const agents: HubAgent[] = [
    { pane: "w1:p1", provider: "codex", session: "s1", revision: "a", status: "blocked" },
    { pane: "codex-app:s2", provider: "codex-app", session: "s2", revision: "b", status: "recent", unread: true },
  ];
  const poll = (rows: HubAgent[], at = Date.now()) => store.poll(device, rows, [], () => true, at);
  const events = () => refreshHubAlerts(snapshot, hub, { store });
  try {
    poll(agents);
    const first = dispatcher();
    const local = [{ threadKey: "local" }];
    await first.syncNow(snapshot, { ...events(), unreadReplies: local });
    expect(send).toHaveBeenCalledTimes(3);
    poll(agents, Date.now() - 60000);
    expect(events()?.unavailableMachines?.has("laptop")).toBe(true);
    await first.syncNow(snapshot, events());
    expect(reg.notifications.activeEpisodeCount()).toBe(3);
    const second = dispatcher();
    poll(agents);
    await second.syncNow(snapshot, { ...events(), unreadReplies: local });
    expect(send).toHaveBeenCalledTimes(3);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing = { store: { attention: () => { throw Error("busy"); } } };
    const inputs = refreshHubAlerts(snapshot, hub, failing);
    expect(warn).toHaveBeenCalledOnce();
    expect(inputs?.machineEvents).toBeUndefined();
    expect(inputs?.hostEvents).toEqual([]);
    await second.syncNow(snapshot, { ...inputs, hostEvents: [{ machineId: "cluster", eventCode: "finished" }] });
    expect(send).toHaveBeenCalledTimes(4);
    expect(reg.notifications.activeEpisodeCount()).toBe(4);
    poll([]);
    await second.syncNow(snapshot, { ...events(), unreadReplies: [] });
    expect(reg.notifications.activeEpisodeCount()).toBe(0);
    poll(agents);
    await second.syncNow(snapshot, events());
    expect(send).toHaveBeenCalledTimes(6);
  } finally { store.close(); reg.close(); }
});

it("guards hub control startup, refresh and shutdown for both signals", () => {
  const query = vi.fn(() => []);
  expect(refreshHubAlerts(snapshot, undefined, { store: { attention: query } })).toBeUndefined();
  expect(refreshHubAlerts(snapshot, runtime(), undefined)?.machineEvents).toBeUndefined();
  expect(query).not.toHaveBeenCalled();
  expect(refreshHubAlerts(snapshot, runtime(), { store: { attention: query } })?.machineEvents).toEqual([]);
  expect(query).toHaveBeenCalledOnce();
  const main = fs.readFileSync(new URL("../server/main.ts", import.meta.url), "utf8");
  expect(main).toContain("const hubControl = startHubControl(phoneConfig, registry.phoneCredentials)");
  expect(main).toContain("notificationDispatcher.scheduleSync(next, refreshHubAlerts(next, hub, hubControl))");
  expect(main).toMatch(/for \(const signal of \["SIGINT", "SIGTERM"\][^{]+\{\s*process\.on\(signal,[\s\S]*?hubControl\?\.stop\(\);[\s\S]*?registry\.close\(\);/);
});

it("requires private local mail storage and consumes through the actual Claude prompt hook", () => {
  const root = temp();
  const file = path.join(root, ".config/agent-manager/node/mail.db");
  bufferMail("claude", "session", "unique", "message", file);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  fs.chmodSync(path.dirname(file), 0o755);
  expect(() => pickupMail("claude", "session", file)).toThrow(/Private/);
  expect(() => bufferMail("claude", "session", "other", "second", file)).toThrow(/Private/);
  fs.chmodSync(path.dirname(file), 0o700);
  const hook = () => execFileSync(process.execPath, ["scripts/inbox-hook.ts", "claude"], {
    input: JSON.stringify({ session_id: "session" }), env: { ...process.env, HOME: root }, encoding: "utf8",
  });
  expect(JSON.parse(hook()).hookSpecificOutput.additionalContext).toContain("message");
  expect(hook()).toBe("");
});

it("rejects nonexistent and revoked phone IDs in the grant CLI using a disposable database", () => {
  const root = temp();
  const file = path.join(root, "phones.db");
  const db = new DatabaseSync(file);
  const id = randomUUID();
  try {
    db.exec("CREATE TABLE phone_credentials(id TEXT,revoked_at INTEGER)");
    const run = (...args: string[]) => spawnSync(process.execPath, ["scripts/hub-access.ts", ...args], {
      env: { ...process.env, HOME: root, AM_REGISTRY: file },
    }).status;
    expect(run("enroll", "laptop", path.join(root, "synthetic"))).toBe(0);
    expect(run("grant", "laptop", id)).toBe(1);
    db.prepare("INSERT INTO phone_credentials VALUES(?,1)").run(id);
    expect(run("grant", "laptop", id)).toBe(1);
    db.exec("UPDATE phone_credentials SET revoked_at=NULL");
    expect(run("grant", "laptop", id)).toBe(0);
  } finally { db.close(); }
});

it("fits worst-case UTF-8 reports without losing identities, receipts or cutting approval text", () => {
  const text = "線".repeat(4000);
  const reports = Array.from({ length: 256 }, (_, i): HubAgent => ({
    provider: "codex", session: "s" + i, revision: "a", pane: "w1:p" + i, status: "blocked", approval: text, summary: text,
  }));
  const receipts = [{ id: randomUUID(), result: "submitted" as const }];
  const body = reportBody("laptop", reports, receipts);
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(1024 * 1024);
  const parsed = JSON.parse(body);
  expect(parsed.receipts).toEqual(receipts);
  expect(parsed.agents).toHaveLength(256);
  expect(parsed.agents[0].approval).toBe(text);
  expect(parsed.agents[255].approval).toBeUndefined();
  expect(parsed.agents.every((a: HubAgent) => !a.approval || a.approval === text)).toBe(true);
});

it("resolves device CLI imports from the release manifest with no live commands", () => {
  const dir = temp();
  const script = fs.readFileSync("scripts/package-hub.sh", "utf8");
  const manifest = script.split('git archive "$revision" -- ')[1]!.split("| tar")[0]!
    .replaceAll("\\", "").replaceAll("'", "").trim().split(/\s+/);
  const archive = execFileSync("git", ["archive", "HEAD", "--", ...manifest], { maxBuffer: 16 * 1024 * 1024 });
  execFileSync("tar", ["-xf", "-", "-C", dir], { input: archive });
  fs.symlinkSync(path.resolve("node_modules"), path.join(dir, "node_modules"), "dir");
  for (const script of ["hub-access", "hub-node", "hub-result"]) {
    const result = spawnSync(process.execPath, ["scripts/" + script + ".ts"], { cwd: dir, env: { ...process.env, HOME: dir } });
    expect(result.status, String(result.stderr)).toBe(2);
    expect(String(result.stderr)).toMatch(/Usage:/);
  }
});
