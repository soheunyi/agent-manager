import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";

const run = promisify(execFile);
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function installFixture(foreignHooks: object[] = [{ type: "command", command: "echo other" }]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "am-poll-"));
  cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const dir of [".codex", ".claude", ".config/agent-manager", "project"]) {
    fs.mkdirSync(path.join(home, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(home, ".config/agent-manager/token"), "fixture");
  const config = path.join(home, ".codex/hooks.json");
  const foreign = { matcher: "Other", hooks: foreignHooks };
  fs.writeFileSync(config, JSON.stringify({ hooks: { PostToolUse: [foreign] } }));
  function install(action: string) {
    // An empty PATH keeps the test away from the user's Antigravity installation.
    return execFileSync(process.execPath, ["scripts/skill.ts", action], {
      env: { HOME: home, PATH: home }, encoding: "utf8",
    });
  }
  install("install");
  return { home, install, foreign, codex: () => JSON.parse(fs.readFileSync(config, "utf8")) };
}

it("adds one Codex tool hook, preserves other hooks, and removes its own entries", () => {
  const fixture = installFixture([
    { type: "command", command: "node /other/hooks/inbox-hook.ts codex" },
    { type: "prompt", prompt: "Check the result" },
  ]);
  const status = fixture.install("status");
  expect(status).toContain("Codex UserPromptSubmit hook: installed");
  expect(status).toContain("Codex PostToolUse hook: installed");
  const installed = fixture.codex();
  fixture.install("install");
  expect(fixture.codex()).toEqual(installed);
  expect(installed.hooks.PostToolUse).toHaveLength(2);
  expect(installed.hooks.UserPromptSubmit).toHaveLength(1);
  const claude = JSON.parse(fs.readFileSync(path.join(fixture.home, ".claude/settings.json"), "utf8"));
  expect(Object.keys(claude.hooks)).toEqual(["UserPromptSubmit"]);
  fixture.install("uninstall");
  expect(fixture.codex()).toEqual({ hooks: { PostToolUse: [fixture.foreign] } });
  expect(fixture.install("status")).toContain("Codex PostToolUse hook: not installed");
});

it("reads the exact Codex inbox on tool completion and leaves role headers for the prompt", async () => {
  const { home } = installFixture();
  const requests: string[] = [];
  let text = "three waiting messages";
  const server = http.createServer((req, res) => {
    requests.push(req.url!);
    res.end(JSON.stringify({ text, contextHeader: "prompt-only role header" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as AddressInfo).port;
  async function hook(app: string, event: string) {
    const child = run(process.execPath, ["scripts/inbox-hook.ts", app], {
      env: { HOME: home, AM_PORT: String(port) },
    });
    child.child.stdin?.end(JSON.stringify({ session_id: "one", hook_event_name: event }));
    return (await child).stdout;
  }
  expect(await hook("claude", "PostToolUse")).toBe("");
  expect(await hook("codex", "PreToolUse")).toBe("");
  expect(requests).toEqual([]);
  expect(JSON.parse(await hook("codex", "PostToolUse"))).toEqual({
    hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: text },
  });
  text = "";
  expect(await hook("codex", "PostToolUse")).toBe("");
  expect(requests).toEqual(Array(2).fill("/api/act/inbox?agent=codex-app%3Aone"));
});

// Exercise Codex itself when available. The fixture Responses API only requests two local
// SQLite reads. Only this temporary home has the trust override used by the test invocation.
const codex = spawnSync("which", ["codex"], { encoding: "utf8" }).stdout?.trim();
it.skipIf(!codex || spawnSync("sqlite3", ["-version"]).status !== 0).each(["shell", "code mode"])(
  "delivers three messages after a SQLite poll through %s", async (mode) => {
    const { home } = installFixture();
    const messages = Array.from({ length: 3 }, () => randomUUID());
    const requestInputs: string[] = [];
    const batches: number[] = [];
    let session = "";
    let waiting: string[] = [];
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url!, "http://localhost");
      if (url.pathname === "/api/act/inbox" && req.headers.authorization === "Bearer fixture") {
        let rows: string[] = [];
        if (url.searchParams.has("session")) session = url.searchParams.get("session")!;
        if (session && url.searchParams.get("agent") === "codex-app:" + session && !url.searchParams.has("context")) {
          rows = waiting.splice(0);
          batches.push(rows.length);
        }
        return res.end(JSON.stringify({ text: rows.join("\n") }));
      }
      if (req.method !== "POST" || url.pathname !== "/v1/responses") {
        res.writeHead(404);
        return res.end();
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const json = req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(body) : body;
      requestInputs.push(JSON.stringify(JSON.parse(json.toString()).input));
      const turn = requestInputs.length;
      if (turn === 1) waiting.push(...messages);
      const cmd = "sqlite3 -readonly :memory: 'select 72'";
      const call = mode === "shell"
        ? { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd }) }
        : { type: "custom_tool_call", name: "exec", input: `text(await tools.exec_command(${JSON.stringify({ cmd })}));` };
      const item = turn <= 2
        ? { ...call, call_id: "poll_" + turn }
        : { type: "message", id: "final", role: "assistant", status: "completed",
            content: [{ type: "output_text", text: "done" }] };
      const id = "resp_" + turn;
      const events = [
        { type: "response.created", response: { id, status: "in_progress" } },
        { type: "response.output_item.added", output_index: 0, item },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id, status: "completed", output: [item] } },
      ];
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanup.push(() => { server.closeAllConnections(); server.close(); });
    const port = (server.address() as AddressInfo).port;
    fs.writeFileSync(path.join(home, ".codex/config.toml"), [
      'model_provider = "fixture"', 'model = "gpt-5.4"', "[model_providers.fixture]",
      'name = "Fixture"', 'base_url = "http://127.0.0.1:' + port + '/v1"', 'wire_api = "responses"',
      "supports_websockets = false", "[features]", "hooks = true",
      ...mode === "code mode" ? ["code_mode = true", "code_mode_only = true"] : [],
    ].join("\n"));
    const cwd = path.join(home, "project");
    const invocation = run(codex!, [
      "--no-daemon", "exec", "--skip-git-repo-check", "--dangerously-bypass-hook-trust",
      "--sandbox", "read-only", "Poll SQLite twice.",
    ], {
      cwd, timeout: 25000,
      env: { HOME: home, CODEX_HOME: path.join(home, ".codex"), PATH: process.env.PATH, AM_PORT: String(port) },
    });
    invocation.child.stdin?.end();
    const { stdout, stderr } = await invocation;
    expect(stdout.trim()).toBe("done");
    expect(stderr.match(/succeeded in [^\n]+:\n72/g)).toHaveLength(2);
    expect(requestInputs).toHaveLength(3);
    expect(batches).toEqual([3, 0]);
    for (const message of messages) {
      expect(requestInputs[0]).not.toContain(message);
      expect(requestInputs[1]!.split(message)).toHaveLength(2);
    }
  }, 30000);
