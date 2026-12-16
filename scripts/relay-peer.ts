// Run only inside the confirmed returning laptop Codex thread.
import { lstatSync, readFileSync } from "node:fs";
import { isCodexRelayThread } from "../server/sources/codexApp.ts";
import { relayChats } from "../server/hubRelayVisibility.ts";
import { uniqueId, validText } from "../shared/hubProtocol.ts";

async function main() {
  const [host, file, idea, transfer, op, arg, ...extra] = process.argv.slice(2);
  const thread = process.env.CODEX_THREAD_ID;
  if (
    !host ||
    !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(host) ||
    !file ||
    !idea ||
    !uniqueId.test(idea) ||
    !transfer ||
    !uniqueId.test(transfer) ||
    !thread ||
    !uniqueId.test(thread) ||
    extra.length ||
    (op !== "history" && op !== "send") ||
    (arg !== undefined && (op !== "history" || !uniqueId.test(arg)))
  )
    throw new Error("Invalid request");
  const st = lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || st.mode & 0o077)
    throw new Error("Unsafe file");
  const token = readFileSync(file, "utf8").trim();
  if (
    !/^amd_[a-f0-9]{64}$/.test(token) ||
    !relayChats({ host, machine: "laptop", token }).has(thread) ||
    !isCodexRelayThread(thread)
  )
    throw new Error("Not a selected relay");
  let data: Record<string, unknown> = { before: arg };
  if (op === "send") {
    const raw = JSON.parse(readFileSync(0, "utf8"));
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      typeof raw.id !== "string" ||
      !uniqueId.test(raw.id) ||
      typeof raw.toIdea !== "string" ||
      !uniqueId.test(raw.toIdea) ||
      !validText(raw.text) ||
      typeof raw.wake !== "boolean" ||
      typeof raw.noReply !== "boolean" ||
      Object.keys(raw).some((k) => !["id", "toIdea", "text", "wake", "noReply"].includes(k))
    )
      throw new Error("Invalid message");
    data = raw;
  }
  const reply = await fetch("https://" + host + ":8443/device/relay-peer/v1", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ ...data, op, thread, idea, transfer }),
  });
  if (!reply.ok) throw new Error("Return unavailable");
  const result = (await reply.json()) as Record<string, unknown>;
  if (
    result.idea !== idea ||
    result.transfer !== transfer ||
    (op === "send"
      ? result.id !== data.id ||
        typeof result.exchange !== "string" ||
        !uniqueId.test(result.exchange) ||
        typeof result.held !== "boolean" ||
        (data.wake ? !Number.isSafeInteger(result.wakeCount) : result.wakeCount !== null || result.held)
      : !Array.isArray(result.messages) ||
        result.messages.length > 10 ||
        (result.next !== null && (typeof result.next !== "string" || !uniqueId.test(result.next))))
  )
    throw new Error("Wrong receipt");
  console.log(JSON.stringify(result));
}
if (import.meta.main)
  main().catch(() => {
    console.error(
      "Relay unavailable or delivery uncertain. Verify the selected laptop thread and return. Retry a send only with its original ID and content.",
    );
    process.exitCode = 1;
  });
