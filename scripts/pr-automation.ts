// Manage repo-specific developer PR automation for Project Atlas.
// Usage:
//   node scripts/pr-automation.ts status
//   node scripts/pr-automation.ts enable [--init-ledger]
//   node scripts/pr-automation.ts disable
import {
  disablePrAutomation,
  enablePrAutomation,
  inspectPrAutomation,
} from "../server/prAutomationConfig.ts";

function usage(): never {
  throw new Error(
    "Usage: node scripts/pr-automation.ts <status | enable [--init-ledger] | disable>",
  );
}

try {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "status" && rest.length === 0) {
    const status = inspectPrAutomation();
    console.log(`PR automation: ${status.enabled ? "enabled" : "disabled"} (${status.source})`);
    console.log(`Config: ${status.configPath} (${status.configExists ? "present" : "absent"})`);
    const ledgerState = status.ledgerBusy ? "busy" : status.ledgerExists ? "present" : "absent";
    console.log(`Review ledger: ${status.ledgerPath} (${ledgerState})`);
    if (status.ledgerBusy && status.ledgerError) {
      console.log(`Note: ${status.ledgerError}`);
    }
    if (status.missingTools.length > 0) {
      console.log(`Missing PR tools in ${status.toolsDir}: ${status.missingTools.join(", ")}`);
    } else {
      console.log(`PR tools: ok (${status.toolsDir})`);
    }
    if (!status.ready) {
      console.error(status.ledgerError ?? "PR automation is enabled but required tools are missing.");
      process.exitCode = 1;
    }
  } else if (command === "enable") {
    if (rest.some(arg => arg !== "--init-ledger") || rest.length > 1) usage();
    const initLedger = rest[0] === "--init-ledger";
    const result = enablePrAutomation({ initLedger });
    const ledgerNote = result.initializedLedger ? " Initialized a new PR review ledger." : "";
    console.log(
      `PR automation is ${result.changed ? "now" : "already"} enabled (${result.config.configPath}).${ledgerNote}`,
    );
  } else if (command === "disable" && rest.length === 0) {
    const result = disablePrAutomation();
    const ledgerNote = result.ledgerPreserved ? " Existing PR review ledger was preserved." : "";
    const readyNote = result.pendingReadyHeads > 0
      ? ` Note: ${result.pendingReadyHeads} saved review report(s) in state "ready" remain unpublished in the preserved ledger.`
      : "";
    const orphanNote = result.orphanedServerWriter
      ? " Note: the preserved ledger still records a server review writer from an earlier local dispatch; restore a post-rollback ledger before re-enabling."
      : "";
    console.log(
      `PR automation is ${result.changed ? "now" : "already"} disabled (${result.config.configPath}).${ledgerNote}${readyNote}${orphanNote}`,
    );
  } else {
    usage();
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
