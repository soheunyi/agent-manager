// M2b Authenticated human send contract and server-side router actions.
// - Preserves human authorship (from_agent_id = null, never spoofing Main).
// - Enforces idempotent draftId persistence in additive `router_sends` table (lazily migrated on first use).
// - Revalidates live link, workstream, idea, provider, kind, sessionId, and paneId immediately before delivery
//   (rejecting same-kind replacements, detached/moved targets, workers, and unconfirmed/ambiguous auto sends).
// - Routes exclusively through AM's safe inbox + wake notices or herdr prompt, returning distinct
//   delivery states: queued | notice_attempted | picked_up | submitted | uncertain.

import type { DatabaseSync } from "node:sqlite";
import { offerAgyNotice, trackUnwritten } from "./claudeReconnect.ts";
import { listEligibleRouterDestinations, scoreRouterCandidates } from "../shared/router.ts";
import type {
  IdeaView,
  RouterDeliveryState,
  RouterFindRequest,
  RouterFindResponse,
  RouterSendRequest,
  RouterSendResponse,
  RouterStatusResponse,
} from "../shared/types.ts";
import { MAX_MESSAGE, wakeCodexInbox, type ActionContext } from "./actions.ts";
import { codexPaneSession, codexThreadNames } from "./codexThreads.ts";
import { HerdrError, type HerdrAgent } from "./herdr.ts";
import { RegistryError } from "./registry.ts";
import { herdrAgentToView, locationOf } from "./snapshot.ts";

type RouterSendStatus = "in_flight" | "completed";

interface RouterSendRow {
  draft_id: string;
  target_agent_id: string;
  target_title: string;
  workstream_id: string;
  workstream_name: string;
  idea_id: string | null;
  idea_name: string | null;
  provider: string;
  kind: string;
  message_id: number;
  delivery_state: RouterDeliveryState;
  delivery_note: string;
  sent_at: number;
  status?: RouterSendStatus;
}

const migratedDbs = new WeakSet<DatabaseSync>();

const PRE_DELIVERY_HERDR_CODES = new Set([
  "agent_blocked",
  "agent_not_found",
  "pane_not_found",
  "not_found",
]);

export function ensureRouterSendTable(db: DatabaseSync): void {
  if (migratedDbs.has(db)) return;
  db.exec(`
    create table if not exists router_sends (
      draft_id         text primary key,
      target_agent_id  text not null,
      target_title     text not null,
      workstream_id    text not null,
      workstream_name  text not null,
      idea_id          text,
      idea_name        text,
      provider         text not null,
      kind             text not null,
      message_id       integer not null,
      delivery_state   text not null,
      delivery_note    text not null default '',
      sent_at          integer not null,
      status           text not null default 'completed'
    );
  `);
  const cols = new Set(
    (db.prepare("pragma table_info(router_sends)").all() as { name: string }[]).map((c) => c.name),
  );
  if (!cols.has("status")) {
    db.exec("alter table router_sends add column status text not null default 'completed'");
  }
  migratedDbs.add(db);
}

export interface RouterActionContext extends ActionContext {
  ideas: IdeaView[];
}

export interface LiveHerdrPaneResolution {
  kind: string | null;
  sessionId: string | null;
  reason?: string;
}

/**
 * Resolves a live herdr pane's identity from freshly observed `herdr` agent data.
 * For Codex panes (where raw `herdr` `agent_session` is often absent or shared across panes),
 * uses `codexPaneSession` unique title/thread matching against `session_index.jsonl`, and
 * refuses ambiguous or mismatched titles by returning `sessionId: null`.
 */
export function resolveLiveHerdrPaneSession(
  paneId: string,
  liveAgents: readonly HerdrAgent[],
  codexNames: ReadonlyMap<string, string> = codexThreadNames(),
): LiveHerdrPaneResolution {
  const raw = liveAgents.find((a) => a.pane_id === paneId);
  if (!raw) return { kind: null, sessionId: null, reason: `pane ${paneId} is not running` };
  const kind = raw.agent ?? null;
  if (!kind || kind === "unknown") {
    return { kind, sessionId: null, reason: `no running agent in ${paneId}` };
  }
  const rawSession =
    typeof raw.agent_session?.value === "string" && raw.agent_session.value.trim()
      ? raw.agent_session.value.trim()
      : null;
  if (kind === "codex") {
    const views = liveAgents.map(herdrAgentToView);
    const target = views.find((v) => v.herdr?.paneId === paneId);
    if (!target) return { kind, sessionId: null, reason: `pane ${paneId} is not running` };
    const match = codexPaneSession(target, views, codexNames);
    if (match.status === "matched") {
      return { kind, sessionId: match.sessionId };
    }
    if (match.status === "ambiguous") {
      return { kind, sessionId: null, reason: match.reason };
    }
    if (match.status === "mismatch") {
      return {
        kind,
        sessionId: null,
        reason: `Codex pane ${paneId} title does not match reported thread ${match.reportedId} ("${match.reportedName}")`,
      };
    }
    return { kind, sessionId: rawSession };
  }
  return { kind, sessionId: rawSession };
}

function deliveryErrorText(err: unknown): { text: string; isTimeout: boolean; isPreDeliveryRejection: boolean } {
  if (err instanceof HerdrError && err.code === "timeout") {
    return {
      text: "herdr timed out; the text may still have been delivered",
      isTimeout: true,
      isPreDeliveryRejection: false,
    };
  }
  if (err instanceof HerdrError && err.code === "agent_blocked") {
    return {
      text: "the recipient is waiting at an approval or question",
      isTimeout: false,
      isPreDeliveryRejection: true,
    };
  }
  if (err instanceof HerdrError && PRE_DELIVERY_HERDR_CODES.has(err.code)) {
    return {
      text: err.message,
      isTimeout: false,
      isPreDeliveryRejection: true,
    };
  }
  return {
    text: err instanceof Error ? err.message : String(err),
    isTimeout: false,
    isPreDeliveryRejection: false,
  };
}

function resolveExistingDraft(db: DatabaseSync, existing: RouterSendRow): RouterSendResponse {
  if (existing.status === "in_flight") {
    throw new RegistryError(
      409,
      "delivery for this draftId is already in progress or its prior outcome is uncertain; check /api/router/status before retrying",
    );
  }
  const msgRow =
    existing.message_id > 0
      ? (db.prepare("select read_at from messages where id = ?").get(existing.message_id) as
          | { read_at: number | null }
          | undefined)
      : undefined;
  const state: RouterDeliveryState =
    msgRow?.read_at && (existing.delivery_state === "queued" || existing.delivery_state === "notice_attempted")
      ? "picked_up"
      : existing.delivery_state;
  return {
    draftId: existing.draft_id,
    deduplicated: true,
    messageId: Number(existing.message_id),
    targetAgentId: existing.target_agent_id,
    targetTitle: existing.target_title,
    workstreamId: existing.workstream_id,
    workstreamName: existing.workstream_name,
    ideaId: existing.idea_id,
    ideaName: existing.idea_name,
    provider: existing.provider as RouterSendResponse["provider"],
    kind: existing.kind,
    deliveryState: state,
    deliveryNote: state === "picked_up" ? "Picked up by agent (awaiting reply)." : existing.delivery_note,
    sentAt: Number(existing.sent_at),
  };
}

type ClaimDraftResult =
  | { claimed: true }
  | { claimed: false; existing: RouterSendRow };

function claimDraftSend(
  db: DatabaseSync,
  row: Omit<RouterSendRow, "message_id" | "delivery_state" | "delivery_note" | "status">,
): ClaimDraftResult {
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = db.prepare("select * from router_sends where draft_id = ?").get(row.draft_id) as
      | RouterSendRow
      | undefined;
    if (existing) {
      db.exec("COMMIT");
      return { claimed: false, existing };
    }
    db.prepare(
      `insert into router_sends
         (draft_id, target_agent_id, target_title, workstream_id, workstream_name, idea_id, idea_name,
          provider, kind, message_id, delivery_state, delivery_note, sent_at, status)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'uncertain', ?, ?, 'in_flight')`,
    ).run(
      row.draft_id,
      row.target_agent_id,
      row.target_title,
      row.workstream_id,
      row.workstream_name,
      row.idea_id,
      row.idea_name,
      row.provider,
      row.kind,
      "Delivery in progress or interrupted before confirmation; check /api/router/status before retrying.",
      row.sent_at,
    );
    db.exec("COMMIT");
    return { claimed: true };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors if transaction is already closed.
    }
    throw err;
  }
}

function releaseInFlightClaim(db: DatabaseSync, draftId: string): void {
  db.prepare("delete from router_sends where draft_id = ? and status = 'in_flight'").run(draftId);
}

function updateInFlightClaim(db: DatabaseSync, draftId: string, note: string, messageId?: number): void {
  if (messageId !== undefined) {
    db.prepare(
      "update router_sends set message_id = ?, delivery_note = ? where draft_id = ? and status = 'in_flight'",
    ).run(messageId, note, draftId);
  } else {
    db.prepare("update router_sends set delivery_note = ? where draft_id = ? and status = 'in_flight'").run(
      note,
      draftId,
    );
  }
}

/**
 * Scores eligible linked AM destinations for an EN/KO user query, augmenting canonical metadata
 * with retained M2a transcript search hits when available.
 */
export function findRouterTargets(ctx: RouterActionContext, req: Partial<RouterFindRequest>): RouterFindResponse {
  const query = typeof req.query === "string" ? req.query.trim() : "";
  if (!query) {
    return { query: "", candidates: [], autoEligible: false, ambiguityReason: "Enter a query to find destinations." };
  }
  const workstreams = ctx.workstreams ?? [];
  const transcriptHits = ctx.registry.transcripts.searchMessages(query, ctx.agents, {
    workstreamId: req.workstreamId,
    workstreams,
    ideas: ctx.ideas,
    limit: 20,
  }).hits;

  return scoreRouterCandidates({
    query,
    agents: ctx.agents,
    workstreams,
    ideas: ctx.ideas,
    workstreamId: req.workstreamId,
    transcriptHits,
    now: ctx.now(),
    limit: req.limit,
  });
}

/**
 * Authenticated human send contract:
 * 1. Idempotent on `draftId`: replays recorded result without duplicate delivery/wake.
 * 2. Revalidates live link, workstream, idea, provider, kind, sessionId, and paneId (rejecting
 *    same-kind replacements, detached/moved/worker targets, and bare shells).
 * 3. Gates `mode === "auto"` on server-side ambiguity check unless explicitly confirmed.
 * 4. Preserves human authorship (`from_agent_id = null`, never spoofing Main).
 * 5. Routes exclusively through AM inbox + wake notices (desktop apps) or `herdr` prompt (panes),
 *    returning distinct delivery states without inferring an answer from pickup.
 */
export async function sendRouterMessage(
  ctx: RouterActionContext,
  req: Partial<RouterSendRequest>,
): Promise<RouterSendResponse> {
  const db = ctx.registry.getDatabase();
  ensureRouterSendTable(db);

  const draftId = typeof req.draftId === "string" ? req.draftId.trim() : "";
  if (!draftId || draftId.length > 128) {
    throw new RegistryError(400, "draftId must be a non-empty string (<= 128 chars)");
  }

  // 1. Idempotent draft check BEFORE any validation/delivery side effects.
  const existing = db.prepare("select * from router_sends where draft_id = ?").get(draftId) as RouterSendRow | undefined;
  if (existing) {
    return resolveExistingDraft(db, existing);
  }

  const text = typeof req.text === "string" ? req.text.trim() : "";
  if (!text || text.length > MAX_MESSAGE) {
    throw new RegistryError(400, `text must be 1 to ${MAX_MESSAGE} characters`);
  }
  const targetAgentId = typeof req.targetAgentId === "string" ? req.targetAgentId.trim() : "";
  if (!targetAgentId) throw new RegistryError(400, "targetAgentId is required");
  const expectedWorkstreamId = typeof req.expectedWorkstreamId === "string" ? req.expectedWorkstreamId.trim() : "";
  if (!expectedWorkstreamId) throw new RegistryError(400, "expectedWorkstreamId is required");
  const mode = req.mode === "auto" ? "auto" : "send";

  // 2. Revalidate live eligible destination membership & identity.
  const workstreams = ctx.workstreams ?? [];
  const eligible = listEligibleRouterDestinations(ctx.agents, workstreams, ctx.ideas);
  const dest = eligible.find((d) => d.agent.id === targetAgentId);
  if (!dest) {
    const rawAgent = ctx.agents.find((a) => a.id === targetAgentId);
    if (!rawAgent) {
      throw new RegistryError(404, "target agent is no longer in the live snapshot; draft preserved");
    }
    if (rawAgent.stopped) {
      throw new RegistryError(409, "target thread stopped before delivery; resume it first; draft preserved");
    }
    throw new RegistryError(
      409,
      "target is no longer an eligible linked thread (workers and detached threads cannot be targeted); draft preserved",
    );
  }

  if (dest.workstreamId !== expectedWorkstreamId) {
    throw new RegistryError(409, "target moved to a different workstream before delivery; reload and confirm; draft preserved");
  }
  const expectedIdeaId = req.expectedIdeaId ?? null;
  if (dest.ideaId !== expectedIdeaId) {
    throw new RegistryError(409, "target idea link changed before delivery; reload and confirm; draft preserved");
  }
  if (req.expectedProvider && dest.agent.source !== req.expectedProvider) {
    throw new RegistryError(409, `target provider changed (${dest.agent.source}); draft preserved`);
  }
  if (req.expectedKind && dest.agent.kind !== req.expectedKind) {
    throw new RegistryError(409, `target agent kind changed (${dest.agent.kind}); draft preserved`);
  }
  // Reject same-kind session replacements (different session ID on the same slot/pane).
  if (req.expectedSessionId && dest.liveSessionId !== req.expectedSessionId) {
    throw new RegistryError(
      409,
      "target session was replaced by another session before delivery; reload and confirm; draft preserved",
    );
  }
  if (req.expectedPaneId && dest.livePaneId !== req.expectedPaneId) {
    throw new RegistryError(409, "target pane changed before delivery; reload and confirm; draft preserved");
  }

  // 3. Server-side ambiguity gate for Auto mode.
  if (mode === "auto" && !req.confirmed) {
    const q = typeof req.query === "string" ? req.query.trim() : text;
    const found = findRouterTargets(ctx, { query: q, workstreamId: expectedWorkstreamId });
    if (!found.autoEligible || found.candidates[0]?.agentId !== dest.agent.id) {
      throw new RegistryError(
        409,
        found.ambiguityReason ?? "Auto send requires explicit confirmation for inferred or ambiguous targets; draft preserved",
      );
    }
  }

  const now = ctx.now();
  const to = dest.agent;
  const loc = locationOf(to);

  // 4. Final live target preflight BEFORE claiming draftId (so 409 preflight rejections preserve the draft cleanly).
  if (loc.kind === "herdr") {
    const paneId = loc.paneId;
    if (req.expectedPaneId && paneId !== req.expectedPaneId) {
      throw new RegistryError(409, "target pane changed before delivery; draft preserved");
    }
    const snapshotSession = to.sessionUnknown ? null : (to.session?.id ?? to.herdr?.agentSession ?? null);
    const reqExpectedSession =
      typeof req.expectedSessionId === "string" && req.expectedSessionId.trim()
        ? req.expectedSessionId.trim()
        : null;
    const expectedSession = reqExpectedSession ?? snapshotSession;
    // Refuse unresolved identity BEFORE claiming or typing: a pane with sessionUnknown=true or no verified
    // session ID cannot safely identify the linked thread after a pane slot is reused.
    if (to.sessionUnknown || !expectedSession) {
      throw new RegistryError(
        409,
        `${paneId} has unresolved session identity; reload after its thread identity is verified before sending; nothing was sent; draft preserved`,
      );
    }
    if (ctx.liveAgentKind) {
      const liveKind = await ctx.liveAgentKind(paneId).catch(() => null);
      if (liveKind === null || liveKind === "unknown" || liveKind !== to.kind) {
        throw new RegistryError(
          409,
          liveKind === null || liveKind === "unknown"
            ? `no running agent in ${paneId} (it may have crashed to a shell); nothing was sent; draft preserved`
            : `${paneId} now runs a different agent (${liveKind}); nothing was sent; draft preserved`,
        );
      }
    }
    if (ctx.liveAgentSession) {
      const liveSession = await ctx.liveAgentSession(paneId).catch(() => null);
      if (!liveSession) {
        throw new RegistryError(
          409,
          `${paneId} has unresolved or ambiguous live session identity (expected ${expectedSession}); nothing was sent; draft preserved`,
        );
      }
      if (liveSession !== expectedSession) {
        throw new RegistryError(
          409,
          `${paneId} now runs a different session (${liveSession}, expected ${expectedSession}); nothing was sent; draft preserved`,
        );
      }
    }
  } else if (loc.kind !== "app" || !to.app) {
    throw new RegistryError(409, "no live route to this thread; draft preserved");
  }

  // 5. Durable draftId claim inside BEGIN IMMEDIATE BEFORE any transport side effect.
  const baseRow: Omit<RouterSendRow, "message_id" | "delivery_state" | "delivery_note" | "status"> = {
    draft_id: draftId,
    target_agent_id: to.id,
    target_title: to.title,
    workstream_id: dest.workstreamId,
    workstream_name: dest.workstreamName,
    idea_id: dest.ideaId,
    idea_name: dest.ideaName,
    provider: to.source,
    kind: to.kind,
    sent_at: now,
  };
  const claim = claimDraftSend(db, baseRow);
  if (!claim.claimed) {
    return resolveExistingDraft(db, claim.existing);
  }

  if (loc.kind === "herdr") {
    const paneId = loc.paneId;
    // Deliver to herdr pane with human authorship (from_agent_id = null).
    try {
      await ctx.prompt(paneId, text);
      const msg = ctx.registry.logMessage({
        from_agent_id: null,
        to_agent_id: to.id,
        text,
        sent_at: now,
        via: "web",
        outcome: "submitted",
        error: null,
      });
      return completeDraftSend(db, {
        ...baseRow,
        message_id: msg.id,
        delivery_state: "submitted",
        delivery_note: `Submitted to live pane ${paneId}.`,
        status: "completed",
      });
    } catch (err) {
      const { text: errText, isTimeout, isPreDeliveryRejection } = deliveryErrorText(err);
      if (isPreDeliveryRejection) {
        releaseInFlightClaim(db, draftId);
        throw new RegistryError(409, `${errText}; draft preserved`);
      }
      if (isTimeout) {
        const msg = ctx.registry.logMessage({
          from_agent_id: null,
          to_agent_id: to.id,
          text,
          sent_at: now,
          via: "web",
          outcome: "error",
          error: errText,
        });
        return completeDraftSend(db, {
          ...baseRow,
          message_id: msg.id,
          delivery_state: "uncertain",
          delivery_note: errText,
          status: "completed",
        });
      }
      updateInFlightClaim(
        db,
        draftId,
        `Delivery outcome uncertain (${errText}); check /api/router/status before retrying.`,
      );
      throw new RegistryError(
        502,
        `delivery outcome uncertain (${errText}); check /api/router/status before retrying`,
      );
    }
  }

  const appTarget = to.app!;
  if (loc.source === "codex-app" && ctx.sendCodexDirect) {
    let accepted = false;
    let error: string | null = null;
    try {
      accepted = await ctx.sendCodexDirect(appTarget.id, text);
    } catch (err) {
      error = deliveryErrorText(err).text;
    }
    if (accepted || error !== null) {
      const msg = ctx.registry.logMessage({ from_agent_id: null, to_agent_id: to.id, text, sent_at: now,
        via: "web", outcome: accepted ? "submitted" : "error", error });
      return completeDraftSend(db, { ...baseRow, message_id: msg.id,
        delivery_state: accepted ? "submitted" : "uncertain",
        delivery_note: error ?? "Codex accepted the message in the destination chat.", status: "completed" });
    }
  }
  // Desktop-app thread: queue in AM inbox with human authorship (from_agent_id = null), then wake notice.
  const msg = ctx.registry.logMessage({
    from_agent_id: null,
    to_agent_id: to.id,
    text,
    sent_at: now,
    via: "web",
    outcome: "queued",
    error: null,
  });
  updateInFlightClaim(
    db,
    draftId,
    "Queued in Agent Manager inbox; wake notice in progress or interrupted before confirmation.",
    msg.id,
  );

  let deliveryState: RouterDeliveryState = "queued";
  let deliveryNote = "Queued in Agent Manager inbox for pickup.";

  if (loc.source === "codex-app" && ctx.queueCodexNotice) {
    try {
      if (await wakeCodexInbox(ctx, appTarget.id, msg.id, true)) {
        deliveryState = "notice_attempted";
        deliveryNote = await ctx.wakeClosedCodexChat?.(appTarget.id, msg.id)
          ? "Queued in inbox, and Codex was asked to resume the chat (awaiting pickup)."
          : "Queued in inbox and Codex wake notice submitted (awaiting pickup).";
      } else {
        deliveryState = "picked_up";
        deliveryNote = "Picked up by agent (awaiting reply).";
      }
    } catch (err) {
      deliveryState = "uncertain";
      deliveryNote = `Queued in inbox, but Codex wake notice was unconfirmed: ${deliveryErrorText(err).text}`;
    }
  } else if (loc.source === "claude-app" && ctx.sendClaudeNotice) {
    try {
      const send = trackUnwritten(ctx.registry, to.id, ctx.sendClaudeNotice, true);
      const sid = await send(appTarget.id, appTarget.cliSessionId ?? null, msg.id);
      if (!ctx.confirmClaudeNotice || !sid) {
        deliveryState = "notice_attempted";
        deliveryNote = "Queued in inbox and Claude wake notice written (awaiting pickup).";
      } else {
        const confirmed = await ctx.confirmClaudeNotice(sid, msg.id);
        if (confirmed) {
          deliveryState = "notice_attempted";
          deliveryNote = "Queued in inbox and Claude wake notice confirmed in session (awaiting pickup).";
        } else {
          deliveryState = "uncertain";
          deliveryNote = "Queued in inbox, but Claude wake notice was unconfirmed within timeout.";
        }
      }
    } catch (err) {
      deliveryState = "uncertain";
      deliveryNote = `Queued in inbox, but Claude wake notice failed: ${deliveryErrorText(err).text}`;
    }
  } else if (loc.source === "agy-app" && ctx.sendAgyNotice) {
    if (ctx.registry.message(msg.id)?.read_at != null) {
      deliveryState = "picked_up";
      deliveryNote = "Picked up by agent (awaiting reply).";
    } else {
      try {
        const notice = await offerAgyNotice(ctx.registry, to.id, msg.id, () => ctx.sendAgyNotice!(appTarget.id, msg.id), true);
        if (notice === "sent") {
          deliveryState = "notice_attempted";
          deliveryNote = "Queued in inbox and Antigravity wake notice sent (awaiting pickup).";
        } else if (notice === "unconfirmed") {
          deliveryState = "uncertain";
          deliveryNote = "Queued in inbox, but Antigravity wake notice was unconfirmed.";
        } else {
          deliveryState = "queued";
          deliveryNote = "Queued in Agent Manager inbox for Antigravity hook pickup.";
        }
      } catch (err) {
        deliveryState = "uncertain";
        deliveryNote = `Queued in inbox, but Antigravity wake notice failed: ${deliveryErrorText(err).text}`;
      }
    }
  } else if (loc.source === "agy-app") {
    deliveryState = "queued";
    deliveryNote = "Queued in Agent Manager inbox for Antigravity hook pickup.";
  }

  return completeDraftSend(db, {
    ...baseRow,
    message_id: msg.id,
    delivery_state: deliveryState,
    delivery_note: deliveryNote,
    status: "completed",
  });
}

function completeDraftSend(db: DatabaseSync, row: RouterSendRow): RouterSendResponse {
  db.prepare(
    `update router_sends
        set message_id = ?,
            delivery_state = ?,
            delivery_note = ?,
            sent_at = ?,
            status = 'completed'
      where draft_id = ?`,
  ).run(row.message_id, row.delivery_state, row.delivery_note, row.sent_at, row.draft_id);
  return {
    draftId: row.draft_id,
    deduplicated: false,
    messageId: row.message_id,
    targetAgentId: row.target_agent_id,
    targetTitle: row.target_title,
    workstreamId: row.workstream_id,
    workstreamName: row.workstream_name,
    ideaId: row.idea_id,
    ideaName: row.idea_name,
    provider: row.provider as RouterSendResponse["provider"],
    kind: row.kind,
    deliveryState: row.delivery_state,
    deliveryNote: row.delivery_note,
    sentAt: row.sent_at,
  };
}

/**
 * Checks the live delivery state of a previously sent draft.
 * Upgrades `queued` / `notice_attempted` to `picked_up` ONLY when `messages.read_at != null`
 * (never claiming an answer was produced).
 */
export function getRouterSendStatus(db: DatabaseSync, draftId: string): RouterStatusResponse {
  ensureRouterSendTable(db);
  const clean = draftId.trim();
  if (!clean) throw new RegistryError(400, "draftId is required");
  const row = db.prepare("select * from router_sends where draft_id = ?").get(clean) as RouterSendRow | undefined;
  if (!row) throw new RegistryError(404, "unknown router draftId");

  const msg =
    row.message_id > 0
      ? (db.prepare("select read_at from messages where id = ?").get(row.message_id) as
          | { read_at: number | null }
          | undefined)
      : undefined;
  const pickedUpAt = msg?.read_at ?? null;
  const baseState: RouterDeliveryState = row.status === "in_flight" ? "uncertain" : row.delivery_state;
  const deliveryState: RouterDeliveryState =
    pickedUpAt !== null && (baseState === "queued" || baseState === "notice_attempted" || baseState === "uncertain")
      ? "picked_up"
      : baseState;
  const deliveryNote =
    deliveryState === "picked_up"
      ? "Picked up by agent inbox (does not imply a reply yet)."
      : row.delivery_note ||
        (row.status === "in_flight" ? "Delivery in progress or interrupted before confirmation." : "");

  return {
    draftId: row.draft_id,
    messageId: Number(row.message_id),
    targetAgentId: row.target_agent_id,
    deliveryState,
    deliveryNote,
    pickedUpAt,
  };
}
