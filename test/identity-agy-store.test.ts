import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys } from "../server/snapshot.ts";
import { createAgyCliReader, enrichAgyCliViews } from "../server/sources/agyCli.ts";
import { herdrView } from "./helpers.ts";

const temps: string[] = [];

function makeAgyStore(rows: {
  id: string;
  title?: string;
  uris?: string[];
  modified?: string;
  lastUserInput?: string;
  luis?: number;
  hasAnnotation?: boolean;
}[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-agy-store-"));
  temps.push(dir);
  const dbPath = path.join(dir, "conversation_summaries.db");
  const annDir = path.join(dir, "annotations");
  fs.mkdirSync(annDir, { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    create table conversation_summaries (
      conversation_id text primary key,
      title text not null default '',
      workspace_uris text not null default '[]',
      last_modified_time text not null default '0001-01-01 00:00:00+00:00',
      last_user_input_time text not null default '0001-01-01 00:00:00+00:00',
      last_user_input_step_index integer not null default -1,
      source text not null default '',
      killed integer not null default 0
    )
  `);
  const ins = db.prepare(
    `insert into conversation_summaries
      (conversation_id, title, workspace_uris, last_modified_time, last_user_input_time, last_user_input_step_index)
     values (?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    const urisJson = JSON.stringify((r.uris ?? []).map((p) => pathToFileURL(p).href));
    ins.run(
      r.id,
      r.title ?? "",
      urisJson,
      r.modified ?? "0001-01-01 00:00:00+00:00",
      r.lastUserInput ?? "0001-01-01 00:00:00+00:00",
      r.luis ?? -1,
    );
    if (r.hasAnnotation) {
      fs.writeFileSync(path.join(annDir, `${r.id}.pbtxt`), `title:"${r.title ?? ""}"\n`);
    }
  }
  db.close();
  return { dir, dbPath, annDir };
}

afterEach(() => {
  while (temps.length > 0) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("identity Step 2: Rule 2 agy-cli store verification vs flicker", () => {
  const projDir = "/tmp/am-proj-a";
  const tmpDir = "/private/var/folders/xh/temp/T";
  const T0 = Date.parse("2026-12-04T20:00:00Z");

  it("rejects agy -p in os.tmpdir() and in the same pane cwd (both existing and initial temp pane)", () => {
    const { dbPath, annDir } = makeAgyStore([
      { id: "real-1", title: "Real Session", uris: [projDir], modified: "2026-12-04T20:00:10Z", luis: 2, hasAnnotation: true },
      { id: "agy-p-tmp", title: "", uris: [tmpDir], modified: "2026-12-04T20:01:00Z", luis: -1 },
      { id: "agy-p-same-cwd", title: "", uris: [projDir], modified: "2026-12-04T20:02:00Z", luis: -1 },
    ]);
    const reader = createAgyCliReader(dbPath, 0, () => undefined, annDir);
    const reg = new Registry(":memory:");

    // Pane w8:p8 starts with real-1.
    const v1 = { ...herdrView("w8:p8", "agy", "real-1"), projects: [projDir] };
    const r1 = reg.reconcile([v1], T0, true, { verifyAgySession: (i) => reader.verify(i, T0) });
    expect(r1.get(v1.key)!.agent_session).toBe("real-1");

    // Flicker to agy-p in tmpdir -> rejected, keeps real-1.
    const v2 = { ...herdrView("w8:p8", "agy", "agy-p-tmp"), projects: [projDir] };
    const r2 = reg.reconcile([v2], T0 + 10_000, true, { verifyAgySession: (i) => reader.verify(i, T0 + 10_000) });
    expect(r2.get(v2.key)!.id).toBe(r1.get(v1.key)!.id);
    expect(r2.get(v2.key)!.agent_session).toBe("real-1");

    // Flicker to agy-p in the SAME projDir -> rejected (no title, no .pbtxt, luis = -1).
    const v3 = { ...herdrView("w8:p8", "agy", "agy-p-same-cwd"), projects: [projDir] };
    const r3 = reg.reconcile([v3], T0 + 20_000, true, { verifyAgySession: (i) => reader.verify(i, T0 + 20_000) });
    expect(r3.get(v3.key)!.id).toBe(r1.get(v1.key)!.id);
    expect(r3.get(v3.key)!.agent_session).toBe("real-1");

    // Brand-new pane w8:p9 reporting agy-p-tmp or agy-p-same-cwd -> rejected to pane:w8:p9, never leaks into title enrichment.
    const pNew = { ...herdrView("w8:p9", "agy", "agy-p-same-cwd"), title: "agy", projects: [projDir] };
    const r4 = reg.reconcile([v1, pNew], T0 + 30_000, true, { verifyAgySession: (i) => reader.verify(i, T0 + 30_000) });
    const fin = finalizeKeys([v1, pNew], r4);
    const enriched = enrichAgyCliViews(applyRegistry(fin.views, fin.rows), fin.rows, (ids) => reader.read(ids, T0 + 30_000));
    expect(enriched[1]?.key).toBe("pane:w8:p9");
    expect(enriched[1]?.sessionUnknown).toBe(true);
    expect(enriched[1]?.title).toBe("agy");
  });

  it("rejects flicker to an older interactive chat in the same cwd, but accepts real /new and /resume", () => {
    const { dir, dbPath, annDir } = makeAgyStore([
      { id: "cur-1", title: "Current Chat", uris: [projDir], modified: "2026-12-04T20:00:30Z", luis: 4, hasAnnotation: true },
      { id: "old-same-dir", title: "Yesterday Chat", uris: [projDir], modified: "2026-12-04T18:00:00Z", luis: 10, hasAnnotation: true },
    ]);
    const reader = createAgyCliReader(dbPath, 0, () => undefined, annDir);
    const reg = new Registry(":memory:");

    // Also create a real stopped row for old-same-dir to test /resume revival.
    const oldStoppedView = { ...herdrView("w8:p1", "agy", "old-same-dir"), projects: [projDir] };
    const oldId = reg.reconcile([oldStoppedView], T0 - 100_000, true).get(oldStoppedView.key)!.id;
    reg.reconcile([], T0 - 50_000, true);

    const vCur = { ...herdrView("w8:p8", "agy", "cur-1"), projects: [projDir] };
    const rCur = reg.reconcile([vCur], T0, true, { verifyAgySession: (i) => reader.verify(i, T0) });
    const curId = rCur.get(vCur.key)!.id;

    // Flicker to old-same-dir (modified <= baseline) -> rejected!
    const vFlicker = { ...herdrView("w8:p8", "agy", "old-same-dir"), projects: [projDir] };
    const rFlicker = reg.reconcile([vFlicker], T0 + 5000, true, { verifyAgySession: (i) => reader.verify(i, T0 + 5000) });
    expect(rFlicker.get(vFlicker.key)!.id).toBe(curId);
    expect(rFlicker.get(vFlicker.key)!.agent_session).toBe("cur-1");

    // User runs /resume on old-same-dir and sends a turn -> modified updates past baseline -> accepted & revives oldId!
    const db = new DatabaseSync(dbPath);
    db.prepare("update conversation_summaries set last_modified_time = ? where conversation_id = ?").run(
      "2026-12-04T20:05:00Z",
      "old-same-dir",
    );
    db.close();
    const rResumed = reg.reconcile([vFlicker], T0 + 10_000, true, { verifyAgySession: (i) => reader.verify(i, T0 + 10_000) });
    expect(rResumed.get(vFlicker.key)!.id).toBe(oldId);
    expect(reg.get(curId)?.ended_at).toBe(T0 + 10_000);

    // User runs /new in same pane -> new-2 appears in store with annotation and newer timestamp -> accepted!
    const db2 = new DatabaseSync(dbPath);
    db2
      .prepare(
        "insert into conversation_summaries (conversation_id, title, workspace_uris, last_modified_time, last_user_input_step_index) values (?, ?, ?, ?, ?)",
      )
      .run("new-2", "Fresh Task", JSON.stringify([pathToFileURL(projDir).href]), "2026-12-04T20:10:00Z", -1);
    db2.close();
    fs.writeFileSync(path.join(annDir, "new-2.pbtxt"), 'title:"Fresh Task"\n');

    const vNew = { ...herdrView("w8:p8", "agy", "new-2"), projects: [projDir] };
    const rNew = reg.reconcile([vNew], T0 + 20_000, true, { verifyAgySession: (i) => reader.verify(i, T0 + 20_000) });
    expect(rNew.get(vNew.key)!.id).not.toBe(oldId);
    expect(rNew.get(vNew.key)!.agent_session).toBe("new-2");
    expect(reg.get(oldId)?.ended_at).toBe(T0 + 20_000);
    expect(fs.existsSync(path.join(dir, "conversation_summaries.db-wal"))).toBe(false);
  });

  it("D2: accepts first session optimistically when store DB is missing or row is not yet flushed, then protects it with Rule 2", () => {
    const missingDir = fs.mkdtempSync(path.join(os.tmpdir(), "am-agy-missing-"));
    temps.push(missingDir);
    const reader = createAgyCliReader(path.join(missingDir, "conversation_summaries.db"), 0, () => undefined);
    const reg = new Registry(":memory:");

    // Pane starts session-less -> pane:w6:pG.
    const t0View = { ...herdrView("w6:pG", "agy", null), projects: [projDir] };
    const r0 = reg.reconcile([t0View], T0, true, { verifyAgySession: (i) => reader.verify(i, T0) });
    const rowId = r0.get(t0View.key)!.id;
    expect(r0.get(t0View.key)!.agent_session).toBeNull();

    // First session arrives while DB is missing (unverified) -> D2 accepts optimistically!
    const t1View = { ...herdrView("w6:pG", "agy", "first-s1"), projects: [projDir] };
    const r1 = reg.reconcile([t1View], T0 + 1000, true, { verifyAgySession: (i) => reader.verify(i, T0 + 1000) });
    expect(r1.get(t1View.key)!.id).toBe(rowId);
    expect(r1.get(t1View.key)!.agent_session).toBe("first-s1");

    // Subsequent change while DB is still missing (unverified) -> fails closed, retains first-s1!
    const t2View = { ...herdrView("w6:pG", "agy", "flicker-s2"), projects: [projDir] };
    const r2 = reg.reconcile([t2View], T0 + 2000, true, { verifyAgySession: (i) => reader.verify(i, T0 + 2000) });
    expect(r2.get(t2View.key)!.id).toBe(rowId);
    expect(r2.get(t2View.key)!.agent_session).toBe("first-s1");
  });

  it("prevents pane stealing and ambiguous multi-pane switching in the same cwd", () => {
    const { dbPath, annDir } = makeAgyStore([
      { id: "s1", title: "Pane A", uris: [projDir], modified: "2026-12-04T20:00:10Z", hasAnnotation: true },
      { id: "s2", title: "Pane B", uris: [projDir], modified: "2026-12-04T20:01:00Z", hasAnnotation: true },
      { id: "s3", title: "Brand New", uris: [projDir], modified: "2026-12-04T20:02:00Z", hasAnnotation: true },
    ]);
    const reader = createAgyCliReader(dbPath, 0, () => undefined, annDir);
    const reg = new Registry(":memory:");

    const a = { ...herdrView("w8:p4", "agy", "s1"), projects: [projDir] };
    const b = { ...herdrView("w8:p6", "agy", "s2"), projects: [projDir] };
    const r1 = reg.reconcile([a, b], T0, true, { verifyAgySession: (i) => reader.verify(i, T0) });
    const idA = r1.get(a.key)!.id;
    const idB = r1.get(b.key)!.id;

    // Even though s2 is newer than s1, pane B already owns s2 (rank 3) so pane A flickering to s2 cannot steal it.
    const aFlickersToB = { ...herdrView("w8:p4", "agy", "s2"), projects: [projDir] };
    const r2 = reg.reconcile([aFlickersToB, b], T0 + 5000, true, { verifyAgySession: (i) => reader.verify(i, T0 + 5000) });
    expect(r2.get(aFlickersToB.key)!.id).toBe(idA);
    expect(r2.get(aFlickersToB.key)!.agent_session).toBe("s1");
    expect(r2.get(b.key)!.id).toBe(idB);
    expect(r2.get(b.key)!.agent_session).toBe("s2");

    // Both existing panes simultaneously report s3 -> ambiguous, neither switches!
    const aBoth = { ...herdrView("w8:p4", "agy", "s3"), projects: [projDir] };
    const bBoth = { ...herdrView("w8:p6", "agy", "s3"), projects: [projDir] };
    const r3 = reg.reconcile([aBoth, bBoth], T0 + 10_000, true, { verifyAgySession: (i) => reader.verify(i, T0 + 10_000) });
    expect(r3.get(aBoth.key)!.agent_session).toBe("s1");
    expect(r3.get(bBoth.key)!.agent_session).toBe("s2");
  });
});
