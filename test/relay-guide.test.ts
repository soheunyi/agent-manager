import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, renameSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { HubStore } from "../server/hubStore.ts";
import { createRelaySnapshot } from "../scripts/hub-relay-snapshot.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const plugin = join(repo, "plugin");
const dirs: string[] = [];
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "relay-guide-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("keeps relay metadata and relative links usable in a standalone copy of the plugin", () => {
  const copy = join(scratch(), "plugin");
  cpSync(plugin, copy, { recursive: true });
  const skill = join(copy, "skills/relay");
  const guide = join(skill, "SKILL.md");
  const contents = readFileSync(guide, "utf8");
  const header = contents.match(/^---\n([\s\S]*?)\n---\n/)?.[1];
  expect(header?.match(/^name:\s*(\S+)$/m)?.[1]).toBe(basename(skill));
  expect(contents).toContain("](references/transfer.md)");
  for (const file of [guide, join(skill, "references/transfer.md")]) {
    for (const [, link] of readFileSync(file, "utf8").matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      if (!link || /^(https?:|#)/.test(link)) continue;
      const target = resolve(dirname(file), link.split("#")[0]!);
      expect(target.startsWith(copy + sep)).toBe(true);
      expect(statSync(target).isFile()).toBe(true);
    }
  }
});

function fixture() {
  const home = scratch(), source = join(home, "detached source");
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgSign=false", ...args,
  ], { cwd: home, encoding: "utf8", stdio: "pipe", env: { HOME: home, PATH: process.env.PATH } }).trim();
  git("init", "-b", "main", source);
  writeFileSync(join(source, "example"), "base\n");
  git("-C", source, "add", ".");
  git("-C", source, "commit", "-m", "base");
  git("-C", source, "switch", "--detach");
  return { home, source, git };
}

it("uses the base commit and a fresh relay ref for an unchanged detached checkout", () => {
  const { git, source } = fixture();
  const base = git("-C", source, "rev-parse", "HEAD");
  const first = createRelaySnapshot(source);
  expect(first).toMatchObject({ base, revision: base, changed: [], skipped: [] });
  expect(first.relayRef).toMatch(/^refs\/relay\/detached-/);
  expect(createRelaySnapshot(source).relayRef).not.toBe(first.relayRef);
  expect(git("-C", source, "branch", "--show-current")).toBe("");
});

it("leaves a detached rebase paused even after its conflicts have been staged", () => {
  const { git, source } = fixture();
  const run = (...args: string[]) => git("-C", source, ...args);
  const edit = (text: string) => writeFileSync(join(source, "example"), text);
  edit("detached\n");
  run("commit", "-am", "detached change");
  const tip = run("rev-parse", "HEAD");
  run("switch", "main");
  edit("main\n");
  run("commit", "-am", "main change");
  run("switch", "--detach", tip);
  expect(() => run("rebase", "--merge", "main")).toThrow();
  edit("resolved\n");
  run("add", "example");
  expect(run("ls-files", "--unmerged")).toBe("");
  expect(run("branch", "--show-current")).toBe("");
  expect(() => createRelaySnapshot(source)).toThrow("Finish the Git operation");
  expect(run("show", ":example")).toBe("resolved");
  run("rebase", "--abort");
  expect(run("rev-parse", "HEAD")).toBe(tip);
});

it("runs the documented argument lists against the real helpers in a disposable home", () => {
  const { git, home, source } = fixture();
  const text = readFileSync(join(plugin, "skills/relay/references/transfer.md"), "utf8");
  const checkpoint = { task: "Test", done: "Prepared", next: "Verify" };
  const vars: Record<string, string> = {
    source_checkout: source, report: join(home, "snapshot"), receiving_repo: join(home, "receiver"),
    new_checkout: join(home, "received"), hub_receipt: join(home, "receipt"),
    worktree_id: randomUUID(), idea_id: randomUUID(), transfer_id: randomUUID(), generation: "0",
    source: "laptop", destination: "hub", source_chat: "codex-app:first", receiving_chat: "codex-app:second",
  };
  vars.hub_report = vars.report!;
  // Expand only known placeholder arguments. Never run Markdown as a shell script.
  const lines = text.split("\n").map(line => line.trim()).filter(line => line.startsWith("node scripts/"));
  const run = (op: string, withChat = false) => {
    const helper = ["--preview", "--handoff", "receive", "recover"].includes(op) ? "snapshot" : "owner";
    const script = "scripts/hub-relay-" + helper + ".ts";
    const prefix = "node " + script + " " + op + " ";
    const matches = [...new Set(lines.filter(line => line.startsWith(prefix) && line.includes('"$receiving_chat"') === withChat))];
    expect(matches, op).toHaveLength(1);
    const args = matches[0]!.slice(prefix.length).split(/ [<>] /)[0]!.split(/\s+/).map(arg => {
      if (arg === "--expect-preview" && op === "--handoff") return arg;
      const key = arg.match(/^"\$([a-z_]+)"$/)?.[1];
      if (!key || !Object.hasOwn(vars, key)) throw new Error("Unknown placeholder " + arg);
      return vars[key]!;
    });
    return JSON.parse(execFileSync(process.execPath, [join(repo, script), op, ...args], {
      cwd: home, env: { HOME: home, PATH: process.env.PATH }, stdio: "pipe", encoding: "utf8",
      input: op === "--handoff" ? JSON.stringify(checkpoint) : "",
    }));
  };
  git("clone", "--no-hardlinks", source, vars.receiving_repo!);
  writeFileSync(join(source, "example"), "edited\n");
  const preview = run("--preview");
  expect(preview.included).toEqual([{ path: "example", change: "update" }]);
  vars.preview_id = preview.previewId;
  const report = run("--handoff");
  expect(report.handoff).toEqual(checkpoint);
  expect(report.changed).toEqual(["example"]);
  writeFileSync(vars.report!, JSON.stringify(report));
  git("-C", source, "push", vars.receiving_repo!, report.revision + ":" + report.relayRef);
  run("register");
  run("bind");
  expect(run("begin").writableMachine).toBeNull();
  expect(run("cancel").writableMachine).toBe("laptop");
  vars.generation = "1";
  vars.transfer_id = randomUUID();
  run("begin");
  const receipt = run("receive");
  expect(run("recover")).toEqual(receipt);
  writeFileSync(vars.hub_receipt!, JSON.stringify(receipt));
  const devices = join(home, ".config", "agent-manager", "hub", "devices.db");
  const store = new HubStore(devices);
  try {
    store.poll(store.enroll(vars.destination!), [{
      pane: vars.receiving_chat!, provider: "codex-app", session: "second", revision: "fixture", status: "recent",
    }], [], () => false);
  } finally {
    store.close();
  }
  expect(run("accept", true).activeChat.pane).toBe(vars.receiving_chat);
  expect(run("status").writableMachine).toBe("hub");

  // Code-only ownership needs no device database.
  renameSync(devices, devices + ".away");
  vars.worktree_id = randomUUID();
  vars.idea_id = randomUUID();
  vars.generation = "0";
  vars.transfer_id = randomUUID();
  vars.new_checkout = join(home, "code-only");
  run("register");
  run("begin");
  writeFileSync(vars.hub_receipt!, JSON.stringify(run("receive")));
  expect(run("accept")).toMatchObject({ writableMachine: "hub", activeChat: null });
}, 20000);
