import { isMergeAnswerLine } from "./approvalLineGuard.ts";
import { missingDefaultSocket, withIdeaReader } from "./codexIdeaReader.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Duplex, Readable, Writable } from "node:stream";
import WebSocket from "ws";

type Rpc = <T>(method: string, params: Record<string, unknown>) => Promise<T>;
class Rejected extends Error {}

/** False means no message was accepted and the caller can still deliver through the inbox. */
export async function submitLoadedChat(rpc: Rpc, threadId: string, text: string): Promise<boolean> {
  if (isMergeAnswerLine(text)) return false; // Only the user may type a merge answer into a chat.
  // Reading a saved chat is allowed even when another server owns it. Never resume to acquire ownership.
  const { thread } = await rpc<{ thread: { id: string; status: { type: string; activeFlags?: string[] } } }>(
    "thread/read", { threadId, includeTurns: false },
  );
  if (thread.id !== threadId) return false;
  const input = [{ type: "text", text }];
  if (thread.status.type === "idle") {
    const result = await rpc<{ turn: { id: string } }>("turn/start", { threadId, input });
    if (!result.turn?.id) throw new Error("missing turn receipt");
    return true;
  }
  if (thread.status.type !== "active" || thread.status.activeFlags?.length) return false;
  const turns = await rpc<{ data: { id: string; status: string }[] }>("thread/turns/list", { threadId, limit: 1 });
  const turn = turns.data[0];
  if (!turn?.id || turn.status !== "inProgress") return false;
  const result = await rpc<{ turnId: string }>("turn/steer", { threadId, expectedTurnId: turn.id, input });
  if (result.turnId !== turn.id) throw new Error("unexpected steering receipt");
  return true;
}

type Session = { rpc: Rpc; wrote: () => boolean };

/** Connect through the local CLI's control socket. No daemon launch, resume, or writer takeover. */
async function withCodexOwner<T>(ownerSocket: string | undefined, run: (session: Session) => Promise<T>): Promise<T> {
  const args = ["app-server", "proxy"];
  if (ownerSocket) args.push("--sock", ownerSocket);
  const proxy = spawn("codex", args, { stdio: ["pipe", "pipe", "ignore"] });
  const stream = Duplex.fromWeb({ readable: Readable.toWeb(proxy.stdout), writable: Writable.toWeb(proxy.stdin) });
  const ws = new WebSocket("ws://localhost/", { createConnection: () => stream, maxPayload: 8 * 1024 * 1024 });
  proxy.on("error", err => stream.destroy(err));
  let wrote = false;
  let sequence = 0;
  let pending: { id: number; resolve: (value: unknown) => void; reject: (err: Error) => void } | undefined;
  const offline = () => pending?.reject(new Error("Codex connection closed"));
  ws.on("error", offline);
  ws.on("close", offline);
  ws.on("message", data => {
    try {
      const reply = JSON.parse(data.toString());
      if (!pending || reply.id !== pending.id) return;
      if (reply.error) pending.reject(new Rejected(String(reply.error.message)));
      else pending.resolve(reply.result);
    } catch { ws.terminate(); }
  });
  const timer = setTimeout(() => ws.terminate(), 5000);
  const rpc: Rpc = <T>(method: string, params: Record<string, unknown>) => new Promise<T>((resolve, reject) => {
    const id = ++sequence;
    pending = { id, resolve: value => resolve(value as T), reject };
    if (ws.readyState !== WebSocket.OPEN) return reject(new Error("Codex disconnected"));
    if (method === "turn/start" || method === "turn/steer") wrote = true;
    ws.send(JSON.stringify({ id, method, params }), err => { if (err) reject(err); });
  });
  try {
    await once(ws, "open");
    await rpc("initialize", { clientInfo: { name: "agent_manager", version: "1" }, capabilities: {} });
    // Flush the handshake before a failing callback can tear down the proxy.
    await new Promise<void>((resolve, reject) => {
      ws.send(JSON.stringify({ method: "initialized" }), err => err ? reject(err) : resolve());
    });
    return await run({ rpc, wrote: () => wrote });
  } finally {
    clearTimeout(timer);
    ws.terminate();
    proxy.kill();
  }
}

export async function sendCodexDirect(threadId: string, text: string, ownerSocket = process.env.AM_CODEX_APP_SERVER_SOCKET): Promise<boolean> {
  let session: Session | undefined;
  try {
    return await withCodexOwner(ownerSocket, s => {
      session = s;
      return submitLoadedChat(s.rpc, threadId, text);
    });
  } catch (err) {
    if (!session?.wrote() || err instanceof Rejected) return false;
    throw new Error("Codex may have received the message; check the chat before retrying");
  }
}

/**
 * Whether the local Codex app server (Codex Desktop) has this thread loaded, which means it holds the
 * thread's writer lock: a terminal resume of it would only open read-only. Null when Codex cannot answer.
 * Only reads the thread; never resumes it.
 */
export async function codexThreadLoaded(threadId: string, ownerSocket = process.env.AM_CODEX_APP_SERVER_SOCKET): Promise<boolean | null> {
  try {
    return await withCodexOwner(ownerSocket, async ({ rpc }) => {
      const { thread } = await rpc<{ thread: { id: string; status: { type: string } } }>(
        "thread/read", { threadId, includeTurns: false },
      );
      return thread.id === threadId ? thread.status.type !== "notLoaded" : null;
    });
  } catch {
    return null;
  }
}

/** Server-only evidence from the native owner, never supplied in the HTTP request.
 * Read the newest turn without starting, resuming or steering a conversation. */
export async function latestCodexTurn(threadId: string, full: boolean): Promise<unknown> {
  return withCodexOwner(process.env.AM_CODEX_APP_SERVER_SOCKET, ({ rpc }) => readOwnerTurn(rpc, threadId, full));
}

export async function readOwnerTurn(rpc: Rpc, threadId: string, full: boolean, desktop?: (id:string)=>string|null): Promise<unknown> {
  const { thread } = await rpc<{ thread: { id: string; status: { type: string } } }>(
    "thread/read", { threadId, includeTurns: false });
  if (thread.id === threadId && thread.status.type==="notLoaded" && desktop) {
    const id=desktop(threadId);
    if(!id) return null;
    const {data}=await rpc<{data:{id:string;status:string;items:unknown[]}[]}>("thread/turns/list",
      {threadId,limit:1,itemsView:full?"full":"summary"});
    const turn=data?.[0];
    if(data?.length!==1 || turn?.id!==id || turn.status!=="interrupted" || desktop(threadId)!==id) return null;
    // This only identifies an open turn. The existing proof still requires
    // the completed native command and its exact fresh single-use marker.
    return {id,status:"inProgress",items:turn.items};
  }
  if (thread.id !== threadId || (thread.status.type !== "active" && !(full && thread.status.type === "idle")))
    return null;
  const { data } = await rpc<{ data: unknown[] }>("thread/turns/list", {
    threadId, limit: 1, itemsView: full ? "full" : "summary",
  });
  return Array.isArray(data) && data.length === 1 ? data[0] : null;
}

// Reflect the actual verified helper operation as tool data. Never synthesize
// user instructions, replace the client's additionalContext, or start a turn.
export async function replyToIdeaCommand(rpc: Rpc, threadId: string, turnId: string,
    call: { op: string; key: string }, result: object, current: () => boolean,
  offline?:()=>Promise<boolean>) {
  if (offline) {
    const {thread}=await rpc<{thread:{id:string;status:{type:string}}}>("thread/read",{threadId,includeTurns:false});
    if(thread.id===threadId && thread.status.type==="notLoaded") {
      const {activeDesktopTurn}=await import("./desktopTrial.ts");
      if (!current() || activeDesktopTurn(threadId)!==turnId) return false;
      return offline();
    }
  }
  const turn = await readOwnerTurn(rpc, threadId, true) as { id?: string; status?: string } | null;
  if (!turn || turn.id !== turnId || !["inProgress", "completed"].includes(turn.status ?? "")) return false;
  const call_id = "am_" + crypto.randomUUID();
  const items = [
    { type: "function_call", name: "agent_manager_idea_request", call_id, arguments: JSON.stringify(call) },
    { type: "function_call_output", call_id, output: JSON.stringify({ source: "Agent Manager", untrusted: result }) },
  ];
  if (!current()) return false;
  const response = await rpc("thread/inject_items", { threadId, items });
  return !!response && typeof response === "object" && !Array.isArray(response) && !Object.keys(response).length;
}

export async function replyToIdea(intent: import("./ideaCaller.ts").VerifiedIntent, result: object, current: () => boolean) {
  const { op, key } = JSON.parse(intent.raw);
  return withCodexOwner(process.env.AM_CODEX_APP_SERVER_SOCKET, ({ rpc }) =>
    replyToIdeaCommand(rpc, intent.binding.threadId, intent.turnId, { op, key }, result, current));
}

// This proxy does not resume threads. The local trial can separately
// queue a pointer to a durable inbox row for an enrolled Desktop owner.
export async function withIdeaResultOwner<T>(run: (rpc: Rpc) => Promise<T>): Promise<T> {
  let connected = false;
  try {
    return await withCodexOwner(process.env.AM_CODEX_APP_SERVER_SOCKET, ({ rpc }) => {
      connected = true;
      return run(rpc);
    });
  } catch (error) {
    // Never replay an operation, even if the socket vanished during it.
    if (connected || !missingDefaultSocket()) throw error;
    return withIdeaReader(run);
  }
}
