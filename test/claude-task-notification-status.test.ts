import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { claudeRecordToView } from "../server/sources/claudeApp.ts";
import { TranscriptIndexer } from "../server/transcriptIndexer.ts";
import { resolveAgentDot } from "../shared/statusDot.ts";

it("does not treat a Claude task notification after a final reply as a new user turn", async () => {
  const now = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-claude-task-notification-"));
  const registry = new Registry(":memory:");
  const indexer = new TranscriptIndexer(registry.transcripts, {
    claudeDir: dir,
    codexDir: path.join(dir, "codex"),
    now: () => now,
  });
  const transcript = path.join(dir, "run.jsonl");
  const agent = claudeRecordToView({ sessionId: "local_run", cliSessionId: "run", lastActivityAt: now }, now)!;
  const record = (role: "user" | "assistant", text: string, at: number) =>
    JSON.stringify({
      type: role,
      sessionId: "run",
      timestamp: new Date(at).toISOString(),
      message: {
        role,
        content: [{ type: "text", text }],
        ...(role === "assistant" ? { stop_reason: "end_turn" } : {}),
      },
    }) + "\n";
  const dot = () => resolveAgentDot(agent, registry.transcripts.triageSnapshot([agent], { now }), [], now).status;

  try {
    fs.writeFileSync(transcript, record("user", "Review the tests.", now - 4) +
      record("assistant", "Review complete.", now - 3));
    await indexer.scanOnce();
    expect(dot()).toBe("idle");

    fs.appendFileSync(transcript, record("user",
      "<task-notification>\n<task-id>background-review</task-id>\n<status>completed</status>\n</task-notification>",
      now - 2));
    await indexer.scanOnce();
    expect(dot()).toBe("idle");

    fs.appendFileSync(transcript, record("user", "Can you explain the <task-notification> record?", now - 1));
    await indexer.scanOnce();
    expect(dot()).toBe("working");
  } finally {
    indexer.stop();
    registry.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
