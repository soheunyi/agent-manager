// Followed sessions stay visible past the age limit (AM_MAX_AGE_HOURS); unfollowed ones do not.
// All fixtures are temporary files; no real app data is read.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { readClaudeAppSessions } from "../server/sources/claudeApp.ts";
import { readClaudeSubagents, subagentSessionIds } from "../server/sources/claudeSubagents.ts";
import { openTarget } from "../server/open.ts";
import { readCodexAppThreads } from "../server/sources/codexApp.ts";
import { readAgyAppConversations } from "../server/sources/agyApp.ts";
import { Registry } from "../server/registry.ts";
import { unavailableFollowed } from "../server/followed.ts";
import { view } from "./helpers.ts";

const NOW = 1_800_000_000_000;
const DAY = 24 * 3600 * 1000;
const MAX_AGE = DAY;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "am-followed-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("Claude app reader", () => {
  const dir = path.join(tmp, "claude", "acct", "org");
  fs.mkdirSync(dir, { recursive: true });
  const write = (id: string, last: number, extra: object = {}) =>
    fs.writeFileSync(
      path.join(dir, `${id}.json`),
      JSON.stringify({ sessionId: id, cwd: "/p", title: id, lastActivityAt: last, ...extra }),
    );
  write("local_old_followed", NOW - 10 * DAY);
  write("local_old_other", NOW - 10 * DAY);
  write("local_new", NOW - 1000);
  write("local_archived_followed", NOW - 10 * DAY, { isArchived: true });

  it("keeps a followed session past the age limit and nothing else old", async () => {
    const keep = new Set(["local_old_followed", "local_archived_followed"]);
    const views = await readClaudeAppSessions(NOW, MAX_AGE, path.join(tmp, "claude"), keep);
    expect(views.map((v) => v.app!.id).sort()).toEqual(["local_new", "local_old_followed"]);
    expect(views.find((v) => v.app!.id === "local_old_followed")!.status).toBe("recent");
  });

  it("is unchanged without a keep set", async () => {
    const views = await readClaudeAppSessions(NOW, MAX_AGE, path.join(tmp, "claude"));
    expect(views.map((v) => v.app!.id)).toEqual(["local_new"]);
  });
});

describe("Codex app reader", () => {
  const file = path.join(tmp, "codex.sqlite");
  const db = new DatabaseSync(file);
  db.exec(`
    create table threads (id text, cwd text, title text, name text, model text, updated_at_ms integer,
      updated_at integer, agent_nickname text, source text, archived integer, thread_source text, originator text);
    create table thread_spawn_edges (parent_thread_id text, child_thread_id text, status text);
  `);
  const thread = db.prepare("insert into threads values (?, '/p', ?, null, null, ?, null, null, null, ?, ?, 'Codex Desktop')");
  thread.run("old-root", "Old followed root", NOW - 10 * DAY, 0, "user");
  thread.run("old-other", "Old unfollowed root", NOW - 10 * DAY, 0, "user");
  thread.run("old-child-open", "Open worker", NOW - 9 * DAY, 0, "subagent");
  thread.run("old-child-closed", "Finished worker", NOW - 9 * DAY, 0, "subagent");
  thread.run("old-sub-followed", "Followed subagent", NOW - 9 * DAY, 0, "subagent");
  thread.run("archived", "Archived followed", NOW - 10 * DAY, 1, "user");
  const edge = db.prepare("insert into thread_spawn_edges values (?, ?, ?)");
  edge.run("old-root", "old-child-open", "open");
  edge.run("old-root", "old-child-closed", "closed");
  edge.run("old-other", "old-sub-followed", "closed");
  db.close();

  it("keeps followed threads (root or subagent) and the open workers of a followed root", () => {
    const keep = new Set(["old-root", "old-sub-followed", "archived"]);
    const views = readCodexAppThreads(NOW, MAX_AGE, file, keep);
    const byId = new Map(views.map((v) => [v.app!.id, v]));
    expect([...byId.keys()].sort()).toEqual(["old-child-open", "old-root", "old-sub-followed"]);
    expect(byId.get("old-child-open")!.parentKey).toBe("codex-app:old-root");
    // Its parent is not shown; applyRegistry later drops the link and the thread shows at the top level.
    expect(byId.get("old-sub-followed")!.parentKey).toBe("codex-app:old-other");
  });

  it("shows nothing old without a keep set", () => {
    expect(readCodexAppThreads(NOW, MAX_AGE, file)).toEqual([]);
  });
});

describe("Antigravity reader", () => {
  const file = path.join(tmp, "agy.db");
  const db = new DatabaseSync(file);
  db.exec(`create table conversation_summaries (conversation_id text, title text, status text, source text,
    workspace_uris text, last_modified_time text, killed integer, parent_conversation_id text, agent_name text)`);
  const row = db.prepare("insert into conversation_summaries values (?, ?, 'CASCADE_RUN_STATUS_IDLE', 'X', '[]', ?, ?, ?, null)");
  const old = new Date(NOW - 10 * DAY).toISOString();
  row.run("root-followed", "Followed root", old, 0, null);
  row.run("root-other", "Other root", old, 0, null);
  row.run("child-followed", "Followed child", old, 0, "root-other");
  row.run("killed-followed", "Killed", old, 1, null);
  db.close();

  it("keeps followed conversations, including a child of a stale root", () => {
    const keep = new Set(["root-followed", "child-followed", "killed-followed"]);
    const ids = readAgyAppConversations(NOW, MAX_AGE, file, keep).map((v) => v.app!.id).sort();
    expect(ids).toEqual(["child-followed", "root-followed"]);
  });

  it("shows nothing old without a keep set", () => {
    expect(readAgyAppConversations(NOW, MAX_AGE, file)).toEqual([]);
  });
});

describe("Registry follow rows", () => {
  it("adds the title column to a follows table from before, keeping its rows", () => {
    const file = path.join(tmp, "old-registry.db");
    const reg0 = new Registry(file);
    const id = reg0.reconcile([view({ key: "claude-app:local_a" })], NOW, true).get("claude-app:local_a")!.id;
    reg0.close();
    // Recreate follows without the title column, as the first Following build created it.
    const raw = new DatabaseSync(file);
    raw.exec("drop table follows; create table follows (agent_id text primary key, followed_at integer not null)");
    raw.prepare("insert into follows values (?, ?)").run(id, NOW);
    raw.close();

    const reg = new Registry(file);
    expect(reg.followedRows()).toEqual([
      { id, source: "claude-app", kind: "claude", external_id: "local_a", ended_at: null, title: null },
    ]);
    expect(reg.followedExternalIds()).toEqual(new Map([["claude-app", new Set(["local_a"])]]));
    reg.rememberFollowedTitles([{ id, title: "Theory thread", followed: true }]);
    expect(reg.followedRows()[0]!.title).toBe("Theory thread");
    reg.close();
  });
});

describe("Registry.unfollow", () => {
  it("removes a follow row that has no agent record", () => {
    const reg = new Registry(":memory:");
    reg.setFollowed("orphan-id", true, NOW);
    expect(reg.followedRows()).toEqual([
      { id: "orphan-id", source: null, kind: null, external_id: null, ended_at: null, title: null },
    ]);
    expect(reg.unfollow("orphan-id")).toBe(true);
    expect(reg.followedRows()).toEqual([]);
    expect(reg.unfollow("orphan-id")).toBe(false);
  });
});

describe("unavailableFollowed", () => {
  const rows = [
    { id: "1", source: "claude-app", kind: "claude", external_id: "local_x", ended_at: null, title: "Shown" },
    { id: "2", source: "codex-app", kind: "codex", external_id: "t", ended_at: null, title: "Archived" },
    { id: "3", source: "herdr", kind: "claude", external_id: null, ended_at: NOW, title: "Closed pane" },
    { id: "4", source: "agy-app", kind: "agy", external_id: "c", ended_at: null, title: null },
    { id: "5", source: null, kind: null, external_id: null, ended_at: null, title: null },
  ];

  it("lists missing followed agents with a reason, naming a failed source", () => {
    const health = [{ source: "agy-app" as const, ok: false, error: "SQLITE_BUSY", count: 0 }];
    const got = unavailableFollowed(rows, new Set(["1"]), health);
    expect(got.map((g) => [g.id, g.reason])).toEqual([
      ["2", "the Codex Desktop reader could not find this thread"],
      ["3", "herdr does not list this agent now"],
      ["4", "the agy-app reader failed: SQLITE_BUSY"],
      ["5", "the registry has no agent record for this follow"],
    ]);
    expect(got[0]).toMatchObject({ source: "codex-app", title: "Archived" });
  });
});

describe("followed Claude subagent of an aged-out parent", () => {
  const sessions = path.join(tmp, "claude-sub", "sessions");
  const projects = path.join(tmp, "claude-sub", "projects");
  fs.mkdirSync(path.join(sessions, "acct", "org"), { recursive: true });
  const old = NOW - 10 * DAY;
  const session = (id: string, cli: string, extra: object = {}) =>
    fs.writeFileSync(
      path.join(sessions, "acct", "org", `${id}.json`),
      JSON.stringify({ sessionId: id, cliSessionId: cli, cwd: "/p", title: id, lastActivityAt: old, ...extra }),
    );
  session("local_parent", "cli-parent");
  session("local_unrelated", "cli-unrelated");
  session("local_archived", "cli-archived", { isArchived: true });
  for (const [cli, agent] of [["cli-parent", "a1"], ["cli-archived", "b1"]] as const) {
    const dir = path.join(projects, "-p", cli, "subagents");
    fs.mkdirSync(dir, { recursive: true });
    for (const f of [`agent-${agent}.meta.json`, `agent-${agent}.jsonl`]) {
      fs.writeFileSync(path.join(dir, f), f.endsWith(".json") ? JSON.stringify({ description: `worker ${agent}`, finished: true }) : "{}\n");
      fs.utimesSync(path.join(dir, f), old / 1000, old / 1000);
    }
  }
  const followedSubs = new Set(["cli-parent:a1", "cli-archived:b1"]);

  it("keeps only the matching unarchived parent, reads the subagent, and opens through the parent", async () => {
    expect(subagentSessionIds(followedSubs)).toEqual(new Set(["cli-parent", "cli-archived"]));
    const parents = await readClaudeAppSessions(NOW, MAX_AGE, sessions, new Set(), subagentSessionIds(followedSubs));
    expect(parents.map((p) => p.app!.id)).toEqual(["local_parent"]);

    const subs = await readClaudeSubagents(parents, NOW, MAX_AGE, followedSubs, projects);
    expect(subs.map((s) => [s.key, s.parentKey])).toEqual([["claude-subagent:cli-parent:a1", "claude-app:local_parent"]]);
    const byKey = new Map([...parents, ...subs].map((v) => [v.key, v]));
    expect(openTarget(subs[0]!, byKey)).toEqual({ kind: "url", url: "claude://code/continue?session=local_parent" });
  });

  it("reads no old parent or subagent when nothing is followed", async () => {
    const parents = await readClaudeAppSessions(NOW, MAX_AGE, sessions);
    expect(parents).toEqual([]);
    expect(await readClaudeSubagents(parents, NOW, MAX_AGE, new Set(), projects)).toEqual([]);
  });

  it("leaves a subagent unavailable when its parent is not shown (archived or a closed herdr pane)", async () => {
    // No parent view for cli-archived reaches the subagent reader, so b1 is never read.
    const subs = await readClaudeSubagents([], NOW, MAX_AGE, followedSubs, projects);
    expect(subs).toEqual([]);
    const got = unavailableFollowed(
      [{ id: "s", source: "claude-subagent", kind: "claude", external_id: "cli-archived:b1", ended_at: null, title: "worker b1" }],
      new Set(),
      [],
    );
    expect(got[0]!.reason).toBe("the Claude subagent reader could not find this subagent");
  });
});
