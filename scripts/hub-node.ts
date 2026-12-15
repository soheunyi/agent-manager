import { peerMailFile } from "../server/hubMail.ts";
import { createHash } from "node:crypto";
import { enrollmentKey } from "../server/machineRegistry.ts";
import { selectRelayChat } from "../server/hubRelayVisibility.ts";
import { isCodexRelayThread } from "../server/sources/codexApp.ts";
import { ReceiptBuffer } from "../server/hubReceipts.ts";
import { syncDevice } from "../server/hubSync.ts";
import { localPanes } from "../server/hubNode.ts";
import { machineName, uniqueId } from "../shared/hubProtocol.ts";
import fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [host, machine, file, ...flags] = process.argv.slice(2);
const fingerprint = flags.length === 1 && flags[0] === "--enrollment-id";
const selection = flags.length === 2 && (flags[0] === "--include-relay" || flags[0] === "--exclude-relay")
  && uniqueId.test(flags[1]!);
if (!host || !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(host) || !machine || !machineName.test(machine) ||
    !file || (flags.includes("--peer-mail") && !flags.includes("--desktop")) || !selection && !fingerprint && flags.some(f => !["--desktop","--peer-mail","--share-approval-prompts","--share-results"].includes(f))) {
  console.error("Usage: hub-node.ts HUB_DNS MACHINE TOKEN_FILE [--share-results] [--desktop [--peer-mail]] [--share-approval-prompts]");
  console.error("Or: hub-node.ts HUB_DNS MACHINE TOKEN_FILE (--include-relay|--exclude-relay) CODEX_UUID");
  console.error("Or: hub-node.ts HUB_DNS MACHINE TOKEN_FILE --enrollment-id");
  process.exit(2);
}
const stat = fs.lstatSync(file);
if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Private device file required");
const token = fs.readFileSync(file, "utf8").trim();
if (!/^amd_[a-f0-9]{64}$/.test(token)) throw new Error("Invalid device credential");
if (fingerprint) {
  console.log(enrollmentKey(createHash("sha256").update(token).digest("hex")));
  process.exit(0);
}
if (selection) {
  const include = flags[0] === "--include-relay";
  const id = flags[1]!;
  if (include && !isCodexRelayThread(id)) throw new Error("Expected one top-level Codex relay chat");
  selectRelayChat({ host, machine, token }, id, include);
  console.log(include ? "Selected for desktop reporting" : "Removed from relay selection");
  process.exit(0);
}
const io = localPanes(undefined, flags.includes("--share-approval-prompts"));
const buffer = new ReceiptBuffer(host, machine, token);
const peerBuffer = flags.includes("--peer-mail")
  ? new ReceiptBuffer(host, machine, token, join(homedir(), ".config", "agent-manager", "node", "peer"))
  : undefined;
const session = { host, machine, token, io, buffer, peerBuffer, peerMailbox: peerBuffer ? peerMailFile : undefined,
  desktop: flags.includes("--desktop"), results: flags.includes("--share-results") };
let failures = 0;
for (;;) {
  let pending = 0;
  try {
    pending = await syncDevice(session);
    if (failures) console.log("Hub connection restored.");
    failures = 0;
  } catch {
    if (!failures++) console.warn("Hub report unavailable. Check connectivity, credentials and herdr.");
  }
  await delay(failures ? Math.min(30000, 5000 * failures) : pending ? 500 : 5000);
}
