import { ReceiptBuffer } from "../server/hubReceipts.ts";
import { includeResults } from "../server/hubResults.ts";
import { desktopCommand, desktopReport, desktopViews } from "../server/hubDesktop.ts";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { collectReports, executeCommand, localPanes } from "../server/hubNode.ts";
import { machineName, uniqueId, type HubAgent, type HubCommand } from "../shared/hubProtocol.ts";

const [host, machine, file, ...flags] = process.argv.slice(2);
if (!host || !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(host) || !machine || !machineName.test(machine) ||
    !file || flags.some(f => !["--desktop","--share-approval-prompts","--share-results"].includes(f))) {
  console.error("Usage: hub-node.ts HUB_DNS MACHINE TOKEN_FILE [--share-results] [--desktop] [--share-approval-prompts]");
  process.exit(2);
}
const stat = fs.lstatSync(file);
if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Private device file required");
const token = fs.readFileSync(file, "utf8").trim();
if (!/^amd_[a-f0-9]{64}$/.test(token)) throw new Error("Invalid device credential");
const io = localPanes(undefined, flags.includes("--share-approval-prompts"));
const buffer = new ReceiptBuffer(host, machine, token);
let failures = 0;
for (;;) {
  try {
    const desktop = flags.includes("--desktop");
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
    if (flags.includes("--share-results")) {
      try { reports = includeResults(agents); }
      catch { console.warn("Result sharing unavailable. Sending status only."); }
    }
    const receipts = buffer.pending();
    const response = await fetch("https://" + host + ":8443/device/poll", {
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
    if (failures) console.log("Hub connection restored.");
    failures = 0;
  } catch {
    if (!failures++) console.warn("Hub report unavailable. Check connectivity, credentials and herdr.");
  }
  await delay(failures ? Math.min(30000, 5000 * failures) : buffer.pending().length ? 500 : 5000);
}
