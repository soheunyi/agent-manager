import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { checkpointDigest, checksum, handoffFields, privateJson, verifyCheckpoint } from "../server/relayCheckpoint.ts";
import { checkRelayEvidence } from "../server/relayEvidence.ts";
import { uniqueId } from "../shared/hubProtocol.ts";

const maxNewFile = 50_000_000;
const privateDirectories = new Set([".agent-manager", ".aws", ".codex", ".ssh", ".gnupg", "node_modules"]);
const privateFilename = /^(?:\.env(?:\..*)?|\.am-token|\.netrc|id_(?:rsa|ecdsa|ed25519|dsa)(?!\.pub$).*|.*\.(?:key|pem|p12|pfx|jks|db|db-journal|db-shm|db-wal))$/i;
const credentialFiles = new Set([".envrc", ".pgpass", "credentials.json", ".git-credentials", ".npmrc", ".pypirc", ".claude.json"]);
const privateSubtrees = [
  ".claude/projects", ".claude/sessions", ".claude/history.jsonl", ".claude/.credentials.json",
  ".claude/debug", ".claude/session-env", ".claude/settings.local.json", ".claude/file-history",
  ".docker/config.json", ".kube/config",
  ".config/agent-manager", ".config/gh/hosts.yml", ".config/git/credentials",
  ".gemini/antigravity", ".gemini/antigravity-cli", "library/application support/claude/claude-code-sessions",
];
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type Git = (args: readonly string[], input?: Buffer) => Buffer;

function gitAt(cwd: string, index?: string, guarded = false): Git {
  // The caller's Git directory and index overrides must never affect this snapshot.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  env.GIT_OPTIONAL_LOCKS = "0";
  if (guarded) {
    env.GIT_NO_LAZY_FETCH = "1";
    env.GIT_ALLOW_PROTOCOL = "";
  }
  const flags = guarded ? ["-c", "core.hooksPath=/dev/null", "-c", "core.splitIndex=false",
    "-c", "core.untrackedCache=false"] : [];
  if (index) env.GIT_INDEX_FILE = index;
  return (args, input) => {
    const result = spawnSync("git", ["--no-replace-objects", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...flags, ...args], {
      cwd, env, input, maxBuffer: 16 * 1024 * 1024, timeout: 60_000, stdio: ["pipe", "pipe", "pipe"],
    });
    if (result.error || result.status !== 0) {
      throw new Error("Git " + args[0] + " failed" + (result.error ? " (" + result.error.message + ")" : "."));
    }
    return result.stdout;
  };
}

function line(git: Git, ...args: string[]) {
  return decoder.decode(git(args)).replace(/\r?\n$/, "");
}

function list(output: Buffer) {
  if (!output.length) return [];
  const fields = decoder.decode(output).split("\0");
  if (fields.pop() !== "") throw new Error("Expected a NUL-terminated Git path list.");
  return fields;
}

function pathsInput(paths: string[]) {
  return Buffer.from(paths.join("\0") + "\0");
}

function inside(root: string, path: string) {
  const rest = relative(root, path);
  return rest !== ".." && !rest.startsWith("../") && !isAbsolute(rest);
}

function skipPrivate(path: string) {
  const parts = path.toLowerCase().split("/");
  const name = parts.at(-1) ?? "";
  const bounded = "/" + parts.join("/") + "/";
  return (parts.length > 1 && (parts[0] === "dist" || parts[0] === "dist-fixture"))
    || privateFilename.test(name) || credentialFiles.has(name) || parts.some(part => privateDirectories.has(part))
    || privateSubtrees.some(subtree => bounded.includes("/" + subtree + "/"));
}

type Candidate = {
  path: string;
  change: "add" | "update" | "delete";
  fingerprint?: string;
  skipped?: "private path" | "new file exceeds 50 MB" | "unsupported file type";
};

function inspect(git: Git, root: string, worktree: Git, base: string): Candidate[] {
  const changed = list(git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames",
    "--ignore-submodules=none", "--name-status", "-z"]));
  const candidates = new Map<string, Candidate["change"]>();
  for (let i = 0; i < changed.length; i += 2) {
    const [status, path] = changed.slice(i, i + 2);
    if (!path || !status || !["M", "T", "D"].includes(status)) throw new Error("Unexpected Git worktree change.");
    candidates.set(path, status === "D" ? "delete" : "update");
  }
  for (const path of list(git(["ls-files", "--others", "--exclude-standard", "-z"]))) {
    if (!candidates.has(path)) candidates.set(path, "add");
  }

  // An explicitly staged addition can be ignored in a fresh index. Keep its
  // on-disk contents if it is still present, including dangling symlinks.
  const staged = list(worktree(["diff", "--cached", "--diff-filter=A", "--no-renames", "--name-only", "-z", base, "--"]));
  for (const path of staged) {
    if (candidates.has(path)) continue;
    try {
      const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) candidates.set(path, "add");
    } catch (error) {
      // A parent directory from the original index can have become a file.
      if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    }
  }

  return [...candidates.keys()].sort().map(path => {
    const change = candidates.get(path)!;
    if (skipPrivate(path)) return { path, change, skipped: "private path" };
    if (change === "delete") return { path, change };
    const fullPath = join(root, path);
    if (!inside(root, fullPath) || !inside(root, realpathSync(dirname(fullPath)))) {
      throw new Error("A changed path resolves outside the worktree.");
    }
    const stat = lstatSync(fullPath, { bigint: true });
    if (!stat.isFile() && !stat.isSymbolicLink()) return { path, change, skipped: "unsupported file type" };
    if (change === "add" && stat.size > maxNewFile) return { path, change, skipped: "new file exceeds 50 MB" };
    return { path, change, fingerprint: [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") };
  });
}

function checkWorktree(git: Git) {
  if (line(git, "config", "--type=bool", "--default=false", "--get", "core.sparseCheckout") === "true") {
    throw new Error("Relay snapshots require a full checkout.");
  }
  if (git(["ls-files", "--unmerged", "-z"]).length ||
      ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer"].some(name =>
        existsSync(line(git, "rev-parse", "--path-format=absolute", "--git-path", name)))) {
    throw new Error("Finish the Git operation before taking a relay snapshot.");
  }
}

// The preview and guarded handoff share the HEAD-based index and path
// policy. Avoid running repository hooks, filters or submodule commands as
// a side effect of a request to list files.
function checkPreviewPaths(git: Git, paths: string[]) {
  if (!paths.length) return;
  const attrs = list(git(["check-attr", "--all", "-z", "--stdin"], pathsInput(paths)));
  for (let i = 0; i < attrs.length; i += 3) {
    if (attrs[i + 1] === "filter")
      throw new Error("A Git filter may run. Review the checkout separately before transfer.");
  }
}

function inspectSource<T>(cwd: string, guarded: boolean, finish: (plan: {
  base: string; branch: string; candidates: Candidate[]; previewId: string; git: Git; verify: () => void;
}) => T) {
  const root = realpathSync(line(gitAt(cwd, undefined, guarded), "rev-parse", "--show-toplevel"));
  if (guarded && realpathSync(cwd) !== root) throw new Error("Select the exact checkout root for a relay preview.");
  const worktree = gitAt(root, undefined, guarded);
  checkWorktree(worktree);
  const branch = line(worktree, "branch", "--show-current");
  const base = line(worktree, "rev-parse", "--verify", "HEAD^{commit}");
  const scratch = realpathSync(tmpdir());
  if (inside(root, scratch)) throw new Error("Choose a temporary directory outside the worktree.");
  const temp = mkdtempSync(join(scratch, "am-relay-index-"));
  try {
    const git = gitAt(root, join(temp, "index"), guarded);
    git(["read-tree", base]);
    function scan() {
      if (guarded) {
        const tracked = list(git(["ls-files", "--stage", "-z"]));
        if (tracked.some(entry => entry.startsWith("160000 ")))
          throw new Error("Review submodules separately before transfer.");
        checkPreviewPaths(git, tracked.map(entry => entry.slice(entry.indexOf("\t") + 1)));
      }
      const found = inspect(git, root, worktree, base);
      if (guarded) checkPreviewPaths(git, found.filter(c => !c.skipped && c.change === "add").map(c => c.path));
      return found;
    }
    const candidates = scan();
    // This binds a local observation to a checkout, never an approval or
    // a content digest. The receiver still verifies the actual Git revision.
    const previewId = checksum(JSON.stringify(["source-v1", root, branch, base, candidates]));
    function verify() {
      checkWorktree(worktree);
      if (line(worktree, "rev-parse", "--verify", "HEAD^{commit}") !== base ||
          line(worktree, "branch", "--show-current") !== branch ||
          JSON.stringify(scan()) !== JSON.stringify(candidates)) {
        throw new Error("The worktree changed during the snapshot. Retry from a safe point.");
      }
    }
    return finish({ base, branch, candidates, previewId, git, verify });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function previewRelaySnapshot(cwd: string) {
  return inspectSource(cwd, true, ({ base, branch, candidates, previewId, verify }) => {
    verify();
    return {
      checkOnly: true, base, branch: branch || null, previewId,
      included: candidates.filter(c => !c.skipped).map(({ path, change }) => ({ path, change })),
      skipped: candidates.filter(c => c.skipped).map(({ path, skipped }) => ({ path, reason: skipped })),
    };
  });
}

export function createRelaySnapshot(cwd: string, expectedPreview?: string) {
  return inspectSource(cwd, expectedPreview !== undefined, ({ base, branch, candidates, previewId, git, verify }) => {
    if (expectedPreview !== undefined && expectedPreview !== previewId)
      throw new Error("The relay preview changed. Inspect the current worktree again.");
    const relayRef = "refs/relay/" + (branch || "detached-" + randomUUID());
    const accepted = candidates.filter(candidate => !candidate.skipped);
    const deletions = accepted.filter(candidate => candidate.change === "delete").map(candidate => candidate.path);
    const content = accepted.filter(candidate => candidate.change !== "delete").map(candidate => candidate.path);
    if (deletions.length) git(["update-index", "--force-remove", "-z", "--stdin"], pathsInput(deletions));
    if (content.length) git(["add", "--force", "--all", "--pathspec-from-file=-", "--pathspec-file-nul"], pathsInput(content));

    const allowed = new Set(accepted.map(candidate => candidate.path));
    const changed = list(git(["diff", "--cached", "--name-only", "--no-renames", "-z", base]));
    if (changed.some(path => !allowed.has(path))) throw new Error("Unexpected staged paths in the relay snapshot.");
    const tree = line(git, "write-tree");
    git(["read-tree", "--reset", base]);
    verify();
    const revision = changed.length === 0 ? base : line(git, "-c", "commit.gpgSign=false",
      "-c", "user.name=Agent Manager Relay", "-c", "user.email=relay@local.invalid",
      "commit-tree", tree, "-p", base, "-m", "Agent Manager relay snapshot");
    const skipped = candidates.filter(candidate => candidate.skipped).map(({ path, skipped }) => ({ path, reason: skipped }));
    return { base, revision, relayRef, changed, skipped };
  });
}

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

type RelayReceipt = Pick<ReturnType<typeof createRelaySnapshot>, "base" | "revision" | "relayRef" | "changed"> & { handoff?: unknown };

function relayReceipt(value: unknown): value is RelayReceipt {
  if (!value || typeof value !== "object") return false;
  const { base, revision, relayRef, changed } = value as Partial<RelayReceipt>;
  return typeof base === "string" && objectId.test(base) && typeof revision === "string" && objectId.test(revision)
    && typeof relayRef === "string" && relayRef.startsWith("refs/relay/")
    && Array.isArray(changed) && changed.every(path => typeof path === "string");
}

function verifyRelayReport(git: Git, manifest: unknown): asserts manifest is RelayReceipt {
  if (!relayReceipt(manifest)) throw new Error("Expected a relay snapshot report.");
  const { base, revision, relayRef, changed } = manifest;
  git(["check-ref-format", relayRef]);
  if (line(git, "rev-parse", "--verify", "--end-of-options", relayRef + "^{commit}") !== revision) {
    throw new Error("The received relay ref does not match the snapshot report.");
  }
  if (revision !== base && line(git, "rev-list", "--parents", "-n", "1", revision) !== revision + " " + base) {
    throw new Error("The received snapshot is not a single commit on the reported base.");
  }
  const actual = list(git(["diff", "--name-only", "--no-renames", "-z", base, revision, "--"])).sort();
  if (JSON.stringify(actual) !== JSON.stringify([...changed].sort()) || actual.some(skipPrivate)) {
    throw new Error("The received snapshot has unexpected changed paths.");
  }
}

// Clean Git status alone can hide line-ending or filter transformations. Check the
// actual file while writers are paused, only after confirming a regular Git blob.
function matchesCheckout(root: string, path: string, blob: Buffer) {
  const parts = path.split("/");
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    if (!lstatSync(dir).isDirectory()) return false;
  }
  const file = join(root, path);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== blob.length) return false;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || stat.dev !== opened.dev || stat.ino !== opened.ino) return false;
    const bytes = Buffer.alloc(blob.length + 1);
    return readSync(fd, bytes) === blob.length && bytes.subarray(0, blob.length).equals(blob);
  } finally {
    closeSync(fd);
  }
}

function researchReceipt(checkout: string, revision: string, fields: Record<string, string>) {
  if (!fields.decisions?.startsWith("decision-v1") && !fields.evidence?.startsWith("run-v1")) return {};
  const git = gitAt(checkout, undefined, true);
  const research = checkRelayEvidence(fields, path => {
    if (skipPrivate(path)) return;
    const entries = list(git(["ls-tree", "--full-tree", "-lz", revision, "--", path]));
    const match = /^(?:100644|100755) blob ([a-f0-9]+) +([0-9]+)\t(.+)$/.exec(entries[0] ?? "");
    if (entries.length !== 1 || !match || match[3] !== path || Number(match[2]) > 1024 * 1024) return;
    const blob = git(["cat-file", "blob", match[1]!]);
    return matchesCheckout(checkout, path, blob) ? blob : undefined;
  });
  if (line(git, "rev-parse", "--verify", "HEAD") !== revision) throw new Error("The receiving revision changed.");
  return { research };
}

export function receiveRelaySnapshot(cwd: string, manifest: unknown, destination: string, transferId?: string, recover = false) {
  if (transferId !== undefined && !uniqueId.test(transferId)) throw new Error("Expected a transfer UUID.");
  const git = gitAt(cwd);
  verifyRelayReport(git, manifest);
  const checkpointSha256 = verifyCheckpoint(manifest);
  const { revision, relayRef } = manifest;
  const checkout = resolve(destination);
  const local = gitAt(checkout);
  if (!recover) {
    if (existsSync(checkout)) throw new Error("Choose a new relay checkout path.");
    git(["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--", checkout, revision]);
  }
  const dir = (run: Git, flag: string) => realpathSync(line(run, "rev-parse", "--path-format=absolute", flag));
  if (dir(local, "--show-toplevel") !== realpathSync(checkout) ||
      dir(local, "--git-common-dir") !== dir(git, "--git-common-dir") ||
      dir(local, "--git-dir") === dir(local, "--git-common-dir") ||
      line(local, "rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" ||
      line(local, "rev-parse", "--verify", "HEAD") !== revision) {
    throw new Error("Expected the detached receiving worktree at the reported revision.");
  }
  // Git moves private worktree metadata along with a relocated checkout.
  // Record the original directory identities as well as the logical transfer.
  const identity = (path: string) => {
    const real = realpathSync(path);
    const stat = lstatSync(real, { bigint: true });
    return { real, device: String(stat.dev), inode: String(stat.ino) };
  };
  const worktree = identity(dir(local, "--git-dir"));
  // --git-path can resolve a final symlink before lstat sees it.
  const marker = join(worktree.real, "am-relay-receipt");
  const binding = JSON.stringify({
    transferId: transferId ?? null, revision, relayRef, base: manifest.base,
    checkpointSha256, checkout: identity(checkout), common: identity(dir(local, "--git-common-dir")), worktree,
  });
  // Save a private, provisional binding before cleanliness checks. A retry
  // can finish validation, but only a verified checkout gets a final receipt.
  const pending = marker + ".pending";
  let finalize = !recover;
  if (!recover) {
    writeFileSync(pending, binding, { mode: 0o600, flag: "wx" });
  } else {
    const complete = lstatSync(marker, { throwIfNoEntry: false });
    const file = complete ? marker : pending;
    const stat = complete ?? lstatSync(pending, { throwIfNoEntry: false });
    if (!stat) throw new Error("Missing relay binding. Preserve this checkout and receive into a new directory.");
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 32768 ||
        readFileSync(file, "utf8") !== binding) {
      throw new Error("Checkout belongs to another transfer or its location changed.");
    }
    finalize = !complete;
  }
  checkWorktree(local);
  // Status can omit tracked edits marked assume-unchanged (lowercase)
  // or skip-worktree (S). Never clear flags in the operator's checkout.
  if (list(local(["ls-files", "-v", "-z"])).some(entry => /^[Sa-z] /.test(entry))) {
    throw new Error("Cannot verify a receiving checkout with hidden index entries.");
  }
  if (local(["status", "--porcelain=v1", "--untracked-files=all", "--ignored", "--ignore-submodules=none", "-z"]).length) {
    throw new Error("The receiving worktree has local changes.");
  }
  const evidence = checkpointSha256
    ? researchReceipt(checkout, revision, handoffFields(manifest.handoff))
    : {};
  if (finalize) {
    linkSync(pending, marker); // Publish atomically without overwriting a concurrent recovery.
    unlinkSync(pending);
  }
  return {
    checkout: checkpointSha256 ? realpathSync(checkout) : checkout, revision, relayRef,
    ...(transferId && { transferId }), ...(checkpointSha256 && { checkpointSha256 }), ...evidence,
  };
}

// Recompute from the receiver's current checkout. Never trust a saved research
// verdict or change directory based on a path supplied by the report.
function checkEvidence(reportFile: string, receiptFile: string, transferId: string) {
  const report = privateJson(reportFile);
  const receipt = privateJson(receiptFile) as Record<string, unknown>;
  const cwd = realpathSync(process.cwd());
  if (!relayReceipt(report) || !uniqueId.test(transferId) || receipt?.transferId !== transferId ||
      receipt.checkout !== cwd || receipt.revision !== report.revision || receipt.relayRef !== report.relayRef ||
      receipt.checkpointSha256 !== verifyCheckpoint(report)) {
    throw new Error("The receipt does not match this checkout and transfer.");
  }
  const dir = line(gitAt(cwd, undefined, true), "rev-parse", "--absolute-git-dir");
  if (!lstatSync(join(dir, "am-relay-receipt"), { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Recover the original receipt before checking evidence.");
  }
  const current = receiveRelaySnapshot(cwd, report, cwd, transferId, true);
  return current.research ?? { status: "hold", reason: "no-verified-references" };
}

// Run from the new Codex thread after acceptance and before its first edit.
// Reuse the recovery checks for the original marker, directory and clean tree.
function acknowledge(file: string, transferId: string, challenge: string) {
  const thread = process.env.CODEX_THREAD_ID;
  if (!thread || !uniqueId.test(thread) || !uniqueId.test(transferId) || !uniqueId.test(challenge))
    throw new Error("Expected the receiving Codex thread, transfer and challenge");
  const report = privateJson(file);
  if (!verifyCheckpoint(report)) throw new Error("A verified checkpoint is required");
  const cwd = process.cwd();
  const receipt = receiveRelaySnapshot(cwd, report, cwd, transferId, true);
  return { transferId, challenge, chat: "codex-app:" + thread, revision: receipt.revision,
    checkpointSha256: receipt.checkpointSha256, checkoutSha256: checksum(receipt.checkout) };
}

if (import.meta.main) {
  try {
    const [command, a, b, extra, transferId] = process.argv.slice(2);
    const usage = "Usage: node scripts/hub-relay-snapshot.ts [--preview] [worktree] or --handoff WORKTREE [--expect-preview DIGEST] or {receive|recover} REPORT DESTINATION [repository [transfer-uuid]] or check-evidence REPORT RECEIPT TRANSFER or acknowledge REPORT TRANSFER CHALLENGE";
    let result;
    if (command === "check-evidence") {
      if (!a || !b || !extra || process.argv.length !== 6) throw new Error(usage);
      result = checkEvidence(a, b, extra);
      if (result.status !== "matched") process.exitCode = 2;
    } else if (command === "acknowledge") {
      if (!a || !b || !extra || process.argv.length !== 6) throw new Error("Expected acknowledge REPORT TRANSFER CHALLENGE");
      result = acknowledge(a, b, extra);
    } else if (command === "receive" || command === "recover") {
      if (!a || !b || process.argv.length > 7) throw new Error(usage);
      result = receiveRelaySnapshot(extra ?? process.cwd(), privateJson(a), b, transferId, command === "recover");
    } else if (command === "--preview") {
      if (b !== undefined) throw new Error(usage);
      result = previewRelaySnapshot(a ?? process.cwd());
    } else if (command === "--handoff") {
      if (b !== undefined && (b !== "--expect-preview" || !extra || !/^[a-f0-9]{64}$/.test(extra) ||
          process.argv.length !== 6)) throw new Error(usage);
      const handoff = handoffFields(privateJson(0));
      const report = { ...createRelaySnapshot(a ?? process.cwd(), extra), handoff };
      result = { ...report, checkpointSha256: checkpointDigest(report) };
    } else {
      if (a !== undefined) throw new Error(usage);
      result = createRelaySnapshot(command ?? process.cwd());
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Relay snapshot failed.");
    process.exitCode = 1;
  }
}
