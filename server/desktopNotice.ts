import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import { claudeConfig } from "./claudeIdea.ts";
import path from "node:path";
import { promisify } from "node:util";

import { ClaudeWriteUncertain } from "./claudeReconnect.ts";
import { PendingWakes, wakeReceipt } from "./codexWake.ts";

export const codexWakes = new PendingWakes();
const run = promisify(execFile);

// Origin of the web UI, set once the server listens, so the link names the port actually in use.
let messageViewOrigin: string | null = null;

/** Sets the web UI origin for the link in inbox notices: the startup link's origin, for example http://127.0.0.1:7777. */
export function setMessageViewOrigin(origin: string): void {
  messageViewOrigin = origin;
}

function inboxNotice(messageId: number): string {
  // Kept to one short line because it shows in the user's chat. Section 5 of the skill says what to do.
  // "Inbox message #N is waiting" must stay: confirmClaudeNotice looks for it in the transcript, and
  // isUneditedNotice (codexWake.ts) matches the whole line before a notice is cancelled.
  const base = `[Agent Manager] Inbox message #${messageId} is waiting. See the project-atlas skill.`;
  // The link lets the user read the message in the web UI; opening it does not mark it picked up.
  return messageViewOrigin ? `${base} View: ${messageViewOrigin}/?message=${messageId}` : base;
}

export async function queueCodexNotice(threadId: string, messageId: number): Promise<void> {
  await queueWithReceipt(threadId,messageId);
}

export async function queueWithReceipt(threadId:string,messageId:number) {
  const receipt = run("codex", ["queue", "--thread", threadId, "--message", inboxNotice(messageId)], { timeout: 8000 })
    .then(({ stdout }) => wakeReceipt(threadId, stdout));
  await codexWakes.track(messageId, receipt);
  return receipt;
}

interface ClaudePeer {
  sessionId?: string;
  hostSessionId?: string;
  messagingSocketPath?: string;
  status?: string;
  updatedAt?: number;
  entrypoint?: string;
  kind?: string;
}

/** A chat that has just become idle may still be about to run the prompt that opened it. */
const CLAUDE_SETTLED_MS = 3000;

/** Claude publishes one JSON record per process. Resolve the address on every send because it changes
 * on restart. A resumed session can share a title with another running process.
 * Resolves with the receiving CLI session ID, for confirmClaudeNotice. A finished write does not prove
 * that Claude accepted the frame. */
export async function sendClaudeNotice(
  hostId: string,
  cliId: string | null,
  messageId: number,
  directory = path.join(claudeConfig(), "sessions"),
): Promise<string> {
  return writeClaudeFrame(hostId, cliId, inboxNotice(messageId), directory);
}

export async function wakeBufferedPhoneMail(app: "claude" | "codex", hostId: string, hookSession: string) {
  return wakeBufferedMail(app, hostId, hookSession, "[Agent Manager] Check the local hook context for a phone instruction. If absent, take no action.");
}

export async function wakeBufferedPeerMail(app: "claude" | "codex", hostId: string, hookSession: string) {
  return wakeBufferedMail(app, hostId, hookSession, "[Agent Manager] A peer message is in your local hook context.");
}

async function wakeBufferedMail(app: "claude" | "codex", hostId: string, hookSession: string, notice: string) {
  if (app === "codex") {
    await run("codex", ["queue", "--thread", hostId, "--message", notice], { timeout: 8000 });
  } else {
    await writeClaudeFrame(hostId, hookSession, notice, path.join(claudeConfig(), "sessions"));
  }
}

/** Asks a running chat to look for a wake request (claudeRelay.ts). It names no target, because any session can write to this socket. */
export async function sendClaudeRelayNotice(hostId: string, cliId: string, directory = path.join(claudeConfig(), "sessions")): Promise<string> {
  return writeClaudeFrame(hostId, cliId, "[Agent Manager] Check the local hook context for a wake request. If absent, take no action.", directory);
}

/** True when exactly one Desktop process runs this chat. With `idle`, it must also have been idle for a few seconds. */
export async function claudeDesktopLive(hostId: string, cliId: string, idle: boolean, now = Date.now(), directory = path.join(claudeConfig(), "sessions")): Promise<boolean> {
  const peers = await claudePeers(hostId, cliId, directory).catch(() => []);
  const peer = peers[0];
  return peers.length === 1 && peer?.hostSessionId === hostId && peer.entrypoint === "claude-desktop" && peer.kind === "interactive"
    && (!idle || settled(peer, now));
}

/**
 * True when no live process has a record for this chat. A record without a usable socket still counts as a process, and
 * a record that cannot be read could be this chat, so both give false. A dead process can leave its record behind.
 */
export async function claudeAbsent(hostId: string, cliId: string, directory = path.join(claudeConfig(), "sessions")): Promise<boolean> {
  try {
    for (const name of await fs.readdir(directory)) {
      const pid = /^(\d+)\.json$/.exec(name)?.[1];
      if (!pid || !processAlive(Number(pid))) continue;
      const peer = JSON.parse(await fs.readFile(path.join(directory, name), "utf8")) as ClaudePeer | null;
      if (typeof peer?.sessionId !== "string" || peer.hostSessionId === hostId || peer.sessionId === cliId) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** True when exactly this chat has one reachable inbox and has been idle for a few seconds. */
export async function claudeInboxIdle(
  hostId: string,
  cliId: string,
  now = Date.now(),
  directory = path.join(claudeConfig(), "sessions"),
): Promise<boolean> {
  const peers = await claudePeers(hostId, cliId, directory).catch(() => []);
  const peer = peers[0];
  return peers.length === 1 && !!peer && settled(peer, now);
}

function settled(peer: ClaudePeer, now: number): boolean {
  return peer.status === "idle" && typeof peer.updatedAt === "number" && now - peer.updatedAt >= CLAUDE_SETTLED_MS;
}

async function claudePeers(hostId: string, cliId: string | null, directory: string): Promise<ClaudePeer[]> {
  const peers: ClaudePeer[] = [];
  for (const name of await fs.readdir(directory)) {
    if (!/^\d+\.json$/.test(name)) continue;
    let peer: ClaudePeer;
    try {
      peer = JSON.parse(await fs.readFile(path.join(directory, name), "utf8"));
    } catch {
      continue; // A session can be starting or exiting while we enumerate it.
    }
    if (typeof peer?.sessionId !== "string" || typeof peer.messagingSocketPath !== "string" || !path.isAbsolute(peer.messagingSocketPath)) continue;
    if (peer.hostSessionId ? peer.hostSessionId !== hostId : peer.sessionId !== cliId) continue;
    if (cliId && peer.sessionId !== cliId) continue;
    const stat = await fs.lstat(peer.messagingSocketPath).catch(() => null);
    if (stat?.isSocket() && stat.uid === process.getuid?.()) peers.push(peer);
  }
  return peers;
}

async function writeClaudeFrame(hostId: string, cliId: string | null, content: string, directory: string) {
  const peers = await claudePeers(hostId, cliId, directory);
  if (peers.length !== 1) throw new Error(peers.length ? "multiple Claude sessions match this chat" : "no live Claude inbox for this chat");
  const peer = peers[0]!;
  // Include the receiver's session ID so Claude can reject a notice if the socket path is reused.
  const frame = { type: "user", session_id: peer.sessionId, from: "Agent Manager", message: { role: "user", content } };
  await new Promise<void>((resolve, reject) => {
    const socket = net.createConnection(peer.messagingSocketPath!);
    let connected = false;
    socket.setTimeout(2000, () => socket.destroy(new Error("Claude inbox write timed out")));
    // The frame is written only after the connection opens, so an earlier error proves nothing was sent.
    socket.once("error", err => reject(connected ? new ClaudeWriteUncertain(err.message) : err));
    socket.once("connect", () => { connected = true; socket.end(JSON.stringify(frame) + "\n"); });
    socket.once("finish", () => { socket.destroy(); resolve(); });
  });
  return peer.sessionId!;
}

/**
 * Confirms a notice by its trace in the receiver's transcript. Claude records an accepted cross-session
 * message as a line in ~/.claude/projects/<project>/<session id>.jsonl within about a second (seen
 * 2026-12-03: a `queue-operation` line, then the user turn). Polls until `timeoutMs`; reads only new bytes.
 * Returns false when the line does not appear: the message still waits in the inbox for the prompt hook.
 */
export async function confirmClaudeNotice(
  cliSessionId: string,
  messageId: number,
  timeoutMs = 5000,
  projects = path.join(claudeConfig(), "projects"),
): Promise<boolean> {
  let file: string | null = null;
  for (const dir of await fs.readdir(projects).catch(() => [] as string[])) {
    const candidate = path.join(projects, dir, `${cliSessionId}.jsonl`);
    if (await fs.stat(candidate).then((s) => s.isFile()).catch(() => false)) {
      file = candidate;
      break;
    }
  }
  if (!file) return false;
  const needle = `Inbox message #${messageId} is waiting`;
  const deadline = Date.now() + timeoutMs;
  // Start a little before the current end: the line can land between the socket write and this read.
  let offset = Math.max(0, (await fs.stat(file)).size - 64 * 1024);
  for (;;) {
    const handle = await fs.open(file, "r");
    try {
      const { size } = await handle.stat();
      if (size > offset) {
        const buf = Buffer.alloc(size - offset);
        await handle.read(buf, 0, buf.length, offset);
        if (buf.toString("utf8").includes(needle)) return true;
        offset = Math.max(offset, size - needle.length);
      }
    } finally {
      await handle.close();
    }
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
}
