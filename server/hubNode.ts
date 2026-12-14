import { createHash } from "node:crypto";
import { getAgent, listAgents, promptAgent, readWorkerScreenAnsi, sendPaneKeys, type HerdrAgent } from "./herdr.ts";
import { assessIdleWorker, stripAnsi } from "./workerReadiness.ts";
import { allowed, parseAgent, validText, type HubAgent, type HubCommand, type HubReceipt } from "../shared/hubProtocol.ts";

// Never forward the viewport. Show only a complete, focused one-shot Codex
// prompt. Other questions, persistent grants and unknown layouts stay local.
export function approvalPrompt(screen: string) {
  const text = screen.replaceAll("\r", "");
  const start = text.lastIndexOf("Would you like to run the following command?");
  if (start < 0) return;
  const body = text.slice(start).trim();
  if (!validText(body) || /[\u202a-\u202e\u2066-\u2069]|\.\.\.|…|password|secret|token|api[_-]?key|bearer|private key/i.test(body)) return;
  const match = body.match(/^Would you like to run the following command\?\n[\s\S]*?^\s*\$ [^\n]+[\s\S]*?^\s*› 1\. Yes, proceed \(y\)\s*$/m);
  if (!match || !body.startsWith(match[0]) || (body.match(/›/g) ?? []).length !== 1) return;
  const rest = body.slice(match[0].length).trim();
  if (!/^(?:2\. Yes, and don't ask again[^\n]*\n\s*)?[23]\. No, and tell Codex what to do differently \(esc\)(?:\s+Press enter to confirm or esc to cancel)?$/i.test(rest)) return;
  return match[0].trim();
}

export function reportOf(agent: HerdrAgent, screen?: string): HubAgent | undefined {
  const session = agent.agent_session?.value;
  if (!session || !agent.agent || agent.launch_pending || !Number.isSafeInteger(agent.state_change_seq)) return;
  const approval = agent.agent === "codex" && agent.agent_status === "blocked" && screen
    ? approvalPrompt(stripAnsi(screen)) : undefined;
  const revision = createHash("sha256").update(JSON.stringify([agent.agent, session, agent.state_change_seq,
    agent.completion_seq, agent.agent_status, approval])).digest("hex");
  return parseAgent({ pane: agent.pane_id, session, provider: agent.agent, revision, status: agent.agent_status, approval });
}

export function localPanes(socket = process.env.AM_HERDR_SOCKET, approvals = false) {
  return {
    list: () => listAgents(socket),
    read: (pane: string) => getAgent(pane, socket),
    screen: (pane: string) => readWorkerScreenAnsi(pane, socket),
    send: (pane: string, text: string) => promptAgent(pane, text, socket),
    stop: (pane: string) => sendPaneKeys(pane, ["ctrl+c"], socket),
    approve: (pane: string) => sendPaneKeys(pane, ["enter"], socket),
    approvals,
  };
}

type Panes = ReturnType<typeof localPanes>;
export async function collectReports(io: Panes) {
  const reports: HubAgent[] = [];
  for (const item of await io.list()) {
    const screen = io.approvals && item.agent === "codex" && item.agent_status === "blocked"
      ? await io.screen(item.pane_id).catch(() => undefined) : undefined;
    const report = reportOf(item, screen);
    if (report) reports.push(report);
  }
  return reports;
}

export async function executeCommand(io: Panes, command: HubCommand, sent: HubAgent[]): Promise<HubReceipt> {
  const { id, pane, session, revision, action, text } = command;
  const stale = { id, result: "stale" } as const;
  const previous = sent.find(a => a.pane === pane && a.session === session && a.revision === revision);
  if (!previous || !allowed(previous, action) || (action === "approve" && !io.approvals)) return stale;
  let submitted = false;
  try {
    const screen = action !== "stop" || previous.approval ? await io.screen(pane) : "";
    const live = await io.read(pane);
    if (!live || live.pane_id !== pane) return stale;
    const current = reportOf(live, io.approvals ? screen : undefined);
    if (!current || current.session !== session || current.revision !== revision || !allowed(current, action)) return stale;
    if (action === "send") {
      if (!validText(text) || assessIdleWorker({ pane, status: live.agent_status,
        interactiveReady: live.interactive_ready, screen: stripAnsi(screen), ansiScreen: screen })) return stale;
      submitted = true;
      await io.send(pane, text);
    } else if (action === "stop") {
      submitted = true;
      await io.stop(pane);
    } else if (action === "approve" && current.approval === previous.approval) {
      submitted = true;
      await io.approve(pane);
    } else return stale;
    return { id, result: "submitted" };
  } catch {
    return { id, result: submitted ? "uncertain" : "failed" };
  }
}
