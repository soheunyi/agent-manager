// A message the user sends from the page wakes a closed Codex Desktop chat, and nothing else that waits there.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const cli = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:child_process")>()), execFile: cli }));

import type { ActionContext } from "../server/actions.ts";
import { codexWakes, queueCodexNotice } from "../server/desktopNotice.ts";
import { wakeForUser } from "../server/ideaWake.ts";
import { Registry } from "../server/registry.ts";
import { sendRouterMessage, type RouterActionContext } from "../server/routerActions.ts";
import { view } from "./helpers.ts";

const THREAD = "11111111-1111-4111-8111-111111111111";
const event = (type: string) => `${JSON.stringify({ type: "event_msg", payload: { type, turn_id: "turn" } })}\n`;

let home: string;
let registry: Registry;
let queue: DatabaseSync;
let rollout: string;
let appRuns: boolean;
let submissions: number;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "user-wake-")));
  vi.stubEnv("HOME", home);
  vi.stubEnv("CODEX_HOME", undefined);
  const dir = join(home, ".codex");
  mkdirSync(join(dir, "sessions"), { recursive: true });
  rollout = join(dir, "sessions", `rollout-${THREAD}.jsonl`);
  writeFileSync(rollout, event("task_started") + event("task_complete"));
  const state = new DatabaseSync(join(dir, "state_5.sqlite"));
  state.exec("create table threads(id,originator,archived,thread_source,rollout_path); create table thread_spawn_edges(child_thread_id)");
  state.prepare("insert into threads values(?,'Codex Desktop',0,'user',?)").run(THREAD, rollout);
  state.close();
  queue = new DatabaseSync(join(dir, "queue_1.sqlite"));
  queue.exec("create table queued_items(thread_id,id)");
  registry = new Registry(":memory:");
  appRuns = true;
  submissions = 0;
  cli.mockReset();
  cli.mockImplementation((bin: string, _args: string[], _options: object, done: (err: null, out: { stdout: string }) => void) => {
    if (bin === "codex") {
      const id = `abc-${++submissions}`;
      queue.prepare("insert into queued_items values(?,?)").run(THREAD, id);
      done(null, { stdout: `Queued message ${id} for thread ${THREAD}.` });
    } else done(null, { stdout: bin.endsWith("lsappinfo") && appRuns ? 'ASN:0x0-0x1-"ChatGPT":\n' : "" });
  });
});
afterEach(async () => {
  await codexWakes.pickedUp(Array.from({ length: 20 }, (_, i) => i), async () => {});
  queue.close();
  registry.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function setup() {
  const chat = view({ key: `codex-app:${THREAD}`, source: "codex-app", kind: "codex", title: "Codex chat", app: { id: THREAD, model: null } });
  const id = registry.reconcile([chat], 1, true).get(chat.key)!.id;
  const ws = registry.createWorkstream("Test", id);
  const context: RouterActionContext = {
    registry, agents: [{ ...chat, id }], ideas: [], parentOf: new Map(), prompt: async () => {}, now: Date.now, queueCodexNotice,
    workstreams: [{ id: ws.id, name: ws.name, mainId: id, threadIds: [id], coordinatorId: null }],
  };
  context.wakeClosedCodexChat = (thread, message) => wakeForUser(context as ActionContext, thread, message);
  let n = 0;
  const send = (text: string) => sendRouterMessage(context, {
    draftId: `draft-${++n}`, targetAgentId: id, expectedWorkstreamId: ws.id, expectedIdeaId: null, expectedProvider: "codex-app",
    expectedKind: "codex", expectedSessionId: THREAD, text, mode: "send", confirmed: true,
  });
  return { context, id, send };
}
const links = () => cli.mock.calls.filter((c) => c[0] === "/usr/bin/open").map((c) => c[1]);

it("resumes a closed chat in the background, without any enrollment", async () => {
  const sent = await setup().send("hello");
  expect(sent.deliveryState).toBe("notice_attempted");
  expect(sent.deliveryNote).toContain("asked to resume the chat");
  expect(links()).toEqual([["-g", `codex://threads/wake/${THREAD}`]]);
  expect(cli.mock.calls.filter((c) => c[0] === "codex")).toHaveLength(1);
});

it("still wakes it when an earlier message and its notice are waiting", async () => {
  const { send } = setup();
  await send("first");
  await send("second");
  expect(links()).toHaveLength(2);
});

it("leaves the chat alone when something else waits in it", async () => {
  queue.prepare("insert into queued_items values(?,'typed-by-the-user')").run(THREAD);
  const sent = await setup().send("hello");
  expect(sent.deliveryState).toBe("notice_attempted");
  expect(sent.deliveryNote).not.toContain("resume");
  expect(links()).toEqual([]);
});

it("leaves the chat alone while a turn runs, was interrupted or cannot be read", async () => {
  const { send, context } = setup();
  for (const last of [event("task_started"), event("task_started") + event("turn_aborted"), `${event("task_complete")}{`]) {
    writeFileSync(rollout, last);
    await send(`after ${last}`);
  }
  writeFileSync(rollout, event("task_complete"));
  const message = registry.logMessage({ from_agent_id: null, to_agent_id: "x", text: "t", via: "web", outcome: "queued", sent_at: 1, error: null });
  context.isCodexTurnInProgress = () => true;
  expect(await context.wakeClosedCodexChat!(THREAD, message.id)).toBe(false);
  expect(links()).toEqual([]);
});

it("does not wake it for a message that was read meanwhile, or launch a Codex app that is closed", async () => {
  const { send, context } = setup();
  appRuns = false;
  const sent = await send("hello");
  expect(sent.deliveryNote).not.toContain("resume");
  appRuns = true;
  registry.markRead([sent.messageId]);
  expect(await context.wakeClosedCodexChat!(THREAD, sent.messageId)).toBe(false);
  expect(links()).toEqual([]);
});
