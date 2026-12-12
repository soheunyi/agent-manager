import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgyUsageCache, runAgyUsage } from "../server/usage.ts";

let bin: string;

beforeEach(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), "am-agy-usage-"));
  vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(bin, { recursive: true, force: true });
});

it.each([
  ["manual-code prompt", "Authentication required. Please visit the URL to log in:\n  https://example.test/private-oauth-attempt"],
  ["unattended failure", "Error: authentication required. Run 'antigravity' to log in, then retry.\nerror: authentication failed or timed out"],
])("blocks browser launch and reports unavailable usage on %s", async (_case, diagnostic) => {
  vi.stubEnv("AM_TEST_BROWSER_MARKER", path.join(bin, "browser-opened"));
  fs.writeFileSync(path.join(bin, "open"), '#!/bin/sh\ntouch "$AM_TEST_BROWSER_MARKER"\n', { mode: 0o700 });
  fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh
open 'https://example.test/private-oauth-attempt'
cat >&2 <<'DIAGNOSTIC'
${diagnostic}
DIAGNOSTIC
exit 1
`, { mode: 0o700 });

  const cache = new AgyUsageCache();
  const now = Date.now();
  await cache.refreshIfDue(now);

  expect(fs.existsSync(path.join(bin, "browser-opened"))).toBe(false);
  expect(cache.get(now)).toMatchObject({
    note: "Antigravity usage unavailable: silent Antigravity sign-in could not complete",
    headroom: null,
    authError: null,
  });
  expect(process.env.PATH?.split(path.delimiter)[0]).toBe(bin);
});

it("preserves local authentication and returns quota output", async () => {
  vi.stubEnv("SSH_CONNECTION", undefined);
  fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh
test -z "$SSH_CONNECTION" || exit 1
printf '%s\\n' '{"command":{"data":{"groups":[]}}}'
`, { mode: 0o700 });

  await expect(runAgyUsage()).resolves.toBe('{"command":{"data":{"groups":[]}}}\n');
});
