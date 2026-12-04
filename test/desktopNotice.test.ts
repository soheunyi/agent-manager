import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { queueCodexNotice, sendClaudeNotice } from "../server/desktopNotice.ts";

const dirs: string[] = [];
const servers: net.Server[] = [];
async function directory() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "am-msg-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map(s => new Promise<void>(resolve => s.close(() => resolve()))));
  await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

it("addresses Codex by thread id and leaves the client in charge of resuming", async () => {
  const dir = await directory();
  const receipt = path.join(dir, "args.json");
  const executable = path.join(dir, "codex");
  const stub = `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(process.argv.slice(2)));
`;
  await fs.writeFile(executable, stub, { mode: 0o700 });
  vi.stubEnv("PATH", dir);
  await queueCodexNotice("existing-chat", 25);
  expect(JSON.parse(await fs.readFile(receipt, "utf8"))).toEqual(["queue", "--thread", "existing-chat", "--message", expect.stringContaining("#25")]);
});

it("writes one framed notice to the matching Claude session; refuses stale and ambiguous matches", async () => {
  const dir = await directory();
  const sock = path.join(dir, "s");
  const server = net.createServer();
  servers.push(server);
  server.listen(sock);
  await once(server, "listening");
  const record = { hostSessionId: "local_receiver", sessionId: "cli-receiver", messagingSocketPath: sock };
  const put = (n: number, value: unknown) => fs.writeFile(path.join(dir, n + ".json"), JSON.stringify(value));
  await put(1, record);
  await put(2, { ...record, hostSessionId: "local_elsewhere" });
  await put(3, { ...record, messagingSocketPath: path.join(dir, "gone") });
  await put(4, null);
  const received = new Promise<string>(resolve => server.once("connection", socket => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", chunk => { buffer += chunk; });
    socket.on("end", () => resolve(buffer));
  }));
  await sendClaudeNotice("local_receiver", null, 42, dir);
  const data = await received;
  expect(data.trimEnd().split("\n")).toHaveLength(1);
  expect(JSON.parse(data)).toMatchObject({ type: "user", session_id: "cli-receiver", message: { content: expect.stringContaining("#42") } });
  await expect(sendClaudeNotice("local_receiver", "different-cli", 43, dir)).rejects.toThrow("no live");
  await put(5, record);
  await expect(sendClaudeNotice("local_receiver", "cli-receiver", 43, dir)).rejects.toThrow("multiple");
});
