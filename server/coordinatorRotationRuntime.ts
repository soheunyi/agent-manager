// Coordinator automatic and manual rotation runtime:
// evaluates idle-boundary triggers (context/wakes/age + shared usage score), selects target provider
// with healthy-provider stickiness, runs #82's verified session handoff, and restores on failure.

import { placeIndex, type PlaceIndex } from "../shared/places.ts";
import type { ProviderUsage, Snapshot, WorkstreamView } from "../shared/types.ts";
import {
  captureCoordinatorSession,
  freshCoordinatorId,
  replaceCoordinatorSession,
  stillOwnsPreviousSession,
  type CoordinatorSession,
} from "./coordinatorHandoff.ts";
import { coordinatorPane, type CoordinatorPaneOps } from "./coordinatorPlacement.ts";
import { restorableSession, restoreAndRebindCoordinator } from "./coordinatorRestore.ts";
import {
  buildCoordinatorHandoff,
  selectCoordinatorProvider,
  type CoordinatorHandoffWorker,
  type CoordinatorRotationTracker,
} from "./coordinatorRotation.ts";
import { nextRetryName, startWorkerWithRetries } from "./dispatch.ts";
import { HerdrError, type HerdrAgent, type ResetPaneOptions } from "./herdr.ts";
import { localWorkstreamProject } from "./localProject.ts";
import { coordinatorReviveArgs, mainWorkspace } from "./open.ts";
import { RegistryError, type Registry } from "./registry.ts";
import { coordinatorHerdrKind, coordinatorLaunchArgs, coordinatorPaneEnv, roleContextArgs, type RoleDefaults, type RoleKind } from "./roleDefaults.ts";
import { finishRotation, type RotationPanes } from "./rotationHandoff.ts";
import { livePaneOf } from "./snapshot.ts";

export interface CoordinatorRotationRuntimeHerdr {
  listAgents: () => Promise<HerdrAgent[]>;
  getAgent: (pane: string) => Promise<HerdrAgent | null>;
  foregroundPrograms: (pane: string) => Promise<string[] | null>;
  startAgent: (pane: string, name: string, kind: string, args: string[]) => Promise<void>;
  startCoordinatorAgent?: (pane: string, name: string, kind: string, defaults: RoleDefaults) => Promise<void>;
  waitForAgentReady: (pane: string, opts: { expectedKind: string; expectedName: string }) => Promise<unknown>;
  promptAgent: (pane: string, text: string) => Promise<void>;
  coordinatorPaneOps: CoordinatorPaneOps;
  destinationShell?: {
    probe: (pane: string, kind: RoleKind) => Promise<boolean>;
    close: (pane: string) => Promise<void>;
  };
  resetOptions: ResetPaneOptions;
  waitForShell?: (launch: () => Promise<void>) => Promise<void>;
}

export interface CoordinatorRotationRuntimeDeps {
  getSnapshot: () => Snapshot;
  registry: Pick<Registry, "get" | "getWorkstream" | "setCoordinator" | "messagesTo" | "logMessage">;
  rotationTracker: CoordinatorRotationTracker;
  rotationPanes: RotationPanes;
  roleDefaults: RoleDefaults;
  codexThreadNames: () => ReadonlyMap<string, string>;
  codexThreadLoaded: (sid: string) => Promise<boolean | null>;
  hasPendingNotice: (wsId: string) => boolean;
  isNoticeDelivering: (wsId: string) => boolean;
  isCoordinatorStarting: (wsId: string) => boolean;
  refresh: () => Promise<void>;
  alertMain: (s: Snapshot, ws: WorkstreamView, text: string) => Promise<void>;
  places?: () => PlaceIndex;
  now?: () => number;
  pause?: () => Promise<void>;
  herdr: CoordinatorRotationRuntimeHerdr;
}

export interface RotateCoordinatorResult {
  rotated: string;
  pane: string;
  reason: string;
  handoffLines: number;
}

export function workstreamWorkersForHandoff(snap: Snapshot, wsId: string, placesIdx: PlaceIndex): CoordinatorHandoffWorker[] {
  const ideasById = new Map((snap.ideas ?? []).map((i) => [i.id, i]));
  const out: CoordinatorHandoffWorker[] = [];
  for (const a of placesIdx.members(wsId)) {
    if (a.stopped) continue;
    const p = placesIdx.of(a);
    if (p.kind !== "worker") continue;
    const ideaName = p.idea ? (ideasById.get(p.idea)?.name ?? null) : null;
    out.push({
      ref: livePaneOf(a) ?? a.key,
      label: p.label ?? a.title,
      status: a.status,
      ideaName,
      task: a.task?.text ?? null,
    });
  }
  return out;
}

// Either end of the control socket can lose a reply after Herdr performs the operation.
function uncertainHerdrReply(err: unknown): boolean {
  if (err instanceof HerdrError) return err.code === "timeout";
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ECONNRESET" || code === "EPIPE" || code === "ETIMEDOUT";
}

// Usage probes run in Agent Manager's environment. For pane launches, a
// candidate's eligibility is determined by the actual destination shell.
function destinationUsage(usage: readonly ProviderUsage[], useDestination: boolean): readonly ProviderUsage[] {
  return useDestination ? usage.map((reading) => reading.binaryMissing
    ? { ...reading, binaryMissing: false } : reading) : usage;
}

// Avoid repeatedly creating probe panes on idle refreshes when no usage failover can launch.
const FAILOVER_RETRY_MS = 60_000;

export function createCoordinatorRotationRuntime(deps: CoordinatorRotationRuntimeDeps) {
  const now = deps.now ?? Date.now;
  const nextFailoverProbe = new Map<string, { coordinatorId: string; at: number }>();
  const pause = deps.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 500)));
  const placesOf = (snap: Snapshot): PlaceIndex =>
    deps.places ? deps.places() : placeIndex(snap.agents, snap.workstreams ?? [], snap.ideas ?? []);

  async function restoreAfterFailedRotation(wsId: string, previous: CoordinatorSession): Promise<string> {
    const { kind, sid } = previous;
    const args = coordinatorReviveArgs(kind, sid, deps.roleDefaults.coordinator[kind as RoleKind]?.compactAt);
    const result = await restoreAndRebindCoordinator(
      {
        codexThreadLoaded: deps.codexThreadLoaded,
        getAgent: deps.herdr.getAgent,
        foregroundPrograms: deps.herdr.foregroundPrograms,
        waitForShell: deps.herdr.waitForShell,
        startAgent: (p, name, k, a) => {
          if (!stillOwnsPreviousSession(previous, deps.registry.get(previous.previousId))) {
            throw new Error("the previous coordinator's pane, session or launch name changed");
          }
          return deps.herdr.startAgent(p, name, k, a);
        },
        waitReady: async (p, k, name) => {
          await deps.herdr.waitForAgentReady(p, { expectedKind: k, expectedName: name });
        },
        getCoordinatorId: () => deps.registry.getWorkstream(wsId)?.coordinator_id ?? null,
        refresh: async () => {
          await deps.refresh();
          const snap = deps.getSnapshot();
          // A retained registry session can lag a pane switch, especially on the shared Codex daemon.
          return snap.agents.filter((a) => livePaneOf(a) === previous.pane &&
            restorableSession(a, deps.codexThreadNames(), snap.agents) === sid);
        },
        setCoordinator: (agentId) => {
          deps.registry.setCoordinator(wsId, agentId);
          const entry = deps.getSnapshot().workstreams?.find((w) => w.id === wsId);
          if (entry) entry.coordinatorId = entry.orchestratorId = agentId;
        },
        pause,
        maxRefreshAttempts: 10,
      },
      { ...previous, args },
    );
    return result.note;
  }

  function rotate(wsId: string, opts?: { reason?: string; automatic?: false }): Promise<RotateCoordinatorResult>;
  function rotate(wsId: string, opts: { reason?: string; automatic: true }): Promise<RotateCoordinatorResult | null>;
  async function rotate(
    wsId: string,
    opts: { reason?: string; automatic?: boolean } = {},
  ): Promise<RotateCoordinatorResult | null> {
    const snap = deps.getSnapshot();
    const ws = (snap.workstreams ?? []).find((w) => w.id === wsId);
    if (!ws) throw new RegistryError(404, "unknown workstream");
    if (ws.workerRouting?.mode === "server") throw new RegistryError(409, "Server dispatch has no coordinator to rotate");
    const current = ws.coordinatorId ? snap.agents.find((a) => a.id === ws.coordinatorId) : undefined;
    const pane = current ? livePaneOf(current) : null;
    if (!current || !pane || current.stopped) {
      throw new RegistryError(409, "no live herdr coordinator to rotate");
    }
    if (current.status !== "idle" && current.status !== "done") {
      throw new RegistryError(409, `coordinator is currently ${current.status}; wait until idle before rotating`);
    }
    const currentKind = coordinatorHerdrKind(current.kind);
    if (!currentKind) throw new RegistryError(400, `unsupported coordinator kind: ${current.kind}`);
    if (deps.registry.getWorkstream(wsId)?.coordinator_id !== current.id) throw new RegistryError(409, "coordinator binding changed");
    if (deps.hasPendingNotice(wsId) || deps.isNoticeDelivering(wsId)) throw new RegistryError(409, "worker notice pending");
    if (deps.isCoordinatorStarting(wsId) || deps.rotationTracker.isRotating(wsId)) {
      throw new RegistryError(409, "coordinator start or rotation already in flight");
    }

    const destinationShell = deps.herdr.destinationShell;
    let usage = destinationUsage(snap.usage ?? [], !!destinationShell);
    const select = () => selectCoordinatorProvider({ currentKind, usage, now: now(), roleDefaults: deps.roleDefaults });
    let selection = select();

    deps.rotationPanes.begin(pane);
    deps.rotationTracker.beginRotation(wsId);
    let newAgentId: string | null = null;
    let targetPane = pane;
    let stagedPane: string | null = null;
    let attemptedName: string | null = null;
    let uncertainReply: string | null = null;
    let deferred = false;

    async function discardProbePane(probePane: string): Promise<void> {
      await destinationShell?.close(probePane).catch((err) => {
        console.warn(`could not close coordinator probe pane ${probePane}:`, err);
      });
    }

    try {
      const idx = placesOf(snap);
      const wsIdeas = (snap.ideas ?? []).filter((i) => i.workstreamId === ws.id);
      const workers = workstreamWorkersForHandoff(snap, ws.id, idx);
      const orchMsgs = deps.registry.messagesTo(current.id, 10);
      const mainMsgs = ws.mainId ? deps.registry.messagesTo(ws.mainId, 10).filter((m) => m.from_agent_id === current.id) : [];
      const recentMessages = [...orchMsgs, ...mainMsgs]
        .filter((m) => m.outcome !== "error" && !m.text.startsWith("[Agent Manager] worker status:"))
        .sort((a, b) => a.sent_at - b.sent_at)
        .slice(-3);

      const previous = captureCoordinatorSession(current, ws.name, deps.codexThreadNames(), snap.agents);
      const ownsPrevious = () =>
        deps.registry.getWorkstream(wsId)?.coordinator_id === previous.previousId &&
        stillOwnsPreviousSession(previous, deps.registry.get(previous.previousId));

      const originalWorkspace = current.herdr?.workspaceId;
      if (destinationShell && selection?.changed) {
        const members = idx.members(wsId);
        const main = snap.agents.find((agent) => agent.id === ws.mainId);
        const cwd = localWorkstreamProject(main, members);
        while (selection?.changed) {
          const candidate = selection.targetKind;
          const pick = await coordinatorPane(deps.herdr.coordinatorPaneOps, {
            workspaceId: originalWorkspace ?? mainWorkspace(members),
            workspaceName: ws.name,
            cwd,
            kind: candidate,
            env: coordinatorPaneEnv(deps.roleDefaults, candidate),
            previous: null,
            fresh: true,
          });

          deps.rotationPanes.begin(pick.pane);
          let available = false;
          try {
            available = await destinationShell.probe(pick.pane, candidate);
          } catch (err) {
            console.warn(`could not verify ${candidate} in coordinator probe pane ${pick.pane}:`, err);
          } finally {
            if (!available) {
              await discardProbePane(pick.pane);
              deps.rotationPanes.end(pick.pane);
            }
          }
          if (available) {
            stagedPane = targetPane = pick.pane;
            break;
          }
          usage = usage.filter((reading) => coordinatorHerdrKind(reading.provider) !== candidate);
          selection = select();
        }
      }

      const baseReason = opts.reason?.trim() || "";
      if (opts.automatic && !baseReason && !selection?.changed) {
        deferred = true;
        nextFailoverProbe.set(wsId, { coordinatorId: current.id, at: now() + FAILOVER_RETRY_MS });
        return null;
      }
      // A notice can arrive while the destination shell starts.
      if (deps.hasPendingNotice(wsId) || deps.isNoticeDelivering(wsId)) {
        deferred = true;
        if (opts.automatic) return null;
        throw new RegistryError(409, "worker notice pending");
      }
      const targetKind = selection?.targetKind ?? currentKind;
      const reason = baseReason
        ? (selection?.changed ? `${baseReason}; ${selection.reason}` : baseReason)
        : (selection?.changed ? selection.reason : "manual rotation");
      const handoffText = buildCoordinatorHandoff({
        workstreamName: ws.name,
        reason,
        rootFinding: snap.rootFindings?.[ws.id] ?? null,
        ideas: wsIdeas,
        workers,
        recentMessages,
        mainId: ws.mainId,
      });
      const launchAgent = deps.herdr.startCoordinatorAgent
        ?? ((p: string, name: string, k: string, defaults: RoleDefaults) =>
          deps.herdr.startAgent(p, name, k, [...coordinatorLaunchArgs(defaults, k), ...roleContextArgs(k, "coordinator")]));

      await replaceCoordinatorSession(previous, {
        listAgents: deps.herdr.listAgents,
        codexNames: deps.codexThreadNames,
        ownsPrevious,
        resetOptions: deps.herdr.resetOptions,
        recover: async (identity) => {
          if (newAgentId) return `replacement ${newAgentId} was already bound in ${targetPane}. Check its boot message before retrying`;
          const diagnostic = uncertainReply ? `Herdr reply uncertain (${uncertainReply}). ` : "";
          if (targetPane === pane || !attemptedName) return diagnostic + await restoreAfterFailedRotation(ws.id, identity);
          // Herdr can retain both the source name and the destination's retry name, even
          // after exit. Resume only in the verified source shell, past those known names.
          const note = await restoreAfterFailedRotation(ws.id, { ...identity, baseName: nextRetryName(attemptedName, 1) });
          return `${diagnostic}${note}. Inspect the attempted replacement ${attemptedName} in ${targetPane}`;
        },
        replace: async () => {
          if (opts.automatic) console.log(`auto-rotating coordinator of "${ws.name}" (${pane}): ${reason}`);
          await deps.refresh(); // Observe the shell before the next launch can reuse its pane.
          const latest = deps.getSnapshot();
          const targetEnv = coordinatorPaneEnv(deps.roleDefaults, targetKind);
          let staleNamePanes: string[] = stagedPane ? [pane] : [];
          if (!stagedPane && targetKind !== currentKind && targetKind === "agy") {
            const members = placesOf(latest).members(ws.id);
            const main = latest.agents.find((a) => a.id === ws.mainId) ?? null;
            const cwd = localWorkstreamProject(main, members);
            const pick = await coordinatorPane(deps.herdr.coordinatorPaneOps, {
              workspaceId: originalWorkspace ?? mainWorkspace(members),
              workspaceName: ws.name,
              cwd,
              kind: targetKind,
              env: targetEnv,
              previous: {
                pane,
                kind: currentKind,
                name: previous.name,
                session: previous.sid,
              },
            });
            if (pick.pane !== pane) deps.rotationPanes.begin(pick.pane);
            targetPane = pick.pane;
            staleNamePanes = pick.staleNamePanes ?? [];
          }

          const name = await startWorkerWithRetries(
            async (candidate) => {
              if (!ownsPrevious()) throw new RegistryError(409, "coordinator binding changed");
              attemptedName = candidate;
              try {
                await launchAgent(targetPane, candidate, targetKind, deps.roleDefaults);
              } catch (err) {
                // A lost start receipt can follow a successful launch. Check this exact
                // candidate through readiness and registry verification before any retry.
                if (!uncertainHerdrReply(err)) throw err;
                uncertainReply = err instanceof Error ? err.message : String(err);
              }
            },
            previous.baseName,
            targetPane,
            deps.herdr.waitForShell,
            staleNamePanes,
          );

          const bootPrompt =
            `You are the coordinator of the workstream "${ws.name}" in the Agent Manager, in herdr pane ${targetPane}. ` +
            `Coordinate its agents using the agent-manager skill: read its coordinator.md (dispatch and idea map). ` +
            `Run the every-wake procedure in coordinator.md, then op:list and wait for instructions.\n\n${handoffText}`;
          await finishRotation({
            previousId: current.id,
            ready: async () => {
              try {
                await deps.herdr.waitForAgentReady(targetPane, { expectedKind: targetKind, expectedName: name });
              } catch (err) {
                if (!uncertainHerdrReply(err)) throw err;
                uncertainReply = err instanceof Error ? err.message : String(err);
                // The final poll may have timed out. findReplacement independently checks
                // interactive readiness, identity and the registry row on every sample.
              }
            },
            findReplacement: async () => {
              await deps.refresh();
              const freshSnap = deps.getSnapshot();
              const agent = freshSnap.agents.find(
                (a) => livePaneOf(a) === targetPane && coordinatorHerdrKind(a.kind) === targetKind && a.herdr?.name === name,
              );
              if (!agent || agent.id === current.id || deps.registry.get(agent.id)?.ended_at !== null) return null;
              const live = await deps.herdr.getAgent(targetPane);
              return freshCoordinatorId(previous, name, agent, live, deps.codexThreadNames, freshSnap.agents, {
                pane: targetPane,
                kind: targetKind,
              });
            },
            bind: (id) => {
              if (deps.registry.getWorkstream(ws.id)?.coordinator_id !== current.id) {
                throw new RegistryError(409, "coordinator binding changed");
              }
              deps.registry.setCoordinator(ws.id, id);
              newAgentId = id;
            },
            boot: async (id) => {
              // The boot prompt can immediately call whoami. Publish the new binding before submission.
              const entry = deps.getSnapshot().workstreams?.find((w) => w.id === ws.id);
              if (entry) entry.coordinatorId = entry.orchestratorId = id;
              const log = (outcome: "submitted" | "error", error: string | null) =>
                deps.registry.logMessage({ from_agent_id: null, to_agent_id: id, text: bootPrompt, sent_at: now(), via: "am", outcome, error });
              try {
                await deps.herdr.promptAgent(targetPane, bootPrompt);
              } catch (err) {
                log("error", err instanceof Error ? err.message : String(err));
                throw err;
              }
              log("submitted", null);
            },
            pause,
          });
          await deps.refresh();
        },
      }).catch((err: unknown) => {
        // Handoff wraps failures after the first possible /exit write in RegistryError.
        // A raw Herdr busy or blocked error here is a refusal before any source input.
        if (!opts.automatic || !(err instanceof HerdrError) || (err.code !== "agent_busy" && err.code !== "agent_blocked")) {
          throw err;
        }
        deferred = true;
      });
      if (deferred) return null;
      return {
        rotated: `rotated ${targetKind === "agy" ? "agy-cli" : targetKind} coordinator in ${targetPane} (${reason})`,
        pane: targetPane,
        reason,
        handoffLines: handoffText.split("\n").length,
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (!deferred) {
        void deps.alertMain(snap, ws, `[Agent Manager] Coordinator rotation in ${pane} failed: ${detail}. Inspect the pane before retrying.`);
      }
      if (err instanceof HerdrError) throw new RegistryError(502, `herdr could not finish coordinator rotation: ${detail}`);
      if (err instanceof RegistryError) throw new RegistryError(err.status, detail);
      throw err;
    } finally {
      if (stagedPane && !attemptedName) await discardProbePane(stagedPane);
      if (targetPane !== pane) deps.rotationPanes.end(targetPane);
      deps.rotationPanes.end(pane);
      if (deferred) deps.rotationTracker.cancelRotation(wsId);
      else deps.rotationTracker.endRotation(wsId, newAgentId, now());
    }
  }

  /** Auto-rotates idle coordinators that cross context-token, wake, age, or usage thresholds. */
  function checkRotations(s: Snapshot, at: number): Promise<void>[] {
    const wsList = s.workstreams ?? [];
    const pending: Promise<void>[] = [];
    for (const ws of wsList) {
      if (ws.workerRouting?.mode === "server" || !ws.coordinatorId || !deps.rotationTracker.getConfig().enabled || deps.isNoticeDelivering(ws.id)) continue;
      if (deps.isCoordinatorStarting(ws.id) || deps.rotationTracker.isRotating(ws.id)) continue;
      const orch = s.agents.find((a) => a.id === ws.coordinatorId);
      if (!orch || !livePaneOf(orch) || orch.stopped || orch.status !== "idle") continue;
      const row = deps.registry.get(orch.id);
      const input = {
        wsId: ws.id,
        orch,
        now: at,
        createdAt: row?.created_at ?? null,
        hasPendingNotice: deps.hasPendingNotice(ws.id),
        roleDefaults: deps.roleDefaults,
      };
      const check = deps.rotationTracker.evaluate({
        ...input, usage: destinationUsage(s.usage ?? [], !!deps.herdr.destinationShell),
      });
      if (!check.rotate) continue;
      const trigger = check.usageSelection?.changed
        ? deps.rotationTracker.evaluate({ ...input, contextTokens: check.contextTokens })
        : check;
      const retry = nextFailoverProbe.get(ws.id);
      if (!trigger.rotate && retry?.coordinatorId === orch.id && at < retry.at) continue;
      const p = rotate(ws.id, { reason: trigger.rotate ? trigger.reason : undefined, automatic: true }).then(
        () => undefined,
        (err) => {
          console.error(`auto-rotate coordinator for "${ws.name}" failed:`, err instanceof Error ? err.message : err);
        },
      );
      pending.push(p);
    }
    return pending;
  }

  return { rotate, checkRotations };
}
