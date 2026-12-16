import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { isAbsolute } from "node:path";

// The interactive CLI does not expose a session ID before its first turn.
// ACP creates an empty native conversation without sending a brief or granting tools.
export async function prepareAgySession(cwd: string, run = spawn): Promise<string> {
  if (!isAbsolute(cwd)) throw Error("Missing Antigravity project");
  const child = run("agy", ["acp"], { cwd, stdio: ["pipe","pipe","ignore"] });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const send = (id: number, method: string, params: object) =>
    child.stdin.write(JSON.stringify({ jsonrpc:"2.0", id, method, params }) + "\n");
  child.on("error", () => lines.close());
  child.stdin.on("error", () => lines.close());
  try {
    send(1,"initialize",{protocolVersion:1, clientCapabilities:{}});
    let initialized = false;
    for await (const line of lines) {
      const msg = JSON.parse(line);
      if (msg.id === undefined) continue;
      if (msg.jsonrpc !== "2.0" || msg.method || !msg.result || msg.error) break;
      if (!initialized && msg.id === 1 && msg.result.protocolVersion === 1) {
        initialized = true;
        send(2,"session/new",{cwd,mcpServers:[]});
      } else if (initialized && msg.id === 2) {
        const id = msg.result.sessionId;
        if (typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return id;
        break;
      } else break;
    }
    throw Error("No verified Antigravity conversation");
  } finally {
    lines.close();
    child.stdin.end();
    await closed;
    clearTimeout(timer);
  }
}
