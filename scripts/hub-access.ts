// Local administrator only. Never log device tokens or put them in process arguments.
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { openHubStore } from "../server/hubStore.ts";
import { machineName, uniqueId } from "../shared/hubProtocol.ts";

const [op, machine, arg, ...extra] = process.argv.slice(2);
if (!machine || !machineName.test(machine) || extra.length ||
    !((op === "share" || op === "unshare") && arg && machineName.test(arg) || op === "remove" && !arg || op === "enroll" && arg ||
      (op === "grant" || op === "revoke") && arg && uniqueId.test(arg))) {
  console.error("Usage: hub-access.ts enroll MACHINE NEW_FILE | grant MACHINE PHONE_ID | revoke MACHINE PHONE_ID | remove MACHINE | share MACHINE VIEWER_MACHINE | unshare MACHINE VIEWER_MACHINE");
  process.exit(2);
}
const store = openHubStore();
try {
  if (op === "enroll") {
    store.enrollToFile(machine, arg!);
  } else if (op === "share") {
    store.shareChats(machine, arg!);
  } else if (op === "unshare") {
    store.unshareChats(machine, arg!);
  } else if (op === "grant") {
    const registry = new DatabaseSync(process.env.AM_REGISTRY ?? join(homedir(), ".config", "agent-manager", "registry.db"),
      { readOnly: true });
    try {
      if (!registry.prepare("SELECT 1 FROM phone_credentials WHERE id=? AND revoked_at IS NULL").get(arg!)) {
        throw new Error("Unknown or revoked phone credential");
      }
      store.grant(arg!, machine);
    } finally { registry.close(); }
  }
  else store.revoke(machine, arg);
} finally {
  store.close();
}
