import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { hubEnvironment, hubPorts, launchAgent } from "../scripts/hub.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "private-upgrade-"));
const home = join(root, "home"), stage = join(root, "new"), old = join(root, "prior");
const recoveryTools = [
  ["scripts/hub-machine-registry.ts", /Expected one of\nsource-status\nretire-hub/],
  ["scripts/hub-coordinator.ts", /Expected status WORKSTREAM, bind WORKSTREAM/],
] as const;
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
  for (const path of ["SHA256SUMS", "scripts/check-hub-upgrade.ts", ...recoveryTools.map(([file]) => file)]) rmSync(join(old, path));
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

const local = "a".repeat(64), remote = "c".repeat(64);
function serviceFiles(data: string | Buffer) {
  for (const file of [plist, savedPlist]) writeFileSync(file, data);
}

it("accepts pinned enrollment with reordered plist fields and requires a byte-identical saved copy", () => {
  const pins = { ...observations, installed: { ...installed, localEnrollment: local } };
  const both = { ...observations, installed: { ...pins.installed, returnEnrollment: remote } };
  const base = readFileSync(plist, "utf8");
  const withLocal = base.replace("<key>PATH", "<key>AM_HUB_LOCAL_ENROLLMENT</key><string>" + local + "</string>\n<key>PATH");
  const withBoth = withLocal.replace("<key>AM_PORT", "<key>AM_HUB_RETURN_ENROLLMENT</key><string>" + remote + "</string>\n<key>AM_PORT");
  try {
    check(pins, 1, /enrollment/);
    const xml = execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], { input: withLocal });
    serviceFiles(xml);
    check(pins, 0, /upgrade:/);
    check(observations, 1, /enrollment/);
    check(both, 1, /enrollment/);
    writeFileSync(savedPlist, withLocal);
    check(pins, 1, /saved LaunchAgent/);
    serviceFiles(withBoth);
    check(both, 0, /upgrade:/);
    check(pins, 1, /enrollment/);
    const binary = execFileSync("/usr/bin/plutil", ["-convert", "binary1", "-o", "-", "-"], { input: withBoth });
    serviceFiles(binary);
    check(both, 0, /upgrade:/);
    expect(readFileSync(savedPlist)).toEqual(binary);
    for (const bad of [{ localEnrollment: remote, returnEnrollment: local }, { returnEnrollment: remote },
      { localEnrollment: local, returnEnrollment: local }, { localEnrollment: [local] }]) {
      check({ ...observations, installed: { ...installed, ...bad } }, 1, /enrollment|fingerprint/i);
    }
    for (const value of ["private-value", "D".repeat(64)]) {
      serviceFiles(withLocal.replace(local, value));
      check({ ...observations, installed: { ...installed, localEnrollment: value } }, 1, /fingerprint/);
    }
  } finally { configure(true); }
});

it("rejects unknown fields, altered types, duplicate keys and invalid host or login without disclosing values", () => {
  const base = readFileSync(plist, "utf8");
  try {
    for (const change of [{ host: "hub.example.com" }, { login: "private-value" }]) {
      check({ ...observations, installed: { ...installed, ...change } }, 1, /host .*login/);
    }
    for (const changed of [
      base.replace("<key>PATH", "<key>AM_OTHER</key><string>private-value</string><key>PATH"),
      base.replace("<key>Label", "<key>Disabled</key><false/><key>Label"),
      base.replace("<integer>63</integer>", "<real>63</real>"),
      base.replace("<key>Label", "<key>Label</key><string>private-value</string><key>Label"),
      base.replace("server/main.ts", "private-value"),
      "<plist><dict>private-value",
    ]) {
      serviceFiles(changed);
      check(observations, 1, /LaunchAgent/);
    }
  } finally { configure(true); }
});

it("checks writable directories, scopes fresh reports and calls out the legacy recovery gap", () => {
  for (const dir of [stage, old, join(stage, "server"), profile, join(home, "Library/LaunchAgents")]) {
    chmodSync(dir, dir === profile ? 0o702 : 0o720);
    try { check(observations, 1, /group or other write/); } finally { chmodSync(dir, 0o700); }
  }
  const other = join(root, "other-home");
  mkdirSync(other);
  check({ home: other, installed: null, service: null, listeners: [] }, 3, /supplied home only/);
  check(observations, 0, /Structural checks only/);
  temporarilyMove(join(old, "server/registry.ts"), () => check(observations, 1, /fallback release/));
});

it("loads packaged recovery commands with only ws and stops at argument validation", () => {
  const emptyHome = join(root, "operator-home");
  mkdirSync(emptyHome);
  const invoke = (args: string[]) => spawnSync(process.execPath, args, {
    cwd: stage, env: { HOME: emptyHome, PATH: "" }, encoding: "utf8", timeout: 8000,
  });
  for (const [tool, usage] of recoveryTools) {
    for (const args of [[], ["--invalid"]]) {
      const result = invoke([tool, ...args]);
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toMatch(usage);
      expect(result.stdout).toBe("");
    }
  }
  // The registry CLI imports these lazily after argument checks. Never call them.
  const recovery = invoke(["--input-type=module", "-e", [
    'import { retireHub, retirementReceipt } from "./server/hubRecovery.ts";',
    'if ([retireHub, retirementReceipt].some(fn => typeof fn !== "function")) process.exitCode = 1;',
  ].join("\n")]);
  expect(recovery.status, recovery.stderr).toBe(0);
  expect(readdirSync(emptyHome)).toEqual([]);
});

it("requires both staged recovery tools and their checksums, even if an inventory entry was omitted", () => {
  const sums = join(stage, "SHA256SUMS");
  const inventory = readFileSync(sums, "utf8");
  for (const [tool] of recoveryTools) {
    const file = join(stage, tool);
    temporarilyMove(file, () => check(observations, 1, /Missing file in staged release/));
    const original = readFileSync(file);
    try {
      writeFileSync(file, "changed");
      check(observations, 1, /checksum mismatch/);
      writeFileSync(file, original);
      writeFileSync(sums, inventory.split("\n").filter(line => !line.endsWith("  " + tool)).join("\n"));
      check(observations, 1, /Incomplete release inventory/);
    } finally {
      writeFileSync(file, original);
      writeFileSync(sums, inventory);
    }
  }
  check(observations, 0, /Legacy fallback/);
});

it("separates the offline source SQLite probe from Hub service checks", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const empty = join(root, "source-probe-home");
  mkdirSync(empty);
  const run = (args: string[], setup = "", input = "") => spawnSync(process.execPath, [
    ...(setup ? ["--import", "data:text/javascript," + encodeURIComponent('import { DatabaseSync } from "node:sqlite";' + setup)] : []),
    join(stage, "scripts/check-hub-upgrade.ts"), ...args,
  ], { cwd: root, env: { HOME: input ? home : empty, PATH: "" }, input, encoding: "utf8", timeout: 8000 });
  const probe = ["--source-sqlite"];
  const native = run(probe);
  const available = !!DatabaseSync.prototype.serialize && !!DatabaseSync.prototype.deserialize;
  expect(native.status, native.stderr).toBe(available ? 0 : 1);
  expect(native.stdout + native.stderr).toContain(available ? "source-sqlite: supported" : "source-sqlite: blocked");
  expect(run([...probe, "extra"]).status).toBe(2);
  const missing = "delete DatabaseSync.prototype.serialize; delete DatabaseSync.prototype.deserialize;";
  for (const setup of [missing, "DatabaseSync.prototype.deserialize = () => {};",
    "DatabaseSync.prototype.serialize = () => { throw Error('private-value'); };",
    "const read = DatabaseSync.prototype.deserialize; DatabaseSync.prototype.deserialize = function(b,o){ if (!o?.dbName) read.call(this,b); };"]) {
    const failed = run(probe, setup);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("serialize/deserialize");
    expect(failed.stderr).not.toContain("private-value");
  }
  expect(readdirSync(empty)).toEqual([]);
  const serviceOnly = run([stage, revision], missing, JSON.stringify(observations));
  expect(serviceOnly.status, serviceOnly.stderr).toBe(0);
  expect(serviceOnly.stdout).toContain("Transfer not checked");
});
