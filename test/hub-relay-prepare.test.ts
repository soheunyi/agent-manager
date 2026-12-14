import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createRelaySnapshot, receiveRelaySnapshot } from "../scripts/hub-relay-snapshot.ts";

const fixtures: string[] = [];
afterEach(() => {
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true });
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "am-relay-prepare-"));
  fixtures.push(dir);
  const repo = join(dir, "repo"),
    checkout = join(dir, "received");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "--initial-branch=topic", repo);
  const run = (...args: string[]) => git("-C", repo, ...args);
  run("config", "user.name", "Fixture");
  run("config", "user.email", "fixture@local.invalid");
  run("config", "commit.gpgSign", "false");
  writeFileSync(join(repo, "include"), "base");
  writeFileSync(join(repo, "omit"), "required");
  run("add", ".");
  run("commit", "-m", "base");
  return { repo, run, git, checkout };
}

it("excludes credentials on send and receive while keeping nested dist source", () => {
  const { repo, run, checkout } = fixture();
  const privateFiles = [
    ".envrc",
    ".pgpass",
    "nested/.docker/config.json",
    ".kube/config",
    "a/.gnupg/key",
    "credentials.json",
    "client.p12",
    "client.PFX",
    "keystore.jks",
    "dist/output.js",
  ].sort();
  for (const path of [...privateFiles, "src/dist/parser.ts"]) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), "fixture");
  }
  run("add", "--force", ".");
  const snapshot = createRelaySnapshot(repo);
  expect(snapshot.skipped.map((row) => row.path)).toEqual(privateFiles);
  expect(snapshot.changed).toEqual(["src/dist/parser.ts"]);
  run("commit", "-m", "legacy fixture");
  const revision = run("rev-parse", "HEAD");
  run("update-ref", snapshot.relayRef, revision);
  const report = { ...snapshot, revision, changed: [...privateFiles, ...snapshot.changed] };
  expect(() => receiveRelaySnapshot(repo, report, checkout)).toThrow("unexpected changed paths");
  expect(existsSync(checkout)).toBe(false);
});

it("recovers an interrupted validation only after the original transfer and full checkout are verified", () => {
  const { repo, run, git, checkout } = fixture();
  const report = createRelaySnapshot(repo),
    id = randomUUID();
  run("update-ref", report.relayRef, report.revision);
  run("config", "core.sparseCheckout", "true");
  writeFileSync(join(repo, ".git/info/sparse-checkout"), "/include\n");
  expect(() => receiveRelaySnapshot(repo, report, checkout, id)).toThrow("full checkout");
  const marker = git("-C", checkout, "rev-parse", "--path-format=absolute", "--git-path", "am-relay-receipt");
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(marker + ".pending")).toBe(true);
  const recover = (transfer = id) => receiveRelaySnapshot(repo, report, checkout, transfer, true);
  expect(() => recover(randomUUID())).toThrow("another transfer");
  expect(() => recover()).toThrow("full checkout");
  git("-C", checkout, "sparse-checkout", "disable");
  expect(readFileSync(join(checkout, "omit"), "utf8")).toBe("required");
  expect(recover()).toMatchObject({ transferId: id, revision: report.revision });
  expect(existsSync(marker + ".pending")).toBe(false);
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  expect(() => recover()).toThrow("Preserve this checkout");
  expect(existsSync(join(checkout, "include"))).toBe(true);
});
