import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";

const snapshotCli = fileURLToPath(new URL("../scripts/hub-relay-snapshot.ts", import.meta.url));

it("relays edits in both directions while keeping the original laptop worktree and index intact", () => {
  const temp = mkdtempSync(join(tmpdir(), "am-relay-return-"));
  const laptop = join(temp, "laptop");
  const hub = join(temp, "hub");
  const db = new DatabaseSync(join(temp, "owners.db"));
  const worktree = randomUUID();
  const idea = randomUUID();
  const status = (op: string, ...args: string[]) => relayOwnerCommand(db, [op, worktree, ...args]);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
  const snapshot = (...args: string[]) => execFileSync(process.execPath, [snapshotCli, ...args], { encoding: "utf8" });

  function transfer(sourcePath: string, destinationRepo: string, generation: number, source: string, destination: string) {
    const id = randomUUID();
    const reportPath = join(temp, id + "-report.json");
    const receiptPath = join(temp, id + "-receipt.json");
    const checkout = join(temp, id + "-checkout");
    const output = snapshot(sourcePath);
    writeFileSync(reportPath, output);
    const report = JSON.parse(output);
    expect(status("begin", id, String(generation), source, destination, reportPath).writableMachine).toBeNull();
    git(sourcePath, "push", "--force-with-lease=" + report.relayRef + ":", destinationRepo, report.revision + ":" + report.relayRef);
    const args = [reportPath, checkout, destinationRepo, id];
    const received = snapshot("receive", ...args);
    expect(JSON.parse(received)).toMatchObject({ transferId: id, checkout, revision: report.revision, relayRef: report.relayRef });
    writeFileSync(receiptPath, snapshot("recover", ...args));
    expect(status("accept", id, destination, receiptPath)).toMatchObject({ writableMachine: destination, generation: generation + 1 });
    expect(git(checkout, "rev-parse", "HEAD").trim()).toBe(report.revision);
    return checkout;
  }

  try {
    git(temp, "init", "--initial-branch=topic", laptop);
    writeFileSync(join(laptop, "work.txt"), "base");
    git(laptop, "add", "work.txt");
    git(laptop, "-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "-c", "commit.gpgSign=false", "commit", "-m", "base");
    git(temp, "clone", "--no-hardlinks", laptop, hub);
    const base = git(laptop, "rev-parse", "HEAD");
    writeFileSync(join(laptop, "work.txt"), "staged on laptop");
    git(laptop, "add", "work.txt");
    writeFileSync(join(laptop, "work.txt"), "outbound edit");
    status("register", idea, "laptop");
    const hubWorktree = transfer(laptop, hub, 0, "laptop", "hub");
    expect(readFileSync(join(hubWorktree, "work.txt"), "utf8")).toBe("outbound edit");

    git(hubWorktree, "switch", "-c", "return-topic");
    writeFileSync(join(hubWorktree, "work.txt"), "return edit");
    const laptopReturn = transfer(hubWorktree, laptop, 1, "hub", "laptop");
    expect(readFileSync(join(laptopReturn, "work.txt"), "utf8")).toBe("return edit");
    expect(git(laptop, "rev-parse", "HEAD")).toBe(base);
    expect(git(laptop, "show", ":work.txt")).toBe("staged on laptop");
    expect(readFileSync(join(laptop, "work.txt"), "utf8")).toBe("outbound edit");
  } finally {
    db.close();
    rmSync(temp, { recursive: true, force: true });
  }
}, 30_000);
