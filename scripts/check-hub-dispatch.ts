// Read-only operator diagnostic. No dispatch grant, socket mutation or credential.
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { inspectRemoteCheckout, type CheckoutBinding } from "../server/dispatch/remoteCheckout.ts";
import { remoteSessionKey, runnerKey, type RunnerRef, type RemoteSession } from "../shared/herdrDispatchProtocol.ts";
import { getAgent } from "../server/herdr.ts";

type Probe = Pick<
  NonNullable<Awaited<ReturnType<typeof getAgent>>>,
  "pane_id" | "agent" | "agent_session" | "launch_pending"
>;
type Owner = Parameters<typeof inspectRemoteCheckout>[1];

export async function checkDestination(
  local: { runner: RunnerRef; binding: CheckoutBinding },
  owner: Owner,
  target?: RemoteSession,
  lookup: (pane: string) => Promise<Probe | null> = (pane) => getAgent(pane, process.env.AM_HERDR_SOCKET),
) {
  const key = runnerKey(local.runner);
  if (local.runner.machine !== local.binding.machine) throw new Error("Wrong local machine");
  async function verifyPane(expected: RemoteSession) {
    if (key !== runnerKey(expected)) throw new Error("Runner identity changed");
    remoteSessionKey(expected);
    const agent = await lookup(expected.pane);
    if (
      !agent ||
      agent.launch_pending ||
      agent.pane_id !== expected.pane ||
      agent.agent !== expected.provider ||
      agent.agent_session?.value !== expected.session ||
      (agent.agent_session.agent && agent.agent_session.agent !== expected.provider)
    ) {
      throw new Error("Target pane changed sessions");
    }
  }
  if (target !== undefined) await verifyPane(target);
  const result = inspectRemoteCheckout(local.binding, owner);
  if (target !== undefined) await verifyPane(target);
  return { ...result, paneVerified: target !== undefined, checkOnly: true };
}

function privateJson(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > 65536) {
      throw new Error("Expected a private local file");
    }
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

if (import.meta.main) {
  const [binding, receipt, target, ...extra] = process.argv.slice(2);
  if (!binding || !receipt || extra.length) {
    console.error("Usage: node scripts/check-hub-dispatch.ts LOCAL_BINDING OWNER_RECORD [SESSION]");
    process.exitCode = 2;
  } else {
    try {
      const result = await checkDestination(
        privateJson(binding),
        privateJson(receipt),
        target === undefined ? undefined : privateJson(target),
      );
      console.log(JSON.stringify(result));
    } catch {
      console.error("Destination check failed. Verify local files, current owner, Git checkout and optional pane.");
      process.exitCode = 1;
    }
  }
}
