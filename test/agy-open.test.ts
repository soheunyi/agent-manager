// Antigravity has no link to one chat; Open uses the conversation's project instead.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { openTarget } from "../server/open.ts";
import { readAgyAppConversations } from "../server/sources/agyApp.ts";
import { view } from "./helpers.ts";

const NOW = 1_800_000_000_000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "am-agy-open-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("Antigravity Open target", () => {
  const agy = (projectId?: string) =>
    view({ key: "agy-app:c", source: "agy-app", app: { id: "c", model: null, ...(projectId ? { projectId } : {}) } });

  it("opens the conversation's project with the app's own link", () => {
    const a = agy("170eca30-352f-4a45-8437-1d06cddc18be");
    expect(openTarget(a, new Map([[a.key, a]]))).toEqual({
      kind: "url",
      url: "antigravity://open?project=170eca30-352f-4a45-8437-1d06cddc18be",
    });
  });

  it("falls back to the app when the project ID is missing or not a plain ID", () => {
    for (const a of [agy(), agy("x&prompt=rm")]) {
      expect(openTarget(a, new Map([[a.key, a]]))).toEqual({ kind: "app", app: "Antigravity" });
    }
  });
});

describe("Antigravity reader project_id", () => {
  it("reads project_id when the column exists", () => {
    const file = path.join(tmp, "agy.db");
    const db = new DatabaseSync(file);
    db.exec(`create table conversation_summaries (conversation_id text, title text, status text, source text,
      workspace_uris text, last_modified_time text, killed integer, parent_conversation_id text, agent_name text, project_id text)`);
    db.prepare("insert into conversation_summaries values ('c1', 'Chat', 'CASCADE_RUN_STATUS_IDLE', 'X', '[]', ?, 0, null, null, 'p-1')").run(
      new Date(NOW).toISOString(),
    );
    db.close();
    const [v] = readAgyAppConversations(NOW, 3600_000, file);
    expect(v!.app).toEqual({ id: "c1", model: null, projectId: "p-1" });
  });
});
