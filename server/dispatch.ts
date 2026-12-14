// Dispatch core and runtime. The implementation lives in ./dispatch/*.ts; this file keeps the original export surface.

export { finalReplyFromTail } from "./health.ts";
export {
  slotForPane,
  WORKER_KINDS,
  DEFAULT_DISPATCH_CAP,
  DEFAULT_WARM_WINDOW_MS,
  WORKERS_TAB_LABEL,
  DEFAULT_AGY_MODEL,
  DispatchError,
  PaneRejectedError,
  normalizeWorkerKind,
  parseLaunchArgs,
  workerLaunchArgs,
  slotIdentity,
  isSlotAvailable,
  idleUnavailableReason,
  waitingMessagesReason,
  buildHandoff,
  buildDispatchPrompt,
  stoppedRestoreTarget,
  decideDispatch,
} from "./dispatch/decide.ts";
export type {
  WorkerKind,
  DispatchTaskRef,
  DispatchSlot,
  DispatchFollowUp,
  DispatchRequest,
  DecideDispatchInput,
  ExecutorTier,
  ExecutorDefaults,
  DecisionTier,
  DispatchDecision,
  HandoffInput,
} from "./dispatch/decide.ts";
export {
  DispatchQueue,
} from "./dispatch/queue.ts";
export type {
  QueuedDispatch,
} from "./dispatch/queue.ts";
export {
  planWorkerGridSplit,
  splitWorkerPaneInTab,
  startWorkerWithRetries,
  nextRetryName,
  nameTakenOnlyByPanes,
  nameTakenOnlyByPane,
  retryWorkerName,
  workerNameForLabel,
} from "./dispatch/placement.ts";
export type {
  HerdrTabOps,
  WorkerGridSplit,
  SplitWorkersTabInput,
  SplitWorkerPaneInput,
  StartInPaneInput,
  StartInPaneResult,
  VerifyOccupantInput,
  AssignWorkerInput,
  DispatchExecutor,
  DispatchRunInput,
  DispatchRunResult,
  DrainInput,
  DrainResult,
  SlotReservation,
} from "./dispatch/placement.ts";
export {
  DispatchCoordinator,
} from "./dispatch/coordinator.ts";
export {
  dispatchRegistryOf,
  lastTurnEndAt,
  buildSlotsFromDispatched,
  readGitDiffStat,
} from "./dispatch/slots.ts";
export type {
  DispatchedWorkerRow,
  DispatchRegistry,
  TurnEndEvent,
  BuildSlotsInput,
} from "./dispatch/slots.ts";
export {
  DispatchRuntime,
  createDispatchRuntime,
} from "./dispatch/runtime.ts";
export type {
  DispatchRuntimeHerdr,
  DispatchRuntimeDeps,
  DispatchFromActionInput,
  DispatchActionOutput,
} from "./dispatch/runtime.ts";
