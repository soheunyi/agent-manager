// Issue #74: the revive check asks the local Codex app server whether it has the thread loaded, and only reads it.
import { once } from "node:events";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { WebSocketServer } from "ws";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { codexThreadLoaded } from "../server/codexDirect.ts";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "am-loaded-"));
  const executable = join(dir, "codex");
  // Stand in for "codex app-server proxy --sock PATH" without loading a user's chat.
  await writeFile(executable, `#!/usr/bin/env node
const net = require("node:net");
const socket = net.createConnection(process.argv[process.argv.indexOf("--sock") + 1]);
process.stdin.pipe(socket).pipe(process.stdout);
socket.on("close", () => process.exit(0));
`);
  await chmod(executable, 0o700);
  vi.stubEnv("PATH", dir + delimiter + process.env.PATH);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function ask(reply: (method: string) => unknown): Promise<{ loaded: boolean | null; methods: string[] }> {
  const server = createServer();
  const endpoint = join(dir, "owner.sock");
  const owner = new WebSocketServer({ server });
  const methods: string[] = [];
  owner.on("connection", (peer) => {
    peer.on("message", (raw) => {
      const req = JSON.parse(raw.toString());
      methods.push(req.method);
      if (req.method === "initialized") return;
      const result = req.method === "initialize" ? {} : reply(req.method);
      if (result instanceof Error) peer.send(JSON.stringify({ id: req.id, error: { code: -1, message: result.message } }));
      else peer.send(JSON.stringify({ id: req.id, result }));
    });
  });
  server.listen(endpoint);
  await once(server, "listening");
  try {
    return { loaded: await codexThreadLoaded("thread-1", endpoint), methods };
  } finally {
    for (const client of owner.clients) client.terminate();
    owner.close();
    await new Promise<void>((done) => server.close(() => done()));
  }
}

it.each([
  ["idle", true],
  ["active", true],
  ["notLoaded", false],
])("reports a %s thread as loaded=%s with one read", async (type, loaded) => {
  const r = await ask(() => ({ thread: { id: "thread-1", status: { type } } }));
  expect(r.loaded).toBe(loaded);
  expect(r.methods).toEqual(["initialize", "initialized", "thread/read"]);
});

it("returns null when Codex rejects the read or answers for another thread", async () => {
  expect((await ask(() => new Error("no such thread"))).loaded).toBeNull();
  expect((await ask(() => ({ thread: { id: "other", status: { type: "idle" } } }))).loaded).toBeNull();
});

it("returns null when no Codex app server listens", async () => {
  await expect(codexThreadLoaded("thread-1", join(dir, "missing.sock"))).resolves.toBeNull();
});
