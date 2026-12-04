import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { applyRegistry, Registry } from "../server/registry.ts";
import { AGY_CLI_CACHE_TTL_MS, createAgyCliReader, enrichAgyCliViews, parseAgyCliTimestamp } from "../server/sources/agyCli.ts";
import { herdrView } from "./helpers.ts";

const temps: string[] = [];

function makeTempDb(setup?: (db: DatabaseSync) => void): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-agy-cli-"));
  temps.push(dir);
  const dbPath = path.join(dir, "conversation_summaries.db");
  const db = new DatabaseSync(dbPath);
  db.exec(
    "create table conversation_summaries (conversation_id text primary key, title text, last_modified_time text, source text, killed integer default 0)",
  );
  setup?.(db);
  db.close();
  return dbPath;
}

afterEach(() => {
  while (temps.length > 0) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("agy-cli conversation title & activity enrichment (Step 1)", () => {
  it("enriches live herdr agy views without creating DB sidecar files", () => {
    const sid = "b6323ee2-0743-4513-b78e-b959dabb59ec";
    const dbPath = makeTempDb((db) => {
      db.prepare("insert into conversation_summaries (conversation_id, title, last_modified_time) values (?, ?, ?)").run(
        sid,
        "Paper Framing Project Discussion",
        "2026-12-04 21:55:37.090794+00:00",
      );
    });
    const reader = createAgyCliReader(dbPath);
    const reg = new Registry(":memory:");
    const agyPane = { ...herdrView("w6:pK", "agy", sid), title: "agy" };
    const claudePane = { ...herdrView("w6:p1", "claude", sid), title: "claude-pane" };
    const rows = reg.reconcile([agyPane, claudePane], 1000, true);
    const applied = applyRegistry([agyPane, claudePane], rows);

    const enriched = enrichAgyCliViews(applied, rows, (ids) => reader.read(ids, 1000));
    expect(enriched[0]?.title).toBe("Paper Framing Project Discussion");
    expect(enriched[0]?.lastActivityAt).toBe(Date.parse("2026-12-04 21:55:37.090794+00:00"));
    expect(enriched[0]?.key).toBe("herdr:w6:pK");
    // Non-agy herdr pane stays untouched.
    expect(enriched[1]?.title).toBe("claude-pane");
    expect(enriched[1]?.lastActivityAt).toBeNull();
    // Read-only immutable open must not create WAL/SHM sidecars.
    expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
    expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);
  });

  it("ignores blank titles, parses timestamps defensively, and falls back on missing IDs or DB errors (logging once)", () => {
    const missingDir = fs.mkdtempSync(path.join(os.tmpdir(), "am-agy-missing-"));
    temps.push(missingDir);
    const missingDb = path.join(missingDir, "conversation_summaries.db");

    const logs: string[] = [];
    const reader = createAgyCliReader(missingDb, AGY_CLI_CACHE_TTL_MS, (m) => logs.push(m));
    const reg = new Registry(":memory:");
    const pane = { ...herdrView("w6:pK", "agy", "s-blank"), title: "agy-pane" };
    const rows = reg.reconcile([pane], 1000, true);
    const applied = applyRegistry([pane], rows);

    // Missing DB: preserves pane title & null activity, caches failure for 5s, logs once.
    const r1 = enrichAgyCliViews(applied, rows, (ids) => reader.read(ids, 1000));
    const r2 = enrichAgyCliViews(applied, rows, (ids) => reader.read(ids, 2000));
    const r3 = enrichAgyCliViews(applied, rows, (ids) => reader.read(ids, 7000));
    expect(r1[0]?.title).toBe("agy-pane");
    expect(r1[0]?.lastActivityAt).toBeNull();
    expect(r2[0]?.title).toBe("agy-pane");
    expect(r3[0]?.title).toBe("agy-pane");
    expect(logs).toHaveLength(1);

    // Blank title & bad timestamp in DB: preserves pane title & null activity.
    const dbPath = makeTempDb((db) => {
      db.prepare("insert into conversation_summaries (conversation_id, title, last_modified_time) values (?, ?, ?)").run(
        "s-blank",
        "   ",
        "not-a-date",
      );
    });
    const reader2 = createAgyCliReader(dbPath);
    const r4 = enrichAgyCliViews(applied, rows, (ids) => reader2.read(ids, 1000));
    expect(r4[0]?.title).toBe("agy-pane");
    expect(r4[0]?.lastActivityAt).toBeNull();
    expect(parseAgyCliTimestamp("  ")).toBeNull();
    expect(parseAgyCliTimestamp(1700000000000)).toBe(1700000000000);
  });

  it("caches successes for 5 seconds before re-reading the DB", () => {
    const dbPath = makeTempDb((db) => {
      db.prepare("insert into conversation_summaries (conversation_id, title, last_modified_time) values (?, ?, ?)").run(
        "s1",
        "Initial Title",
        "2026-12-04T20:00:00Z",
      );
    });
    const reader = createAgyCliReader(dbPath, 5000);
    expect(reader.read(["s1"], 1000).get("s1")?.title).toBe("Initial Title");

    // Mutate DB while inside the 5s cache window.
    const db = new DatabaseSync(dbPath);
    db.prepare("update conversation_summaries set title = ? where conversation_id = ?").run("Updated Title", "s1");
    db.close();

    // Still cached at +4999ms.
    expect(reader.read(["s1"], 5999).get("s1")?.title).toBe("Initial Title");
    // Re-reads at +5000ms.
    expect(reader.read(["s1"], 6000).get("s1")?.title).toBe("Updated Title");
  });

  it("uses the session retained by matchHerdr when herdr flickers to a different session ID", () => {
    const keptId = "b6323ee2-0743-4513-b78e-b959dabb59ec";
    const flickerId = "ffffffff-0000-0000-0000-000000000001";
    const dbPath = makeTempDb((db) => {
      const ins = db.prepare("insert into conversation_summaries (conversation_id, title, last_modified_time) values (?, ?, ?)");
      ins.run(keptId, "Paper Framing Project Discussion", "2026-12-04T21:55:37Z");
      ins.run(flickerId, "Wrong Flicker Title", "2026-12-04T21:56:00Z");
    });

    const reader = createAgyCliReader(dbPath);
    const reg = new Registry(":memory:");

    // Tick 1: pane w6:pK starts with keptId.
    const t1Raw = [{ ...herdrView("w6:pK", "agy", keptId), title: "agy" }];
    const rows1 = reg.reconcile(t1Raw, 1000, true);
    const view1 = enrichAgyCliViews(applyRegistry(t1Raw, rows1), rows1, (ids) => reader.read(ids, 1000));
    expect(view1[0]?.title).toBe("Paper Framing Project Discussion");

    // Tick 2: herdr flickers and reports flickerId on the same live pane w6:pK.
    const t2Raw = [{ ...herdrView("w6:pK", "agy", flickerId), title: "agy" }];
    const rows2 = reg.reconcile(t2Raw, 6000, true);
    expect(rows2.get("herdr:w6:pK")?.agent_session).toBe(keptId);

    const view2 = enrichAgyCliViews(applyRegistry(t2Raw, rows2), rows2, (ids) => reader.read(ids, 6000));
    expect(view2[0]?.title).toBe("Paper Framing Project Discussion");
  });
});
