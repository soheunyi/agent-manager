import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { prepareIdeaProof, type IdeaBinding } from "../server/ideaCaller.ts";

const owner = { threadId: "native", agent: "codex-app:native", workstream: "ws", idea: "a", generation: 2 };
const raw = JSON.stringify({ op: "status", idea: "a" });
const cmd = "python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '" + raw + "'";
const command = "/bin/zsh -lc " + JSON.stringify(cmd);
const active = { id: "turn", status: "inProgress" };
async function fixture() {
  const binding = { ...owner };
  const time = { now: 40000 };
  const turn = { ...active, items: [] as unknown[] };
  const read = vi.fn(async (_id: string, full: boolean) => full ? turn : active);
  const proof = await prepareIdeaProof(owner.threadId, raw, () => binding, read, () => time.now);
  const item = { id: "item", command, type: "commandExecution", source: "unifiedExecStartup",
    status: "completed", startedAtMs: 39890, completedAtMs: 40100, exitCode: 0,
    aggregatedOutput: "diagnostic\r\n" + proof.marker + "\r\n" };
  time.now = 40200;
  return { proof, turn, read, item, binding, time };
}

it("polls only the active turn and grants a single intent under concurrent completion", async () => {
  const { proof, turn, read, item } = await fixture();
  expect(proof.marker).toMatch(/^AM-IDEA-PROOF [a-f0-9]{32} [a-f0-9]{64}$/);
  expect(proof.marker.split(" ")[2]).toBe(createHash("sha256").update(raw).digest("hex"));
  expect(await proof.verify()).toBeNull();
  turn.items.push(item);
  const both = await Promise.all([proof.verify(), proof.verify()]);
  expect(both.filter(Boolean)).toEqual([{ binding: owner, raw, turnId: active.id, itemId: item.id }]);
  expect(await proof.verify()).toBeNull();
  expect(read.mock.calls).toEqual([[owner.threadId, false], ...Array(3).fill([owner.threadId, true])]);
});

it("accepts the same completed turn and keeps challenges distinct", async () => {
  const { proof, turn, item } = await fixture();
  const other = await fixture();
  other.turn.items.push(item);
  expect(await other.proof.verify()).toBeNull();
  turn.items.push(item);
  turn.status = "completed";
  expect(await proof.verify()).toMatchObject({ binding: owner });
});

it.each(["", "[]", "null", "a", raw + "\n", JSON.stringify({ text: "'" }), JSON.stringify({ text: "a".repeat(16384) })])
("refuses invalid or unquotable requests before reading the owner %#", async input => {
  const read = vi.fn();
  await expect(prepareIdeaProof("native", input, () => owner, read)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

it("refuses missing or ambiguous authority before issuance and rechecks after I/O", async () => {
  for (const found of [null, { ...owner, threadId: "other" }, { ...owner, generation: 0 }]) {
    await expect(prepareIdeaProof("native", raw, () => found, vi.fn())).rejects.toThrow();
  }
  let current: IdeaBinding | null = owner;
  await expect(prepareIdeaProof("native", raw, () => current, async () => {
    current = null;
    return active;
  })).rejects.toThrow();
  await expect(prepareIdeaProof("native", raw, () => owner, async () => ({ ...active, status: "completed" }))).rejects.toThrow();
});

it.each([{ generation: 3 }, { agent: "other" }, { workstream: "other" }, { idea: "b" }, { threadId: "other" }])
("invalidates on observed replacement during verification %#", async change => {
  const { binding, turn, item, proof, read } = await fixture();
  turn.items.push(item);
  read.mockImplementationOnce(async () => {
    Object.assign(binding, change);
    return turn;
  });
  expect(await proof.verify()).toBeNull();
  Object.assign(binding, owner);
  expect(await proof.verify()).toBeNull();
});

it.each([{ id: "new" }, { status: "interrupted" }, { status: "failed" }])
("never reuses a receipt after turn loss %#", async change => {
  const { proof, turn, item } = await fixture();
  turn.items.push(item);
  Object.assign(turn, change);
  expect(await proof.verify()).toBeNull();
  Object.assign(turn, active);
  expect(await proof.verify()).toBeNull();
});

it.each([39999, 55001, NaN])("invalidates on clock rollback or expiry %s", async timeNow => {
  const { proof, turn, item, time } = await fixture();
  turn.items.push(item);
  time.now = timeNow;
  expect(await proof.verify()).toBeNull();
  time.now = 40200;
  expect(await proof.verify()).toBeNull();
});

it.each([{ command: command + " | cat" }, { command: command.replace("status", "dispatch") },
  { type: "userMessage" }, { source: "userShell" }, { id: "" }, { status: "inProgress" },
  { exitCode: null }, { exitCode: 1 }, { startedAtMs: 40001 }, { startedAtMs: 24999 },
  { completedAtMs: 39999 }, { completedAtMs: 40201 }])
("rejects uncorroborated command evidence %#", async change => {
  const { proof, turn, item } = await fixture();
  turn.items.push({ ...item, ...change });
  expect(await proof.verify()).toBeNull();
});

it("rejects inline, duplicate and ambiguous receipts", async () => {
  const { proof, turn, item } = await fixture();
  for (const output of ["echo " + proof.marker, proof.marker + "\nother", proof.marker + "\n" + proof.marker]) {
    turn.items = [{ ...item, aggregatedOutput: output }];
    expect(await proof.verify()).toBeNull();
  }
  turn.items = [item, { ...item, id: "other" }];
  expect(await proof.verify()).toBeNull();
});

it("reads the newest turn only from its loaded native owner and never resumes or writes", async () => {
  const { readOwnerTurn } = await import("../server/codexDirect.ts");
  const read = vi.fn();
  for (const thread of [{ id: "other", status: { type: "active" } },
    { id: "native", status: { type: "notLoaded" } }, { id: "native", status: { type: "idle" } }]) {
    read.mockResolvedValueOnce({ thread });
    expect(await readOwnerTurn(read, "native", false)).toBeNull();
  }
  expect(read).toHaveBeenCalledTimes(3);
  for (const full of [false, true]) {
    read.mockResolvedValueOnce({ thread: { id: "native", status: { type: full ? "idle" : "active" } } });
    read.mockResolvedValueOnce({ data: [active] });
    expect(await readOwnerTurn(read, "native", full)).toEqual(active);
    expect(read).toHaveBeenLastCalledWith("thread/turns/list", {
      threadId: "native", limit: 1, itemsView: full ? "full" : "summary",
    });
  }
  expect(read.mock.calls.filter(([method]) => method !== "thread/turns/list")).toEqual(
    Array(5).fill(["thread/read", { threadId: "native", includeTurns: false }]));
});
