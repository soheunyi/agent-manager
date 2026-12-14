import type { ReceiptBuffer } from "./hubReceipts.ts";
import { includeResults } from "./hubResults.ts";
import { desktopCommand, desktopReport, desktopViews } from "./hubDesktop.ts";
import { collectReports, executeCommand, type localPanes } from "./hubNode.ts";
import { uniqueId, type HubAgent, type HubCommand } from "../shared/hubProtocol.ts";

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
  const agents: HubAgent[] = await collectReports(io).catch(error => {
    if (!desktop) throw error;
    return [];
  });
  if (desktop) {
    for (const view of await desktopViews()) {
      if (agents.length >= 256) break;
      const report = desktopReport(view);
      if (report) agents.push(report);
    }
  }
  let reports = agents;
  if (results) {
    try { reports = includeResults(agents); }
    catch { console.warn("Result sharing unavailable. Sending status only."); }
  }
  const receipts = buffer.pending();
  const response = await send("https://" + host + ":8443/device/poll", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ machine, agents: reports, receipts }),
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
