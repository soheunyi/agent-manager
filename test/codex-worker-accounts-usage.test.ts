import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { WorkerAuthEvidence } from "../server/providerAuth.ts";
import { TranscriptIndexer } from "../server/transcriptIndexer.ts";
import { LocalCodexWorkers } from "../server/codexWorkerAccounts/routing.ts";
import { accountHome, type AccountKey } from "../server/codexWorkerAccounts/accounts.ts";
import type { ProviderUsage, Snapshot } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

it("separates duplicate events, copied sessions and recovery from two accounts with matching filenames", async () => {
  const home = mkdtempSync(join(tmpdir(), "account-events-"));
  const registry = new Registry(":memory:");
  const workers = new LocalCodexWorkers(home, async () => null);
  const start = Date.now() - 5000;
  let now = start + 100;
  const keys = ["primary", "second"] as const;
  const evidence = { primary: new WorkerAuthEvidence(start), second: new WorkerAuthEvidence(start) };
  const observed: string[] = [];
  const snapshot: Snapshot = { generatedAt: now, health: [], agents: keys.map(id => ({
    ...herdrView("pane-" + id, "codex", id), id, ideaId: "ws", session: { product: "codex", id },
  })), workstreams: [{ id: "ws", name: "Project", mainId: null, threadIds: [] }] };
  const reading: ProviderUsage = { provider: "codex", plan: null, windows: [], updatedAt: null, stale: false,
    headroom: null, note: null };
  const auth = (key: AccountKey) => evidence[key].usage(snapshot, [reading], now)[0]!.authError;
  const dir = (key: AccountKey) => join(accountHome(home, key), "sessions");
  const observe = (key: AccountKey) => (_: string, session: string, record: Record<string, unknown>) => {
    if (record.type !== "event_msg") return;
    const payload = record.payload as { type: string; n: number };
    if (payload.type === "token_count") observed.push([key, session, payload.n].join("/"));
    evidence[key].observe("codex", session, record, now);
  };
  const header = (id: string) => JSON.stringify({ type: "session_meta", payload: { id } }) + "\n";
  const line = (type: string, n: number) => JSON.stringify({ type: "event_msg", timestamp: new Date(start + n).toISOString(),
    payload: { type, n, message: "fixture", codex_error_info: type === "error" ? "unauthorized" : undefined } }) + "\n";
  const file = (key: AccountKey, day: string) => join(dir(key), "2026", "12", day, "same.jsonl");
  try {
    for (const key of keys) {
      auth(key);
      for (const day of ["01", "02", "03"]) mkdirSync(join(dir(key), "2026", "12", day), { recursive: true });
      writeFileSync(join(accountHome(home, key), "session_index.jsonl"), JSON.stringify({ id: key, thread_name: key }));
      writeFileSync(file(key, "01"), header(key) + line("token_count", 200));
      writeFileSync(file(key, "02"), header(key) + line("token_count", 200) + line("token_count", 201));
    }
    const copy = header("second") + line("user_message", 240) + line("error", 250);
    writeFileSync(file("primary", "03"), copy);
    writeFileSync(file("second", "03"), copy);
    const options = { codexDir: dir("primary"), claudeDir: join(home, "empty"), now: () => now,
      onRuntimeRecord: observe("primary"), secondary: { dir: dir("second"),
        excludesPrimary: (id: string) => workers.names("second").has(id), observe: observe("second") } };
    const indexer = new TranscriptIndexer(registry.transcripts, options);
    now = start + 300;
    expect((await indexer.scanOnce()).messagesInserted).toBe(0);
    expect(auth("primary")).toBeFalsy();
    expect(auth("second")).toContain("unauthorized");
    now = start + 400;
    appendFileSync(file("primary", "02"), line("agent_message", 350));
    await indexer.scanOnce();
    expect(auth("second")).toContain("unauthorized");
    now = start + 500;
    appendFileSync(file("second", "01"), line("agent_message", 450));
    await new TranscriptIndexer(registry.transcripts, options).scanOnce();
    expect(auth("second")).toBeFalsy();
    expect(observed.sort()).toEqual(["primary/primary/200", "primary/primary/201", "second/second/200", "second/second/201"]);
  } finally {
    registry.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it("keeps the healthy account usable when the other session index is unreadable or malformed", () => {
  const home = mkdtempSync(join(tmpdir(), "account-index-"));
  const workers = new LocalCodexWorkers(home);
  const index = (key: AccountKey) => join(accountHome(home, key), "session_index.jsonl");
  try {
    mkdirSync(accountHome(home, "primary"));
    writeFileSync(index("primary"), JSON.stringify({ id: "first", thread_name: "First" }));
    mkdirSync(index("second"), { recursive: true });
    expect(workers.account("first")).toBe("primary");
    rmSync(index("second"), { recursive: true });
    writeFileSync(index("second"), '{"id":"first","thread_name":7}\n{"id":"next","thread_name":"Next"}\n{');
    expect(workers.account("first")).toBe("primary");
    expect(workers.account("next")).toBe("second");
    expect(workers.workerNames().size).toBe(2);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
