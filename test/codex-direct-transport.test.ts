import { once } from "node:events";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { WebSocketServer } from "ws";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { sendCodexDirect } from "../server/codexDirect.ts";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "am-proxy-"));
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

const stages = ["thread/read", "turn/start", "turn/steer"] as const;
for (const failure of ["disconnect", "timeout", "rejection"] as const) {
  it.each(stages)(failure + " at %s preserves the delivery boundary", async stage => {
    const server = createServer();
    const endpoint = join(dir, "test.sock");
    const owner = new WebSocketServer({server});
    let signalReached!: () => void;
    const reached = new Promise<void>(resolve => { signalReached = resolve; });
    owner.on("connection", peer => {
      peer.on("message", raw => {
        const req = JSON.parse(raw.toString());
        if (req.method === "initialized") return;
        if (req.method === stage) {
          signalReached();
          if (failure === "disconnect") peer.terminate();
          if (failure === "rejection") peer.send(JSON.stringify({id: req.id, error: {code: -1, message: "rejected"}}));
          return;
        }
        let result: unknown = {};
        if (req.method === "thread/read") {
          result = {thread: {id: "test", status: {type: stage === "turn/steer" ? "active" : "idle"}}};
        } else if (req.method === "thread/turns/list") {
          result = {data: [{id: "active-turn", status: "inProgress"}]};
        }
        peer.send(JSON.stringify({id: req.id, result}));
      });
    });
    server.listen(endpoint);
    await once(server, "listening");
    try {
      if (failure === "timeout") vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
      const delivery = sendCodexDirect("test", "fixture", endpoint);
      const uncertain = stage !== "thread/read" && failure !== "rejection";
      const assertion = uncertain
        ? expect(delivery).rejects.toThrow("Codex may have received the message")
        : expect(delivery).resolves.toBe(false);
      await reached;
      if (failure === "timeout") await vi.advanceTimersByTimeAsync(5000);
      await assertion;
    } finally {
      vi.useRealTimers();
      for (const client of owner.clients) client.terminate();
      owner.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}
