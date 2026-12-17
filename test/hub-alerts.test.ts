import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readHubAlerts, hubInputs } from "../server/hubAlerts.ts";
import { NotificationDispatcher } from "../server/notificationDispatcher.ts";
import { Registry } from "../server/registry.ts";
import { computeSshKeySha256Fingerprint, pollSlurm } from "../server/remoteHerdrRunner.ts";
import { parsePoll, SlurmWatcher } from "../server/slurmWatcher.ts";
import { buildDefaultM1aDataset } from "../web/src/fixtures/m1aFixtures.ts";
import { herdrView } from "./helpers.ts";
import type { Snapshot } from "../shared/types.ts";

const dirs: string[] = [];
function temp() {
  const dir = fs.mkdtempSync("/tmp/am-jobs-");
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { force: true, recursive: true });
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const blob = Buffer.alloc(32, 9).toString("base64");
const cluster = { alias: "cluster", fingerprint: computeSshKeySha256Fingerprint(blob)! };
const env = { AM_HUB_MODE: "1", AM_PHONE_ALLOWED_HOSTS: "hub.tail.ts.net" };
const empty = "AM_ACCOUNTING\nAM_DONE\n";
const sample = `123_4|PENDING
AM_ACCOUNTING
123_4|PENDING|Unknown
234|COMPLETED|2026-12-14T10:00:00
235|OUT_OF_MEMORY|2026-12-14T10:01:00
236|CANCELLED by 123|2026-12-14T10:02:00
AM_DONE
`;

it("uses one SSH command over a persistent pinned socket and never runs an agent", async () => {
  const dir = temp();
  const sshBin = path.join(dir, "ssh");
  const sshKeygenBin = path.join(dir, "lookup");
  const log = path.join(dir, "args");
  fs.writeFileSync(sshKeygenBin, `#!/bin/sh\necho "cluster ssh-ed25519 ${blob}"\n`, { mode: 0o700 });
  fs.writeFileSync(sshBin, `#!/bin/sh
if [ "$1" = "-G" ]; then echo 'hostname cluster'; exit 0; fi
echo "$@" >> "${log}"
echo AM_ACCOUNTING
echo AM_DONE
`, { mode: 0o700 });
  const opts = { sshBin, sshKeygenBin, sshControlDir: path.join(dir, "ssh-ctl") };
  const signal = new AbortController().signal;
  await expect(pollSlurm({ ...cluster, fingerprint: "SHA256:" + "A".repeat(43) }, 15, signal, opts)).rejects.toThrow(/pin/);
  expect(fs.existsSync(log)).toBe(false);
  for (let i = 0; i < 2; i++) expect(await pollSlurm(cluster, 15, signal, opts)).toBe(empty);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n");
  expect(calls).toHaveLength(2);
  expect(calls[0]).toContain("StrictHostKeyChecking=yes");
  expect(calls[0]).toContain("ControlPersist=10m");
  expect(calls[0]).toContain("squeue --me");
  expect(calls[0]).toContain("sacct --user=");
  expect(calls[0]).not.toMatch(/herdr|sbatch|scancel/);
  expect(calls[0]!.match(/ControlPath=\S+/)?.[0]).toBe(calls[1]!.match(/ControlPath=\S+/)?.[0]);
});

it("waits for accounting, retains history across failed polls and deduplicates after restart", async () => {
  const dir = temp();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(() => parsePoll("AM_ACCOUNTING\n")).toThrow();
  const poll = vi.fn().mockResolvedValueOnce("234|RUNNING\n" + empty)
    .mockResolvedValueOnce(empty).mockResolvedValueOnce(sample).mockRejectedValueOnce(Error("offline")).mockResolvedValue(sample);
  const watcher = new SlurmWatcher([cluster], dir, poll);
  await Promise.all([watcher.refresh(), watcher.refresh()]);
  expect(poll).toHaveBeenCalledTimes(1);
  await watcher.refresh();
  expect(watcher.alerts()).toEqual([]);
  await watcher.refresh();
  const events = watcher.alerts();
  expect(events.map(e => e.category)).toEqual(["Job completed", "Job ended: OUT_OF_MEMORY", "Job ended: CANCELLED"]);
  await watcher.refresh();
  expect(watcher.alerts()).toEqual(events);
  const restarted = new SlurmWatcher([cluster], dir, poll);
  await restarted.refresh();
  expect(restarted.alerts()).toEqual(events);
  expect(restarted.alerts(Date.now() + 86400000)).toEqual([]);
  expect(fs.statSync(path.join(dir, "cluster.json")).mode & 0o777).toBe(0o600);
});

it("polls each minute, then stops", async () => {
  vi.useFakeTimers();
  const poll = vi.fn().mockResolvedValue(empty);
  const watcher = new SlurmWatcher([cluster], temp(), poll);
  watcher.start();
  await vi.advanceTimersByTimeAsync(60000);
  expect(poll).toHaveBeenCalledTimes(2);
  watcher.stop();
  await vi.advanceTimersByTimeAsync(60000);
  expect(poll).toHaveBeenCalledTimes(2);
});

it("defaults to no push and requires an owner-only file, HTTPS and explicit opt-in", () => {
  const dir = temp();
  expect(readHubAlerts({}, dir)).toBeUndefined();
  expect(readHubAlerts({ ...env, AM_MACOS_NOTIFICATIONS: "1" }, dir)?.config.macos.enabled).toBe(false);
  const file = path.join(dir, "hub-alerts.json");
  fs.writeFileSync(file, JSON.stringify({ clusters: [], webhookUrl: "https://example.org" }));
  fs.chmodSync(file, 0o644);
  expect(() => readHubAlerts(env, dir)).toThrow(/private/);
  fs.chmodSync(file, 0o600);
  expect(readHubAlerts(env, dir)?.config.webhook.enabled).toBe(false);
  fs.writeFileSync(file, JSON.stringify({ clusters: [], pushEnabled: true, webhookUrl: "http://example.org" }));
  expect(() => readHubAlerts(env, dir)).toThrow(/HTTPS/);
});

it("sends only job outcomes, approval requests and human replies without recovery spam or private titles", async () => {
  const dir = temp();
  fs.writeFileSync(path.join(dir, "hub-alerts.json"), JSON.stringify({
    clusters: [], pushEnabled: true, webhookUrl: "https://example.org/push",
  }), { mode: 0o600 });
  const { config } = readHubAlerts(env, dir)!;
  const reg = new Registry(":memory:");
  const payloads: { kind: string; navigateUrl: string; summary: string }[] = [];
  try {
    const dispatcher = new NotificationDispatcher({ hubMode: true, config, store: reg.notifications, fetchImpl: async (_, init) => {
      expect(init?.redirect).toBe("error");
      payloads.push(JSON.parse(String(init?.body)));
      return new Response("ok");
    } });
    const watcher = new SlurmWatcher([cluster], dir, async () => sample);
    await watcher.refresh();
    const snap = buildDefaultM1aDataset().snapshot;
    const ws = snap.workstreams![0]!;
    const main = snap.agents.find(a => a.id === ws.mainId)!;
    const coord = herdrView("w1:p1", "codex", "hub-session");
    coord.id = "hub-coord";
    coord.role = "coordinator";
    ws.coordinatorId = coord.id;
    main.title = "sensitive title";
    coord.status = "blocked";
    Object.assign(snap, {
      agents: [main, coord], workstreams: [ws], usage: [{ provider: "codex", authError: "expired" }],
      triage: { lastIndexedAt: 1, indexing: false, byAgentKey: {
        [main.key]: { sessionId: "a", unreadCount: 1, latestAssistantSeq: 5 },
        [coord.key]: { sessionId: "b", unreadCount: 2, latestAssistantSeq: 7 },
      } },
    });
    const extras = hubInputs(snap, watcher);
    expect(extras.unreadReplies).toHaveLength(1);
    await dispatcher.syncNow(snap, extras);
    await dispatcher.syncNow(snap, extras);
    await dispatcher.syncNow({ agents: [] } as unknown as Snapshot, { unreadReplies: [], hostEvents: [] });
    expect(payloads.map(x => x.kind).sort()).toEqual(["coordinator_blocked", "host_event", "host_event", "host_event", "unread_reply"]);
    expect(payloads.every(x => x.navigateUrl === "https://hub.tail.ts.net/phone/")).toBe(true);
    expect(JSON.stringify(payloads)).not.toMatch(/sensitive title|cluster|123_4/);
  } finally {
    reg.close();
  }
});
