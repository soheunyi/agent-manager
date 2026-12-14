import type { ReceiptBuffer } from "./hubReceipts.ts";
import { includeResults } from "./hubResults.ts";
import { desktopCommand, desktopReport, desktopViews } from "./hubDesktop.ts";
import { collectReports, executeCommand, type localPanes } from "./hubNode.ts";
import { uniqueId, type HubAgent, type HubCommand, type HubReceipt } from "../shared/hubProtocol.ts";

interface DeviceSession {
  host: string;
  machine: string;
  token: string;
  desktop: boolean;
  results: boolean;
  io: ReturnType<typeof localPanes>;
  buffer: ReceiptBuffer;
}

// One pass only. Reserve each command before acting and acknowledge the
// previous batch only after an authenticated round trip succeeds.
export async function syncDevice(session: DeviceSession, send: typeof fetch = fetch) {
  const { host, machine, token, desktop, results, io, buffer } = session;
  const inventory: HubAgent[] = await collectReports(io).catch(error => {
    if (!desktop) throw error;
    return [];
  });
  const limit = 256;
  if (desktop && inventory.length < limit) {
    // A repeated desktop identity could point to different local hook sessions.
    // Omit ambiguous targets altogether, even when the repeat is beyond the cap.
    const byPane = new Map<string, HubAgent | null>();
    for (const view of await desktopViews()) {
      const report = desktopReport(view);
      if (report) byPane.set(report.pane, byPane.has(report.pane) ? null : report);
    }
    for (const report of byPane.values()) {
      if (inventory.length >= limit) break;
      if (report) inventory.push(report);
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
  const response = await send("https://" + host + ":8443/device/poll", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: reportBody(machine, reports, receipts),
  });
  if (!response.ok) throw new Error("Report rejected");
  const data = await response.json() as { machine: string; commands: HubCommand[] };
  if (data.machine !== machine || !Array.isArray(data.commands)) throw new Error("Unexpected machine");
  buffer.confirm(receipts);
  for (const command of data.commands) {
    if (typeof command.id !== "string" || !uniqueId.test(command.id) || !buffer.reserve(command.id)) continue;
    if (desktop && agents.some(a => a.pane === command.pane && a.provider.endsWith("-app"))) {
      buffer.record(await desktopCommand(command, await desktopViews()));
    } else buffer.record(await executeCommand(io, command, agents));
  }
  return buffer.pending().length;
}

// Keep every identity and receipt. Never send a truncated approval. Drop
// optional text in whole fields before exceeding the listener limit.
export function reportBody(machine: string, agents: HubAgent[], receipts: HubReceipt[]) {
  const encode = (rows: HubAgent[]) => JSON.stringify({ machine, agents: rows, receipts });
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
