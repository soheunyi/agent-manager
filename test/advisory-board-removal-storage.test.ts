import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { herdrView } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function seedLegacyBoardTables(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      pragma foreign_keys = on;
      create table if not exists boards (
        id            text primary key,
        workstream_id text not null unique,
        created_at    integer not null,
        updated_at    integer not null
      );
      create table if not exists seats (
        id                   text primary key,
        board_id             text not null references boards(id) on delete cascade,
        name                 text not null,
        label                text not null,
        role_text            text not null default '',
        kind                 text not null,
        model                text,
        pane_id              text,
        agent_id             text,
        position             integer not null default 0,
        active               integer not null default 1,
        created_at           integer not null,
        updated_at           integer not null
      );
      create table if not exists topics (
        id              text primary key,
        board_id        text not null references boards(id) on delete cascade,
        title           text not null,
        mode            text not null default 'open',
        flow_state      text not null default 'waiting_user',
        created_at      integer not null,
        updated_at      integer not null
      );
      create table if not exists board_rounds (
        id                 text primary key,
        board_id           text not null references boards(id) on delete cascade,
        topic_id           text not null references topics(id) on delete cascade,
        mode               text not null,
        trigger_message_id text not null,
        status             text not null,
        turn_count         integer not null default 0,
        created_at         integer not null
      );
      create table if not exists board_requests (
        id                text primary key,
        board_id          text not null references boards(id) on delete cascade,
        topic_id          text not null references topics(id) on delete cascade,
        round_id          text not null references board_rounds(id) on delete cascade,
        seat_id           text not null references seats(id) on delete cascade,
        mode              text not null,
        prompt_message_id text not null,
        status            text not null,
        prompted_at       integer not null
      );
      create table if not exists board_messages (
        id           text primary key,
        board_id     text not null references boards(id) on delete cascade,
        topic_id     text not null references topics(id) on delete cascade,
        speaker_type text not null,
        text         text not null,
        kind         text not null,
        created_at   integer not null
      );
      create table if not exists thoughts (
        id         text primary key,
        board_id   text not null references boards(id) on delete cascade,
        topic_id   text not null references topics(id) on delete cascade,
        seat_id    text not null references seats(id) on delete cascade,
        text       text not null,
        urge       integer not null,
        created_at integer not null
      );
      create table if not exists board_outbox_receipts (
        board_id     text not null references boards(id) on delete cascade,
        filename     text not null,
        kind         text not null,
        processed_at integer not null,
        primary key (board_id, filename)
      );
    `);

    db.prepare("insert into boards (id, workstream_id, created_at, updated_at) values (?, ?, ?, ?)").run(
      "board-1",
      "ws-legacy",
      T0,
      T0,
    );
    db.prepare(
      "insert into seats (id, board_id, name, label, role_text, kind, agent_id, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("seat-1", "board-1", "skeptic", "Skeptic", "Challenge assumptions", "claude", "agent-legacy", T0, T0);
    db.prepare("insert into topics (id, board_id, title, created_at, updated_at) values (?, ?, ?, ?, ?)").run(
      "topic-1",
      "board-1",
      "Architecture Review",
      T0,
      T0,
    );
    db.prepare(
      "insert into board_rounds (id, board_id, topic_id, mode, trigger_message_id, status, created_at) values (?, ?, ?, ?, ?, ?, ?)",
    ).run("round-1", "board-1", "topic-1", "open", "msg-1", "completed", T0);
    db.prepare(
      "insert into board_requests (id, board_id, topic_id, round_id, seat_id, mode, prompt_message_id, status, prompted_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("req-1", "board-1", "topic-1", "round-1", "seat-1", "open", "msg-1", "answered", T0);
    db.prepare(
      "insert into board_messages (id, board_id, topic_id, speaker_type, text, kind, created_at) values (?, ?, ?, ?, ?, ?, ?)",
    ).run("msg-1", "board-1", "topic-1", "user", "Preserved historical discussion", "say", T0);
    db.prepare(
      "insert into thoughts (id, board_id, topic_id, seat_id, text, urge, created_at) values (?, ?, ?, ?, ?, ?, ?)",
    ).run("thought-1", "board-1", "topic-1", "seat-1", "Worth checking storage preservation", 4, T0);
    db.prepare(
      "insert into board_outbox_receipts (board_id, filename, kind, processed_at) values (?, ?, ?, ?)",
    ).run("board-1", "001.txt", "reply", T0);
  } finally {
    db.close();
  }
}

describe("Advisory Board removal preserves legacy SQLite board tables", () => {
  it("opens an existing registry with legacy board tables, performs normal operations, and leaves board rows untouched", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-board-preserve-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "registry.db");

    // Create a normal registry first, then seed legacy board tables into the same SQLite DB.
    const init = new Registry(dbPath);
    const main = herdrView("w1:p1", "claude", "sess-main");
    const rows = init.reconcile([main], T0, true);
    const mainId = rows.get(main.key)!.id;
    const ws = init.createWorkstream("Preserved WS", mainId, T0);
    init.close();

    seedLegacyBoardTables(dbPath);
    // Point legacy board row at the real workstream ID so workstream deletion also proves non-interference.
    const patchDb = new DatabaseSync(dbPath);
    try {
      patchDb.prepare("update boards set workstream_id = ? where id = ?").run(ws.id, "board-1");
      patchDb.prepare("update seats set agent_id = ? where id = ?").run(mainId, "seat-1");
    } finally {
      patchDb.close();
    }

    // Reopen with the post-removal Registry and run normal operations (reconcile, create/delete workstream).
    const reg = new Registry(dbPath);
    try {
      const next = herdrView("w1:p2", "codex", "sess-next");
      const nextRows = reg.reconcile([main, next], T0 + 1000, true);
      const nextId = nextRows.get(next.key)!.id;
      const ws2 = reg.createWorkstream("Second WS", nextId, T0 + 1000);
      reg.addIdea(ws2.id, "Keep running", "Normal idea", "user", false, T0 + 1000);

      // Deleting the workstream whose ID is referenced by legacy boards.workstream_id must succeed
      // and must not drop or delete the preserved legacy board data.
      reg.deleteWorkstream(ws.id);
      expect(reg.getWorkstream(ws.id)).toBeUndefined();
      expect(reg.getWorkstream(ws2.id)?.name).toBe("Second WS");
    } finally {
      reg.close();
    }

    // Verify every legacy board table and row survived intact.
    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const legacyTables = [
        "boards",
        "seats",
        "topics",
        "board_rounds",
        "board_requests",
        "board_messages",
        "thoughts",
        "board_outbox_receipts",
      ];
      for (const table of legacyTables) {
        const count = checkDb.prepare(`select count(*) as cnt from ${table}`).get() as { cnt: number };
        expect(count.cnt, `legacy table ${table} should retain its row`).toBe(1);
      }
      const msg = checkDb.prepare("select text from board_messages where id = ?").get("msg-1") as { text: string };
      expect(msg.text).toBe("Preserved historical discussion");
    } finally {
      checkDb.close();
    }
  });
});
