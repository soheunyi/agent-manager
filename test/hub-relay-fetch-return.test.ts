import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { createRelaySnapshot, receiveRelaySnapshot } from "../scripts/hub-relay-snapshot.ts";

it.each([true, false])("returns a detached checkout using only the laptop remote (edited: %s)", edited => {
  const root = mkdtempSync(join(tmpdir(), "am-return-fetch-"));
  const laptop = join(root, "laptop"), hub = join(root, "hub");
  const env = { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd, env, encoding: "utf8", stdio: "pipe", timeout: 10000,
  }).trim();
  const local = (...args: string[]) => git(laptop, ...args);
  const home = (...args: string[]) => git(hub, ...args);
  const ledger = new DatabaseSync(":memory:"), tree = randomUUID(), id = randomUUID();
  const own = (op: string, ...args: string[]) => relayOwnerCommand(ledger, [op, tree, ...args]);
  const offer = "refs/relay-offers/" + id;
  try {
    git(root, "init", "-b", "main", laptop);
    writeFileSync(join(laptop, "task"), "base");
    local("add", "task");
    local("-c", "user.name=Fixture", "-c", "user.email=t@example.invalid", "commit", "-m", "base");
    const base = local("rev-parse", "HEAD");
    git(root, "clone", "--no-local", laptop, hub);
    home("remote", "remove", "origin");
    home("switch", "--detach");
    expect(home("remote")).toBe("");
    local("remote", "add", "--no-tags", "-t", "main", "hub", hub);
    expect(local("remote", "get-url", "--all", "hub")).toBe(hub);
    writeFileSync(join(laptop, "task"), "staged");
    local("add", "task");
    writeFileSync(join(laptop, "task"), "work in progress");
    const index = readFileSync(join(laptop, ".git/index"));
    const fetchHead = join(laptop, ".git/FETCH_HEAD");
    writeFileSync(fetchHead, "preserve\n");
    if (edited) writeFileSync(join(hub, "task"), "return");
    const report = createRelaySnapshot(hub);
    const { revision, relayRef } = report;
    expect(report.base).toBe(base);
    expect(revision === base).toBe(!edited);
    const manifest = join(root, "report.json"), receipt = join(root, "receipt.json");
    writeFileSync(manifest, JSON.stringify(report));
    own("register", randomUUID(), "hub");
    own("bind", "0", "hub", "codex-app:home");
    expect(own("begin", id, "0", "hub", "laptop", manifest).writableMachine).toBeNull();

    // Publish once. A retry cannot overwrite an offer or clean up a different commit.
    home("update-ref", "--no-deref", offer, revision, "");
    expect(() => home("update-ref", "--no-deref", offer, base, "")).toThrow();
    home("tag", "unrelated", revision);
    expect(local("ls-remote", "--refs", "--exit-code", "hub", offer)).toBe(revision + "\t" + offer);
    const fetchReturn = () => local("fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules",
      "--refmap=", "hub", revision);
    fetchReturn();
    fetchReturn();
    if (edited) {
      local("update-ref", relayRef, base, "");
      expect(() => local("update-ref", "--no-deref", relayRef, revision, "")).toThrow();
      expect(local("rev-parse", relayRef)).toBe(base);
      expect(() => home("update-ref", "--no-deref", "-d", offer, base)).toThrow();
      expect(own("status").writableMachine).toBeNull();
      local("update-ref", "-d", relayRef, base);
    }
    local("update-ref", "--no-deref", relayRef, revision, "");
    const dest = join(root, "fresh checkout");
    expect(existsSync(dest)).toBe(false);
    const received = receiveRelaySnapshot(laptop, report, dest, id);
    writeFileSync(receipt, JSON.stringify(received));
    expect(own("accept", id, "laptop", receipt, "codex-app:local")).toMatchObject({
      generation: 1, writableMachine: "laptop", activeChat: { pane: "codex-app:local" },
    });
    home("update-ref", "--no-deref", "-d", offer, revision);
    expect(home("for-each-ref", offer)).toBe("");
    expect(receiveRelaySnapshot(laptop, report, dest, id, true)).toEqual(received);
    expect(readFileSync(join(dest, "task"), "utf8")).toBe(edited ? "return" : "base");
    expect(local("for-each-ref", "refs/tags", "refs/remotes", "refs/relay-offers")).toBe("");
    expect(local("rev-parse", "HEAD")).toBe(base);
    expect(readFileSync(fetchHead, "utf8")).toBe("preserve\n");
    expect(readFileSync(join(laptop, ".git/index"))).toEqual(index);
    expect(readFileSync(join(laptop, "task"), "utf8")).toBe("work in progress");
  } finally {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);
