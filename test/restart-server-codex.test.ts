// scripts/restart-server.sh carries AM_CODEX_SECOND_WORKERS into the typed start command.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const SCRIPT_SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "restart-server.sh");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-restart-codex-")));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function fixture(name: string, serverEnv?: string) {
  const root = path.join(tmp, name);
  const home = path.join(root, "home");
  const repo = path.join(root, "main");
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  const script = path.join(repo, "scripts", "restart-server.sh");
  fs.copyFileSync(SCRIPT_SRC, script);
  fs.chmodSync(script, 0o755);
  const config = path.join(home, ".config", "agent-manager");
  fs.mkdirSync(config, { recursive: true });
  if (serverEnv !== undefined) fs.writeFileSync(path.join(config, "server.env"), serverEnv);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, AM_SERVER_DIR: path.join(root, "live"), AM_PORT: "8888" };
  delete env.AM_CODEX_SECOND_WORKERS;
  delete env.AM_START_CMD;
  return (extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(script, ["--dry-run"], { env: { ...env, ...extra }, encoding: "utf8" });
}

describe("restart-server.sh Codex worker setting", () => {
  it("leaves the start command unchanged without a setting", () => {
    const run = fixture("none")();
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("AM_PORT=8888 npm start");
    expect(run.stdout).not.toContain("AM_CODEX_SECOND_WORKERS");
  });

  it("keeps Codex workers on from server.env, ignoring comments and blank lines", () => {
    const run = fixture("file", "# keep Codex workers\n\nAM_CODEX_SECOND_WORKERS=1\n")();
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("AM_PORT=8888 AM_CODEX_SECOND_WORKERS=1 npm start");
  });

  it("lets the caller override the file for one restart", () => {
    const run = fixture("override", "AM_CODEX_SECOND_WORKERS=1\n")({ AM_CODEX_SECOND_WORKERS: "0" });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("AM_PORT=8888 npm start");
    expect(run.stdout).not.toContain("AM_CODEX_SECOND_WORKERS=1");
    const on = fixture("caller")({ AM_CODEX_SECOND_WORKERS: "1" });
    expect(on.stdout).toContain("AM_CODEX_SECOND_WORKERS=1 npm start");
  });

  it("refuses other settings and values before doing anything", () => {
    const cases: [string, string][] = [["other", "AM_PORT=9999\n"], ["value", "AM_CODEX_SECOND_WORKERS=yes\n"]];
    for (const [name, text] of cases) {
      const run = fixture(name, text)();
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("line 1: only AM_CODEX_SECOND_WORKERS=0 or AM_CODEX_SECOND_WORKERS=1");
      expect(run.stdout).not.toContain("npm start");
    }
    const bad = fixture("env")({ AM_CODEX_SECOND_WORKERS: "true" });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("AM_CODEX_SECOND_WORKERS must be 0 or 1");
  });
});
