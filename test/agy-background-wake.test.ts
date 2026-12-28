// An Antigravity turn can end while a command it started still runs. A message must wake the chat then too.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgyWakeBroker, canWakeAgy, createAgyWakeSender } from "../server/agyWake.ts";
import { checkAgyConversationIdle } from "../server/sources/agyApp.ts";

const CHAT = "12345678-1234-1234-1234-123456789abc";
let dir: string;
let db: DatabaseSync;
let broker: AgyWakeBroker;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-agy-background-")));
  db = new DatabaseSync(path.join(dir, "summaries.db"));
  db.exec(`create table conversation_summaries (conversation_id, status, source, app_data_dir, not_fully_idle, killed, nesting_depth, parent_conversation_id);
    insert into conversation_summaries values ('${CHAT}', 'CASCADE_RUN_STATUS_IDLE', '', 'antigravity', 1, 0, 0, '')`);
  broker = new AgyWakeBroker();
});
afterEach(() => {
  broker.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const check = () => checkAgyConversationIdle(CHAT, path.join(dir, "summaries.db"));
const sender = () => createAgyWakeSender({
  broker, checkIdle: check,
  registry: { message: vi.fn(() => ({ id: 7, outcome: "queued", read_at: null })) } as unknown as Parameters<typeof createAgyWakeSender>[0]["registry"],
});

it("wakes a chat whose turn ended while its command still runs", async () => {
  const poll = broker.poll();
  const sent = sender()(CHAT, 7);
  const offer = await poll;
  expect(offer).toMatchObject({ conversation: CHAT, message: 7 });
  broker.reportResult(offer!.id, true);
  expect(await sent).toBe("sent");
});

it.each([
  ["a running turn", "status = 'CASCADE_RUN_STATUS_RUNNING'"],
  ["a turn that waits for the user", "status = 'CASCADE_RUN_STATUS_WAITING_FOR_USER'"],
  ["a stopped conversation", "killed = 1"],
  ["a child conversation", "nesting_depth = 1"],
  ["a CLI conversation", "app_data_dir = 'antigravity-cli'"],
])("makes no offer for %s, with or without background work", async (_name, change) => {
  db.exec(`update conversation_summaries set ${change}`);
  const poll = broker.poll(undefined, 20);
  expect(canWakeAgy(check())).toBe(false);
  expect(await sender()(CHAT, 7)).toBe("unavailable");
  db.exec("update conversation_summaries set not_fully_idle = 0");
  expect(canWakeAgy(check())).toBe(false);
  expect(await poll).toBeNull();
});
