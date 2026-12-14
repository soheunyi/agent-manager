// The summary comes from stdin to keep it out of argv and shell history.
import { publishResult } from "../server/hubResults.ts";
const [provider, session, action, ...extra] = process.argv.slice(2);
if (!provider || !session || extra.length || !["publish", "clear"].includes(action ?? "")) {
  console.error("Usage: node scripts/hub-result.ts PROVIDER SESSION publish|clear");
  process.exit(2);
}
if (action === "clear") publishResult(provider, session, null);
else {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 2001) throw new Error("Result too long");
    chunks.push(chunk);
  }
  publishResult(provider, session, Buffer.concat(chunks).toString("utf8").trim());
}
