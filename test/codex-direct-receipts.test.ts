import { expect, it, vi } from "vitest";
import { submitLoadedChat } from "../server/codexDirect.ts";

const idle = { thread: { id: "target", status: { type: "idle" } } };
const active = { thread: { id: "target", status: { type: "active" } } };
const cases = [
  { name: "different chat", replies: [{thread: {id: "another", status: {type: "idle"}}}], methods: ["thread/read"] },
  { name: "system error", replies: [{thread: {id: "target", status: {type: "systemError"}}}], methods: ["thread/read"] },
  { name: "empty history", replies: [active, {data: []}], methods: ["thread/read", "thread/turns/list"] },
  { name: "completed turn", replies: [active, {data: [{id: "old", status: "completed"}]}], methods: ["thread/read", "thread/turns/list"] },
  { name: "missing start receipt", replies: [idle, {turn: {}}], methods: ["thread/read", "turn/start"], error: "missing turn receipt" },
  { name: "wrong steer receipt", replies: [active, {data: [{id: "active", status: "inProgress"}]}, {turnId: "other"}],
    methods: ["thread/read", "thread/turns/list", "turn/steer"], error: "unexpected steering receipt" },
];
it.each(cases)("handles $name", async ({ replies, methods, error }) => {
  const pending = [...replies];
  const next = vi.fn((_method: string) => pending.shift());
  const result = submitLoadedChat(async <T>(method: string) => next(method) as T, "target", "hello");
  if (error) await expect(result).rejects.toThrow(error);
  else await expect(result).resolves.toBe(false);
  expect(next.mock.calls.map(([method]) => method)).toEqual(methods);
});
