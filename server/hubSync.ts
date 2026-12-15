import { confirmPickups, pendingPickups, pickupScope } from "./hubMail.ts";
import { relayChats } from "./hubRelayVisibility.ts";
import type { ReceiptBuffer } from "./hubReceipts.ts";
import { includeResults } from "./hubResults.ts";
import { desktopCommand, desktopPeerMail, desktopReport, desktopViews } from "./hubDesktop.ts";
import { collectReports, executeCommand, type localPanes } from "./hubNode.ts";
import { uniqueId, type HubAgent, type HubCommand, type HubPeerMessage, type HubReceipt } from "../shared/hubProtocol.ts";

interface DeviceSession {
  host: string;
  machine: string;
  token: string;
  desktop: boolean;
  results: boolean;
  io: ReturnType<typeof localPanes>;
  buffer: ReceiptBuffer;
  peerBuffer?: ReceiptBuffer;
  peerMailbox?: string;
  lookup?: { panes: ReadonlySet<string>; received: number };
}

// One pass only. Reserve each command before acting and acknowledge the
// previous batch only after an authenticated round trip succeeds.
export async function syncDevice(session: DeviceSession, send: typeof fetch = fetch) {
  const { host, machine, token, desktop, results, io, buffer } = session;
  // Consume a hint on the next pass only. The hub can issue it again
  // following a lost poll, a restart, or a temporarily unavailable reader.
  const age = session.lookup ? Date.now() - session.lookup.received : Infinity;
  const lookup = session.lookup && age >= 0 && age < 30000 ? session.lookup.panes : new Set<string>();
  session.lookup = undefined;
  const inventory: HubAgent[] = await collectReports(io).catch(error => {
    if (!desktop) throw error;
    return [];
  });
  const limit = 256;
  if (desktop && inventory.length < limit) {
    // A repeated desktop identity could point to different local hook sessions.
    // Omit ambiguous targets altogether, even when the repeat is beyond the cap.
    const byPane = new Map<string, HubAgent | null>();
    const selected = relayChats(session);
    for (const view of await desktopViews(Date.now(), lookup, selected)) {
      const report = desktopReport(view);
      if (report) byPane.set(report.pane, byPane.has(report.pane) ? null : report);
    }
    // Preserve waiting deliveries first, then reserve desktop space for
    // selected receivers before an in-flight transfer has a lookup hint.
    const priority = (row: HubAgent) => lookup.has(row.pane) ? 2
      : row.provider === "codex-app" && selected.has(row.session) ? 1 : 0;
    const ordered = [...byPane.values()].filter((row): row is HubAgent => row !== null)
      .sort((a, b) => priority(b) - priority(a));
    for (const report of ordered) {
      if (inventory.length >= limit) break;
      inventory.push(report);
    }
  }
  const agents = inventory.slice(0, limit);
  let reports = agents;
  if (results) {
    // Count all terminal session matches before truncation.
    try { reports = includeResults(inventory).slice(0, limit); }
    catch { console.warn("Result sharing unavailable. Sending status only."); }
  }
  const receipts = buffer.pending();
  const mailbox = desktop && session.peerBuffer && session.peerMailbox;
  let pickups: string[] = [];
  if (mailbox) {
    try { pickups = pendingPickups(mailbox, pickupScope(session)); }
    catch { console.warn("Peer pickup report deferred."); }
  }
  const response = await send("https://" + host + ":8443/device/poll", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { "content-type": "application/json", authorization: "Bearer " + token,
      ...(desktop && session.peerBuffer ? { "x-am-peer-status": "1" } : {}) },
    body: reportBody(machine, reports, receipts, pickups),
  });
  if (!response.ok) throw new Error("Report rejected");
  const data = await response.json() as { machine: string; commands: HubCommand[]; lookup?: unknown; peerIdle?: unknown; peerPickups?: unknown };
  if (data.machine !== machine || !Array.isArray(data.commands)) throw new Error("Unexpected machine");
  if (desktop && Array.isArray(data.lookup) && data.lookup.length <= limit) {
    const panes = new Set(data.lookup.filter((pane): pane is string => typeof pane === "string" &&
      /^(codex|claude)-app:[a-zA-Z0-9_-]{1,120}$/.test(pane)));
    if (panes.size) session.lookup = { panes, received: Date.now() };
  }
  buffer.confirm(receipts);
  if (mailbox && pickups.length) {
    try { confirmPickups(mailbox, pickupScope(session), pickups, data.peerPickups); }
    catch { console.warn("Peer pickup acknowledgment deferred."); }
  }
  for (const command of data.commands) {
    if (typeof command.id !== "string" || !uniqueId.test(command.id) || !buffer.reserve(command.id)) continue;
    if (desktop && agents.some(a => a.pane === command.pane && a.provider.endsWith("-app"))) {
      buffer.record(await desktopCommand(command, await desktopViews(Date.now(), new Set([command.pane]), relayChats(session))));
    } else buffer.record(await executeCommand(io, command, agents));
  }
  // The hint applies only to this pass. Even an idle hub may have accepted
  // a receipt before the reply was lost. Flush any local backlog as usual.
  if (desktop && session.peerBuffer) {
    const receipts = session.peerBuffer.pending();
    if (data.peerIdle === true && !receipts.length) return buffer.pending().length;
    await syncPeerMail(session, session.peerBuffer, receipts, agents, send);
  }
  return buffer.pending().length + (session.peerBuffer?.pending().length ?? 0);
}

async function syncPeerMail(session: DeviceSession, peerBuffer: ReceiptBuffer, receipts: HubReceipt[], agents: HubAgent[], send: typeof fetch) {
  const { machine, host, token } = session;
  const panes = agents.filter(a => a.provider === "codex-app" || a.provider === "claude-app").map(a => a.pane);
  const reply = await send("https://" + host + ":8443/device/peer-mail", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ machine, receipts, panes }),
  });
  if (!reply.ok) throw new Error("Peer mail poll rejected");
  const batch = await reply.json() as { machine: string; messages: HubPeerMessage[]; lookup: string[] };
  if (batch.machine !== machine || !Array.isArray(batch.messages) || batch.messages.length > 16 ||
      !Array.isArray(batch.lookup) || batch.lookup.length > 128) throw new Error("Invalid peer batch");
  peerBuffer.confirm(receipts);
  for (const mail of batch.messages) {
    if (typeof mail?.id !== "string" || !uniqueId.test(mail.id) || !panes.includes(mail.pane) ||
        typeof mail.wake !== "boolean" || typeof mail.noReply !== "boolean" || typeof mail.text !== "string" ||
        typeof mail.sourceName !== "string" || typeof mail.sourceIdea !== "string" ||
        (mail.chain !== null && typeof mail.chain !== "string") || !peerBuffer.reserve(mail.id)) continue;
    const views = await desktopViews(Date.now(), new Set([mail.pane]), relayChats(session));
    peerBuffer.record(await desktopPeerMail(mail, views, session.peerMailbox,
      session.peerMailbox ? pickupScope(session) : undefined));
  }
  if (batch.lookup.length) {
    const hints = new Set(session.lookup?.panes);
    for (const pane of batch.lookup) if (/^(codex|claude)-app:[a-zA-Z0-9_-]{1,120}$/.test(pane)) hints.add(pane);
    session.lookup = { panes: hints, received: Date.now() };
  }
}

// Keep every identity and receipt. Never send a truncated approval. Drop
// optional text in whole fields before exceeding the listener limit.
export function reportBody(machine: string, agents: HubAgent[], receipts: HubReceipt[], pickups: string[] = []) {
  const encode = (rows: HubAgent[]) => JSON.stringify({ machine, agents: rows, receipts, ...(pickups.length && { peerPickups: pickups }) });
  const body = encode(agents);
  if (Buffer.byteLength(body) <= 1024 * 1024) return body;
  const slim = agents.map(a => ({ ...a, summary: undefined, approval: undefined }));
  let bytes = 1024 * 1024 - Buffer.byteLength(encode(slim));
  if (bytes < 0) throw new Error("Report metadata too large");
  for (const field of ["approval", "summary"] as const) {
    for (const [i, agent] of agents.entries()) {
      const value = agent[field];
      if (!value) continue;
      const cost = Buffer.byteLength(JSON.stringify({ [field]: value })) - 1;
      if (cost > bytes) continue;
      Object.assign(slim[i]!, { [field]: value });
      bytes -= cost;
    }
  }
  return encode(slim);
}
