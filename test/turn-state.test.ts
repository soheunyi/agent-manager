import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { placeIndex } from "../shared/places.ts";
import type { AgentView, WorkstreamView } from "../shared/types.ts";
import { Registry } from "../server/registry.ts";
import { TranscriptIndexer } from "../server/transcriptIndexer.ts";
import { asksUser, chatState, needsOf, agentGlyph, type World } from "../web/src/overview/model.ts";
import { view } from "./helpers.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

type Rec = Record<string, unknown>;

/** A chat whose app writes the given records. `mark(now)` is the dot that the page shows. */
function chat(provider: "claude" | "codex") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-turn-"));
  dirs.push(dir);
  const files = { claudeDir: path.join(dir, "claude"), codexDir: path.join(dir, "codex") };
  fs.mkdirSync(files.claudeDir);
  fs.mkdirSync(files.codexDir);
  const file = path.join(provider === "claude" ? files.claudeDir : files.codexDir, "chat.jsonl");
  const open = () => new Registry(path.join(dir, "registry.db"), { cacheFile: path.join(dir, "cache.db") });
  let reg = open();
  let indexer = new TranscriptIndexer(reg.transcripts, { ...files, now: () => NOW });
  const agent = view({
    id: "c", key: `${provider}-app:c`, source: `${provider}-app`, kind: provider, status: "active", lastActivityAt: NOW,
    app: provider === "claude" ? { id: "c", model: null, cliSessionId: "chat", lastFocusedAt: 1 } : { id: "chat", model: null },
  } as Parameters<typeof view>[0]);
  const ws: WorkstreamView = { id: "ws", name: "WS", mainId: "c", threadIds: ["c"], coordinatorId: null };
  const helpers: AgentView[] = [];
  if (provider === "codex") fs.writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id: "chat" } }) + "\n");
  const world = (now: number): World => {
    const agents = [agent, ...helpers];
    return { agents, workstreams: [ws], ideas: [], places: placeIndex(agents, [ws], []), held: [], now, triage: reg.transcripts.triageSnapshot(agents, { now }) };
  };
  return {
    agent, helpers, world, ws,
    async write(...records: Rec[]) {
      fs.appendFileSync(file, records.map((r) => JSON.stringify(r) + "\n").join(""));
      await indexer.scanOnce();
    },
    restart() {
      reg.close();
      reg = open();
      indexer = new TranscriptIndexer(reg.transcripts, { ...files, now: () => NOW });
    },
    mark: (now = NOW) => agentGlyph(agent, world(now)),
    inProgress: (now = NOW) => world(now).triage!.byAgentKey[agent.key]!.turnInProgress,
    delivered: (text: string, at: number) => reg.logMessage({ from_agent_id: null, to_agent_id: "c", text, sent_at: at, via: "am", outcome: "submitted", error: null }),
  };
}

let n = 0;
const claude = (type: string, at: number, message: Rec, more: Rec = {}): Rec =>
  ({ type, uuid: `u${++n}`, sessionId: "chat", timestamp: new Date(at).toISOString(), message: { role: type, ...message }, ...more });
const says = (at: number, text: string, more: Rec = {}) => claude("user", at, { content: text }, more);
const text = (at: number, body: string, stop: string) => claude("assistant", at, { stop_reason: stop, content: [{ type: "text", text: body }] });
const calls = (at: number, id: string, name = "Bash") => claude("assistant", at, { stop_reason: "tool_use", content: [{ type: "tool_use", id, name, input: {} }] });
const result = (at: number, id: string) => claude("user", at, { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] });

const event = (type: string, at: number, more: Rec = {}): Rec => ({ type: "event_msg", timestamp: new Date(at).toISOString(), payload: { type, ...more } });
const item = (type: string, at: number, more: Rec = {}): Rec => ({ type: "response_item", timestamp: new Date(at).toISOString(), payload: { type, ...more } });

describe("a Claude chat", () => {
  it("works through narration and tool calls until its reply ends", async () => {
    const c = chat("claude");
    await c.write(says(NOW - 5000, "Compare the two runs"));
    expect(c.mark()).toBe("work");
    await c.write(text(NOW - 4000, "I will look first.", "tool_use"), calls(NOW - 4000, "t1"));
    expect(c.mark()).toBe("work");
    await c.write(result(NOW - 3000, "t1"));
    expect(c.mark()).toBe("work");
    await c.write(text(NOW - 2000, "The second run wins.", "end_turn"));
    expect(c.mark()).not.toBe("work");
    expect(c.inProgress()).toBe(false);
  });

  it("still works an hour in, and admits when it has seen nothing for long", async () => {
    const c = chat("claude");
    await c.write(says(NOW - HOUR, "Run the sweep"), calls(NOW - HOUR + 1000, "t1"), result(NOW - 3 * MIN, "t1"), calls(NOW - 2 * MIN, "t2"));
    expect(c.mark()).toBe("work");
    expect(c.inProgress()).toBe(true);
    expect(c.mark(NOW + 20 * MIN)).toBe("unsure");
    expect(chatState(c.agent, c.world(NOW + 20 * MIN))).toBe("Claude, no sign of its state");
    expect(c.mark(NOW + 25 * HOUR)).not.toBe("unsure");
  });

  it("works when a message from another chat woke it, and not on the notice alone", async () => {
    const c = chat("claude");
    await c.write(says(NOW - HOUR, "Hi"), text(NOW - HOUR + 1000, "Hello", "end_turn"));
    c.delivered("Check site 9 please", NOW - 9000);
    await c.write(says(NOW - 9000, "Check site 9 please"));
    expect(c.inProgress()).toBe(false);
    await c.write(calls(NOW - 8000, "t1"));
    expect(c.mark()).toBe("work");
    await c.write(result(NOW - 7000, "t1"), text(NOW - 6000, "Checked", "end_turn"), says(NOW - 5000, "[Agent Manager] Inbox message #9 is waiting."));
    expect(c.mark()).not.toBe("work");
    await c.write(says(NOW - 4000, "<task-notification>done</task-notification>"));
    expect(c.mark()).not.toBe("work");
  });

  it("waits for the user on a question, also while another tool answers", async () => {
    const c = chat("claude");
    await c.write(says(NOW - 9000, "Plan it"), calls(NOW - 8000, "q", "AskUserQuestion"), calls(NOW - 8000, "t"), result(NOW - 7000, "t"));
    expect(c.mark()).toBe("need");
    expect(c.mark(NOW + HOUR)).toBe("need");
    const w = c.world(NOW);
    expect(asksUser(c.agent, w)).toBe(true);
    expect(chatState(c.agent, w)).toBe("Claude, waiting for your answer");
    expect(needsOf(c.ws, w)).toMatchObject([{ kind: "agent", asks: true }]);
    await c.write(result(NOW - 6000, "q"));
    expect(c.mark()).toBe("work");
  });

  it("ends on an interruption or an API error, and ignores what a command writes", async () => {
    const c = chat("claude");
    await c.write(says(NOW - 9000, "Go"), calls(NOW - 8000, "t"), claude("user", NOW - 7000, { content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] }));
    expect(c.mark()).not.toBe("work");
    await c.write(says(NOW - 6000, "Again"), claude("assistant", NOW - 5000, { stop_reason: "stop_sequence", content: [{ type: "text", text: "API Error" }] }, { isApiErrorMessage: true }));
    expect(c.mark()).not.toBe("work");
    await c.write(says(NOW - 4000, "<bash-input>ls</bash-input>"), says(NOW - 3000, "Summary so far", { isCompactSummary: true }),
      says(NOW - 2000, "Look around", { isSidechain: true }));
    expect(c.mark()).not.toBe("work");
  });

  it("keeps the state over a server restart, and catches up on what was written meanwhile", async () => {
    const c = chat("claude");
    await c.write(says(NOW - 9000, "Go"), calls(NOW - 8000, "t"));
    c.restart();
    expect(c.mark()).toBe("work");
    await c.write(result(NOW - 7000, "t"), text(NOW - 6000, "Done", "end_turn"));
    expect(c.mark()).not.toBe("work");
  });

  it("counts a helper that still writes after the reply", async () => {
    const c = chat("claude");
    await c.write(says(NOW - HOUR, "Go"), text(NOW - 30 * MIN, "I started a helper.", "end_turn"));
    c.helpers.push(view({ id: "h", key: "claude-subagent:chat:h", source: "claude-subagent", kind: "claude", status: "active", parentKey: c.agent.key, parentSource: "claude-subagent", lastActivityAt: NOW - 5000 }));
    expect(c.mark()).toBe("work");
    expect(c.mark(NOW + 5 * MIN)).not.toBe("work");
  });
});

describe("a Codex chat", () => {
  it("follows the task, whoever started it", async () => {
    const c = chat("codex");
    await c.write(event("task_started", NOW - HOUR), event("item_completed", NOW - MIN, { item: { type: "AgentMessage", id: "a", phase: "commentary", content: [{ type: "Text", text: "Looking" }] } }));
    expect(c.mark()).toBe("work");
    await c.write(event("item_completed", NOW - 3000, { item: { type: "AgentMessage", id: "b", phase: "final_answer", content: [{ type: "Text", text: "Done" }] } }), event("task_complete", NOW - 3000));
    expect(c.mark()).toBe("reply");
    await c.write(event("token_count", NOW - 2000));
    expect(c.mark()).toBe("reply");
  });

  it("waits for the user on a question", async () => {
    const c = chat("codex");
    await c.write(event("task_started", NOW - 9000), item("function_call", NOW - 8000, { name: "request_user_input", call_id: "q" }));
    expect(c.mark()).toBe("need");
    await c.write(item("function_call_output", NOW - 7000, { call_id: "q" }));
    expect(c.mark()).toBe("work");
    await c.write(event("turn_aborted", NOW - 6000));
    expect(c.mark()).toBe("seen");
  });
});
