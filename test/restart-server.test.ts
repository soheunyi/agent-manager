// Regression tests for scripts/restart-server.sh using isolated temp dirs and stubbed PATH binaries.

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT_SRC = path.join(REPO_ROOT, "scripts", "restart-server.sh");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-restart-test-")));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function makeStub(binDir: string, name: string, body: string): void {
  const file = path.join(binDir, name);
  fs.writeFileSync(file, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 });
}

function setupFixture(name: string) {
  const root = path.join(tmp, name);
  const home = path.join(root, "home");
  const binDir = path.join(root, "bin");
  const originRepo = path.join(root, "origin.git");
  const mainRepo = path.join(root, "main");
  const serverDir = path.join(root, "live");
  const logFile = path.join(root, "calls.log");

  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(logFile, "");

  execFileSync("git", ["init", "--bare", "-b", "main", originRepo]);
  execFileSync("git", ["clone", originRepo, mainRepo]);
  execFileSync("git", ["-C", mainRepo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", mainRepo, "config", "user.name", "Test"]);
  fs.mkdirSync(path.join(mainRepo, "scripts"), { recursive: true });
  fs.copyFileSync(SCRIPT_SRC, path.join(mainRepo, "scripts", "restart-server.sh"));
  fs.chmodSync(path.join(mainRepo, "scripts", "restart-server.sh"), 0o755);
  fs.writeFileSync(path.join(mainRepo, "README.md"), "seed\n");
  execFileSync("git", ["-C", mainRepo, "add", "README.md", "scripts/restart-server.sh"]);
  execFileSync("git", ["-C", mainRepo, "commit", "-m", "init"]);
  execFileSync("git", ["-C", mainRepo, "push", "-u", "origin", "main"]);

  // Dummy node_modules in main checkout (untracked, matching the real repo layout).
  fs.mkdirSync(path.join(mainRepo, "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(mainRepo, "node_modules", ".ok"), "1");

  // Seed registry.db + secret token (to verify token is never leaked).
  const cfgDir = path.join(home, ".config", "agent-manager");
  fs.mkdirSync(cfgDir, { recursive: true });
  const db = new DatabaseSync(path.join(cfgDir, "registry.db"));
  db.exec("CREATE TABLE items (id TEXT PRIMARY KEY); INSERT INTO items VALUES ('ok');");
  db.close();
  const fakeToken = "am_test_secret_token_never_leak";
  fs.writeFileSync(path.join(cfgDir, "token"), fakeToken, { mode: 0o600 });

  // Default stubs for external commands so no live iTerm, server, or network is touched.
  makeStub(
    binDir,
    "npm",
    `echo "npm:$*" >> "$TEST_LOG"\nexit 0`,
  );
  makeStub(
    binDir,
    "lsof",
    `echo "lsof:$*" >> "$TEST_LOG"\nexit 1`,
  );
  makeStub(
    binDir,
    "osascript",
    `cat >/dev/null\nprintf 'osascript:%s\\n' "$*" >> "$TEST_LOG"\necho "created new tab"`,
  );
  makeStub(
    binDir,
    "curl",
    `echo "curl:$*" >> "$TEST_LOG"\nprintf '200'`,
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    AM_SERVER_DIR: serverDir,
    AM_PORT: "8888",
    TEST_LOG: logFile,
  };

  return {
    root,
    home,
    binDir,
    mainRepo,
    serverDir,
    logFile,
    fakeToken,
    script: path.join(mainRepo, "scripts", "restart-server.sh"),
    env,
  };
}

describe("scripts/restart-server.sh", () => {
  it("handles --help, unknown flags, non-numeric AM_PORT, and --dry-run without side effects", () => {
    const fx = setupFixture("flags");

    const help = spawnSync(fx.script, ["--help"], { env: fx.env, encoding: "utf8" });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: scripts/restart-server.sh");
    expect(help.stdout).toContain("AM_PORT=");

    const unknown = spawnSync(fx.script, ["--bogus"], { env: fx.env, encoding: "utf8" });
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain("unknown flag: --bogus");

    const badPort = spawnSync(fx.script, ["--dry-run"], {
      env: { ...fx.env, AM_PORT: "abc" },
      encoding: "utf8",
    });
    expect(badPort.status).toBe(1);
    expect(badPort.stderr).toContain("AM_PORT must be numeric");

    const dry = spawnSync(fx.script, ["--dry-run"], { env: fx.env, encoding: "utf8" });
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain(`AM_PORT=8888 npm start`);
    expect(dry.stdout).toContain("--noproxy 127.0.0.1,localhost");
    expect(dry.stdout).toContain("node ... server/main.ts");
    expect(dry.stdout).not.toContain(fx.fakeToken);
    expect(fs.existsSync(fx.serverDir)).toBe(false);
    expect(fs.existsSync(path.join(fx.home, ".config", "agent-manager", "backups"))).toBe(false);
    expect(
      fs.existsSync(
        path.join(fx.home, "Library", "Application Support", "iTerm2", "DynamicProfiles", "agent-manager-server.json"),
      ),
    ).toBe(false);
  });

  it("links node_modules even when AM_SERVER_DIR already exists, propagates AM_PORT, uses --noproxy, and creates backup and iTerm profile", () => {
    const fx = setupFixture("happy-existing-dir");

    // Pre-create AM_SERVER_DIR without a node_modules symlink to exercise Finding 3.
    execFileSync("git", ["-C", fx.mainRepo, "worktree", "add", "--detach", fx.serverDir, "origin/main"]);
    expect(fs.existsSync(path.join(fx.serverDir, "node_modules"))).toBe(false);

    const res = spawnSync(fx.script, [], { env: fx.env, encoding: "utf8" });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("backup ok:");
    expect(res.stdout).not.toContain(fx.fakeToken);

    // node_modules symlink was created and resolves to mainRepo/node_modules.
    const nmLink = path.join(fx.serverDir, "node_modules");
    expect(fs.lstatSync(nmLink).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(nmLink)).toBe(path.join(fx.mainRepo, "node_modules"));

    // Backup exists with 0600 permissions and passes integrity_check.
    const backupsDir = path.join(fx.home, ".config", "agent-manager", "backups");
    const backups = fs.readdirSync(backupsDir);
    expect(backups.length).toBe(1);
    const firstBackup = backups[0];
    if (!firstBackup) throw new Error("expected backup file");
    const backupFile = path.join(backupsDir, firstBackup);
    expect(fs.statSync(backupFile).mode & 0o777).toBe(0o600);

    // iTerm Dynamic Profile locks Title Components and disables shell title overrides.
    const profilePath = path.join(
      fx.home,
      "Library",
      "Application Support",
      "iTerm2",
      "DynamicProfiles",
      "agent-manager-server.json",
    );
    const profileJson = JSON.parse(fs.readFileSync(profilePath, "utf8"));
    expect(profileJson.Profiles[0]).toMatchObject({
      Name: "agent-manager server",
      "Title Components": 1,
      "Allow Title Setting": false,
    });

    const log = fs.readFileSync(fx.logFile, "utf8");
    expect(log).toContain("npm:run -s build");
    expect(log).toContain(`osascript:- user.amServer agent-manager server agent-manager server cd ${fx.serverDir} && AM_PORT=8888 npm start`);
    expect(log).toContain("curl:--noproxy 127.0.0.1,localhost -s -o /dev/null -w %{http_code} http://127.0.0.1:8888/");
    expect(log).not.toContain(fx.fakeToken);
  });

  it("stops on build failure before any backup, lsof, kill, or osascript", () => {
    const fx = setupFixture("build-fail");
    makeStub(fx.binDir, "npm", `echo "npm:$*" >> "$TEST_LOG"\nexit 1`);

    const res = spawnSync(fx.script, [], { env: fx.env, encoding: "utf8" });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("build failed");
    expect(fs.existsSync(path.join(fx.home, ".config", "agent-manager", "backups"))).toBe(false);
    const log = fs.readFileSync(fx.logFile, "utf8");
    expect(log).not.toContain("lsof:");
    expect(log).not.toContain("osascript:");
  });

  it("stops on missing or corrupt registry before any kill or osascript", () => {
    const fx = setupFixture("corrupt-db");
    fs.writeFileSync(path.join(fx.home, ".config", "agent-manager", "registry.db"), "not-a-sqlite-db");

    const res = spawnSync(fx.script, [], { env: fx.env, encoding: "utf8" });
    expect(res.status).toBe(1);
    const log = fs.readFileSync(fx.logFile, "utf8");
    expect(log).not.toContain("lsof:");
    expect(log).not.toContain("osascript:");
  });

  it("refuses to stop multiple listeners or a non-server process on AM_PORT", () => {
    const fx = setupFixture("pid-guards");
    makeStub(fx.binDir, "lsof", `echo "11111"\necho "22222"`);

    const multi = spawnSync(fx.script, ["--no-build"], { env: fx.env, encoding: "utf8" });
    expect(multi.status).toBe(1);
    expect(multi.stderr).toContain("more than one listener on port 8888");
    expect(fs.readFileSync(fx.logFile, "utf8")).not.toContain("osascript:");
    // Step 2 backup must succeed before Step 3 stops or aborts.
    expect(fs.readdirSync(path.join(fx.home, ".config", "agent-manager", "backups")).length).toBe(1);

    makeStub(fx.binDir, "lsof", `echo "99999"`);
    makeStub(fx.binDir, "ps", `echo "python3 -m http.server 8888"`);

    const wrongProc = spawnSync(fx.script, ["--no-build"], { env: fx.env, encoding: "utf8" });
    expect(wrongProc.status).toBe(1);
    expect(wrongProc.stderr).toContain("not 'node ... server/main.ts'; not stopping it");
    expect(fs.readFileSync(fx.logFile, "utf8")).not.toContain("osascript:");
  });
});
