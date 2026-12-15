import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { receiveRelaySnapshot } from "../scripts/hub-relay-snapshot.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));

it("installs relay with Agent Manager, leaves an unrelated skill alone and uninstalls cleanly", () => {
  const home = mkdtempSync(join(tmpdir(), "am-relay-install-"));
  const codex = join(home, ".agents/skills/relay"),
    claude = join(home, ".claude/skills/relay");
  const foreign = join(home, "other-skill");
  const run = (op: string) =>
    execFileSync(process.execPath, [join(repo, "scripts/skill.ts"), op], {
      env: { HOME: home, PATH: join(home, "empty-bin") },
      encoding: "utf8",
      stdio: "pipe",
    });
  try {
    mkdirSync(join(home, ".agents"));
    mkdirSync(dirname(claude), { recursive: true });
    mkdirSync(foreign);
    symlinkSync(foreign, claude);
    run("install");
    expect(realpathSync(codex)).toBe(realpathSync(join(repo, "plugin/skills/relay")));
    expect(realpathSync(claude)).toBe(realpathSync(foreign));
    expect(run("install")).toContain("Codex relay: unchanged");
    expect(run("status")).toContain("Codex relay: installed");
    run("uninstall");
    expect(existsSync(codex)).toBe(false);
    expect(realpathSync(claude)).toBe(realpathSync(foreign));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("carries a detached checkpoint to a new checkout without attaching HEAD or disturbing the index", () => {
  const dir = mkdtempSync(join(tmpdir(), "am-detached-"));
  const source = join(dir, "source"),
    dest = join(dir, "receiving"),
    checkout = join(dir, "received");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  try {
    git(dir, "init", "--initial-branch=main", source);
    git(
      source,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "--allow-empty",
      "-m",
      "base",
    );
    git(dir, "clone", "--no-hardlinks", source, dest);
    git(source, "switch", "--detach");
    const base = git(source, "rev-parse", "HEAD");
    writeFileSync(join(source, "staged"), "first");
    git(source, "add", "staged");
    writeFileSync(join(source, "staged"), "second");
    writeFileSync(join(source, "untracked"), "extra");
    writeFileSync(join(source, ".env.local"), "private fixture");
    const index = readFileSync(join(source, ".git/index"));
    const refs = git(source, "show-ref");
    const handoff = { task: "Check import", done: "First change", next: "Verify state" };
    const snapshot = () =>
      JSON.parse(
        execFileSync(process.execPath, [join(repo, "scripts/hub-relay-snapshot.ts"), "--handoff", source], {
          encoding: "utf8",
          input: JSON.stringify(handoff),
          stdio: "pipe",
        }),
      );
    const report = snapshot();
    expect(report.relayRef).toMatch(/^refs\/relay\/detached-[a-f0-9-]{36}$/);
    expect(snapshot().relayRef).not.toBe(report.relayRef);
    expect(report.handoff).toEqual(handoff);
    expect(report.changed).toEqual(["staged", "untracked"]);
    expect(report.skipped).toEqual([{ path: ".env.local", reason: "private path" }]);
    expect(git(source, "branch", "--show-current")).toBe("");
    expect(git(source, "rev-parse", "HEAD")).toBe(base);
    expect(git(source, "show-ref")).toBe(refs);
    expect(readFileSync(join(source, ".git/index"))).toEqual(index);
    expect(git(source, "show", ":staged")).toBe("first");
    git(source, "push", "--force-with-lease=" + report.relayRef + ":", dest, report.revision + ":" + report.relayRef);
    const id = randomUUID();
    const receipt = receiveRelaySnapshot(dest, report, checkout, id);
    expect(receiveRelaySnapshot(dest, report, checkout, id, true)).toEqual(receipt);
    expect(readFileSync(join(checkout, "staged"), "utf8")).toBe("second");
    expect(readFileSync(join(checkout, "untracked"), "utf8")).toBe("extra");
    expect(existsSync(join(checkout, ".env.local"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);
