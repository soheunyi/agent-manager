import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const script = fileURLToPath(new URL("../scripts/hub-relay-snapshot.ts", import.meta.url));

it("ties the sender's checkpoint to the snapshot and its skipped paths", () => {
  const root = mkdtempSync(join(tmpdir(), "am-checkpoint-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const prepare = (input: object) => execFileSync(process.execPath, [script, "--handoff", root], {
    encoding: "utf8", input: JSON.stringify(input), stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    git("init", "--initial-branch=topic");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "-c", "commit.gpgSign=false",
      "commit", "--allow-empty", "-m", "base");
    writeFileSync(join(root, "change.txt"), "sample");
    writeFileSync(join(root, ".env.local"), "fixture");
    git("add", "--force", ".env.local", "change.txt");
    const handoff = { task: "Resume the import", done: "Cursor saved\nFixture written", next: "Run the interruption test" };
    const report = JSON.parse(prepare({ ...handoff, unrelated: "local only" }));
    expect(report.handoff).toEqual(handoff);
    expect(report.base).toBe(git("rev-parse", "HEAD"));
    expect(report.relayRef).toBe("refs/relay/topic");
    expect(git("show", report.revision + ":change.txt")).toBe("sample");
    expect(report.changed).toEqual(["change.txt"]);
    expect(report.skipped).toEqual([{ path: ".env.local", reason: "private path" }]);
    expect(() => prepare({ ...handoff, next: " " })).toThrow(/handoff field: next/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
