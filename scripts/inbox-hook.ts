// Inbox pickup on prompt submission and after supported Codex tool calls.
//   node scripts/inbox-hook.ts claude|codex   (stdin: the hook's JSON input)
//
// When the user sends a prompt in a thread, this asks the Agent Manager for messages queued for that
// thread and adds them to the prompt as extra context. The thread is found by the hook's session_id.
// It also names project-history notes that appeared since the thread's last prompt.
// It never blocks the prompt: on any error (server down, timeout, no token) it prints nothing and exits 0.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface HookInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
}

interface InboxReply {
  text?: string;
  contextHeader?: string;
}

const TIMEOUT_MS = 2000;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  const app = process.argv[2];
  if (app !== "claude" && app !== "codex") return;
  const input = JSON.parse(await readStdin()) as HookInput;
  if (typeof input.session_id !== "string" || !input.session_id) return;
  const event = input.hook_event_name ?? "UserPromptSubmit";
  const afterTool = app === "codex" && event === "PostToolUse";
  if (event !== "UserPromptSubmit" && !afterTool) return;
  const reply = await regularInbox(input.session_id, afterTool).catch(() => ({} as InboxReply));
  const local: string[] = [];
  for (const name of ["mail.db", "peer-mail.db"]) {
    const file = path.join(os.homedir(), ".config", "agent-manager", "node", name);
    if (!fs.existsSync(file)) continue;
    try {
      const { pickupMail } = await import("../server/hubMail.ts");
      local.push(pickupMail(app, input.session_id, file));
    } catch { /* Continue other inbox deliveries. */ }
  }
  let history = "";
  if (!afterTool) {
    try {
      const { formatNews, takeNews } = await import("../plugin/hooks/project-history.mjs");
      history = formatNews(takeNews(os.homedir(), `${app}:${input.session_id}`, [input.cwd]));
    } catch { /* Continue inbox delivery. */ }
  }
  const combined = [afterTool ? "" : reply.contextHeader, reply.text, ...local, history]
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .filter(Boolean)
    .join("\n\n");
  if (!combined) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: combined } }));
}

async function regularInbox(session: string, afterTool: boolean): Promise<InboxReply> {
  const token = fs.readFileSync(path.join(os.homedir(), ".config", "agent-manager", "token"), "utf8").trim();
  const port = process.env.AM_PORT ?? "7777";
  // Tool hooks only consume this Codex chat's messages. Leave role-header delivery to prompt submit.
  const query = afterTool
    ? new URLSearchParams({ agent: "codex-app:" + session })
    : new URLSearchParams({ session, context: "1" });
  const res = await fetch(`http://127.0.0.1:${port}/api/act/inbox?${query}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) return {};
  return await res.json() as InboxReply;
}

main().catch(() => undefined);
