import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { hubEnvironment, hubPorts, launchAgent } from "../scripts/hub.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "private-upgrade-"));
const home = join(root, "home"), stage = join(root, "new"), old = join(root, "prior");
const label = "local.agent-manager.hub";
const profile = join(home, ".config/agent-manager");
const plist = join(home, "Library/LaunchAgents", label + ".plist");
const savedPlist = join(root, "saved.plist");
const host = "hub.example.ts.net", login = "owner@example.org", pid = 1234;
const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const prior = "b".repeat(40);
const service = { label, pid, directory: old, args: [process.execPath, "server/main.ts"] };
const listeners = hubPorts(true).map(port => ({ address: "127.0.0.1", port, pid }));
const installed = { directory: old, revision: prior, host, login, control: true, savedPlist };
const observations = { home, installed, service, listeners };
const privateFile = (file: string, data: string) => writeFileSync(file, data, { mode: 0o600 });

function configure(control: boolean) {
  const env = hubEnvironment({ BackendState: "Running", Self: { Online: true, DNSName: host } }, login, control);
  const text = launchAgent(env, old, process.execPath, home);
  for (const file of [plist, savedPlist]) privateFile(file, text);
}

beforeAll(() => {
  mkdirSync(stage);
  // Run the same cases against a real packaged build when supplied. Keep normal CI offline and build-free.
  if (process.env.AM_TEST_HUB_ARCHIVE) {
    execFileSync("tar", ["-xzf", process.env.AM_TEST_HUB_ARCHIVE, "-C", stage]);
  } else {
    const script = readFileSync("scripts/package-hub.sh", "utf8");
    const paths = script.split('git archive "$revision" -- ')[1]!.split("| tar")[0]!
      .replaceAll("\\", "").replaceAll("'", "").trim().split(/\s+/);
    const archive = execFileSync("git", ["archive", "HEAD", "--", ...paths], { maxBuffer: 16 * 1024 * 1024 });
    execFileSync("tar", ["-xf", "-", "-C", stage], { input: archive });
    mkdirSync(join(stage, "dist/web/assets"), { recursive: true });
    privateFile(join(stage, "dist/web/index.html"), '<script src="/assets/app.js"></script><link href="/assets/app.css">');
    for (const asset of ["app.js", "app.css"]) privateFile(join(stage, "dist/web/assets", asset), "/* fixture */");
    privateFile(join(stage, "REVISION"), revision);
    const inventory = execFileSync("find", ["REVISION", "server", "shared", "config", "scripts", "package.json", "package-lock.json",
      "dist/web", "-type", "f", "-exec", "shasum", "-a", "256", "{}", "+"], { cwd: stage });
    writeFileSync(join(stage, "SHA256SUMS"), inventory);
  }
  cpSync(resolve("node_modules/ws"), join(stage, "node_modules/ws"), { recursive: true });
  cpSync(stage, old, { recursive: true });
  for (const path of ["SHA256SUMS", "scripts/check-hub-upgrade.ts"]) rmSync(join(old, path));
  privateFile(join(old, "REVISION"), prior);
  mkdirSync(profile, { recursive: true });
  mkdirSync(join(home, "Library/LaunchAgents"), { recursive: true });
  for (const marker of ["registry.db", "token"]) privateFile(join(profile, marker), "unread marker");
  configure(true);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function check(input: unknown, status: number, expected: RegExp, target = revision) {
  const result = spawnSync(process.execPath, [join(stage, "scripts/check-hub-upgrade.ts"), stage, target], {
    cwd: root, env: { HOME: home, PATH: "" }, input: JSON.stringify(input), encoding: "utf8", timeout: 8000,
  });
  const report = result.stdout + result.stderr;
  expect(result.status, report).toBe(status);
  expect(report).toMatch(expected);
  for (const secret of [root, login, host, "unread marker", "private-value", " at "]) expect(report).not.toContain(secret);
}

function temporarilyMove(file: string, run: () => void) {
  const away = join(root, "held");
  renameSync(file, away);
  try { run(); } finally { renameSync(away, file); }
}

it("checks an extracted release with both service layouts and preserves private fallback files", () => {
  const files = [plist, savedPlist, join(old, "REVISION"), join(profile, "registry.db"), join(profile, "token")];
  const snapshot = () => files.map(file => readFileSync(file, "utf8"));
  const before = snapshot();
  check(observations, 0, /upgrade: .*Legacy fallback/);
  expect(snapshot()).toEqual(before);
  configure(false);
  try {
    check({ ...observations, installed: { ...installed, control: false }, listeners: listeners.slice(0, 2) }, 0, /upgrade:/);
  } finally { configure(true); }
});

it("separates a clean home from a partial install or missing observations", () => {
  const empty = join(root, "empty");
  mkdirSync(empty);
  const fresh = { home: empty, installed: null, service: null, listeners: [] };
  check(fresh, 3, /fresh:/);
  check({ ...fresh, listeners }, 1, /ownership/);
  check({ ...observations, service: null, listeners: [] }, 2, /Service unavailable/);
  check({ home }, 2, /observations/);
  temporarilyMove(join(profile, "token"), () => check(observations, 1, /Incomplete or unsafe/));
});

it("blocks inconsistent pins, identity, saved config and fallback even when the service is down", () => {
  check(observations, 1, /REVISION/, prior);
  for (const change of [{ host: "other.example.ts.net" }, { login: "other@example.org" }, { control: false },
    { savedPlist: plist }, { directory: stage }, { revision }]) {
    check({ ...observations, installed: { ...installed, ...change } }, 1, /blocked:/);
  }
  temporarilyMove(savedPlist, () => {
    try {
      privateFile(savedPlist, "private-value");
      check(observations, 1, /saved LaunchAgent/);
    } finally { rmSync(savedPlist); }
  });
  temporarilyMove(join(old, "server/main.ts"), () => check({ ...observations, service: null }, 1, /fallback release/));
});

it("checks the loaded job and the complete port set, including owner and bind address", () => {
  check({ ...observations, service: { ...service, args: ["other"] } }, 1, /Loaded job/);
  for (const wrong of [listeners.slice(1), [...listeners, { pid, port: 8888, address: "127.0.0.1" }],
    listeners.map(l => ({ ...l, pid: 987 })), listeners.map(l => ({ ...l, address: "0.0.0.0" }))]) {
    check({ ...observations, listeners: wrong }, 1, /listeners/);
  }
});

it("refuses damaged assets, missing dependencies, links and a missing inventory", () => {
  const file = join(stage, "server/main.ts");
  temporarilyMove(file, () => {
    try {
      privateFile(file, "private-value");
      check(observations, 1, /checksum/);
      rmSync(file);
      symlinkSync(join(old, "server/main.ts"), file);
      check(observations, 1, /linked/);
    } finally { rmSync(file); }
  });
  const helper = join(stage, "server/agy-usage-bin/open");
  chmodSync(helper, 0o600);
  try { check(observations, 1, /executable/); } finally { chmodSync(helper, 0o700); }
  temporarilyMove(join(stage, "node_modules/ws/lib/receiver.js"), () => check(observations, 1, /release-local ws/));
  temporarilyMove(join(stage, "SHA256SUMS"), () => check(observations, 1, /SHA256SUMS/));
  temporarilyMove(join(stage, "dist/web/index.html"), () => check(observations, 1, /staged release/));
});
