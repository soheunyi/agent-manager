import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { CoordinatorRotationTracker, selectCoordinatorProvider } from "../server/coordinatorRotation.ts";
import { decideDispatch } from "../server/dispatch.ts";
import { authAlerts } from "../server/health.ts";

const banner = "⚠ Your login expires in 3 days · run /login to renew";
const timestamped = "Your login expires at 08:30:00 UTC · run /login to renew";
const namedZone = "Your login expires on Dec 12 at 4pm (America/New_York) · run /login to renew";
const outage = "HTTP 503: authentication unavailable. Please try again later.";
const loggedResponse = (body: unknown) => "Warning: quota service unavailable\n" + JSON.stringify(body, null, 2);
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
  { name: "credential denial before JSON detail on failed stderr", stderr: 'Error: 401 Unauthorized: {"detail":"Invalid token"}', exit: 1, blocked: true },
  { name: "typed failure after an API error status on failed stdout", rawStdout: 'API Error: 401 {"error":{"type":"authentication_error","message":"Invalid API key"}}', exit: 1, blocked: true },
  { name: "plain denial before request metadata", stderr: 'Error: Not logged in {"requestId":"123"}', exit: 1, blocked: true },
  { name: "tagged denial following clipped JSON", stderr: 'Error: {\n  "trace": {\n[claude] Not logged in', exit: 1, blocked: true },
  { name: "HTTP denial following clipped JSON", rawStdout: '{\n401 Unauthorized', exit: 1, blocked: true },
  { name: "bulleted sign-in request following clipped JSON", stderr: '{\n- Please run /login', exit: 1, blocked: true },
  { name: "new error ending in a login command after a banner", stderr: "Your login expires in 3 days\nError: session check failed · run /login", exit: 1, blocked: true },
  { name: "new 401 line ending in a login command after a banner", stderr: "Your login expires in 3 days\n401: session check failed · run /login", exit: 1, blocked: true },
  { name: "sign-in words confined to prefixed request metadata", stderr: 'Error: request failed {"trace":"Not logged in"}', exit: 1, blocked: false },
  { name: "nested error-shaped metadata in malformed log context", stderr: 'Debug: {context:\n  {"error":{"status":401}}\n}', exit: 1, blocked: false },
  { name: "tag and denial confined to an unfinished JSON string field", stderr: '{\n"trace": "[claude] Not logged in",\n"details": [\n  "- Please run /login"', exit: 1, blocked: false },
  { name: "timestamp before an explicit denial on failed stderr", stderr: "[2026-12-09] Error: Not logged in", exit: 1, blocked: true },
  { name: "provider tag before an explicit denial", rawStdout: "[claude] Not logged in", exit: 1, blocked: true },
  { name: "tag on a separate line before a denial", stderr: "[2026-12-09]\nNot logged in", exit: 1, blocked: true },
  { name: "tagged log before a complete typed 401", rawStdout: '[2026-12-09] Failed\n{"error":{"status":401}}', exit: 1, blocked: true },
  { name: "braced log context before a separate denial", stderr: "Request failed {code: 1}\nNot logged in", exit: 1, blocked: true },
  { name: "braced log context after a complete record", stderr: '{"is_error":true,"result":"offline"}\nDetail: {context}\nNot logged in', exit: 1, blocked: true },
  { name: "complete typed 401 on the failed error line", stderr: 'Error: {"error":{"status":401}}', exit: 1, blocked: true },
  { name: "auth text confined to log context and JSON metadata", stderr: '[claude] Request failed {reason: Not logged in}\n{"trace":"Not logged in"}', exit: 1, blocked: false },
  { name: "quoted error record in unrelated failed log prose", stderr: 'Example: {"error":{"status":401}}', exit: 1, blocked: false },
  { name: "typed error inside a quoted array in failed prose", rawStdout: 'Example: [\n  {"error":{"status":401}}\n]', exit: 1, blocked: false },
  { name: "quoted structural characters inside trace metadata", rawStdout: '[claude] Failed\n' + JSON.stringify({ trace: '} "Not logged in" [ {' }, null, 2), exit: 1, blocked: false },
  { name: "embedded snippet in a failed result without separate rejection evidence", stdout: result('API Error: 401 {"error":{"message":"Not logged in"}}', true), exit: 1, blocked: false },
  // Review inputs are synthetic. Only distinct instructions on a failed diagnostic channel are actionable.
  { name: "clipped JSON on failed stderr", stderr: 'Error: 401 {\n  "error": { "message": "Not logged in" }', exit: 1, blocked: false },
  { name: "boxed JSON on failed stderr", stderr: '│ Error: 401 {\n│   "error": { "status": 401 }\n│ }', exit: 1, blocked: false },
  { name: "separate labeled instruction on failed stderr", stderr: "Your login expires in 3 days\nAction required: please run /login", exit: 1, blocked: true },
  { name: "separate bullet in a failed result", stdout: result("Your login expires in 3 days\n- please run /login", true), exit: 1, blocked: true },
  { name: "comma before a separate error on failed stderr", stderr: "Your login expires in 3 days, Error: please run /login", exit: 1, blocked: true },
  { name: "same labeled instruction in a successful report", stdout: result("Your login expires in 3 days\nAction required: please run /login", false), blocked: false },
  { name: "401 frame on successful stdout", rawStdout: 'API Error: 401 {"message":"Not logged in"}', blocked: false },
  { name: "401 frame quoting a credential detail on successful stdout", rawStdout: 'Error: 401 Unauthorized: {"detail":"Invalid token"}', blocked: false },
  { name: "observed banner in a successful report", stdout: result(banner, false), blocked: false },
  { name: "original wrapped #1485 on a successful report", stdout: result(capture, false), blocked: false },
  { name: "observed banner on rejected command stderr", stderr: banner, exit: 1, blocked: false },
  { name: "seconds-resolution renewal on rejected command stderr", stderr: timestamped, exit: 1, blocked: false },
  { name: "seconds-resolution renewal followed by a real rejection", stderr: timestamped + "\nNot logged in", exit: 1, blocked: true },
  { name: "named-zone renewal on rejected stderr", stderr: namedZone, exit: 1, blocked: false },
  { name: "arbitrary timestamp on a renewal hint", stderr: "2030-03-14T04:00:00+05:45 | run /login to renew", exit: 1, blocked: false },
  { name: "attached login with a parenthesized timezone", stderr: "Your login expires on Dec 12 at 4pm (America/New_York) · run /login", exit: 1, blocked: false },
  { name: "attached login after duration and clock", stderr: "Your login expires in 3 days at 5pm · run /login", exit: 1, blocked: false },
  { name: "attached login after an unfamiliar time format", stderr: "Your login expires après-demain 16h30 [heure locale] · run /login", exit: 1, blocked: false },
  { name: "separate denial on the banner line", stderr: "Your login expires at closing time · run /login; Not logged in", exit: 1, blocked: true },
  { name: "separate denial before the suggested command", stderr: "Your login expires at closing time; Invalid API key · run /login", exit: 1, blocked: true },
  { name: "separate status and login on the banner line", stderr: "Your login expires later; HTTP 401: run /login", exit: 1, blocked: true },
  { name: "separate labeled login on the banner line", stderr: "Your login expires soon. Error: please run /login", exit: 1, blocked: true },
  { name: "bare hint after a dotted date", stderr: "Your login expires on Wed. 12 déc. (UTC+1) run /login", exit: 1, blocked: false },
  { name: "login required to continue is independent", stderr: "Your login expires after lunch · please run /login to continue", exit: 1, blocked: true },
  { name: "denial on the next line after the attached hint", stderr: "Your login expires at closing time · run /login\nNot logged in", exit: 1, blocked: true },
  { name: "independent next-line login instruction", stderr: "Your login expires later today.\nPlease run /login", exit: 1, blocked: true },
  { name: "denial ahead of a renewal hint", stderr: "API key revoked; run /login to renew", exit: 1, blocked: true },
  { name: "same-line rejection after named-zone renewal", stderr: namedZone + "; Not logged in", exit: 1, blocked: true },
  { name: "next-line rejection after named-zone renewal", stderr: namedZone + "\nNot logged in", exit: 1, blocked: true },
  { name: "temporary authentication outage", stderr: outage, exit: 1, blocked: false },
  { name: "temporary session outage", stderr: "Session unavailable. Try again later.", exit: 1, blocked: false },
  { name: "authentication error label on an HTTP 503 outage", stderr: "Authentication error: HTTP 503 Service Unavailable", exit: 1, blocked: false },
  { name: "structured 503 with a generic auth label", stdout: { error: { status: 503, type: "authentication_error", message: "Authentication error" } }, exit: 1, blocked: false },
  { name: "503 status qualifying the CLI result", stdout: { error: { status: 503 }, result: "Authentication error" }, exit: 1, blocked: false },
  { name: "structured 503 with an explicit credential denial", stdout: { error: { status: 503, message: "Invalid API key" } }, exit: 1, blocked: true },
  { name: "same-line credential denial alongside outage", stderr: outage + " API key revoked", exit: 1, blocked: true },
  { name: "independent denial after outage", stderr: outage + "\nNot logged in", exit: 1, blocked: true },
  { name: "renewal-only result from a failed request", stdout: result(banner, true), blocked: false },
  { name: "quoted compound failure", stdout: result('API Error: 401 Unauthorized: "Not logged in · Please run /login"', true), blocked: true },
  { name: "renewal and independent stderr rejection", stderr: banner + "\nNot logged in", exit: 1, blocked: true },
  { name: "typed error on nonzero exit", stdout: { error: { status: 401 } }, exit: 1, blocked: true },
  { name: "error list in a failed request", stdout: { is_error: true, errors: [{ message: "offline" }, { message: "Not logged in" }] }, blocked: true },
  { name: "unframed compact JSON in successful prose", rawStdout: 'User wrote: {"error":{"message":"Not logged in"}}', blocked: false },
  { name: "outage error qualifies a fallback result", stdout: { is_error: true, error: { message: "HTTP 503 Service Unavailable" }, result: "Authentication error" }, blocked: false },
  { name: "later outage detail qualifies a generic message", stdout: { is_error: true, message: "Authentication error", detail: "HTTP 503" }, blocked: false },
  { name: "later outage result qualifies an earlier error", stdout: { is_error: true, error: { message: "Authentication error" }, result: "Service unavailable" }, blocked: false },
  { name: "outage alongside an explicit rejection", stdout: { is_error: true, detail: "HTTP 503", message: "Not logged in" }, blocked: true },
  { name: "top-level rejection status", stdout: { status: 401 }, blocked: true },
  { name: "top-level typed rejection", stdout: { type: "authentication_error" }, blocked: true },
  { name: "top-level typed outage with a diagnostic detail", stdout: { type: "authentication_error", detail: "HTTP 503" }, blocked: false },
  { name: "typed rejection in a separate record after an outage", stdout: [{ error: { status: 503 } }, { type: "authentication_error" }], blocked: true },
  { name: "standalone array containing an error envelope", stdout: [{ error: { message: "Not logged in" } }], blocked: true },
  { name: "array with only successful reports", stdout: [{ is_error: false, result: "Not logged in" }, { trace: "Invalid API key" }], blocked: false },
  { name: "new bullet error after a renewal banner", stderr: "Your login expires in 3 days\n- Error: please run /login", exit: 1, blocked: true },
  { name: "middle-dot status after a renewal banner", stderr: "Your login expires in 3 days · 401: run /login", exit: 1, blocked: true },
  { name: "bracketed timestamp followed by successful prose", rawStdout: '[2026-12-09] User wrote: {"error":{"status":401}}', blocked: false },
  { name: "logged failure with unrelated auth trace", rawStdout: loggedResponse({ is_error: true, result: "Quota service unavailable", trace: "Not logged in" }), exit: 1, blocked: false },
  { name: "compact response after warning on stderr", stderr: "Warning: quota service unavailable\n" + JSON.stringify({ is_error: true, result: "offline", trace: "Not logged in" }), exit: 1, blocked: false },
  { name: "logged error response with a typed denial", rawStdout: loggedResponse({ error: { status: 401 }, trace: "quota unavailable" }), exit: 1, blocked: true },
  { name: "logged failure with a diagnostic message", rawStdout: loggedResponse({ error: { message: "Not logged in" } }), exit: 1, blocked: true },
  { name: "explicit diagnostic before structured response", rawStdout: "Not logged in\n" + loggedResponse({ result: "Quota unavailable" }), exit: 1, blocked: true },
  { name: "explicit diagnostic after structured response", rawStdout: loggedResponse({ result: "Quota unavailable" }) + "\nNot logged in", exit: 1, blocked: true },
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
  if (input.stderr?.split("\n").at(-1) === "Not logged in") expect(reason).toBe("claude: Not logged in (source: claude /usage command)");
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
