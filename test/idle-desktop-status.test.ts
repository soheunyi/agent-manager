import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { codexRowToView } from "../server/sources/codexApp.ts";
import { TranscriptIndexer } from "../server/transcriptIndexer.ts";
import { resolveAgentDot } from "../shared/statusDot.ts";

it("refreshes the Codex card when a separate index pass sees only a completion", async () => {
  const nowMs = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-desktop-status-"));
  const reg = new Registry(":memory:");
  const indexer = new TranscriptIndexer(reg.transcripts, { codexDir: dir, claudeDir: path.join(dir, "claude"), now: () => nowMs });
  const file = path.join(dir, "run.jsonl");
  const agent = codexRowToView({
    id: "run", title: "Review", cwd: dir, model: null, name: null, updated_at: 0, updated_at_ms: nowMs,
  }, nowMs);
  const status = () => resolveAgentDot(agent, reg.transcripts.triageSnapshot([agent], { now: nowMs }), [], nowMs).status;
  const record = (type: string, payload: object, at: number) =>
    JSON.stringify({ type, payload, timestamp: new Date(at).toISOString() }) + "\n";
  try {
    fs.writeFileSync(file, record("session_meta", { id: "run" }, nowMs - 2) +
      record("event_msg", { type: "user_message", message: "review" }, nowMs - 1));
    await indexer.scanOnce();
    expect(status()).toBe("working");

    fs.appendFileSync(file, record("event_msg", { type: "task_complete" }, nowMs));
    const refresh = vi.fn();
    indexer.start(60_000, refresh, 0);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(status()).toBe("idle");
  } finally {
    indexer.stop();
    reg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
