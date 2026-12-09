import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { CoordinatorRotationTracker, selectCoordinatorProvider } from "../server/coordinatorRotation.ts";
import { decideDispatch } from "../server/dispatch.ts";
import { authAlerts } from "../server/health.ts";

const banner = "⚠ Your login expires in 3 days · run /login to renew";
const namedZone = "Your login expires on Dec 12 at 4pm (America/New_York) · run /login to renew";
const outage = "HTTP 503: authentication unavailable. Please try again later.";
const capture = fs.readFileSync(new URL("./fixtures/auth-review-pane.txt", import.meta.url), "utf8");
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
  { name: "failed response with its own error message", stdout: { type: "error", message: "401 Unauthorized" }, exit: 1, blocked: true },
  { name: "explicit 401 on zero exit", stdout: { status: 401, message: "Unauthorized" }, blocked: true },
  { name: "explicit service status on zero exit", stdout: { status: 503, message: "Authentication failed" }, blocked: false },
  { name: "explicit service status with an independent denial", stdout: { status: 503, message: "Authentication failed\nNot logged in" }, blocked: true, expectedReason: "Not logged in" },
  { name: "failed response with its own HTTP status", stdout: { status: 401, message: "Unauthorized" }, exit: 1, blocked: true },
  { name: "failed 401 status independent of message wording", stdout: { status: 401, error: { message: "Usage unavailable" } }, exit: 1, blocked: true },
  { name: "nested 503 owns its diagnostic over a top-level message", stdout: { type: "error", error: { status: 503, message: "Service unavailable" }, message: "Not logged in" }, exit: 1, blocked: false },
  { name: "zero-exit ERROR with its own 401 message", stdout: { status: "ERROR", message: "401 Unauthorized" }, blocked: true, expectedReason: "401 Unauthorized" },
  { name: "zero-exit ERROR with a sign-in result", stdout: { status: "ERROR", result: "Not logged in" }, blocked: true, expectedReason: "Not logged in" },
  { name: "zero-exit ERROR with denial only in metadata", stdout: { status: "ERROR", result: "offline", trace: "Not logged in" }, blocked: false },
  { name: "successful status quoting a denial in its result", stdout: { status: "SUCCESS", result: "Not logged in" }, blocked: false },
  { name: "failed status with its own denial", stdout: { status: "ERROR", message: "401 Unauthorized" }, exit: 1, blocked: true },
  { name: "success envelope with unrelated message", stdout: { status: "SUCCESS", message: "401 Unauthorized" }, blocked: false },
  { name: "primary auth failure with an unrelated envelope message", stdout: { error: { type: "authentication_error", message: "Authentication failed" }, message: "Error: HTTP 503 Service Unavailable" }, blocked: true },
  { name: "prefixed 503 in the primary error after nonzero exit", stdout: { error: { type: "authentication_error", message: "Error: HTTP 503 Service Unavailable" } }, exit: 1, blocked: false },
  { name: "prefixed 503 in a structured error after zero exit", stdout: { error: { type: "authentication_error", message: "Error: HTTP 503 Service Unavailable" } }, blocked: false },
  { name: "primary API 503 qualifies a typed auth error", stdout: { error: { type: "authentication_error", message: "API Error: 503 Service Unavailable" } }, exit: 1, blocked: false },
  { name: "primary HTTP 503 qualifies a generic fallback result", stdout: { is_error: true, error: { message: "HTTP Error: 503 Service Unavailable" }, result: "Authentication error" }, blocked: false },
  { name: "independent denial following a primary API 503", stdout: { is_error: true, error: { message: "API Error: 503 Service Unavailable" }, result: "Invalid API key" }, exit: 1, blocked: true },
  { name: "stacked labels around the primary 503", stdout: { error: { type: "authentication_error", message: "Authentication error: Error: HTTP 503 Service Unavailable" } }, exit: 1, blocked: false },
  { name: "separate denial after the stacked primary 503", stdout: { error: { type: "authentication_error", message: "Authentication error: Error: HTTP 503 Service Unavailable\nNot logged in" } }, exit: 1, blocked: true, expectedReason: "Not logged in" },
  { name: "explicit denial alongside a prefixed 503", stdout: { error: { type: "authentication_error", message: "Error: HTTP 503 Service Unavailable; Invalid API key" } }, exit: 1, blocked: true },
  { name: "quoted diagnostic on failed stderr", stderr: '"Not logged in"', exit: 1, blocked: true },
  { name: "indented quoted key rejection on failed stdout", rawStdout: '  "Invalid API key"', exit: 1, blocked: true },
  { name: "quote-leading provider error message", stdout: { error: { message: '"Not logged in" (401)' } }, blocked: true },
  { name: "quote-leading failed result", stdout: result('"Not logged in"', true), blocked: true },
  { name: "quoted string on successful stdout", rawStdout: '"Not logged in"', blocked: false },
  { name: "independent denial after nested context", stderr: 'Request {"meta":{"id":"123"}} failed: Not logged in', exit: 1, blocked: true },
  { name: "independent denial after escaped quotes", stderr: "Request " + JSON.stringify({ detail: 'bad "input"' }) + " failed: Not logged in", exit: 1, blocked: true },
  { name: "independent 401 after a quoted path", rawStdout: "Request " + JSON.stringify({ path: "C:\\tmp" }) + " failed: 401 Unauthorized", exit: 1, blocked: true },
  { name: "denial confined to nested metadata", stderr: "Request " + JSON.stringify({ meta: { detail: '} Not logged in' } }) + " failed: offline", exit: 1, blocked: false },
  { name: "bare HTTP status in the primary error message", stdout: { is_error: true, error: { message: "HTTP 401" } }, blocked: true },
  { name: "bare API status in the primary error message", stdout: { type: "error", error: { message: "API Error: 401" } }, blocked: true },
  { name: "typed auth label qualified by its own service error", stdout: { error: { type: "authentication_error", message: "Authentication error: HTTP 503" } }, blocked: false },
  { name: "fallback denial alongside unrelated primary quota note", stdout: { is_error: true, error: { message: "Quota cache unavailable (HTTP 503)" }, result: "Authentication failed" }, blocked: true },
  { name: "typed rejection alongside unavailable quota", stdout: { is_error: true, error: { type: "authentication_error", message: "Authentication failed" }, result: "Usage unavailable" }, exit: 1, blocked: true },
  { name: "error message alongside unrelated fallback failure", stdout: { is_error: true, error: { message: "Authentication failed" }, result: "Usage unavailable" }, blocked: true },
  { name: "separate authentication failure after a quota log", stderr: "Quota cache unavailable\nAuthentication failed", exit: 1, blocked: true },
  { name: "denial after braced request metadata", stderr: 'Request {"id":"123"} failed: Not logged in', exit: 1, blocked: true },
  { name: "auth text confined to braced request metadata", stderr: 'Request {"detail":"Not logged in"} failed: offline', exit: 1, blocked: false },
  { name: "braced account before a denial", stderr: 'Account {work}: Not logged in', exit: 1, blocked: true },
  { name: "quoted denial on a failed command", stderr: 'Claude CLI returned: "Not logged in"', exit: 1, blocked: true },
  { name: "quoted account before a denial", stderr: 'Account "work": Not logged in', exit: 1, blocked: true },
  { name: "quoted URL before a 401 in a provider message", stdout: { error: { message: 'Request to "https://api.anthropic.com/v1/usage" failed: 401 Unauthorized' } }, blocked: true },
  { name: "quoted login command in a failed result", stdout: result('Error: Please run "/login" to authenticate', true), exit: 1, blocked: true },
  { name: "quoted login renewal command", stderr: 'Your login expires tomorrow · run "/login" to renew', exit: 1, blocked: false },
  { name: "successful report quoting a denial", stdout: result('Claude CLI returned: "Not logged in"', false), blocked: false },
  { name: "explicit failed request status before an opaque body", stderr: 'Error: Request failed with status 401 {"error":"unauthorized"}', exit: 1, blocked: true },
  // These are nonzero-exit diagnostic fixtures replayed through the real command runner.
  { name: "authentication failed before a JSON excerpt", stderr: 'Error: Authentication failed: {"error":{"type":"authentication_error"}}', exit: 1, blocked: true },
  { name: "authentication error before a JSON excerpt", stderr: 'Authentication error: {"error":{"status":401}}', exit: 1, blocked: true },
  { name: "HTTP unauthorized before a JSON excerpt", stderr: 'HTTP 401 Unauthorized: {"error":{"status":401}}', exit: 1, blocked: true },
  { name: "HTTP status without a reason phrase", stderr: 'Error: HTTP 401: {"error":{"status":401}}', exit: 1, blocked: true },
  { name: "independent denial behind two log tags", stderr: "[claude] [2026-12-09] Not logged in", exit: 1, blocked: true },
  { name: "independent denial behind a bracketed status", stderr: "Error [401]: Not logged in", exit: 1, blocked: true },
  { name: "expired token behind a bracketed PID", stderr: "claude [12345]: Token has expired", exit: 1, blocked: true },
  { name: "renewal and generic 503 on the same line", stderr: "Your login expires in 3 days. Authentication error: HTTP 503 · run /login", exit: 1, blocked: false },
  { name: "separate denial after the 503 renewal advisory", stderr: "Your login expires in 3 days. Authentication error: HTTP 503 · run /login; Not logged in", exit: 1, blocked: true },
  { name: "stderr discarded on successful exit", stdout: result("Usage unavailable", false), stderr: "Not logged in", blocked: false },
  { name: "successful report preserved on nonzero exit", stdout: result("Not logged in", false), stderr: "I/O failure", exit: 1, blocked: false },
  { name: "credential denial before JSON detail on failed stderr", stderr: 'Error: 401 Unauthorized: {"detail":"Invalid token"}', exit: 1, blocked: true },
  { name: "explicit API 401 before JSON on failed stdout", rawStdout: 'API Error: 401 {"error":{"type":"authentication_error","message":"Invalid API key"}}', exit: 1, blocked: true },
  { name: "plain denial before request metadata", stderr: 'Error: Not logged in {"requestId":"123"}', exit: 1, blocked: true },
  { name: "tagged denial following clipped JSON", stderr: 'Error: {\n  "trace": {\n[claude] Not logged in', exit: 1, blocked: true },
  { name: "HTTP denial following clipped JSON", rawStdout: '{\n401 Unauthorized', exit: 1, blocked: true },
  { name: "bulleted sign-in request following clipped JSON", stderr: '{\n- Please run /login', exit: 1, blocked: true },
  { name: "new error ending in a login command after a banner", stderr: "Your login expires in 3 days\nError: session check failed · run /login", exit: 1, blocked: true },
  { name: "new 401 line ending in a login command after a banner", stderr: "Your login expires in 3 days\n401: session check failed · run /login", exit: 1, blocked: true },
  { name: "sign-in words confined to prefixed request metadata", stderr: 'Error: request failed {"trace":"Not logged in"}', exit: 1, blocked: false },
  { name: "braced log context before a separate denial", stderr: "Request failed {code: 1}\nNot logged in", exit: 1, blocked: true },
  { name: "denial after a closed quoted tag", stderr: '["claude"] Not logged in', exit: 1, blocked: true },
  { name: "quoted denial inside a multiline list", stderr: 'Example: [\n  "Not logged in"\n]', exit: 1, blocked: false },
  { name: "nested quoted list inside complete error context", stderr: 'Error: {\n  "messages": [\n    "Not logged in"\n  ]\n}', exit: 1, blocked: false },
  { name: "typed error inside a quoted array in failed prose", rawStdout: 'Example: [\n  {"error":{"status":401}}\n]', exit: 1, blocked: false },
  { name: "embedded snippet in a failed result without separate rejection evidence", stdout: result('API Error: 401 {"error":{"message":"Not logged in"}}', true), exit: 1, blocked: false },
  { name: "clipped JSON on failed stderr", stderr: 'Error: 401 {\n  "error": { "message": "Not logged in" }', exit: 1, blocked: false },
  { name: "separate labeled instruction on failed stderr", stderr: "Your login expires in 3 days\nAction required: please run /login", exit: 1, blocked: true },
  { name: "401 frame on successful stdout", rawStdout: 'API Error: 401 {"message":"Not logged in"}', blocked: false },
  { name: "observed banner in a successful report", stdout: result(banner, false), blocked: false },
  { name: "original wrapped #1485 on a successful report", stdout: result(capture, false), blocked: false },
  { name: "observed banner on rejected command stderr", stderr: banner, exit: 1, blocked: false },
  { name: "attached login with a parenthesized timezone", stderr: "Your login expires on Dec 12 at 4pm (America/New_York) · run /login", exit: 1, blocked: false },
  { name: "separate denial on the banner line", stderr: "Your login expires at closing time · run /login; Not logged in", exit: 1, blocked: true },
  { name: "separate denial before the suggested command", stderr: "Your login expires at closing time; Invalid API key · run /login", exit: 1, blocked: true },
  { name: "denial on the next line after the attached hint", stderr: "Your login expires at closing time · run /login\nNot logged in", exit: 1, blocked: true },
  { name: "denial ahead of a renewal hint", stderr: "API key revoked; run /login to renew", exit: 1, blocked: true },
  { name: "same-line rejection after named-zone renewal", stderr: namedZone + "; Not logged in", exit: 1, blocked: true },
  { name: "next-line rejection after named-zone renewal", stderr: namedZone + "\nNot logged in", exit: 1, blocked: true },
  { name: "authentication error label on an HTTP 503 outage", stderr: "Authentication error: HTTP 503 Service Unavailable", exit: 1, blocked: false },
  { name: "structured 503 with a generic auth label", stdout: { error: { status: 503, type: "authentication_error", message: "Authentication error" } }, exit: 1, blocked: false },
  { name: "503 status qualifying the CLI result", stdout: { error: { status: 503 }, result: "Authentication error" }, exit: 1, blocked: false },
  { name: "structured 503 with an explicit credential denial", stdout: { error: { status: 503, message: "Invalid API key" } }, exit: 1, blocked: true },
  { name: "independent denial after outage", stderr: outage + "\nNot logged in", exit: 1, blocked: true },
  { name: "renewal-only result from a failed request", stdout: result(banner, true), blocked: false },
  { name: "typed error on nonzero exit", stdout: { error: { status: 401 } }, exit: 1, blocked: true },
  { name: "outage error qualifies a fallback result", stdout: { is_error: true, error: { message: "HTTP 503 Service Unavailable" }, result: "Authentication error" }, blocked: false },
  { name: "unrelated metadata on nonzero exit", stdout: { is_error: true, result: "offline", trace: "Not logged in" }, exit: 1, blocked: false },
];

it.each(cases)("carries $name through usage, alerts, dispatch and coordinator selection", async input => {
  // Substitute only the executables. The actual runners, caches, snapshot
  // evidence and selection functions run without sending notifications.
  fs.writeFileSync(path.join(home, "claude"), [
    "#!" + process.execPath,
    "console.log(" + JSON.stringify(input.rawStdout ?? JSON.stringify(input.stdout ?? {})) + ")",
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
  if (input.expectedReason) expect(reason).toBe(`claude: ${input.expectedReason} (source: claude /usage command)`);
  if (input.blocked && input.stderr?.split("\n").at(-1) === "Not logged in") expect(reason).toBe("claude: Not logged in (source: claude /usage command)");
  const alerts = authAlerts(new Set(), usage).alerts.map(a => a.provider);
  expect(alerts).toEqual(input.blocked ? ["claude"] : []);
  const decision = decideDispatch({ slots: [], usage, now, request: { kind: "claude", idea: "test", label: "test", brief: "test" } });
  expect("kind" in decision && decision.kind === "claude").toBe(!input.blocked);
  const selection = selectCoordinatorProvider({ currentKind: "claude", usage, now });
  expect(selection?.targetKind).toBe(input.blocked ? "agy" : "claude");
});

it.each([
  { error: { status: 401 }, result: "No usage windows", blocked: true },
  { error: { status: 503 }, result: "Authentication error", blocked: false },
])("attributes a rejected custom runner using the intact envelope ($error.status)", async ({ error, result, blocked }) => {
  const run = async () => { throw new Error(JSON.stringify({ is_error: true, error, result, trace: "Not logged in" })); };
  const read = providers.createVerifiedUsageReader(run, async () => "{}");
  const now = Date.now();
  await expect.poll(() => read(now).find(u => u.provider === "claude")?.note).toContain("Claude /usage unavailable");
  const reason = read(now).find(u => u.provider === "claude")?.authError;
  if (blocked) expect(reason).toContain("source: claude /usage command");
  else expect(reason).toBeNull();
});

it("ranks failover candidates using the verified reader when server-side Codex availability changes", async () => {
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10).split("-");
  const sessions = path.join(home, ".codex", "sessions", ...day);
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, "rollout-test.jsonl"), JSON.stringify({
    type: "event_msg", timestamp: new Date(now).toISOString(), payload: { type: "token_count", rate_limits: {
      primary: { used_percent: 5, window_minutes: 300, resets_at: (now + 3600_000) / 1000 },
    } },
  }) + "\n");
  const quota = "Current session: 99% used";
  fs.writeFileSync(path.join(home, "claude"), "#!" + process.execPath + "\nconsole.log(" +
    JSON.stringify(JSON.stringify(result(quota, false))) + ")\n", { mode: 0o700 });
  const read = providers.createVerifiedUsageReader();
  await expect.poll(() => read(now).find(u => u.provider === "claude")?.headroom).toBe(1);
  await expect.poll(() => read(now).find(u => u.provider === "agy")?.updatedAt).toBeTypeOf("number");
  const evidence = new providers.WorkerAuthEvidence(now);
  function destination() {
    const usage = evidence.usage({ agents: [] }, read(now), now);
    expect(usage.find(u => u.provider === "codex")).toMatchObject({ headroom: 95, stale: false, authError: null });
    const check = new CoordinatorRotationTracker().evaluate({
      wsId: "fixture", orch: { id: "coord", kind: "claude", status: "idle", herdr: { paneId: "fixture-pane" } },
      now, hasPendingNotice: false, contextTokens: 0, usage,
    });
    expect(check.rotate).toBe(true);
    return check.usageSelection?.targetKind;
  }
  const missing = destination();
  fs.writeFileSync(path.join(home, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  expect({ missing, installed: destination() }).toEqual({ missing: "agy", installed: "codex" });
});
