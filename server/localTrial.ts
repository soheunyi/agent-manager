// Backward-compatible synchronous entry point for callers and tests that invoke localTrial directly.
// server/main.ts uses localTrialCore.ts and loads prReviewRuntime.ts only for the review project.
import type { DispatchRuntime } from "./dispatch/runtime.ts";
import { createLocalTrial, type LocalTrialIo } from "./localTrialCore.ts";
import { createLocalPrRuntime } from "./prReviewRuntime.ts";
import type { Registry } from "./registry.ts";
import type { reserveModeAwareService } from "./registryWriter.ts";
import { isReviewProject } from "./reviewProject.ts";

export { desktopCommands, trialQuota, trialStore, trialStoreIdentity } from "./localTrialCore.ts";

export function localTrial(
  reservation: ReturnType<typeof reserveModeAwareService>,
  registry: Registry,
  runtime: DispatchRuntime,
  io: LocalTrialIo,
) {
  const prRuntime = reservation.mode && isReviewProject(reservation.mode.project)
    ? createLocalPrRuntime()
    : null;
  return createLocalTrial(reservation, registry, runtime, io, prRuntime);
}
