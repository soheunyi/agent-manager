import { expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { migrateMemory, rehearseMachineIndexes, reverseMemory } from "../scripts/check-machine-migration.ts";

it("keeps the workstream, coordinator, worker, parent and message links across a machine-index rehearsal", () => {
  const registry = new Registry(":memory:");
  const db = registry.getDatabase();
  try {
    db.exec(`
      INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at) VALUES
        ('main','codex-app','codex',NULL,NULL,NULL,'main-chat',1,2),
        ('thread','codex-app','codex',NULL,NULL,NULL,'idea-chat',1,2),
        ('coord','herdr','codex','codex','session-1','w1:p1',NULL,1,2),
        ('worker','herdr','claude','claude','session-2','w1:p2',NULL,1,2);
      UPDATE agents SET parent_id='coord' WHERE id='worker';
      INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome) VALUES
        ('thread','coord','request',2,'am','queued'),
        ('coord','worker','task',3,'am','submitted');
    `);
    const ws = registry.createWorkstream("Fixture", "main", 3);
    registry.setCoordinator(ws.id, "coord");
    const idea = registry.addIdea(ws.id, "Work", "", "user", false, 4);
    registry.setAgentIdea("thread", idea.id, "user", 4);
    registry.setAgentIdea("worker", idea.id, "coord", 5, "implementation");
    db.prepare(`INSERT INTO dispatch_workers(agent_id,workstream_id,task,label,started_at,last_task_at)
      VALUES ('worker',?,'task','implementation',5,5)`).run(ws.id);

    const data = () => ["agents", "workstreams", "workstream_threads", "ideas", "agent_ideas",
      "dispatch_workers", "messages", "sqlite_sequence"].map(table =>
      db.prepare("SELECT * FROM " + table + " ORDER BY rowid").all());
    const schema = () => db.prepare("SELECT * FROM sqlite_master ORDER BY rowid").all();
    const before = data(), originalSchema = schema();
    expect(migrateMemory(db, "laptop")).toBe(4);
    const mapped = schema();
    expect(rehearseMachineIndexes(db)).toHaveLength(4);
    expect(schema()).toEqual(mapped);
    expect(data()).toEqual(before);
    const links = db.prepare(`SELECT f.global_key AS sender,t.global_key AS recipient FROM messages m
      JOIN hub_agent_keys f ON m.from_agent_id=f.agent_id
      JOIN hub_agent_keys t ON m.to_agent_id=t.agent_id ORDER BY m.id`).all();
    expect(links).toEqual([
      { sender: "machine:laptop:codex-app:idea-chat", recipient: "machine:laptop:codex:session-1" },
      { sender: "machine:laptop:codex:session-1", recipient: "machine:laptop:claude:session-2" },
    ]);
    reverseMemory(db);
    expect(schema()).toEqual(originalSchema);
    expect(data()).toEqual(before);
    expect(registry.getWorkstream(ws.id)).toMatchObject({ main_agent_id: "main", coordinator_id: "coord" });
    expect(registry.workstreamOf("thread")).toBe(ws.id);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  } finally {
    registry.close();
  }
});
