import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hubRuntime, refreshHubAlerts } from "../server/hubAlerts.ts";
import { NotificationDispatcher } from "../server/notificationDispatcher.ts";
import { Registry } from "../server/registry.ts";
import { SlurmWatcher } from "../server/slurmWatcher.ts";
import type { Snapshot } from "../shared/types.ts";

const cluster = { alias: "lab", fingerprint: "SHA256:" + "A".repeat(43) };
const empty: Snapshot = { agents: [], health: [], generatedAt: 0 };
const env = { AM_HUB_MODE: "1", AM_PHONE_ALLOWED_HOSTS: "hub.tail.ts.net" };
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-alerts-"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});
function settings(options: object) {
  fs.writeFileSync(path.join(dir, "hub-alerts.json"), JSON.stringify({
    clusters: [cluster], alertMachines: ["laptop"], pushEnabled: true,
    webhookUrl: "https://example.invalid/", ...options,
  }), { mode: 0o600 });
}

it.each(["PREEMPTED", "SPECIAL_EXIT", "BOOT_FAIL"])("records %s and alerts only on final completion", async state => {
  const attempt = "42|" + state + "|2026-12-14T10:00:00";
  const end = state === "BOOT_FAIL" ? "10:00:00" : "11:00:00";
  const poll = vi.fn().mockResolvedValueOnce(["42|PENDING", "AM_ACCOUNTING", attempt, "AM_DONE"].join("\n"))
    .mockResolvedValue(["AM_ACCOUNTING", attempt, "42|COMPLETED|2026-12-14T" + end, "AM_DONE"].join("\n"));
  const first = new SlurmWatcher([cluster], dir, poll);
  await first.refresh();
  expect(first.alerts()).toEqual([]);
  const next = new SlurmWatcher([cluster], dir, poll);
  expect(next.alerts()).toEqual([]);
  await next.refresh();
  await next.refresh();
  expect(next.alerts().map(a => a.category)).toEqual(["Job completed"]);
  expect(JSON.parse(fs.readFileSync(path.join(dir, "lab.json"), "utf8")).finished).toHaveLength(2);
});

it("preserves the saved bytes on wholly unreadable accounting but accepts an empty window", async () => {
  const poll = vi.fn().mockResolvedValueOnce("2|RUNNING\nAM_ACCOUNTING\n1|FAILED|2026-12-14T10:00:00\nAM_DONE")
    .mockResolvedValueOnce("AM_ACCOUNTING\nbad\n3|BAD+|Unknown\nAM_DONE")
    .mockResolvedValueOnce("AM_ACCOUNTING\nAM_DONE");
  const watcher = new SlurmWatcher([cluster], dir, poll);
  await watcher.refresh();
  const file = path.join(dir, "lab.json");
  const saved = fs.readFileSync(file);
  const prior = watcher.alerts();
  expect(prior).toHaveLength(1);
  await watcher.refresh();
  expect(fs.readFileSync(file)).toEqual(saved);
  expect(watcher.alerts()).toEqual(prior);
  await watcher.refresh();
  expect(JSON.parse(fs.readFileSync(file, "utf8")).queue).toEqual([]);
  expect(watcher.alerts()).toEqual(prior);
});

const control = { store: { attention: () => [
  { key: "machine:laptop:one", kind: "blocked" as const },
  { key: "machine:laptop:two", kind: "unread" as const },
] } };
it.each(["bad history", "bad alias", "bad clusters"])("keeps both device channels with %s", async fault => {
  settings({ clusters: fault === "bad clusters" ? {} : fault === "bad alias" ? [{ ...cluster, alias: 1 }] : [cluster] });
  fs.mkdirSync(path.join(dir, "slurm"));
  fs.writeFileSync(path.join(dir, "slurm/lab.json"), "invalid");
  const hub = hubRuntime(env, dir)!;
  expect(hub.watcher).toBeUndefined();
  const reg = new Registry(":memory:");
  const kinds: string[] = [];
  try {
    const dispatcher = new NotificationDispatcher({ config: hub.config, store: reg.notifications, hubMode: true,
      fetchImpl: async (_, init) => {
        kinds.push(JSON.parse(String(init?.body)).kind);
        return new Response("ok");
      } });
    await dispatcher.syncNow(empty, refreshHubAlerts(empty, hub, control));
    expect(kinds.sort()).toEqual(["unread_reply", "worker_blocked"]);
  } finally { reg.close(); }
});

it("fails closed on bad notification settings even if cluster configuration also fails", () => {
  settings({ clusters: null, webhookUrl: "http://example.invalid/" });
  expect(hubRuntime(env, dir)?.config.webhook.enabled).toBe(false);
  settings({ alertMachines: ["invalid name"] });
  expect(hubRuntime(env, dir)?.config.webhook.enabled).toBe(false);
});

it("retires only machine episodes on control opt-out, preserving them when the listener is unavailable", async () => {
  settings({ clusters: [] });
  const hub = hubRuntime({ ...env, AM_HUB_CONTROL: "1" }, dir)!;
  const reg = new Registry(":memory:");
  const send = vi.fn(async () => new Response("ok"));
  try {
    const dispatcher = new NotificationDispatcher({ config: hub.config, hubMode: true, store: reg.notifications, fetchImpl: send });
    await dispatcher.syncNow(empty, { ...refreshHubAlerts(empty, hub, control), unreadReplies: [{ threadKey: "local" }] });
    await dispatcher.syncNow(empty, refreshHubAlerts(empty, hub, undefined));
    expect(reg.notifications.activeEpisodeCount()).toBe(3);
    await dispatcher.syncNow(empty, refreshHubAlerts(empty, hubRuntime(env, dir), undefined));
    expect(reg.notifications.activeEpisodeCount()).toBe(1);
    expect(send).toHaveBeenCalledTimes(3);
    await dispatcher.syncNow(empty, refreshHubAlerts(empty, hub, control));
    expect(send).toHaveBeenCalledTimes(5);
  } finally { reg.close(); }
});
