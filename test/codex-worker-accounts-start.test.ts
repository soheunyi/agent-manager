import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalCodexWorkers } from "../server/codexWorkerAccounts/routing.ts";
import { probeQuota } from "../server/codexWorkerAccounts/probe.ts";
import { accountHome, type AccountKey } from "../server/codexWorkerAccounts/accounts.ts";

let home: string;
const keys = ["primary", "second"] as const;
const calls = (key: AccountKey) => readFileSync(join(accountHome(home, key), "calls"), "utf8")
  .trim().split("\n").map(line => JSON.parse(line));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "worker-cli-"));
  for (const key of keys) mkdirSync(accountHome(home, key));
  vi.stubEnv("PATH", home);
  vi.stubEnv("HOME", home);
  writeFileSync(join(home, "codex"), "#!" + process.execPath + "\n" + String.raw`
    const fs = require("node:fs");
    const dir = process.env.CODEX_HOME;
    const mode = process.env.FIXTURE_MODE;
    const id = mode === "invalid" ? "--last" : require("node:crypto").randomUUID();
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const req = JSON.parse(line);
      fs.appendFileSync(dir + "/calls", line + "\n");
      const reply = result => console.log(JSON.stringify({ id: req.id, result }));
      switch (req.method) {
        case "initialize": return reply({});
        case "initialized": return;
        case "account/read": return reply({ account: mode === "signed-out" ? null : { type: "chatgpt" } });
        case "account/rateLimits/read": return reply({ ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 23 } } });
        case "thread/start": return reply({ thread: { id, turns: mode === "used" ? [{}] : [] } });
        case "thread/name/set":
          if (mode !== "unindexed") fs.writeFileSync(dir + "/session_index.jsonl",
            JSON.stringify({ id, thread_name: mode === "mismatch" ? "other" : req.params.name }));
          return reply({});
        default: process.exit(1);
      }
    });
  `, { mode: 0o700 });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("materializes separate named empty sessions without starting a turn", async () => {
  const accounts = new LocalCodexWorkers(home);
  const ids = await Promise.all(keys.map(key => accounts.prepare(key, home, "fixture")));
  expect(new Set(ids).size).toBe(2);
  for (const [index, key] of keys.entries()) {
    const requests = calls(key);
    expect(requests.map(r => r.method)).toEqual(["initialize", "initialized", "thread/start", "thread/name/set"]);
    expect(requests[2].params).toEqual({ cwd: home, model: "fixture", ephemeral: false, threadSource: "agent_manager_worker" });
    expect(requests[3].params.threadId).toBe(ids[index]);
    expect(accounts.account(ids[index])).toBe(key);
  }
});

it.each(["unindexed", "mismatch", "used", "invalid"])("rejects %s session metadata", async mode => {
  vi.stubEnv("FIXTURE_MODE", mode);
  const accounts = new LocalCodexWorkers(home);
  await expect(accounts.prepare("second", home, null)).rejects.toMatchObject({ code: "worker_account_unverified" });
  expect(calls("second").some(r => r.method === "turn/start")).toBe(false);
});

it("requests quota only after login verification and never creates a thread for a probe", async () => {
  vi.stubEnv("FIXTURE_MODE", "signed-out");
  expect(await probeQuota(accountHome(home, "second"))).toBeNull();
  expect(calls("second").map(r => r.method)).toEqual(["initialize", "initialized", "account/read"]);
  vi.stubEnv("FIXTURE_MODE", "signed-in");
  expect(await probeQuota(accountHome(home, "primary"))).toMatchObject({ headroom: 77 });
  expect(calls("primary").map(r => r.method)).toEqual(["initialize", "initialized", "account/read", "account/rateLimits/read"]);
});
