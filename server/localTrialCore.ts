import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Snapshot } from "../shared/types.ts";
import type { ActionContext } from "./actions.ts";
import { agyId } from "./agyIdea.ts";
import { claudeHost } from "./claudeIdea.ts";
import { readOwnerTurn, replyToIdeaCommand, withIdeaResultOwner } from "./codexDirect.ts";
import { freshCodexQuota, resumeSecondary } from "./codexWorkerAccounts/fresh.ts";
import { activeDesktopTurn, desktopInbox } from "./desktopTrial.ts";
import type { DispatchRuntime } from "./dispatch/runtime.ts";
import type { HerdrAgent } from "./herdr.ts";
import { localFileIdentity } from "./localFileIdentity.ts";
import { localIdeaProfile, primaryIdeaThread } from "./localIdeaProfile.ts";
import { localIdeaService } from "./localIdeaService.ts";
import { mainException } from "./mainExceptions.ts";
import { watchMain } from "./mergeApproval.ts";
import type { Registry } from "./registry.ts";
import type { reserveModeAwareService } from "./registryWriter.ts";
import { sameProject } from "./reviewProject.ts";
import type { WorkerLifecycle } from "./workerLifecycle.ts";

export interface LocalTrialIo {
  context(): ActionContext;
  live(): Promise<HerdrAgent[]>;
  screen(pane: string): Promise<string>;
  account(agent: string, session: string): "primary" | "second" | null;
  issue(reason: string): void;
  onMapChange?(): void;
}

export type MainVerifier = (ws: string, agent: string, thread: string) => boolean;

export function desktopCommands(context: () => ActionContext, connect = withIdeaResultOwner) {
  const inbox = desktopInbox(context);
  return {
    inbox,
    read: (id: string, full: boolean) => connect(async rpc => {
      let partial = false;
      const result = await readOwnerTurn(rpc, id, full, thread => activeDesktopTurn(thread, () => { partial = true; }));
      if (!partial) return result;
      // Only a concurrent partial append gets one fresh read. The proof
      // still checks the original turn, receipt clock and owner generation.
      await new Promise(resolve => setTimeout(resolve, 30));
      return readOwnerTurn(rpc, id, full, activeDesktopTurn);
    }),
    reply: (intent: import("./ideaCaller.ts").VerifiedIntent, result: object, current: () => boolean) => {
      const { op, key } = JSON.parse(intent.raw);
      if (agyId(intent.binding.threadId) || claudeHost(intent.binding.threadId)) {
        return inbox(intent.binding, { op, key, result }, current, false, intent.claudeId);
      }
      return connect(rpc => replyToIdeaCommand(rpc, intent.binding.threadId, intent.turnId,
        { op, key }, result, current, () => inbox(intent.binding, { op, key, result }, current, true)));
    },
  };
}

export function trialStore(instance: string) {
  if (!/^[a-f0-9-]{36}$/.test(instance)) throw Error("Invalid trial ID");
  return join(homedir(), ".config", "agent-manager", "writer", "local-" + instance + ".db");
}

export function trialStoreIdentity(path: string, expected?: unknown) {
  const file = lstatSync(path, { bigint: true });
  if (!file.isFile() || file.nlink !== 1n || file.size < 4096n ||
      file.uid !== BigInt(process.getuid!()) || (file.mode & 0o077n)) throw Error("Invalid local store");
  return localFileIdentity(file, expected);
}

export function trialQuota(phase: "active" | "draining") {
  return phase === "active" && process.env.AM_CODEX_SECOND_WORKERS === "1"
    ? freshCodexQuota() : undefined;
}

// Read-only check so a finished pre-sunset single-PR review-pr-* pane can still
// retire at the worker cap without loading any retired PR module or creating a ledger.
export function completedLegacyReview(agent: string, label: string): boolean {
  const match = /^review-pr-(\d+)-([0-9a-f]{16})$/.exec(label);
  if (!match) return false;
  const ledger = join(homedir(), ".config", "agent-manager", "reviews", "pr-review.db");
  try {
    const st = lstatSync(ledger);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || st.size === 0) return false;
    const db = new DatabaseSync(ledger, { readOnly: true });
    try {
      db.exec("PRAGMA trusted_schema=OFF");
      return !!db.prepare(`SELECT 1 FROM heads h JOIN reviews r USING(pr,sha) JOIN reviewers w USING(pr)
        WHERE h.pr=? AND h.ticket=? AND w.agent=? AND h.state='done' AND r.result IN ('clean','actionable')`)
        .get(Number(match[1]), match[2]!, agent);
    } finally { db.close(); }
  } catch { return false; }
}

export function createLocalTrial(
  reservation: ReturnType<typeof reserveModeAwareService>,
  registry: Registry,
  runtime: DispatchRuntime,
  io: LocalTrialIo,
) {
  const m = reservation.mode;
  if (!m) return;
  if (m.phase === "staged") throw Error("Local trial is not active");
  const base = localIdeaProfile(reservation, registry);
  const ws = m.workstream;
  const streams = [m, ...(m.members ?? [])];
  const db = registry.getDatabase();
  const path = trialStore(m.instance);
  const pin = db.prepare("SELECT store,project FROM local_trial WHERE workstream=? AND instance=? AND generation=?");
  const receipt = pin.get(ws, m.instance, m.generation);
  if (!receipt || receipt.store !== trialStoreIdentity(path, receipt.store) ||
      !sameProject(receipt.project, registry.getWorkstream(ws)?.name)) throw Error("Invalid local trial receipt");
  const enabledLocal = (id: string) => {
    try {
      const current = pin.get(ws, m.instance, m.generation);
      return base.enabledLocal(id) && current?.store === receipt.store &&
        current?.project === receipt.project && sameProject(receipt.project, registry.getWorkstream(ws)?.name) &&
        trialStoreIdentity(path, receipt.store) === receipt.store;
    } catch { return false; }
  };
  const main: MainVerifier = (id: string, agent: string, thread: string) => {
    if (!enabledLocal(id) || registry.getWorkstream(id)?.main_agent_id !== agent) return false;
    const row = registry.get(agent);
    return !!row && row.ended_at === null && row.external_id === thread && !row.parent_id &&
      (row.source === "codex-app" ? primaryIdeaThread(thread) : ["claude-app", "agy-app"].includes(row.source));
  };
  // One watch per workstream so Main-change generations stay strictly monotonic.
  const mains = new Map(streams.map(({ workstream: id }) => [id, watchMain(db, id, main)]));
  // The watch keeps a clock time, which can repeat. Count its updates, so that no two bindings of Main are equal.
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS main_changes(workstream TEXT PRIMARY KEY, n INTEGER NOT NULL);
    CREATE TEMP TRIGGER IF NOT EXISTS main_changed AFTER UPDATE ON temp.main_since
    BEGIN UPDATE main_changes SET n=n+1 WHERE workstream=NEW.workstream; END;`);
  for (const { workstream: id } of streams) db.prepare("INSERT OR IGNORE INTO temp.main_changes VALUES(?,1)").run(id);
  const changes = db.prepare("SELECT n FROM temp.main_changes WHERE workstream=?");
  const currentMain = (id: string) => {
    const chat = mains.get(id)?.(); // Read this first. It can record a change itself.
    return chat ? { agent: chat.agent, threadId: chat.threadId, generation: Number(changes.get(id)!.n) } : null;
  };
  const quota = trialQuota(m.phase);
  let herdrOk = false;
  const service = localIdeaService({
    ...desktopCommands(io.context),
    reviewed: completedLegacyReview,
    main: currentMain,
    herdrHealthy: () => herdrOk,
    onMapChange: io.onMapChange,
    ...io, registry, runtime, path, profile: { ...base, enabledLocal }, workstream: ws,
    members: m.members?.map(v => v.workstream), phase: m.phase, machine: m.instance,
    quota, resume: quota ? resumeSecondary : undefined,
    alert: async (item, workstream = ws) => {
      const r = await mainException(io.context(), { workstream, permits: main }, item);
      if (r.status === "held") io.issue("missing-main");
    },
    observe: row => {
      db.prepare("INSERT OR IGNORE INTO local_observations(instance,channel,id,event,at) VALUES(?,?,?,?,?)")
        .run(m.instance, row.channel, row.id, JSON.stringify(row), Date.now());
    },
  });
  const nextStored = new Map<string, number>();
  const nextWorker = new Map<string, number>();
  return {
    ws, service,
    poll(s: Snapshot, lifecycle: WorkerLifecycle, now: number) {
      const registryOk = s.health.some(h => h.source === "registry" && h.ok);
      herdrOk = s.health.some(h => h.source === "herdr" && h.ok);
      if (!herdrOk) {
        for (const { workstream: id } of streams) service.suspendWorkers(id);
      }
      if (!registryOk) return;
      for (const { workstream: id } of streams) {
        try {
          if (!enabledLocal(id) || !s.workstreams?.some(w => w.id === id)) continue;
          if (!service.projectReady(id)) {
            service.activateProject(s, id);
            nextStored.set(id, 0);
          } else {
            service.syncLinks(id);
          }
          if (!herdrOk) {
            if (now >= (nextStored.get(id) ?? 0)) {
              nextStored.set(id, now + 60_000);
              service.deliverStored(id);
            }
            continue;
          }
          if (!service.workersRecovered(id)) {
            service.recover(s, lifecycle, id);
            nextWorker.set(id, 0);
          }
          if (now >= (nextWorker.get(id) ?? 0)) {
            nextWorker.set(id, now + 60_000);
            nextStored.set(id, now + 60_000);
            service.pump(id);
          }
        } catch { io.issue("trial-poll"); }
      }
    },
  };
}
