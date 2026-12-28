import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { checkpointDigest, checksum } from "../server/relayCheckpoint.ts";
import { checkRelayEvidence } from "../server/relayEvidence.ts";
import { createRelaySnapshot, receiveRelaySnapshot } from "../scripts/hub-relay-snapshot.ts";

const script = resolve("scripts/hub-relay-snapshot.ts");
const decision = "Use paired cases because coverage differs.\n";
const rationale = "project-history/2026-10-01_choice.md";
const table = (run: string) => "run,case,loss\n" + run + ",x,3\n" + run + ",y,2\n";
function note(run: string, body = table(run), path = "results/" + run + ".csv") {
  return {
    task: "Compare estimators", done: "Scored " + run,
    decisions: "decision-v1 " + checksum(decision) + " " + rationale,
    evidence: "run-v1 " + run + " " + checksum(body) + " " + path,
    constraints: "Only paired cases", next: "Check sample coverage before ranking",
  };
}

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relay-proof-")));
  homes.push(home);
  const env = { HOME: home, PATH: process.env.PATH, GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1" };
  const laptop = join(home, "laptop"), hub = join(home, "hub");
  const git = (dir: string, ...args: string[]) => execFileSync("git", [
    "-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", ...args,
  ], { cwd: dir, env, stdio: "pipe", encoding: "utf8" }).trim();
  git(home, "init", "-b", "study", laptop);
  mkdirSync(join(laptop, "project-history"));
  mkdirSync(join(laptop, "results"));
  writeFileSync(join(laptop, rationale), decision);
  writeFileSync(join(laptop, "results/R2.csv"), table("R1"));
  writeFileSync(join(laptop, ".gitignore"), "local/\n");
  git(laptop, "add", ".");
  git(laptop, "commit", "-m", "original");
  git(home, "clone", "--no-hardlinks", laptop, hub);
  const cli = (cwd: string, args: string[], status = 0, input?: object) => {
    const out = spawnSync(process.execPath, [script, ...args], {
      cwd, env, encoding: "utf8", input: input && JSON.stringify(input),
    });
    expect(out.status, out.stderr + out.stdout).toBe(status);
    if (status === 1) return out.stderr;
    return JSON.parse(out.stdout);
  };
  function transfer(source: string, to: string, checkpoint: object) {
    const id = randomUUID(), target = join(home, id);
    const report = target + ".json", receipt = target + "-receipt.json";
    const preview = cli(home, ["--preview", source]);
    const manifest = cli(home, ["--handoff", source, "--expect-preview", preview.previewId], 0, checkpoint);
    writeFileSync(report, JSON.stringify(manifest));
    git(source, "push", to, manifest.revision + ":" + manifest.relayRef);
    const args = [report, target, to, id];
    const result = cli(home, ["receive", ...args]);
    expect(cli(home, ["recover", ...args])).toEqual(result);
    writeFileSync(receipt, JSON.stringify(result));
    const check = (status = 0, dir = target) => cli(dir, ["check-evidence", report, receipt, id], status);
    return { check, target, receipt, result, report, manifest };
  }
  return { home, laptop, hub, transfer, git };
}

it("checks the new detached checkout in each direction, even when the main checkout is stale", () => {
  const { laptop, hub, transfer, git } = fixture();
  writeFileSync(join(laptop, "results/R2.csv"), table("R2"));
  const out = transfer(laptop, hub, note("R2"));
  expect(readFileSync(join(hub, "results/R2.csv"), "utf8")).toBe(table("R1"));
  expect(out.result.research).toEqual({ status: "matched", decisions: "matched", evidence: "matched" });
  expect(out.check()).toEqual(out.result.research);
  expect(out.check(1, hub)).toContain("receipt");
  writeFileSync(join(out.target, "results/R3.csv"), table("R3"));
  const back = transfer(out.target, laptop, note("R3"));
  expect(back.result.relayRef).toContain("refs/relay/detached-");
  expect(back.check()).toEqual(out.result.research);
  expect(back.check(1, laptop)).toContain("receipt");
  for (const key of ["checkout", "transferId", "revision", "checkpointSha256", "relayRef"]) {
    writeFileSync(back.receipt, JSON.stringify({ ...back.result, [key]: "different" }));
    expect(back.check(1)).toContain("receipt");
  }
  writeFileSync(back.receipt, JSON.stringify(back.result));
  git(back.target, "switch", "--detach", back.manifest.base);
  expect(back.check(1)).toContain("detached receiving worktree");
}, 20000);

it("holds a mislabeled result even with a matching checksum and a forged saved verdict", () => {
  const { laptop, hub, transfer } = fixture();
  const out = transfer(laptop, hub, note("R2", table("R1")));
  expect(out.result.research).toEqual({ status: "hold", decisions: "matched", evidence: "wrong-run" });
  writeFileSync(out.receipt, JSON.stringify({ ...out.result, research: { status: "matched" } }));
  expect(out.check(2)).toEqual(out.result.research);
  expect(JSON.stringify(out.result)).not.toMatch(/paired cases|R2\.csv|case,loss|choice\.md/);
  const back = transfer(out.target, laptop, note("R3"));
  expect(back.check(2)).toMatchObject({ status: "hold", evidence: "unavailable" });
}, 20000);

it("does not substitute a private, broken or linked source, or a different decision", () => {
  const { laptop, hub, home, git } = fixture();
  const outside = join(home, "external.csv");
  writeFileSync(outside, table("R2"));
  symlinkSync(outside, join(laptop, "link.csv"));
  symlinkSync(home, join(laptop, "linked-dir"));
  mkdirSync(join(laptop, "local"));
  writeFileSync(join(laptop, "local/ignored.csv"), table("R2"));
  writeFileSync(join(laptop, rationale), "Superseded decision.");
  const snapshot = createRelaySnapshot(laptop);
  git(laptop, "push", hub, snapshot.revision + ":" + snapshot.relayRef);
  for (const path of ["link.csv", "linked-dir/external.csv", "local/ignored.csv", "missing.csv", "../external.csv", outside]) {
    const raw = { ...snapshot, handoff: note("R2", table("R2"), path) };
    const report = { ...raw, checkpointSha256: checkpointDigest(raw) };
    const args = [hub, report, join(home, randomUUID()), randomUUID()] as const;
    const receipt = receiveRelaySnapshot(...args);
    expect(receipt.research).toMatchObject({ status: "hold", decisions: "changed" });
    expect(receipt.research?.evidence).toMatch(/^(unsafe-path|unavailable)$/);
    expect(receiveRelaySnapshot(...args, true)).toEqual(receipt);
  }
}, 20000);

it("keeps the old receipt and treats free text as unverified without opening it", () => {
  const { laptop, hub, transfer } = fixture();
  const legacy = transfer(laptop, hub, { task: "T", done: "D", next: "N", evidence: "See results/R2.csv" });
  expect(legacy.result.research).toBeUndefined();
  expect(legacy.check(2)).toEqual({ status: "hold", reason: "no-verified-references" });
}, 10000);

it("holds different checkout bytes even if Git considers the worktree clean", () => {
  const { laptop, hub, transfer, git } = fixture();
  writeFileSync(join(laptop, ".gitattributes"), "*.csv text eol=crlf\n");
  writeFileSync(join(laptop, "results/R3.csv"), table("R3"));
  const incoming = transfer(laptop, hub, note("R3"));
  expect(git(incoming.target, "status", "--porcelain")).toBe("");
  expect(readFileSync(join(incoming.target, "results/R3.csv"), "utf8")).toContain("\r\n");
  expect(incoming.check(2)).toMatchObject({ status: "hold", evidence: "unavailable" });
}, 15000);

it("rejects partial matches, malformed rows and path tricks without guessing", () => {
  for (const text of [table("R20"), "run,a\nR2,4\nR1,2", "run,a\n", "run,version\nR2,R1",
    "run,a\nR2,", "run,a\nR2,2,3", 'run,a\nR2,"unparsed"', "R2 score 4"]) {
    const result = checkRelayEvidence(note("R2", text), p => Buffer.from(p === rationale ? decision : text));
    expect(result.status).toBe("hold");
  }
  const tsv = "version\tloss\r\nR2\t9\r\n";
  expect(checkRelayEvidence(note("R2", tsv), p => Buffer.from(p === rationale ? decision : tsv)).status).toBe("matched");
  for (const p of ["../side", "/absolute", ".git/config", "inside/../../notes", "a//b", "a\\b", "https://example.org"]) {
    const opened: string[] = [];
    const result = checkRelayEvidence(note("R2", table("R2"), p), path => {
      opened.push(path);
      return Buffer.from(decision);
    });
    expect(result.status).toBe("hold");
    expect(opened).toEqual([rationale]);
  }
});

it("holds altered measurements even when every row still names the expected run", () => {
  const changed = table("R2").replace("x,3", "x,9");
  const result = checkRelayEvidence(note("R2"), path => Buffer.from(path === rationale ? decision : changed));
  expect(result).toEqual({ status: "hold", decisions: "matched", evidence: "changed" });
});

it("requires distinct sources even when the same file would satisfy both hashes", () => {
  const shared = note("R2", table("R2"), rationale);
  shared.decisions = "decision-v1 " + checksum(table("R2")) + " " + rationale;
  const result = checkRelayEvidence(shared, () => Buffer.from(table("R2")));
  expect(result).toEqual({ status: "hold", reason: "same-source" });
});

it("accepts a 1 MiB result and holds one extra byte with the correct run and hash", () => {
  const { laptop, hub, transfer } = fixture();
  const exact = "run,note\nR2,".padEnd(1024 * 1024, "a");
  writeFileSync(join(laptop, "results/R2.csv"), exact);
  const out = transfer(laptop, hub, note("R2", exact));
  expect(out.check().status).toBe("matched");
  writeFileSync(join(out.target, "results/R2.csv"), exact + "b");
  const back = transfer(out.target, laptop, note("R2", exact + "b"));
  expect(back.check(2)).toEqual({ status: "hold", decisions: "matched", evidence: "unavailable" });
}, 20000);
