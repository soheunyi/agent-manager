// Antigravity writes new chats to the -wal file first. The app reader must see a chat that is still only in
// the -wal file: a forked agy chat stayed off the page until the app checkpointed.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { readAgyAppConversations } from "../server/sources/agyApp.ts";

const NOW = Date.parse("2026-12-05T03:20:00Z");
const temps: string[] = [];
const writers: DatabaseSync[] = [];

afterEach(() => {
  while (writers.length > 0) writers.pop()!.close();
  while (temps.length > 0) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("agy app reader and the -wal file", () => {
  it("lists a chat that is only in the -wal file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-wal-"));
    temps.push(dir);
    const file = path.join(dir, "conversation_summaries.db");
    const writer = new DatabaseSync(file);
    writers.push(writer);
    writer.exec("pragma journal_mode = wal");
    writer.exec(`create table conversation_summaries (conversation_id text, title text, status text, source text,
      workspace_uris text, last_modified_time text, killed integer, parent_conversation_id text, agent_name text)`);
    writer.exec("pragma wal_checkpoint(truncate)");
    writer.exec("pragma wal_autocheckpoint = 0");
    writer
      .prepare("insert into conversation_summaries values ('fork-1', 'Forked chat', 'CASCADE_RUN_STATUS_IDLE', '', '[]', ?, 0, '', '')")
      .run(new Date(NOW - 60_000).toISOString());
    expect(fs.statSync(`${file}-wal`).size).toBeGreaterThan(0);

    const views = readAgyAppConversations(NOW, 3600_000, file);
    expect(views.map((v) => v.key)).toEqual(["agy-app:fork-1"]);
    expect(views[0]!.title).toBe("Forked chat");
  });
});
