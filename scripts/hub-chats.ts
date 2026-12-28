// Tells the Agent Manager on this computer which home hub to read chats from. It keeps the path of the credential that
// this computer's reporter already uses, and never the credential itself. The running server picks it up at once.
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { checkHubLink, HubChatReader, hubLinkFile, readDeviceToken, readHubLink } from "../server/hubChatReader.ts";

const [op, host, machine, tokenFile, ...extra] = process.argv.slice(2);
if (extra.length || !(op === "use" ? tokenFile : (op === "status" || op === "off") && !host)) {
  console.error("Usage: hub-chats.ts use HUB_DNS MACHINE TOKEN_FILE | status | off");
  process.exit(2);
}
try {
  if (op === "use") {
    const link = checkHubLink({ host: host!, machine: machine!, tokenFile: tokenFile! });
    readDeviceToken(link.tokenFile);
    const file = hubLinkFile();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    rmSync(`${file}.new`, { force: true });
    writeFileSync(`${file}.new`, `${JSON.stringify(link)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(`${file}.new`, file);
    console.log(`Chats of ${link.host} can be chosen on this computer's Agent Map.`);
  } else if (op === "off") {
    rmSync(hubLinkFile(), { force: true });
    console.log("Off. Connected chats stay on their Ideas and show that this computer is not set up.");
  } else {
    const link = readHubLink();
    if (!link) console.log("Not set up.");
    else {
      const { machines } = await new HubChatReader().read();
      console.log(`${link.host}, as ${link.machine}`);
      if (!machines.length) console.log("The hub shares no machine with this computer yet.");
      for (const m of machines) console.log(`  ${m.machine}: ${m.offline ? "not reporting" : `${m.chats.length} chats`}`);
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Failed");
  process.exitCode = 1;
}
