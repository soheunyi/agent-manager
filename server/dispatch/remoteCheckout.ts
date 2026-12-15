// Destination-side preflight. Only the local operator supplies filesystem paths.
// The active owner and the accepted transfer must come from the hub independently.
import { execFileSync } from "node:child_process";
import { constants, closeSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { localPath, type MachinePath } from "../../shared/machineIdentity.ts";
import { relayChatPane, type RelayChat } from "../hubRelayChats.ts";
import { machineName, uniqueId } from "../../shared/hubProtocol.ts";

export interface CheckoutBinding {
  machine: string;
  role: "cpu" | "hub";
  worktree: string;
  idea: string;
  generation: number;
  revision: string;
  root: string;
  repository: string;
  checkout: MachinePath;
  transferId?: string;
  branch?: string;
}

interface OwnerSnapshot {
  worktree: string;
  idea: string;
  owner: string;
  writableMachine: string | null;
  generation: number;
  pending: unknown;
  activeChat: RelayChat | null;
  transfer?: {
    id: string;
    worktree: string;
    destination: string;
    state: string;
    generation: number;
    revision: string;
    relayRef: string;
  };
}

// Use the complete owner record. Only null or an independently bound
// checkout of this same idea can clear the desktop writer check.
export function chatAllowsDispatch(owner: OwnerSnapshot) {
  const chat = owner.activeChat;
  return chat === null || (!!chat && typeof chat === "object" && !Array.isArray(chat) &&
    typeof chat.worktree === "string" && uniqueId.test(chat.worktree) && chat.worktree !== owner.worktree &&
    chat.idea === owner.idea && typeof chat.machine === "string" && machineName.test(chat.machine) &&
    typeof chat.pane === "string" && relayChatPane.test(chat.pane) && typeof chat.binding === "string" &&
    (chat.binding === "initial-" + chat.worktree || uniqueId.test(chat.binding)));
}

function requireDirectory(path: string) {
  if (typeof path !== "string" || !isAbsolute(path) || /[\0\r\n]/.test(path))
    throw new Error("Expected a local absolute directory");
  const real = realpathSync(path);
  const stat = statSync(real, { bigint: true });
  if (!stat.isDirectory()) throw new Error("Expected a local directory");
  return { real, device: String(stat.dev), inode: String(stat.ino) };
}

function git(cwd: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  try {
    return execFileSync(
      "git",
      [
        "--no-replace-objects",
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      {
        cwd,
        env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
        timeout: 5000,
        maxBuffer: 1024 * 1024,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).replace(/\r?\n$/, "");
  } catch {
    throw new Error("Local Git verification failed");
  }
}

function readMarker(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 32768 || stat.uid !== process.getuid?.() || stat.mode & 0o077) {
      throw new Error("Invalid private checkout marker");
    }
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

function sameDirectory(a: ReturnType<typeof requireDirectory>, b: ReturnType<typeof requireDirectory>) {
  return a.real === b?.real && a.device === b.device && a.inode === b.inode;
}

export function inspectRemoteCheckout(binding: CheckoutBinding, owner: OwnerSnapshot) {
  const { machine, role, idea, worktree, generation, revision, transferId } = binding;
  if (
    typeof machine !== "string" ||
    !machineName.test(machine) ||
    !["hub", "cpu"].includes(role) ||
    ![idea, worktree].every((id) => typeof id === "string" && uniqueId.test(id)) ||
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    typeof revision !== "string" ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)
  )
    throw new Error("Invalid local checkout binding");
  if (
    owner.worktree !== worktree ||
    owner.idea !== idea ||
    owner.generation !== generation ||
    owner.pending !== null ||
    owner.writableMachine !== machine ||
    owner.owner !== machine
  ) {
    throw new Error("Stale or pending ownership");
  }
  // Owner status includes the active chat of the idea. An independent
  // worker on a different checkout of that idea does not share its writer.
  if (!chatAllowsDispatch(owner)) throw new Error("Checkout chat ownership not verified");
  const root = requireDirectory(binding.root);
  const checkout = requireDirectory(localPath(machine, binding.checkout));
  const rest = relative(root.real, checkout.real);
  if (!rest || rest === ".." || rest.startsWith(".." + sep) || isAbsolute(rest) || root.real === sep) {
    throw new Error("Checkout outside the allowed root");
  }
  const repo = requireDirectory(binding.repository);
  const cwd = checkout.real;
  const directory = (at: string, flag: string) =>
    requireDirectory(git(at, "rev-parse", "--path-format=absolute", flag));
  const common = directory(cwd, "--git-common-dir"),
    worktreeDir = directory(cwd, "--git-dir");
  const repoRoot = git(repo.real, "rev-parse", "--is-bare-repository") === "true" ? "--git-dir" : "--show-toplevel";
  if (
    !sameDirectory(repo, directory(repo.real, repoRoot)) ||
    !sameDirectory(checkout, directory(cwd, "--show-toplevel")) ||
    !sameDirectory(common, directory(repo.real, "--git-common-dir")) ||
    sameDirectory(common, worktreeDir)
  ) {
    throw new Error("Expected a linked checkout of the configured repository");
  }
  if (git(cwd, "rev-parse", "--verify", "HEAD^{commit}") !== revision) throw new Error("Checkout revision changed");
  if (
    git(cwd, "config", "--type=bool", "--default=false", "--get", "core.sparseCheckout") !== "false" ||
    git(cwd, "ls-files", "--unmerged", "-z") ||
    git(cwd, "ls-files", "-v", "-z")
      .split("\0")
      .some((entry) => /^[Sa-z] /.test(entry)) ||
    ["MERGE_HEAD", "REVERT_HEAD", "CHERRY_PICK_HEAD", "rebase-apply", "rebase-merge", "sequencer", "BISECT_START"].some(
      (name) => {
        try {
          statSync(join(worktreeDir.real, name));
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      },
    )
  )
    throw new Error("Checkout is sparse or a Git operation is in progress");
  if (git(cwd, "status", "--porcelain=v1", "--ignored", "--untracked-files=all", "-z"))
    throw new Error("Checkout has local changes");

  const branch = git(cwd, "rev-parse", "--symbolic-full-name", "HEAD");
  if (transferId !== undefined || role === "hub") {
    const transfer = owner.transfer;
    if (
      typeof transferId !== "string" ||
      !uniqueId.test(transferId) ||
      !transfer ||
      transfer.id !== transferId ||
      transfer.worktree !== worktree ||
      transfer.destination !== machine ||
      transfer.revision !== revision ||
      transfer.state !== "accepted" ||
      !Number.isSafeInteger(transfer.generation) ||
      transfer.generation < 0 ||
      transfer.generation + 1 !== generation ||
      typeof transfer.relayRef !== "string" ||
      !transfer.relayRef.startsWith("refs/relay/") ||
      branch !== "HEAD" ||
      binding.branch !== undefined
    ) {
      throw new Error("A current accepted transfer and detached checkout are required");
    }
    git(cwd, "check-ref-format", transfer.relayRef);
    if (git(cwd, "rev-parse", "--verify", "--end-of-options", transfer.relayRef + "^{commit}") !== revision) {
      throw new Error("Relay ref has moved");
    }
    const marker = readMarker(join(worktreeDir.real, "am-relay-receipt"));
    if (
      marker.transferId !== transferId ||
      marker.revision !== revision ||
      marker.relayRef !== transfer.relayRef ||
      !sameDirectory(checkout, marker.checkout) ||
      !sameDirectory(common, marker.common) ||
      !sameDirectory(worktreeDir, marker.worktree)
    )
      throw new Error("Checkout marker does not match the accepted transfer");
  } else if (
    typeof binding.branch !== "string" ||
    branch !== "refs/heads/" + binding.branch ||
    ["main", "master"].includes(binding.branch) ||
    owner.transfer !== undefined
  ) {
    throw new Error("Expected a dedicated CPU task branch");
  }
  if (
    !sameDirectory(checkout, requireDirectory(binding.checkout.path)) ||
    !sameDirectory(worktreeDir, directory(cwd, "--git-dir")) ||
    git(cwd, "rev-parse", "--verify", "HEAD^{commit}") !== revision
  ) {
    throw new Error("Local checkout changed during inspection");
  }
  return { machine, role, idea, worktree, generation, revision, transferred: transferId !== undefined };
}
