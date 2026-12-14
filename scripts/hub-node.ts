import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { collectReports, executeCommand, localPanes } from "../server/hubNode.ts";
import { machineName, type HubReceipt, type HubCommand } from "../shared/hubProtocol.ts";

const [host, machine, file, flag, ...extra] = process.argv.slice(2);
if (!host || !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(host) || !machine || !machineName.test(machine) ||
    !file || extra.length || (flag && flag !== "--share-approval-prompts")) {
  console.error("Usage: hub-node.ts HUB_DNS MACHINE TOKEN_FILE [--share-approval-prompts]");
  process.exit(2);
}
const stat = fs.lstatSync(file);
if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Private device file required");
const token = fs.readFileSync(file, "utf8").trim();
if (!/^amd_[a-f0-9]{64}$/.test(token)) throw new Error("Invalid device credential");
const io = localPanes(undefined, Boolean(flag));
let receipts: HubReceipt[] = [];
let failures = 0;
for (;;) {
  try {
    const agents = await collectReports(io);
    const response = await fetch("https://" + host + ":8443/device/poll", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ machine, agents, receipts }),
    });
    if (!response.ok) throw new Error("Report rejected");
    const data = await response.json() as { machine: string; commands: HubCommand[] };
    if (data.machine !== machine || !Array.isArray(data.commands)) throw new Error("Unexpected machine");
    receipts = [];
    for (const command of data.commands) receipts.push(await executeCommand(io, command, agents));
    if (failures) console.log("Hub connection restored.");
    failures = 0;
  } catch {
    if (!failures++) console.warn("Hub report unavailable. Check connectivity, credentials and herdr.");
  }
  await delay(failures ? Math.min(30000, 5000 * failures) : receipts.length ? 500 : 5000);
}
