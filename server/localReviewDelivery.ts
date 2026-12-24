// Effect adapter for the private serverReviewHost. The Python review ledger
// commits sending intent under its exclusive writer lock before entering here.
// Only a definitive refusal before any send is retryable.
import { managerMessage, type ActionContext } from "./actions.ts";
import type { ReviewEffects } from "./serverReviewHost.ts";
import { assessIdleWorker, stripAnsi } from "./workerReadiness.ts";
import { codexPaneSession, verifiedHerdrCodexSession } from "./codexThreads.ts";
import { resolveLiveHerdrPaneSession } from "./routerActions.ts";
import { herdrAgentToView, locationOf } from "./snapshot.ts";
import type { HerdrAgent } from "./herdr.ts";

export interface LocalReviewTransport {
  context(): ActionContext;
  // Enrolled local app thread and current role, including primary account.
  app(workstream: string, agent: string, thread: string): boolean;
  // Share the scheduler's workstream lock. Exclude uncertain reservations,
  // active attempts and unverified account or assignment generations.
  exclusive<T>(workstream: string, run: () => Promise<T>): Promise<T>;
  available(workstream: string, agent: string, session: string, pane: string): boolean;
  list(): Promise<HerdrAgent[]>;
  codexNames?(): ReadonlyMap<string, string>;
  // Use readWorkerScreenAnsi when available. Plain input remains conservative.
  screen(pane: string): Promise<string>;
}

export function localReviewDelivery(io: LocalReviewTransport): ReviewEffects["send"] {
  return async (ws, target, text, guard) => {
    guard();
    const ctx = io.context();
    const { registry } = ctx;
    const location = locationOf(target);
    const agent = target.id;
    if (!agent || target.stopped || target.sessionUnknown || target.status === "blocked") return "held";
    if (location.kind === "app") {
      const thread = target.app?.id;
      const current = () => {
        const row = registry.get(agent);
        return !!thread && location.source === target.source && row?.source === target.source &&
          row.ended_at === null && row.external_id === thread && io.app(ws.id, agent, thread);
      };
      if (!thread || !current()) return "held";
      const check = (id: string) => {
        guard();
        if (id !== thread || !current()) throw Error("Review destination changed");
      };
      // Queue the entire report before the pointer wake. This leaves an exact
      // sender-null receipt for the next probe, even if the app is offline.
      check(thread);
      const receipt = await managerMessage({ ...ctx, sendCodexDirect: undefined,
        queueCodexNotice: ctx.queueCodexNotice && ((id, n) => { check(id); return ctx.queueCodexNotice!(id, n); }),
        sendClaudeNotice: ctx.sendClaudeNotice && ((id, cli, n) => { check(id); return ctx.sendClaudeNotice!(id, cli, n); }),
        sendAgyNotice: ctx.sendAgyNotice && ((id, n) => { check(id); return ctx.sendAgyNotice!(id, n); }),
      }, target, text);
      return receipt.outcome === "queued" && receipt.to_agent_id === agent &&
        receipt.from_agent_id === null && receipt.text === text ? "delivered" : "unknown";
    }
    if (location.kind !== "herdr" || target.source !== "herdr" || !text.startsWith("[fix-pr-")) return "held";
    const pane = location.paneId;
    const codex = target.kind === "codex";
    const session = target.session?.id ?? (codex ? null : target.herdr?.agentSession);
    if (!session || !pane || !target.ideaId ||
        (!codex && target.herdr?.agentSession && target.herdr.agentSession !== session)) return "held";
    const assigned = () => registry.dispatchedWorkers(ws.id).find(row => row.agent_id === agent);
    const original = assigned();
    if (!original || original.label?.startsWith("review-pr-")) return "held";

    return io.exclusive<"held" | "unknown" | "delivered">(ws.id, async () => {
      function current() {
        guard();
        const active = assigned();
        const row = registry.liveByPane(pane);
        return !!active && active.last_task_at === original!.last_task_at && active.label === original!.label &&
          active.task === original!.task && active.started_at === original!.started_at &&
          row?.id === agent && row.kind === target.kind && !row.session_unknown && row.agent_session === session &&
          registry.agentIdeas().get(agent) === target.ideaId && !registry.inbox(agent).length &&
          io.available(ws.id, agent, session!, pane);
      }
      async function occupant() {
        const list = await io.list();
        const matches = list.filter(row => row.pane_id === pane);
        const row = matches[0];
        if (matches.length !== 1 || !row || row.agent !== target.kind || !row.interactive_ready ||
            row.launch_pending || !["idle","done"].includes(row.agent_status) ||
            (!codex && list.some(a => a.pane_id !== pane && a.agent === row.agent && a.agent_session?.value === session)))
          return null;
        if (codex) {
          // Herdr can report a shared daemon's session in several panes.
          // Only an unambiguous live title or verified native ID can bind it.
          const views = list.map(herdrAgentToView);
          const view = views.find(a => a.herdr?.paneId === pane)!;
          const names = io.codexNames?.();
          const match = codexPaneSession(view, views, names);
          const nativeId = verifiedHerdrCodexSession(view);
          if (nativeId && nativeId !== session) return null;
          if (match.status === "matched" ? match.sessionId !== session :
              match.status !== "none" || nativeId !== session) return null;
          for (const other of views) {
            if (other === view || other.kind !== "codex") continue;
            const alias = codexPaneSession(other, views, names);
            if ((alias.status === "matched" && alias.sessionId === session) ||
                verifiedHerdrCodexSession(other) === session) return null;
          }
          return row;
        }
        const live = resolveLiveHerdrPaneSession(pane, list);
        return live.kind === target.kind && live.sessionId === session ? row : null;
      }
      if (!current()) return "held";
      const before = await occupant();
      if (!before) return "held";
      const screen = await io.screen(pane);
      const after = await occupant();
      if (!after || before.state_change_seq !== after.state_change_seq ||
          before.completion_seq !== after.completion_seq ||
          assessIdleWorker({ pane, status: after.agent_status, interactiveReady: after.interactive_ready,
            screen: stripAnsi(screen), ansiScreen: screen.includes("\x1b") ? screen : null }) ||
          !current()) return "held";
      try {
        await ctx.prompt(pane, text);
        registry.logMessage({ from_agent_id: null, to_agent_id: agent, via: "am", text,
          outcome: "submitted", sent_at: ctx.now(), error: null });
        return "delivered";
      } catch { return "unknown"; }
    });
  };
}
