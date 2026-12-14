import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { hubEnvironment, hubPorts, launchAgent } from "../scripts/hub.ts";

it("adds a third loopback check and enables control only with explicit opt-in", () => {
  const status = { BackendState: "Running", Self: { Online: true, DNSName: "hub.tail.ts.net." } };
  const normal = hubEnvironment(status, "user@example.org");
  const enabled = hubEnvironment(status, "user@example.org", true);
  expect(hubPorts(false)).toEqual([7777, 7778]);
  expect(hubPorts(true)).toEqual([7777, 7778, 7779]);
  expect(normal.AM_HUB_CONTROL).toBe("0");
  expect(enabled).toEqual({ ...normal, AM_HUB_CONTROL: "1" });
  expect(launchAgent(enabled, "/hub", "/bin/node", "/home")).toContain("<key>AM_HUB_CONTROL</key><string>1</string>");
});

it("rejects unknown or repeated install options before reaching OS setup", () => {
  for (const flags of [["--unknown"], ["--control", "--control"]]) {
    const result = spawnSync("bash", ["scripts/restart-server.sh", "--hub-install", "test@example.org", ...flags]);
    expect(result.status).toBe(2);
    expect(String(result.stderr)).toContain("usage:");
  }
});
