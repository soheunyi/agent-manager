import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

it.each([
  { label: "plain text on success", stdout: 'Claude CLI returned: "Not logged in"', exit: 0, blocked: false },
  { label: "successful result without quota", stdout: '{"status":"SUCCESS","result":"Not logged in"}', exit: 0, blocked: false },
  { label: "explicit error on success", stdout: '{"error":{"status":401}}', exit: 0, blocked: true },
  { label: "explicit ERROR with a 401 message on zero exit", stdout: '{"status":"ERROR","message":"401 Unauthorized"}', exit: 0, blocked: true },
  { label: "explicit ERROR with a sign-in result on zero exit", stdout: '{"status":"ERROR","result":"Not logged in"}', exit: 0, blocked: true },
  { label: "explicit ERROR with denial only in metadata", stdout: '{"status":"ERROR","message":"offline","trace":"401 Unauthorized","response":"Not logged in"}', exit: 0, blocked: false },
  { label: "SUCCESS report preserved from a failed command", stdout: '{"status":"SUCCESS","result":"Not logged in"}', exit: 1, blocked: false },
  { label: "Agy error field despite a zero exit", stdout: '{"status":"ERROR","error":"Not logged in","response":""}', exit: 0, blocked: true },
  { label: "Agy error field on command failure", stdout: '{"status":"ERROR","error":"Not logged in","response":""}', exit: 1, blocked: true },
  { label: "unrelated response on an Agy failure", stdout: '{"status":"ERROR","error":"trajectory not found","response":"Not logged in"}', exit: 1, blocked: false },
  { label: "rejected command", stdout: "Not logged in", exit: 1, blocked: true },
])("keeps direct and verified Agy readings consistent for $label", async ({ stdout, exit, blocked }) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "am-agy-outcome-"));
  try {
    vi.stubEnv("HOME", home);
    vi.stubEnv("PATH", home);
    vi.resetModules();
    fs.writeFileSync(path.join(home, "agy"), `#!${process.execPath}\nconsole.log(${JSON.stringify(stdout)}); process.exitCode = ${exit};\n`, { mode: 0o700 });
    const { readUsage, readAgyUsage } = await import("../server/usage.ts");
    const { createVerifiedUsageReader } = await import("../server/providerAuth.ts");
    const verified = createVerifiedUsageReader();
    const now = Date.now();
    for (const read of [readUsage, verified]) {
      await expect.poll(() => read(now).find(u => u.provider === "agy")?.note)
        .toContain(exit === 0 ? "Antigravity usage unreadable" : "Antigravity usage unavailable");
    }
    const direct = readAgyUsage(now).authError;
    expect(direct).toEqual(blocked ? expect.stringContaining("agy:") : null);
    expect(readUsage(now).find(u => u.provider === "agy")?.authError).toBe(direct);
    expect(verified(now).find(u => u.provider === "agy")?.authError).toBe(direct ? direct + " (source: agy /usage command)" : null);
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
