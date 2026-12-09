import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { selectCoordinatorProvider } from "../server/coordinatorRotation.ts";
import { decideDispatch } from "../server/dispatch.ts";
import { authAlerts } from "../server/health.ts";

const banner = "⚠ Your login expires in 3 days · run /login to renew";
const wrapped = "Your login expires in 3 days.\nPlease run /login to renew.";
const capture = fs.readFileSync(new URL("./fixtures/auth-review-pane.txt", import.meta.url), "utf8");
const frame = (header: string, message: string) => header + " " + JSON.stringify({ error: { message } }, null, 2);
const result = (text: string, failed: boolean) => ({ type: "result", is_error: failed, result: text });

let home: string;
let providers: typeof import("../server/providerAuth.ts");

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "am-expiry-provider-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", home);
  vi.resetModules();
  providers = await import("../server/providerAuth.ts");
  fs.writeFileSync(path.join(home, "agy"), "#!" + process.execPath + '\nconsole.log(\'{"command":{"data":{"groups":[]}}}\')\n', { mode: 0o700 });
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

const cases = [
  { name: "observed banner in a successful report", stdout: result(banner, false), blocked: false },
  { name: "original wrapped #1485 on a successful report", stdout: result(capture, false), blocked: false },
  { name: "observed banner on rejected command stderr", stderr: banner, exit: 1, blocked: false },
  { name: "renewal-only result from a failed request", stdout: result(banner, true), blocked: false },
  { name: "clipped bracket then framed renewal", stdout: result("[2026-12-09\n" + frame("Error: 401", wrapped), true), blocked: false },
  { name: "dash-framed renewal", stdout: result(frame("Error — 401", wrapped), true), blocked: false },
  { name: "dash-framed failure", stdout: result('Error — 401 {"error":{"message":"Not logged in"}}', true), blocked: true },
  { name: "quoted compound failure", stdout: result('API Error: 401 Unauthorized: "Not logged in · Please run /login"', true), blocked: true },
  { name: "clipped JSON then framed failure", stdout: result("{\n" + frame("Error: 401", "Not logged in"), true), blocked: true },
  { name: "renewal and independent stderr rejection", stderr: banner + "\nNot logged in", exit: 1, blocked: true },
  { name: "typed error on nonzero exit", stdout: { error: { status: 401 } }, exit: 1, blocked: true },
  { name: "error list in a failed request", stdout: { is_error: true, errors: [{ message: "offline" }, { message: "Not logged in" }] }, blocked: true },
  { name: "unrelated metadata on nonzero exit", stdout: { is_error: true, result: "offline", trace: "Not logged in" }, exit: 1, blocked: false },
];

it.each(cases)("carries $name through usage, alerts, dispatch and coordinator selection", async input => {
  // Substitute only the executables. The actual runners, caches, snapshot
  // evidence and selection functions run without sending notifications.
  fs.writeFileSync(path.join(home, "claude"), [
    "#!" + process.execPath,
    "console.log(" + JSON.stringify(JSON.stringify(input.stdout ?? {})) + ")",
    "console.error(" + JSON.stringify(input.stderr ?? "") + ")",
    "process.exitCode = " + (input.exit ?? 0),
  ].join("\n"), { mode: 0o700 });
  const read = providers.createVerifiedUsageReader();
  const now = Date.now();
  const cold = read(now);
  // Codex has no /usage subprocess. Availability is known even on the first poll.
  expect(cold.find(u => u.provider === "codex")?.binaryMissing).toBe(true);
  await expect.poll(() => read(now).find(u => u.provider === "claude")?.note).toMatch(/Claude \/usage (unavailable|unreadable)/);
  const usage = new providers.WorkerAuthEvidence(now).usage({ agents: [] }, read(now), now);
  const reason = usage.find(u => u.provider === "claude")!.authError;
  if (input.blocked) expect(reason).toContain("source: claude /usage command");
  else expect(reason).toBeNull();
  const alerts = authAlerts(new Set(), usage).alerts.map(a => a.provider);
  expect(alerts).toEqual(input.blocked ? ["claude"] : []);
  const decision = decideDispatch({ slots: [], usage, now, request: { kind: "claude", idea: "test", label: "test", brief: "test" } });
  expect("kind" in decision && decision.kind === "claude").toBe(!input.blocked);
  const selection = selectCoordinatorProvider({ currentKind: "claude", usage, now });
  expect(selection?.targetKind).toBe(input.blocked ? "agy" : "claude");
});
