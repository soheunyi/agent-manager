import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { parsePoll } from "../server/slurmWatcher.ts";
import { hubRuntime } from "../server/hubAlerts.ts";

it.each(["123_[1-5]", "123_[1-5%2]", "123_[0,2-10:2,12%3]", "123_1", "123+2"])(
  "keeps pending %s without losing other accounting outcomes", id => {
    const result = parsePoll([
      id + "|PENDING", "AM_ACCOUNTING", id + "|PENDING|Unknown",
      "41_2|FAILED|2026-12-14T12:00:00", "42|COMPLETED|2026-12-14T12:02:00", "AM_DONE",
    ].join("\n"));
    expect(result.queue).toEqual([{ id, state: "PENDING" }]);
    expect(result.ended.map(row => [row.id, row.state])).toEqual([["41_2","FAILED"], ["42","COMPLETED"]]);
  },
);

it("rejects corrupt IDs and incomplete accounting", () => {
  for (const id of ["abc", "1_[]", "123_[1-2%]", "123_[2,,5]", "123_|"]) {
    expect(() => parsePoll(id + "|PENDING\nAM_ACCOUNTING\nAM_DONE")).toThrow();
    expect(() => parsePoll("AM_ACCOUNTING\n" + id + "|FAILED|2026-12-14T12:00:00\nAM_DONE")).toThrow();
  }
  expect(() => parsePoll("AM_ACCOUNTING\n1|FAILED|Unknown")).toThrow();
});

it("keeps hub mode with all channels disabled when private config is malformed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-hub-settings-"));
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    fs.writeFileSync(path.join(dir, "hub-alerts.json"), "sensitive-value", { mode: 0o600 });
    const env = {
      AM_PHONE_ALLOWED_HOSTS: "hub.tail.ts.net", AM_PUSH_ENABLED: "1", AM_WEBHOOK_ENABLED: "1",
      AM_WEBHOOK_URL: "https://example.invalid", AM_MACOS_NOTIFICATIONS: "1",
    };
    expect(hubRuntime(env, dir)).toBeUndefined();
    const hub = hubRuntime({ ...env, AM_HUB_MODE: "1" }, dir);
    expect(Boolean(hub)).toBe(true);
    expect(hub?.watcher).toBeUndefined();
    expect(hub?.config.pushEnabled).toBe(false);
    expect(hub?.config.webhook.enabled).toBe(false);
    expect(hub?.config.macos.enabled).toBe(false);
    expect(hub?.config.telegram.enabled).toBe(false);
    expect(warning).toHaveBeenCalledOnce();
    expect(JSON.stringify(warning.mock.calls)).not.toContain("sensitive-value");
  } finally {
    warning.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// main.ts starts the live server on import. Guard its wiring without opening
// a listener or touching a real registry, then exercise the runtime above.
it("starts after the dispatcher and stops before it for both shutdown signals", () => {
  const main = fs.readFileSync(new URL("../server/main.ts", import.meta.url), "utf8");
  expect(main).toContain("const hub = hubRuntime(process.env)");
  expect(main).toContain("config: hub?.config");
  expect(main).toContain("hubMode: Boolean(hub)");
  expect(main).toMatch(/notificationDispatcher\.start\(\);\s*hub\?\.watcher\?\.start\(\);/);
  const shutdown = main.slice(main.indexOf('for (const signal of ["SIGINT", "SIGTERM"]'));
  expect(shutdown).toContain("process.on(signal,");
  expect(shutdown).toMatch(/hub\?\.watcher\?\.stop\(\);\s*notificationDispatcher\.stop\(\);/);
});
