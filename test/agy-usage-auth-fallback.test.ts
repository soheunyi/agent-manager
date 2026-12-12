import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AGY_AUTH_CHECK, AGY_AUTH_UNAVAILABLE } from "../shared/providerAuth.ts";
import { authAlertText } from "../server/health.ts";
import { createVerifiedUsageReader } from "../server/providerAuth.ts";
import { runClaudeUsage } from "../server/usage.ts";

let bin: string;

beforeEach(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), "am-agy-auth-"));
  vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(bin, { recursive: true, force: true });
});

it.each([
  ["unknown cause", "", "", "exit 1", AGY_AUTH_UNAVAILABLE],
  ["interrupted process", "", "", 'kill -TERM "$$"', AGY_AUTH_UNAVAILABLE],
  ["HTTP 401 in stdout", '{"status":401}', "", "exit 1", "agy: usage request rejected authentication"],
  ["credential denial in stderr", "", "Error: unauthorized https://example.test/private", "exit 1", "agy: Error: unauthorized (URL omitted)"],
])("handles %s alongside the CLI sign-in fallback", async (_scenario, stdout, stderr, stop, reason) => {
  fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh
printf '%s\\n' 'Authentication required. Please visit the URL to log in:' '  https://example.test/private-oauth-attempt' >&2
read -r response
printf '%s\\n' '${stdout}'
printf '%s\\n' '${stderr}' >&2
${stop}
`, { mode: 0o700 });

  const read = createVerifiedUsageReader(async () => "{}");
  const now = Date.now();
  const usage = () => read(now).find((u) => u.provider === "agy");
  await expect.poll(() => usage()?.authError).toBe(reason + " (source: agy /usage command)");
  expect(usage()?.headroom).toBeNull();
  expect(usage()?.note).toBe("Antigravity usage unavailable: silent Antigravity sign-in could not complete");
  const alert = authAlertText("agy", usage()!.authError!);
  expect(alert).toContain(reason === AGY_AUTH_UNAVAILABLE ? AGY_AUTH_CHECK : "needs you to sign in again");
  expect(alert).not.toContain("https://example.test");
});

it("keeps the browser blocker off Claude's command path", async () => {
  fs.writeFileSync(path.join(bin, "claude"), '#!/bin/sh\nprintf "%s\\n" "$PATH"\n', { mode: 0o700 });
  await expect(runClaudeUsage()).resolves.toBe(process.env.PATH + "\n");
});
