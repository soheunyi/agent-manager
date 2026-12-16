import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { accountHome, createAccountInventory, type AccountKey } from "../server/codexWorkerAccounts/accounts.ts";
import { quotaReading } from "../server/codexWorkerAccounts/probe.ts";
import { USAGE_STALE_MS } from "../server/usage.ts";

let home: string;
const file = (key: AccountKey, name: string) => join(accountHome(home, key), name);
const calls = (key: AccountKey) => readFileSync(file(key, "calls"), "utf8").trim().split("\n");
function rollout(key: AccountKey, used: number, at = Date.now()) {
  const dir = file(key, "sessions/2026/12/16");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "same.jsonl"), JSON.stringify({ timestamp: new Date(at).toISOString(),
    payload: { rate_limits: { plan_type: "private", primary: { used_percent: used, window_minutes: 300 } } } }));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "quota-only-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", home);
  mkdirSync(accountHome(home, "primary"));
  mkdirSync(accountHome(home, "second"));
  writeFileSync(join(home, "codex"), "#!" + process.execPath + "\n" + String.raw`
    const fs = require("node:fs");
    const dir = process.env.CODEX_HOME;
    const mode = fs.existsSync(dir + "/mode") ? fs.readFileSync(dir + "/mode", "utf8") : "";
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const req = JSON.parse(line);
      fs.appendFileSync(dir + "/calls", req.method + "\n");
      const reply = result => console.log(JSON.stringify({ id: req.id, result }));
      switch (req.method) {
        case "initialize": return reply({});
        case "initialized": return;
        case "account/read":
          if (mode === "error") return console.log("private " + dir);
          return reply({ account: mode === "signed-out" ? null : { type: "chatgpt", email: "private" } });
        case "account/rateLimits/read": return reply({ ordinaryUsageAllowed: true,
          rateLimits: { primary: { usedPercent: 23 }, secondary: { usedPercent: 51 } } });
        default: process.exit(1);
      }
    });
  `, { mode: 0o700 });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("reports only primary by default, separates the two readings and strips private fields", async () => {
  rollout("primary", 95);
  rollout("second", 25);
  const read = createAccountInventory(home);
  expect(await read()).toMatchObject([{ accountKey: "primary", usage: { provider: "codex", headroom: 5 } }]);
  const result = await read({ second: true, probeMissing: true });
  expect(result).toMatchObject([{ accountKey: "primary", usage: { headroom: 5 } },
    { accountKey: "second", source: "sessions", usage: { provider: "codex", headroom: 75 } }]);
  expect(JSON.stringify(result)).not.toContain(home);
  expect(JSON.stringify(result)).not.toContain("private");
  for (const key of ["primary", "second"] as const) expect(existsSync(file(key, "calls"))).toBe(false);
});

it("does not create a missing home or count a symlink to primary twice", async () => {
  rollout("primary", 10);
  rmSync(accountHome(home, "second"), { recursive: true });
  const read = createAccountInventory(home);
  expect((await read({ second: true, probeMissing: true }))[1]?.status).toBe("missing");
  symlinkSync(accountHome(home, "primary"), accountHome(home, "second"));
  expect((await read({ second: true }))[1]?.status).toBe("same-home");
});

it("holds invalid, future and stale evidence as unknown capacity", async () => {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  rollout("primary", -1);
  rollout("second", 10, now + 1);
  const read = createAccountInventory(home);
  expect((await read({ second: true })).map(r => r.status)).toEqual(["unknown", "unknown"]);
  vi.spyOn(Date, "now").mockReturnValue(now + USAGE_STALE_MS + 2);
  expect((await read({ second: true }))[1]).toEqual({ accountKey: "second", status: "stale" });
});

it.each(["signed-out", "error"])("isolates %s, shares in-flight probes and recovers from new sessions", async mode => {
  writeFileSync(file("primary", "mode"), mode);
  const read = createAccountInventory(home);
  const options = { second: true, probeMissing: true };
  const [a, b] = await Promise.all([read(options), read(options)]);
  expect(a).toEqual(b);
  expect(a).toMatchObject([{ status: mode === "error" ? "unknown" : "signed-out" },
    { source: "probe", usage: { headroom: 49 } }]);
  expect(JSON.stringify(a)).not.toContain("private");
  expect(calls("primary")).toEqual(["initialize", "initialized", "account/read"]);
  expect(calls("second")).toEqual(["initialize", "initialized", "account/read", "account/rateLimits/read"]);
  rollout("primary", 20);
  expect((await read(options))[0]).toMatchObject({ source: "sessions", usage: { headroom: 80 } });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + USAGE_STALE_MS + 10000);
  expect((await read(options))[1]?.status).toBe("stale");
  expect(calls("second")).toHaveLength(4);
});

it("does not infer quota from a denied or malformed response", () => {
  for (const value of [false, null, undefined]) {
    expect(quotaReading({ ordinaryUsageAllowed: value, rateLimits: { primary: { usedPercent: 0 } } }, 0)).toBeNull();
  }
  for (const usedPercent of [-1, 101, NaN, "unknown"]) {
    expect(quotaReading({ ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent } } }, 0)).toBeNull();
  }
});

it("prints a local JSON report without probing unless asked", () => {
  const result = execFileSync(process.execPath, ["server/codexWorkerAccounts/accounts.ts", "--second"], { encoding: "utf8" });
  expect(JSON.parse(result)).toEqual([{ accountKey: "primary", status: "unknown" }, { accountKey: "second", status: "unknown" }]);
  expect(existsSync(file("primary", "calls"))).toBe(false);
  expect(existsSync(file("second", "calls"))).toBe(false);
});
