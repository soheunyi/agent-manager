// To-dos and experiment logs are gone from the app. Rows that an earlier release stored stay until their project or agent is deleted.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A registry with rows as the earlier release wrote them, closed and opened again. */
function earlierRegistry() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-retired-"));
  dirs.push(dir);
  const file = path.join(dir, "registry.db");
  const before = new Registry(file);
  const ws = before.createWorkstream("Old project").id, other = before.createWorkstream("Other project").id;
  const idea = before.addIdea(ws, "Old agent", "", "user", false).id;
  const db = before.getDatabase();
  const todo = db.prepare("insert into todos (id, workstream_id, owner_id, owner_kind, body, created_at, updated_at) values (?, ?, ?, ?, ?, 1, 1)");
  todo.run("of-project", ws, ws, "workstream", "Keep me");
  todo.run("of-agent", ws, idea, "idea", "Keep me too");
  todo.run("elsewhere", other, other, "workstream", "Other");
  const undo = db.prepare("insert into workspace_undo (workstream_id, action, payload, created_at) values (?, 'create', ?, 1)");
  undo.run(ws, JSON.stringify({ restore: [], removeIds: ["of-agent"] }));
  undo.run(ws, JSON.stringify({ restore: [], removeIds: ["of-project", "of-agent"] }));
  db.prepare("insert into experiment_log_sources values ('log', ?, ?, 'local', 'runs', 'train.log', 'text', 'Run', 1, 1, 'user')").run(ws, idea);
  before.close();
  const registry = new Registry(file), rows = (sql: string) => registry.getDatabase().prepare(sql).all() as Record<string, unknown>[];
  return {
    registry, ws, idea,
    todos: () => rows("select id from todos order by id").map((r) => r.id),
    undone: () => rows("select payload from workspace_undo order by seq").map((r) => (JSON.parse(r.payload as string) as { removeIds: string[] }).removeIds),
    logs: () => rows("select source_id, idea_id from experiment_log_sources").map((r) => [r.source_id, r.idea_id]),
  };
}

describe("rows of removed features", () => {
  it("stay when the registry is opened again", () => {
    const { registry, idea, todos, undone, logs } = earlierRegistry();
    expect(todos()).toEqual(["elsewhere", "of-agent", "of-project"]);
    expect(undone()).toEqual([["of-agent"], ["of-project", "of-agent"]]);
    expect(logs()).toEqual([["log", idea]]);
    registry.close();
  });

  it("leave with their agent, and a log of the project stays without it", () => {
    const { registry, idea, todos, undone, logs } = earlierRegistry();
    registry.deleteIdea(idea);
    expect(todos()).toEqual(["elsewhere", "of-project"]);
    expect(undone()).toEqual([["of-project"]]);
    expect(logs()).toEqual([["log", null]]);
    registry.close();
  });

  it("leave with their project, and those of another project stay", () => {
    const { registry, ws, todos, undone, logs } = earlierRegistry();
    registry.deleteWorkstream(ws);
    expect(todos()).toEqual(["elsewhere"]);
    expect(undone()).toEqual([]);
    expect(logs()).toEqual([]);
    registry.close();
  });
});
