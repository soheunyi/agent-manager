import { execFileSync } from "node:child_process";
import { readdirSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { previewRelaySnapshot, createRelaySnapshot, receiveRelaySnapshot } from "../scripts/hub-relay-snapshot.ts";

function fixture(use: (root: string, git: (...args: string[]) => string) => void) {
  const root = mkdtempSync(join(tmpdir(), "am-relay-fixture-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
  try {
    git("init", "--initial-branch=codex/fixture");
    git("config", "user.name", "Snapshot Fixture");
    git("config", "user.email", "snapshot@example.test");
    git("config", "commit.gpgSign", "false");
    writeFileSync(join(root, "existing.txt"), "base\n");
    writeFileSync(join(root, "delete.txt"), "delete me\n");
    writeFileSync(join(root, ".gitignore"), "ignored.txt\n");
    git("add", ".");
    git("commit", "-m", "Fixture base");
    use(root, git);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it("captures live edits, deletions and literal new paths without changing the source refs, index or files", () => {
  fixture((root, git) => {
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(root, "existing.txt"), "staged\n");
    git("add", "existing.txt");
    writeFileSync(join(root, "existing.txt"), "on disk\n");
    rmSync(join(root, "delete.txt"));
    const literal = ":new [file]\nline.txt";
    writeFileSync(join(root, literal), "new\n");
    symlinkSync("existing.txt", join(root, "shortcut"));
    const index = readFileSync(join(root, ".git/index"));
    const refs = git("show-ref");

    const result = createRelaySnapshot(root);
    expect(result).toMatchObject({
      base, relayRef: "refs/relay/codex/fixture",
      changed: [literal, "delete.txt", "existing.txt", "shortcut"].sort(), skipped: [],
    });
    expect(git("rev-parse", result.revision + "^")).toBe(base);
    expect(git("show", result.revision + ":existing.txt")).toBe("on disk");
    expect(git("show", result.revision + ":" + literal)).toBe("new");
    expect(git("show", result.revision + ":shortcut")).toBe("existing.txt");
    expect(git("ls-tree", result.revision, "delete.txt")).toBe("");
    expect(git("show-ref")).toBe(refs);
    expect(readFileSync(join(root, ".git/index"))).toEqual(index);
    expect(readFileSync(join(root, "existing.txt"), "utf8")).toBe("on disk\n");
    expect(lstatSync(join(root, "shortcut")).isSymbolicLink()).toBe(true);
  });
});

it("omits ignored, oversized and private paths from the generated tree", () => {
  fixture((root, git) => {
    writeFileSync(join(root, "ignored.txt"), "ignored fixture\n");
    writeFileSync(join(root, ".env.local"), "simulated local config\n");
    writeFileSync(join(root, "huge.dat"), "");
    truncateSync(join(root, "huge.dat"), 50_000_001);
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "node_modules", "dependency"), "fixture\n");
    writeFileSync(join(root, "new.txt"), "include me\n");

    const result = createRelaySnapshot(root);
    expect(result.skipped).toEqual([
      { path: ".env.local", reason: "private path" },
      { path: "huge.dat", reason: "new file exceeds 50 MB" },
      { path: "node_modules/dependency", reason: "private path" },
    ]);
    expect(result.changed).toEqual(["new.txt"]);
    expect(git("ls-tree", "-r", "--name-only", result.revision).split("\n")).toEqual(
      [".gitignore", "delete.txt", "existing.txt", "new.txt"],
    );
  });
});

it("treats a tracked file replaced by a directory as a deletion plus only eligible new files", () => {
  fixture((root, git) => {
    rmSync(join(root, "delete.txt"));
    mkdirSync(join(root, "delete.txt"));
    writeFileSync(join(root, "delete.txt", ".env"), "simulated secret\n");
    writeFileSync(join(root, "delete.txt", "child.txt"), "include me\n");

    const result = createRelaySnapshot(root);
    expect(result.changed).toEqual(["delete.txt", "delete.txt/child.txt"]);
    expect(git("ls-tree", "-r", "--name-only", result.revision).split("\n")).toContain("delete.txt/child.txt");
    expect(git("ls-tree", "-r", "--name-only", result.revision).split("\n")).not.toContain("delete.txt/.env");
  });
});

it("reuses the base for a clean snapshot and refuses an in-progress Git operation", () => {
  fixture((root, git) => {
    const base = git("rev-parse", "HEAD");
    expect(createRelaySnapshot(root)).toEqual({
      base, revision: base, relayRef: "refs/relay/codex/fixture", changed: [], skipped: [],
    });
    writeFileSync(join(root, ".git/MERGE_HEAD"), base + "\n");
    expect(() => createRelaySnapshot(root)).toThrow("Finish the Git operation");
  });
});

it("receives the reported revision into a new detached checkout after a private Git transfer", () => {
  fixture((root, git) => {
    const receiverRoot = mkdtempSync(join(tmpdir(), "am-relay-receiver-"));
    const receiver = join(receiverRoot, "repository");
    const checkout = join(receiverRoot, "work");
    try {
      execFileSync("git", ["clone", "--no-hardlinks", root, receiver], { stdio: "pipe" });
      writeFileSync(join(root, "existing.txt"), "return work\n");
      const report = createRelaySnapshot(root);
      git("push", "--force-with-lease=" + report.relayRef + ":", receiver, report.revision + ":" + report.relayRef);
      expect(() => git("push", "--force-with-lease=" + report.relayRef + ":", receiver,
        report.base + ":" + report.relayRef)).toThrow();
      expect(() => receiveRelaySnapshot(receiver, { ...report, revision: report.base }, checkout))
        .toThrow("does not match");
      expect(() => receiveRelaySnapshot(receiver, { ...report, changed: [] }, checkout))
        .toThrow("unexpected changed paths");
      expect(existsSync(checkout)).toBe(false);

      expect(receiveRelaySnapshot(receiver, report, checkout).revision).toBe(report.revision);
      expect(readFileSync(join(checkout, "existing.txt"), "utf8")).toBe("return work\n");
      expect(readFileSync(join(receiver, "existing.txt"), "utf8")).toBe("base\n");
      expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" }).trim())
        .toBe(report.revision);
      expect(() => receiveRelaySnapshot(receiver, report, checkout)).toThrow("new relay checkout path");
    } finally {
      rmSync(receiverRoot, { recursive: true, force: true });
    }
  });
});

it("previews the working files in a temporary index without changing refs, objects or the staged version", () => {
  fixture((root, git) => {
    const file = join(root, "existing.txt");
    writeFileSync(file, "staged\n");
    git("add", "existing.txt");
    writeFileSync(file, "working version\n");
    rmSync(join(root, "delete.txt"));
    writeFileSync(join(root, ".env"), "excluded\n");
    writeFileSync(join(root, "ignored.txt"), "ignored\n");
    git("add", "-f", "ignored.txt");
    writeFileSync(join(root, "ignored.txt"), "working only\n");
    writeFileSync(join(root, "new\nfile"), "new\n");
    writeFileSync(join(root, "large"), "");
    truncateSync(join(root, "large"), 50_000_001);
    git("config", "core.splitIndex", "true");
    const inventory = () => ({
      refs: git("show-ref"),
      objects: git("cat-file", "--batch-all-objects", "--batch-check=%(objectname)"),
      index: readFileSync(join(root, ".git/index")),
      entries: readdirSync(join(root, ".git")).sort(),
    });
    const before = inventory();
    const preview = previewRelaySnapshot(root);
    expect(preview).toEqual({
      checkOnly: true, base: git("rev-parse", "HEAD"), branch: "codex/fixture", previewId: expect.stringMatching(/^[a-f0-9]{64}$/),
      included: [
        { path: "delete.txt", change: "delete" },
        { path: "existing.txt", change: "update" },
        { path: "ignored.txt", change: "add" },
        { path: "new\nfile", change: "add" },
      ],
      skipped: [{ path: ".env", reason: "private path" }, { path: "large", reason: "new file exceeds 50 MB" }],
    });
    expect(previewRelaySnapshot(root)).toEqual(preview);
    expect(inventory()).toEqual(before);
    const result = createRelaySnapshot(root, preview.previewId);
    expect(result.changed).toEqual(preview.included.map(c => c.path));
    expect(result.skipped).toEqual(preview.skipped);
    expect(git("show", result.revision + ":existing.txt")).toBe("working version");
    expect(git("show", ":existing.txt")).toBe("staged");
  });
});

it("refuses stale handoffs before writing blobs, including a new file, same path edit or detached branch", () => {
  fixture((root, git) => {
    const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [
      join(process.cwd(), "scripts/hub-relay-snapshot.ts"), ...args,
    ], { encoding: "utf8", stdio: "pipe", input: JSON.stringify({ task: "t", done: "d", next: "n" }) }));
    const read = () => run("--preview", root);
    const handoff = (id: string) => run("--handoff", root, "--expect-preview", id);
    const before = git("count-objects");
    const clean = read();
    writeFileSync(join(root, "other-work"), "first\n");
    expect(() => handoff(clean.previewId)).toThrow(/preview changed/);
    const first = read();
    writeFileSync(join(root, "other-work"), "replacement\n");
    expect(() => handoff(first.previewId)).toThrow(/preview changed/);
    expect(git("count-objects")).toBe(before);
    const current = read();
    git("switch", "--detach");
    expect(() => handoff(current.previewId)).toThrow(/preview changed/);
    const detached = read();
    expect(detached.branch).toBeNull();
    const confirmed = handoff(detached.previewId);
    expect(confirmed.changed).toEqual(["other-work"]);
    expect(confirmed).not.toHaveProperty("previewId");
    expect(confirmed.checkpointSha256).toMatch(/^[0-9a-f]{64}$/);
  });
}, 20000);

it("does not invoke post-index-change or configured clean drivers during preview", () => {
  fixture((root, git) => {
    const marker = join(root, "side-effect");
    const hook = join(root, ".git/hooks/post-index-change");
    writeFileSync(hook, "#!/bin/sh\ntouch side-effect\n", { mode: 0o700 });
    expect(previewRelaySnapshot(root).included).toHaveLength(0);
    expect(existsSync(marker)).toBe(false);
    git("config", "filter.demo.clean", "touch side-effect && cat");
    writeFileSync(join(root, ".gitattributes"), "existing.txt filter=demo\n");
    writeFileSync(join(root, "existing.txt"), "changed\n");
    expect(() => previewRelaySnapshot(root)).toThrow(/Git filter/);
    expect(existsSync(marker)).toBe(false);
  });
});

it("refuses a nested directory, a Git link and a temporary index under the project", () => {
  fixture((root, git) => {
    const nested = join(root, "nested");
    mkdirSync(nested);
    expect(() => previewRelaySnapshot(nested)).toThrow(/exact checkout root/);
    const cmd = join(process.cwd(), "scripts/hub-relay-snapshot.ts");
    expect(() => execFileSync(process.execPath, [cmd, "--preview", root], {
      env: { ...process.env, TMPDIR: nested, TMP: nested, TEMP: nested }, stdio: "pipe",
    })).toThrow(/temporary directory outside/);
    expect(readdirSync(nested)).toEqual([]);
    git("update-index", "--add", "--cacheinfo", "160000", git("rev-parse", "HEAD"), "sub");
    git("commit", "-m", "Submodule");
    expect(() => previewRelaySnapshot(root)).toThrow(/submodules/);
  });
});
