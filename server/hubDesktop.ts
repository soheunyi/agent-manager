import { createHash } from "node:crypto";
import type { AgentView } from "../shared/types.ts";
import { allowed, validText, type HubAgent, type HubCommand, type HubPeerMessage, type HubReceipt } from "../shared/hubProtocol.ts";
import { readCodexReportThreads } from "./sources/codexApp.ts";
import { readClaudeAppSessions } from "./sources/claudeApp.ts";
import { readAgyAppConversations } from "./sources/agyApp.ts";
import { openTarget, openOnMac, openAgyChat } from "./open.ts";
import { sendCodexDirect } from "./codexDirect.ts";
import { wakeBufferedPeerMail, wakeBufferedPhoneMail } from "./desktopNotice.ts";
import { bufferMail, MailSetupError, peerMailFile } from "./hubMail.ts";

export async function desktopViews(
  now = Date.now(), lookup: ReadonlySet<string> = new Set(), relay: ReadonlySet<string> = new Set(),
) {
  const codex = new Set<string>();
  const claude = new Set<string>();
  for (const pane of lookup) {
    const match = /^(codex|claude)-app:([a-zA-Z0-9_-]{1,120})$/.exec(pane);
    if (match) (match[1] === "codex" ? codex : claude).add(match[2]!);
  }
  const age = 24 * 3600000;
  const results = await Promise.allSettled([
    Promise.resolve().then(() => readCodexReportThreads(now, age, codex, relay)),
    readClaudeAppSessions(now, age, undefined, claude),
    Promise.resolve().then(() => readAgyAppConversations(now, age)),
  ]);
  return results.flatMap(r => r.status === "fulfilled" ? r.value : []).filter(a => !a.parentKey && a.app)
    .sort((a,b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
}

export function desktopReport(view: AgentView): HubAgent | null {
  // A device may report or deliver to its own observations only. A hub
  // projection can carry the same native session ID as a local chat.
  if (view.key.startsWith("machine:")) return null;
  const session = view.app?.id;
  if (!session || !/^[a-zA-Z0-9_-]{1,120}$/.test(session) ||
      !["codex-app","claude-app","agy-app"].includes(view.source) || view.parentKey) return null;
  const revision = createHash("sha256").update(JSON.stringify([view.source,session,view.lastActivityAt])).digest("hex");
  return { pane: view.source + ":" + session, provider: view.source, session, revision,
    unread: view.source === "codex-app" && view.app?.codexReadReceiptSeen === false,
    status: view.status === "working" ? "working" : view.status === "active" ? "active" : "recent" };
}

export async function desktopCommand(command: HubCommand, views: AgentView[]): Promise<HubReceipt> {
  const { pane, id, action, revision, session, text } = command;
  const matches = views.filter(view => desktopReport(view)?.pane === pane);
  const target = matches.length === 1 ? matches[0] : undefined;
  const report = target && desktopReport(target);
  if (!target || !report || report.session !== session || report.revision !== revision || !allowed(report, action)) {
    return { id, result: "stale" };
  }
  try {
    if (action === "open") {
      const dest = openTarget(target, new Map([[target.key, target]]));
      if (dest?.kind === "url") await openOnMac(dest);
      else if (dest?.kind === "agy-chat") await openAgyChat(dest, target.title);
      else return { id, result: "failed" };
      return { id, result: "submitted" };
    }
    if (action !== "send" || !validText(text)) return { id, result: "failed" };
    if (target.source === "codex-app" && await sendCodexDirect(session, text)) return { id, result: "submitted" };
    const codex = target.source === "codex-app";
    const hookSession = codex ? session : target.app?.cliSessionId;
    if (!hookSession) return { id, result: "failed" };
    const seq = bufferMail(codex ? "codex" : "claude", hookSession, id, text);
    if (seq !== null) {
      try {
        await wakeBufferedPhoneMail(codex ? "codex" : "claude", session, hookSession);
      } catch { /* The local prompt hook can still collect a buffered instruction. */ }
    }
    return { id, result: "buffered" };
  } catch (error) {
    return { id, result: error instanceof MailSetupError ? "failed" : "uncertain" };
  }
}

export async function desktopPeerMail(mail: HubPeerMessage, views: AgentView[], file = peerMailFile, scope?: string): Promise<HubReceipt> {
  const targets = views.filter(view => desktopReport(view)?.pane === mail.pane);
  const target = targets.length === 1 ? targets[0] : undefined;
  if (!target?.app || (target.source !== "claude-app" && target.source !== "codex-app")) return { id: mail.id, result: "stale" };
  const app = target.source === "codex-app" ? "codex" : "claude";
  const hookSession = app === "codex" ? target.app.id : target.app.cliSessionId;
  if (!hookSession) return { id: mail.id, result: "failed" };
  const label = mail.noReply ? "Peer FYI · no reply requested" : "Peer message";
  const chain = mail.chain && !mail.noReply ? " (exchange " + mail.chain + ")" : "";
  const text = `[Agent Manager] [${label}] from "${mail.sourceName}" (idea ${mail.sourceIdea})${chain}: ${mail.text}`;
  try {
    const command = scope ? "peer:" + scope + ":" + mail.id : "peer:" + mail.id;
    const seq = bufferMail(app, hookSession, command, text, file);
    if (seq !== null && mail.wake) {
      try { await wakeBufferedPeerMail(app, target.app.id, hookSession); }
      catch { /* Mail stays available for hook pickup. */ }
    }
    return { id: mail.id, result: "buffered" };
  } catch (error) {
    return { id: mail.id, result: error instanceof MailSetupError ? "failed" : "uncertain" };
  }
}
