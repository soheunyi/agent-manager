import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

type Rpc = <T>(method: string, params: Record<string, unknown>) => Promise<T>;

// Decide before any RPC. A configured owner, inaccessible socket or uncertain
// write must never cause a retry against a different server.
export function missingDefaultSocket() {
  if (process.env.AM_CODEX_APP_SERVER_SOCKET || process.env.CODEX_HOME &&
      process.env.CODEX_HOME !== join(homedir(), ".codex")) return false;
  const socket = join(homedir(), ".codex", "app-server-control", "app-server-control.sock");
  try { return !lstatSync(socket, { throwIfNoEntry: false }); }
  catch { return false; }
}

// Desktop owns the writer. A short-lived CLI reader reconstructs the same
// saved turns as the proxy. It cannot resume a chat or deliver a message.
export async function withIdeaReader<T>(run: (rpc: Rpc) => Promise<T>): Promise<T> {
  const child = spawn("codex", ["app-server", "--stdio"], { stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const replies = lines[Symbol.asyncIterator]();
  const stop = () => { lines.close(); child.kill(); };
  child.on("error", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  const timer = setTimeout(stop, 5000);
  let sequence = 0;
  async function request(method: string, params: Record<string, unknown>) {
    const id = ++sequence;
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    for (;;) {
      const line = await replies.next();
      if (line.done) throw Error("Codex Idea reader closed");
      const reply = JSON.parse(line.value);
      if (reply.id !== id) continue;
      if (reply.error || !reply.result) throw Error("Codex Idea read failed");
      return reply.result;
    }
  }
  try {
    await request("initialize", { clientInfo: { name: "agent_manager", version: "1" }, capabilities: {} });
    child.stdin.write('{"method":"initialized"}\n');
    return await run(async (method, params) => {
      if (method !== "thread/read" && method !== "thread/turns/list") throw Error("Read-only Codex reader");
      const result = await request(method, params);
      if (method === "thread/read" && result.thread?.status?.type !== "notLoaded")
        throw Error("Unexpected Codex writer");
      return result;
    });
  } finally {
    clearTimeout(timer);
    stop();
  }
}
