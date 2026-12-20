import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { withIdeaResultOwner } from "../server/codexDirect.ts";
import { missingDefaultSocket, withIdeaReader } from "../server/codexIdeaReader.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "am-reader-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("CODEX_HOME", undefined);
  vi.stubEnv("AM_CODEX_APP_SERVER_SOCKET", undefined);
  vi.stubEnv("PATH", home + delimiter + process.env.PATH);
  writeFileSync(join(home, "codex"), `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[3] === "proxy") {
  if (!process.env.TEST_PROXY_PORT) process.exit(1);
  const socket = require("node:net").connect(Number(process.env.TEST_PROXY_PORT), "127.0.0.1");
  process.stdin.pipe(socket).pipe(process.stdout);
} else {
  fs.writeFileSync(process.env.HOME + "/reader-started", "");
  require("node:readline").createInterface({input: process.stdin}).on("line", line => {
    const {id, method} = JSON.parse(line);
    if (method === "initialized") return;
    if (method === "thread/read" && process.env.TEST_OVERSIZE) {
      process.stdout.write("x".repeat(8 * 1024 * 1024 + 1));
      return;
    }
    const result = {thread:{id:"chat",status:{type:"active"}}};
    console.log(JSON.stringify({id,result}));
  });
}`, {mode:0o700});
  vi.stubEnv("TEST_PROXY_PORT", undefined);
  vi.stubEnv("TEST_OVERSIZE", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, {recursive:true, force:true});
});

it.each([
  ["AM_CODEX_APP_SERVER_SOCKET", "/explicit"],
  ["CODEX_HOME", "/secondary"],
  ["CODEX_HOME", ""],
])("refuses a fallback for %s=%j", async (name, value) => {
  vi.stubEnv(name, value);
  expect(missingDefaultSocket()).toBe(false);
  const run = vi.fn(async () => true);
  await expect(withIdeaResultOwner(run)).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
  expect(existsSync(join(home, "reader-started"))).toBe(false);
});

it("never replays an operation that throws after proxy initialization", async () => {
  const server = new WebSocketServer({host:"127.0.0.1", port:0});
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("missing test port");
    vi.stubEnv("TEST_PROXY_PORT", String(address.port));
    server.on("connection", socket => socket.on("message", data => {
      const request = JSON.parse(data.toString());
      if (request.method === "initialize") socket.send(JSON.stringify({id:request.id, result:{}}));
    }));
    const run = vi.fn(async () => { throw Error("uncertain operation"); });
    await expect(withIdeaResultOwner(run)).rejects.toThrow("uncertain operation");
    expect(run).toHaveBeenCalledTimes(1);
    expect(existsSync(join(home, "reader-started"))).toBe(false);
  } finally {
    for (const client of server.clients) client.terminate();
    server.close();
  }
});

const read = () => withIdeaReader(rpc => rpc("thread/read", {threadId:"chat", includeTurns:false}));
it("rejects a loaded thread from the temporary reader", async () => {
  await expect(read()).rejects.toThrow("Unexpected Codex writer");
});
it("stops an oversized response before a newline arrives", async () => {
  vi.stubEnv("TEST_OVERSIZE", "1");
  await expect(read()).rejects.toThrow("Codex Idea response too large");
});
