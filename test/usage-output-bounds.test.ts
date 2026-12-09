import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { AgyUsageCache, authErrorOf, usageCommandAuthError } from "../server/usage.ts";

it("reads an indented JSON diagnostic within the refresh time budget", () => {
  const record = JSON.stringify({ error: { message: "Invalid API key" } }).padStart(50 * 1024);
  const output = "Request failed\n" + record;
  const start = performance.now();
  const generic = authErrorOf("agy", output);
  const verified = usageCommandAuthError("agy", output);
  const elapsed = performance.now() - start;
  expect(generic).toBe("agy: Invalid API key");
  expect(verified).toBeNull();
  expect(elapsed).toBeLessThan(500);
});

it("uses complete diagnostics up to the command byte limit and ignores oversized output", () => {
  const maxBytes = 4 * 1024 * 1024;
  const envelope = (padding: string) => JSON.stringify({ padding, error: { status: 401 } });
  const paddingBytes = maxBytes - Buffer.byteLength(envelope(""));
  const withinLimit = envelope("é".repeat(Math.floor(paddingBytes / 2)) + " ".repeat(paddingBytes % 2));
  expect(Buffer.byteLength(withinLimit)).toBe(maxBytes);
  expect(usageCommandAuthError("agy", withinLimit)).toBe("agy: usage request rejected authentication");
  expect(usageCommandAuthError("agy", withinLimit + " ")).toBeNull();

  const oversized = "Not logged in\n" + withinLimit;
  expect(authErrorOf("agy", oversized)).toBeNull();
});

it("reports subprocess overflow without classifying the truncated response", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-usage-overflow-"));
  try {
    vi.stubEnv("PATH", dir);
    const script = `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({trace:"Not logged in", data:"x".repeat(4 * 1024 * 1024)}));\n`;
    fs.writeFileSync(path.join(dir, "agy"), script, { mode: 0o700 });
    const cache = new AgyUsageCache();
    const now = Date.now();
    await cache.refreshIfDue(now);
    expect(cache.get(now)).toMatchObject({ authError: null, note: expect.stringContaining("output exceeded") });
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("ignores partial diagnostics when the provider exits on a signal", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-usage-signal-"));
  try {
    vi.stubEnv("PATH", dir);
    fs.writeFileSync(path.join(dir, "agy"), `#!${process.execPath}\nprocess.stderr.write("Not logged in\\n", () => process.kill(process.pid, "SIGTERM"));\n`, { mode: 0o700 });
    const cache = new AgyUsageCache();
    await cache.refreshIfDue(1);
    expect(cache.get(1)).toMatchObject({ authError: null, note: expect.stringContaining("terminated before completion") });
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps Antigravity quota when successful output contains sign-in text in metadata", async () => {
  const quota = { status: "SUCCESS", trace: "Not logged in", command: { data: { groups: [
    { name: "Gemini", buckets: [{ window: "weekly", remaining_fraction: 0.8 }] },
  ] } } };
  // Both spellings decode to the same required quota field.
  for (const key of ['"groups"', '"\\u0067roups"']) {
    const stdout = JSON.stringify(quota).replace('"groups"', key);
    const cache = new AgyUsageCache(async () => stdout);
    const now = Date.now();
    await cache.refreshIfDue(now);
    expect(cache.get(now)).toMatchObject({
      headroom: 80, windows: [{ name: "gemini:weekly", usedPercent: 20 }], authError: null,
    });
    expect(usageCommandAuthError("agy", stdout)).toBeNull();
  }
  expect(usageCommandAuthError("agy", JSON.stringify({ ...quota, error: { status: 401 } })))
    .toBe("agy: usage request rejected authentication");
});
