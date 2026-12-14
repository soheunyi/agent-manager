// Identity and ordering only. A reference cannot authorize a dispatch.
import { machineName, paneName, uniqueId } from "./hubProtocol.ts";
import { machineKey } from "./machineIdentity.ts";

export interface RunnerRef {
  machine: string;
  enrollment: string;
  executor: string;
  herdr: string;
}

export interface RemoteSession extends RunnerRef {
  pane: string;
  provider: "codex" | "claude" | "agy";
  session: string;
}

export function runnerKey(ref: RunnerRef) {
  if (
    typeof ref.machine !== "string" ||
    !machineName.test(ref.machine) ||
    ![ref.enrollment, ref.executor, ref.herdr].every((id) => typeof id === "string" && uniqueId.test(id))
  ) {
    throw new Error("Invalid runner identity");
  }
  return machineKey(ref.machine, [ref.enrollment, ref.executor, ref.herdr].join(":"));
}

export function remoteSessionKey(ref: RemoteSession) {
  if (
    typeof ref.pane !== "string" ||
    !paneName.test(ref.pane) ||
    !["codex", "claude", "agy"].includes(ref.provider) ||
    typeof ref.session !== "string" ||
    !/^[a-zA-Z0-9_:.+-]{1,140}$/.test(ref.session)
  ) {
    throw new Error("Invalid remote session identity");
  }
  return [runnerKey(ref), ref.pane, ref.provider, ref.session].join(":");
}
