// Backward-compatible synchronous entry point for tests that invoke localTrial directly.
// Auto PR runtime is retired; both server/main.ts and localTrial() run only core local worker services.
import type { DispatchRuntime } from "./dispatch/runtime.ts";
import { createLocalTrial, type LocalTrialIo } from "./localTrialCore.ts";
import type { Registry } from "./registry.ts";
import type { reserveModeAwareService } from "./registryWriter.ts";

export { desktopCommands, trialQuota, trialStore, trialStoreIdentity } from "./localTrialCore.ts";

export function localTrial(
  reservation: ReturnType<typeof reserveModeAwareService>,
  registry: Registry,
  runtime: DispatchRuntime,
  io: LocalTrialIo,
) {
  const trial = createLocalTrial(reservation, registry, runtime, io);
  return trial ? { ...trial, publish: async (_name: string, _label?: string | null) => false } : undefined;
}
