// These are trusted local observations, never fields accepted in a device request.
import { DEFAULT_DISPATCH_CAP } from "./decide.ts";
import type { ApprovalContext, Grant } from "./remoteAuthority.ts";
import { chatAllowsDispatch, inspectRemoteCheckout, type CheckoutBinding } from "./remoteCheckout.ts";
import { runnerKey, type RunnerRef } from "../../shared/herdrDispatchProtocol.ts";

type Owner = Parameters<typeof inspectRemoteCheckout>[1];

export interface CurrentApproval {
  digest: string;
  source: "user";
  role: "cpu" | "hub";
  runner: RunnerRef;
  owner: Owner;
  workstream: string;
  coordinator: string;
  coordinatorGeneration: number;
  // Count all other local and remote reservations, including uncertain ones.
  occupiedByOthers: number;
  providerAllowed: boolean;
}

// Run at reserve, claim and immediately before start. The caller reads this
// state under the authority's writer transaction. Any missing input denies.
export function matchesApproval(context: ApprovalContext, digest: string, approved: CurrentApproval | undefined) {
  if (
    !approved ||
    approved.source !== "user" ||
    approved.digest !== digest ||
    !/^[0-9a-f]{64}$/.test(digest) ||
    approved.role !== context.role ||
    approved.workstream !== context.workstream ||
    runnerKey(approved.runner) !== runnerKey(context.runner) ||
    !Number.isSafeInteger(approved.occupiedByOthers) ||
    approved.occupiedByOthers < 0 ||
    approved.occupiedByOthers >= DEFAULT_DISPATCH_CAP ||
    approved.providerAllowed !== true
  )
    return false;
  const { task, runner } = context,
    { owner } = approved;
  if (
    approved.coordinator !== task.coordinator ||
    approved.coordinatorGeneration !== task.coordinatorGeneration ||
    !chatAllowsDispatch(owner) ||
    owner.pending !== null ||
    owner.writableMachine !== runner.machine ||
    owner.owner !== runner.machine ||
    owner.generation !== task.generation ||
    owner.worktree !== task.worktree ||
    owner.idea !== task.idea
  )
    return false;
  if (context.role === "cpu") return task.purpose === "cpu-task" && task.transferId === undefined;
  const t = owner.transfer;
  return (
    context.role === "hub" &&
    task.purpose === "emergency-relay" &&
    !!t &&
    t.state === "accepted" &&
    t.worktree === task.worktree &&
    t.id === task.transferId &&
    t.destination === runner.machine &&
    t.revision === task.revision &&
    t.generation + 1 === task.generation
  );
}

// Validate the authorized task against destination-owned paths. The caller
// supplies its own binding and a fresh owner record, never a network cwd.
export function prepareRemoteGrant(grant: Grant, binding: CheckoutBinding, owner: Owner) {
  const { task } = grant;
  if (
    grant.role !== binding.role ||
    grant.runner.machine !== binding.machine ||
    task.worktree !== binding.worktree ||
    task.idea !== binding.idea ||
    task.generation !== binding.generation ||
    task.revision !== binding.revision ||
    task.transferId !== binding.transferId
  )
    return false;
  inspectRemoteCheckout(binding, owner);
  return true;
}
