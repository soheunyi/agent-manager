// A timer or a repeating schedule wakes an Antigravity chat again. While it is pending the page shows a grey clock.
// Every chat and database here is made up.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { placeIndex } from "../shared/places.ts";
import type { AgentView } from "../shared/types.ts";
import { agyStartIn, checkAgyConversationIdle, markAgyTimers, readAgyAppConversations } from "../server/sources/agyApp.ts";
import { buildOverviewDataset } from "../web/src/fixtures/overviewFixtures.ts";
import { GlyphMark } from "../web/src/overview/controls.tsx";
import { activeRows, agentGlyph, chatState, ideaGlyph, type World } from "../web/src/overview/model.ts";
import { sessionGroups } from "../web/src/overview/sessions.ts";

const NOW = Date.parse("2026-12-28T19:40:00Z");
const APP_START = NOW - 3600_000;
const RUNNING = 2;
const ENDED = 3;

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-timer-")));
  file = path.join(dir, "conversation_summaries.db");
  fs.mkdirSync(path.join(dir, "conversations"));
  write(file, `create table conversation_summaries (conversation_id text, title text, status text, source text, workspace_uris text, last_modified_time text,
    killed integer, parent_conversation_id text, agent_name text, not_fully_idle integer, app_data_dir text, nesting_depth integer)`);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function write(at: string, sql: string, ...values: (string | number | Uint8Array)[]): void {
  const db = new DatabaseSync(at);
  try {
    if (values.length > 0) db.prepare(sql).run(...values);
    else db.exec(sql);
  } finally {
    db.close();
  }
}

const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) + 128, ...varint(Math.floor(n / 128))]);
const field = (id: number, value: number | Uint8Array): Buffer =>
  typeof value === "number" ? Buffer.from([...varint(id * 8), ...varint(value)]) : Buffer.concat([Buffer.from([...varint(id * 8 + 2), ...varint(value.length)]), value]);
/** The parts of a step's metadata that the reader uses, between others that it has to pass over. */
const metadata = (tool: string, at: number): Buffer => Buffer.concat([
  field(1, Buffer.concat([field(1, Math.floor(at / 1000)), field(2, 5)])), field(3, 300), Buffer.from([5 * 8 + 5, 1, 2, 3, 4]), Buffer.from([6 * 8 + 1, 1, 2, 3, 4, 5, 6, 7, 8]),
  field(4, Buffer.concat([field(1, Buffer.from("call-1")), field(2, Buffer.from(tool)), field(3, Buffer.from('{"Prompt":"schedule"}'))])),
]);

type Step = { tool?: string; status?: number; at?: number; raw?: Uint8Array };
function chat(id: string, status: string, notFullyIdle: 0 | 1, steps: Step[] | null): void {
  write(file, "insert into conversation_summaries values (?, 'Made-up chat', ?, '', '[]', ?, 0, '', '', ?, 'antigravity', 0)", id, `CASCADE_RUN_STATUS_${status}`, new Date(NOW - 1000).toISOString(), notFullyIdle);
  if (!steps) return;
  const db = path.join(dir, "conversations", `${id}.db`);
  write(db, "pragma journal_mode = wal; create table steps (idx integer primary key, status integer, metadata blob)");
  steps.forEach((s, i) => write(db, "insert into steps values (?, ?, ?)", i, s.status ?? RUNNING, s.raw ?? metadata(s.tool ?? "schedule", s.at ?? NOW - 60_000)));
}
const read = (start: number | null = APP_START) => markAgyTimers(readAgyAppConversations(NOW, 3600_000, file), file, async () => start);
const one = async (id: string, start?: number | null): Promise<AgentView> => (await read(start)).find((v) => v.app!.id === id)!;

const world = (agents: AgentView[], own: string[] = []): World => {
  const { snapshot } = buildOverviewDataset(NOW);
  const workstreams = snapshot.workstreams!.map((ws) => (ws.id === "ws-birds" ? { ...ws, threadIds: [...ws.threadIds, ...own] } : ws));
  return { agents, workstreams, ideas: snapshot.ideas!, held: [], now: NOW, places: placeIndex(agents, workstreams, snapshot.ideas!) };
};
const markOf = (v: AgentView) => agentGlyph(v, world([v]));

describe("the timer of an Antigravity chat", () => {
  it("goes from working to waiting, to working again and to idle", async () => {
    chat("c", "RUNNING", 1, [{}]);
    const seen: string[] = [];
    const states: string[] = [];
    const next = async (status?: string, notFullyIdle = 0, step = ENDED) => {
      if (status) {
        write(file, "update conversation_summaries set status = ?, not_fully_idle = ?", `CASCADE_RUN_STATUS_${status}`, notFullyIdle);
        write(path.join(dir, "conversations", "c.db"), "update steps set status = ?", step);
      }
      const v = await one("c");
      seen.push(markOf(v));
      states.push(v.status);
    };
    await next();
    await next("IDLE", 1, RUNNING);
    await next("RUNNING", 1);
    await next("IDLE");
    expect(seen).toEqual(["work", "wait", "work", "seen"]);
    // Dispatch, wakes, notices and the timeline go by the status, which says what it always said.
    expect(states).toEqual(["working", "idle", "working", "idle"]);
  });

  it("does not change what a wake is decided on", async () => {
    chat("c", "IDLE", 1, [{}]);
    expect((await one("c")).app!.waitsForTimer).toBe(true);
    expect(checkAgyConversationIdle("c", file)).toEqual({ eligible: false, reason: "background work still runs", turnEnded: true });
  });

  it.each<[string, string, 0 | 1, Step[] | null, string]>([
    ["a timer beside a command", "IDLE", 1, [{ tool: "run_command" }, {}, { tool: "run_command" }], "wait"],
    ["only a command", "IDLE", 1, [{ tool: "run_command" }], "seen"],
    ["a tool that only sounds like it", "IDLE", 1, [{ tool: "reschedule" }, { tool: "manage_task" }], "seen"],
    ["a timer that fired or was cancelled, while a command runs", "IDLE", 1, [{ status: ENDED }, { tool: "run_command" }], "seen"],
    ["an open timer in a chat at full rest", "IDLE", 0, [{}], "seen"],
    ["a question to the user", "WAITING_FOR_USER", 1, [{}], "need"],
    ["a run beside another timer", "RUNNING", 1, [{}], "work"],
    ["a state that is not known", "NEW_KIND", 1, [{}], "unsure"],
    ["no file for the chat", "IDLE", 1, null, "seen"],
    ["records that cannot be read", "IDLE", 1, [{ raw: Buffer.from([7, 255, 255]) }, { raw: Buffer.alloc(0) }, { raw: Buffer.from([34, 90, 1]) }], "seen"],
    ["a readable timer beside such a record", "IDLE", 1, [{}, { raw: Buffer.from([255, 255]) }], "wait"],
    ["a timer without a start time", "IDLE", 1, [{ raw: field(4, field(2, Buffer.from("schedule"))) }], "seen"],
  ])("shows %s", async (_, status, notFullyIdle, steps, mark) => {
    chat("c", status, notFullyIdle, steps);
    expect(markOf(await one("c"))).toBe(mark);
  });

  it("drops a timer of an app that was closed or started again", async () => {
    chat("old", "IDLE", 1, [{ at: APP_START - 60_000 }]);
    chat("new", "IDLE", 1, [{ at: APP_START - 60_000 }, { at: APP_START + 1000 }]);
    expect((await read()).filter((v) => v.app!.waitsForTimer).map((v) => v.app!.id)).toEqual(["new"]);
    expect((await read(null)).some((v) => v.app!.waitsForTimer)).toBe(false);
  });

  it("leaves every chat as it was when something fails, and asks for the app only when it matters", async () => {
    let asked = 0;
    const start = async () => {
      asked++;
      throw new Error("no ps");
    };
    chat("quiet", "IDLE", 0, []);
    const views = readAgyAppConversations(NOW, 3600_000, file);
    expect(await markAgyTimers(views, file, start)).toBe(views);
    expect(asked).toBe(0);
    chat("c", "IDLE", 1, [{}]);
    const both = readAgyAppConversations(NOW, 3600_000, file);
    expect(await markAgyTimers(both, file, start)).toBe(both);
    expect(asked).toBe(1);
    expect(await markAgyTimers(both, path.join(dir, "missing.db"), async () => APP_START)).toBe(both);
    fs.writeFileSync(path.join(dir, "conversations", "c.db"), "not a database");
    expect((await one("c")).app!.waitsForTimer).toBeUndefined();
  });

  it("survives an older app without these columns", async () => {
    fs.rmSync(file);
    write(file, `create table conversation_summaries (conversation_id text, title text, status text, source text, workspace_uris text, last_modified_time text, killed integer, parent_conversation_id text, agent_name text)`);
    write(file, "insert into conversation_summaries values ('c', 'Made-up chat', 'CASCADE_RUN_STATUS_IDLE', '', '[]', ?, 0, '', '')", new Date(NOW).toISOString());
    expect(markOf(await one("c"))).toBe("seen");
  });
});

describe("when the Antigravity app started", () => {
  const app = "/Applications/Antigravity.app/Contents/Resources/bin/language_server";
  it("finds its process among others, and takes the newest", () => {
    const at = new Date(2026, 11, 4, 2, 58, 38).getTime();
    const list = ["Mon Dec  1 01:00:00 2026     /sbin/launchd", "Fri Dec  4 02:58:36 2026     /Applications/Antigravity.app/Contents/MacOS/Antigravity",
      `Fri Dec  4 02:58:38 2026     ${app}`, "Sat Dec 12 02:58:38 2026     /Users/a/.local/bin/language_server", ""].join("\n");
    expect(agyStartIn(list)).toBe(at);
    expect(agyStartIn(`Tue Dec  1 01:00:00 2026 ${app}\n${list}`)).toBe(at);
  });
  it("says when it does not run", () => {
    expect(agyStartIn("")).toBeNull();
    expect(agyStartIn(`${app}\nnever ${app}`)).toBeNull();
  });
});

describe("the grey clock", () => {
  const waiting = async (): Promise<AgentView> => {
    chat("c", "IDLE", 1, [{}]);
    return { ...(await one("c")), id: "c", ideaId: "i-labels" };
  };

  it("has its own name and shape", () => {
    const html = renderToStaticMarkup(createElement(GlyphMark, { glyph: "wait" }));
    expect(html).toContain('aria-label="Waiting for timer"');
    expect(html).toContain("<title>Waiting for timer</title>");
    expect(html).not.toBe(renderToStaticMarkup(createElement(GlyphMark, { glyph: "seen" })).replaceAll("seen", "wait").replaceAll("Idle", "Waiting for timer"));
  });

  it("stands on the Idea, below what needs the user and what works", async () => {
    const c = await waiting();
    const idea = (w: World) => w.ideas.find((i) => i.id === "i-labels")!;
    const w = world([c], ["c"]);
    expect(ideaGlyph(idea(w), w)).toBe("wait");
    expect(ideaGlyph({ ...idea(w), status: "done" }, w)).toBe("wait");
    expect(ideaGlyph({ ...idea(w), pending: "done" }, w)).toBe("need");
    const busy = world([c, { ...c, id: "d", key: "agy-app:d", status: "working" }], ["c", "d"]);
    expect(ideaGlyph(idea(busy), busy)).toBe("work");
  });

  it("is said in words, without a time that is left", async () => {
    const c = await waiting();
    const w = world([c], ["c"]);
    expect(chatState(c, w)).toMatch(/, waiting for timer$/);
    expect(activeRows(w.workstreams.find((x) => x.id === "ws-birds")!, w).map((r) => [r.glyph, r.state])).toEqual([["wait", "Waiting for timer"]]);
  });

  it("keeps a chat with a long schedule in sight in All sessions", async () => {
    const c = { ...(await waiting()), lastActivityAt: NOW - 3 * 24 * 3600_000, status: "recent" as const };
    const w = world([c], ["c"]);
    const { snapshot } = buildOverviewDataset(NOW);
    const row = sessionGroups({ ...snapshot, agents: w.agents, workstreams: w.workstreams }, w).flatMap((g) => g.rows).find((r) => r.key === c.key)!;
    expect([row.state, row.glyph]).toEqual(["seen", "wait"]);
  });
});
