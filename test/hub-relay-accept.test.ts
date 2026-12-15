import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { HubStore } from "../server/hubStore.ts";

it("rechecks the chat at CLI acceptance, preserves pending on failure and replays without a reporter", () => {
  const home = mkdtempSync(join(tmpdir(), "relay-accept-"));
  const dir = join(home, ".config", "agent-manager", "hub");
  mkdirSync(dir, { recursive: true });
  const tree = randomUUID(), idea = randomUUID(), id = randomUUID();
  const file = join(dir, "devices.db"), ledger = join(dir, "relay-owners.db");
  const owners = new DatabaseSync(ledger);
  const own = (op: string, ...args: string[]) => relayOwnerCommand(owners, [op, tree, ...args]);
  const receipt = join(home, "receipt");
  const pane = "codex-app:next";
  const chat = { pane, session: "next", provider: "codex-app", status: "recent", revision: "fresh" } as const;
  const cli = (script: string, ...args: string[]) => {
    const run = spawnSync(process.execPath, ["scripts/" + script + ".ts", ...args], {
      encoding: "utf8", env: { HOME: home }, timeout: 5000,
    });
    expect(run.error).toBeUndefined();
    expect(run.stdout + run.stderr).not.toContain("private-fixture");
    return run;
  };
  const accept = () => cli("hub-relay-owner", "accept", tree, id, "hub", receipt, pane);
  const denied = () => {
    expect(accept().status).toBe(1);
    expect(own("status")).toMatchObject({
      owner: "laptop", generation: 0, writableMachine: null, pending: { id }, activeChat: { pane: "codex-app:original" },
      chatHistory: [{ machine: "laptop", pane: "codex-app:original" }],
    });
  };
  try {
    writeFileSync(receipt, JSON.stringify({ transferId: id, revision: "a".repeat(40), relayRef: "refs/relay/topic", checkout: "/fixture" }));
    own("register", idea, "laptop");
    own("bind", "0", "laptop", "codex-app:original");
    own("begin", id, "0", "laptop", "hub", receipt);
    denied();
    expect(existsSync(file)).toBe(false);
    const store = new HubStore(file, { relayFile: ledger });
    const writer = new DatabaseSync(file);
    try {
      const laptop = store.enroll("laptop");
      store.poll(laptop, [chat], [], () => false);
      denied();
      const token = store.enroll("hub");
      store.poll(token, [chat], [], () => false);
      expect(cli("check-relay-chat", idea, "laptop", "hub", tree, id, pane).status).toBe(0);
      // User pauses after a successful preflight. The report changes.
      store.poll(token, [{ ...chat, status: "stopped" }], [], () => false);
      denied();
      for (const [at, agents] of [
        [Date.now() - 45000, JSON.stringify([chat])], [Date.now() + 90000, JSON.stringify([chat])],
        [Date.now(), JSON.stringify([chat, chat])], [Date.now(), "private-fixture"],
        [Date.now(), JSON.stringify([{ ...chat, session: "wrong" }])],
      ] as const) {
        writer.prepare("UPDATE devices SET received=?, agents=? WHERE machine='hub'").run(at, agents);
        denied();
      }
      store.poll(token, [chat], [], () => false);
      const occupied = "codex-app:occupied", other = randomUUID();
      relayOwnerCommand(owners, ["register", other, randomUUID(), "hub"]);
      relayOwnerCommand(owners, ["bind", other, "0", "hub", occupied]);
      store.poll(token, [chat, { ...chat, pane: occupied, session: "occupied" }], [], () => false);
      const conflict = cli("hub-relay-owner", "accept", tree, id, "hub", receipt, occupied);
      expect(conflict.status).toBe(1);
      expect(conflict.stderr).toContain("Chat is active for another idea");
      expect(own("status")).toMatchObject({
        generation: 0, writableMachine: null, pending: { id }, activeChat: { pane: "codex-app:original" },
        chatHistory: [{ machine: "laptop", pane: "codex-app:original" }],
      });
      writer.exec("BEGIN IMMEDIATE");
      denied();
      writer.exec("ROLLBACK");
      expect(accept().status).toBe(0);
      expect(own("status")).toMatchObject({ writableMachine: "hub", generation: 1, activeChat: { pane } });
      const back = randomUUID(), next = join(home, "return-receipt");
      writeFileSync(next, JSON.stringify({ transferId: back, revision: "b".repeat(40), relayRef: "refs/relay/return", checkout: "/return" }));
      own("begin", back, "1", "hub", "laptop", next);
      store.poll(laptop, [{ ...chat, pane: "codex-app:returned", session: "returned" }], [], () => false);
      expect(cli("hub-relay-owner", "accept", tree, back, "laptop", next, "codex-app:returned").status).toBe(0);
    } finally {
      writer.close();
      store.close();
    }
    renameSync(file, file + ".away");
    expect(accept().status).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(own("status")).toMatchObject({
      writableMachine: "laptop", generation: 2, pending: null, activeChat: { pane: "codex-app:returned" },
      chatHistory: [
        { machine: "laptop", pane: "codex-app:returned" }, { machine: "hub", pane },
        { machine: "laptop", pane: "codex-app:original" },
      ],
    });
    // An unrelated code-only transfer can still complete offline.
    const code = randomUUID(), move = randomUUID(), path = join(home, "code");
    writeFileSync(path, JSON.stringify({ transferId: move, revision: "c".repeat(40), relayRef: "refs/relay/code", checkout: "/code" }));
    relayOwnerCommand(owners, ["register", code, randomUUID(), "laptop"]);
    relayOwnerCommand(owners, ["begin", code, move, "0", "laptop", "hub", path]);
    const result = cli("hub-relay-owner", "accept", code, move, "hub", path);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ writableMachine: "hub", activeChat: null });
    expect(existsSync(file)).toBe(false);
  } finally {
    owners.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 20000);
