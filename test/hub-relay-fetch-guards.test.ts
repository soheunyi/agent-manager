import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { createRelaySnapshot, receiveRelaySnapshot } from "../scripts/hub-relay-snapshot.ts";

it("runs the documented laptop checks and returns the same named branch twice", () => {
  const guide = readFileSync(new URL("../plugin/skills/relay/references/transfer.md", import.meta.url), "utf8");
  const body = guide.split("\n```sh\n").find(block => block.startsWith("set -eu\noffer="))?.split("\n```")[0];
  if (!body) throw Error("Missing return procedure");
  // Only run the exact reviewed block. Inspect any changed commands before updating this digest.
  expect(createHash("sha256").update(body).digest("hex")).toBe("01804f88714339ceeb34170b3f238afa9718cfc276a54c63835b3492e4520991");

  const root = mkdtempSync(join(tmpdir(), "am-repeat-"));
  const laptop = join(root, "laptop"), hub = join(root, "home project");
  const env = { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
    cwd, env, encoding: "utf8", stdio: "pipe", timeout: 10000,
  }).trim();
  const ledger = new DatabaseSync(":memory:"), tree = randomUUID();
  const own = (op: string, ...args: string[]) => relayOwnerCommand(ledger, [op, tree, ...args]);
  let generation = 0;
  function begin(src: string, dest: string, report: ReturnType<typeof createRelaySnapshot>) {
    const id = randomUUID(), file = join(root, id + ".json");
    writeFileSync(file, JSON.stringify(report));
    expect(own("begin", id, String(generation), src, dest, file).writableMachine).toBeNull();
    return id;
  }
  function finish(repo: string, dest: string, id: string, report: ReturnType<typeof createRelaySnapshot>) {
    const path = join(root, id), file = path + ".receipt";
    const receipt = receiveRelaySnapshot(repo, report, path, id);
    writeFileSync(file, JSON.stringify(receipt));
    expect(own("accept", id, dest, file)).toMatchObject({ generation: ++generation, writableMachine: dest });
    return { path, receipt };
  }
  try {
    git(root, "init", "-b", "main", laptop);
    writeFileSync(join(laptop, "file"), "initial");
    git(laptop, "add", "file");
    git(laptop, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-m", "base");
    git(root, "clone", "--no-local", laptop, hub);
    git(hub, "remote", "remove", "origin");
    git(laptop, "remote", "add", "--no-tags", "-t", "main", "hub", hub);
    own("register", randomUUID(), "laptop");
    let source = laptop, previous = "";
    for (const round of [1, 2]) {
      writeFileSync(join(source, "file"), "outgoing " + round);
      const out = createRelaySnapshot(source);
      const away = begin("laptop", "hub", out);
      git(source, "push", "--force-with-lease=" + out.relayRef + ":", "hub", out.revision + ":" + out.relayRef);
      const active = finish(hub, "hub", away, out).path;
      git(active, "switch", "-c", "topic");
      writeFileSync(join(active, "file"), "returned " + round);
      const report = createRelaySnapshot(active);
      expect(report.relayRef).toBe("refs/relay/topic");
      const id = begin("hub", "laptop", report), offer = "refs/relay-offers/" + id;
      const pull = (overrides: Record<string, string> = {}) => execFileSync("/bin/sh", ["-c", body], {
        cwd: root, stdio: "pipe", timeout: 10000, env: {
          ...env, receiving_repo: laptop, private_remote: "hub", expected_url: hub, transfer_id: id,
          base: report.base, revision: report.revision, relay_ref: report.relayRef, previous, ...overrides,
        },
      });
      expect(() => pull()).toThrow(); // Missing offer.
      git(hub, "update-ref", offer, report.base, "");
      expect(() => pull()).toThrow(); // Another commit.
      git(hub, "update-ref", offer, report.revision, report.base);
      expect(() => pull({ expected_url: laptop })).toThrow();
      expect(() => pull({ base: "1".repeat(40) })).toThrow();
      if (previous) {
        expect(() => pull({ previous: "" })).toThrow(); // Old create-only instructions.
        expect(() => pull({ previous: out.revision })).toThrow();
        expect(git(laptop, "rev-parse", report.relayRef)).toBe(previous);
      }
      expect(own("status").writableMachine).toBeNull();
      pull();
      const completed = finish(laptop, "laptop", id, report);
      expect(readFileSync(join(completed.path, "file"), "utf8")).toBe("returned " + round);
      source = completed.path;
      previous = completed.receipt.revision;
      git(hub, "update-ref", "--no-deref", "-d", offer, report.revision);
      // Retain the old synthetic branch before the next fixture reuses the name.
      if (round === 1) git(active, "branch", "-m", "archive-first");
    }
    expect(generation).toBe(4);
    expect(git(laptop, "rev-parse", "refs/relay/topic")).toBe(previous);
  } finally {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
