// Server-only escalation for the opted-in local workstream. Never an HTTP
// actor selector. A notice is a request for human or Main judgment, and
// conveys no release, approval, merge or deployment authority.
import type { DatabaseSync } from "node:sqlite";
import { wakeAfterQueue, type ActionContext } from "./actions.ts";
import { locationOf } from "./snapshot.ts";

export type ExceptionItem =
  | { kind: "blocked" | "uncertain-execution" | "uncertain-delivery" | "worker-unavailable"; id: string }
  | { kind: "review-dispute" | "merge-request" | "deployment-request"; pr: number; head: string }
  // The server's own question to the user, with the exact answer lines. One for each code.
  | { kind: "merge-approval"; pr: number; nonce: string; text: string };

const labels: Record<Exclude<ExceptionItem["kind"], "merge-approval">, string> = {
  blocked: "A worker is waiting for a user decision. Check the original request before continuing.",
  "uncertain-execution": "Worker execution is unconfirmed. Reconcile the attempt before dispatching again.",
  "uncertain-delivery": "Delivery is unconfirmed. Check the recipient before resending.",
  "worker-unavailable": "Worker dispatch is blocked. Check the queue and any unsent draft before retrying.",
  "review-dispute": "Independent reviews disagree. Check the findings and current review holds.",
  "merge-request": "An Idea requested a merge. Verify the current head, review, approvals and integration checks.",
  "deployment-request": "An Idea requested deployment. Check approval, active work, backup and rollback.",
};

function reference(item: ExceptionItem) {
  switch (item.kind) {
    case "review-dispute": case "merge-request": case "deployment-request":
      if (Number.isSafeInteger(item.pr) && item.pr > 0 && typeof item.head === "string" &&
          /^[a-f0-9]{40}$/.test(item.head)) return "#" + item.pr + " " + item.head;
      break;
    case "merge-approval":
      if (Number.isSafeInteger(item.pr) && item.pr > 0 && /^[a-f0-9]{16}$/.test(item.nonce)) return "#" + item.pr + " " + item.nonce;
      break;
    case "blocked": case "uncertain-execution": case "uncertain-delivery": case "worker-unavailable":
      if (typeof item.id === "string" && /^[A-Za-z0-9._:-]{1,160}$/.test(item.id)) return item.id;
  }
  throw Error("Invalid exception reference");
}

// Installed explicitly on a disposable or approved local profile only.
// Record the message and its once-only key in the same registry transaction.
export function initializeMainExceptions(db: DatabaseSync) {
  db.exec(`CREATE TABLE main_exceptions(
    workstream TEXT NOT NULL, kind TEXT NOT NULL, item TEXT NOT NULL,
    message INTEGER NOT NULL UNIQUE, recipient TEXT NOT NULL,
    PRIMARY KEY(workstream, kind, item)) STRICT`);
}

interface Scope {
  workstream: string;
  // Recheck local trial authority and the exact primary Main app identity.
  permits(workstream: string, agent: string, threadId: string): boolean;
}

export async function mainException(ctx: ActionContext, scope: Scope, item: ExceptionItem) {
  const { registry } = ctx;
  const db = registry.getDatabase();
  const { workstream } = scope;
  const ref = reference(item);
  const { kind } = item;
  const recipient = registry.getWorkstream(workstream)?.main_agent_id;
  const matches = ctx.agents.filter(a => a.id === recipient);
  const to = matches[0];
  if (!recipient || matches.length !== 1 || !to?.app || to.stopped) return { status: "held" } as const;
  const location = locationOf(to);
  const thread = to.app.id;
  const source = to.source;
  if (!thread || location.kind !== "app" || location.source !== source ||
      !["codex-app","claude-app","agy-app"].includes(source)) return { status: "held" } as const;
  function current() {
    return !!recipient && scope.permits(workstream, recipient, thread) &&
      !!db.prepare(`SELECT 1 FROM workstreams w JOIN agents a ON w.main_agent_id=a.id
        WHERE w.id=? AND a.id=? AND a.source=? AND a.external_id=? AND a.ended_at IS NULL`)
        .get(workstream, recipient, source, thread);
  }

  const now = ctx.now();
  db.exec("BEGIN IMMEDIATE");
  const message = (() => {
    try {
      if (!current()) { db.exec("ROLLBACK"); return { status: "held" } as const; }
      const prior = db.prepare("SELECT recipient,message FROM main_exceptions WHERE workstream=? AND kind=? AND item=?")
        .get(workstream, kind, ref);
      if (prior) {
        const row = registry.message(Number(prior.message));
        db.exec("COMMIT");
        // Recorded means persisted once, not read. A Main switch affects
        // future items only. Never replay or transfer the prior inbox.
        return row && row.to_agent_id === prior.recipient
          ? { status: "recorded", id: row.id } as const : { status: "held" } as const;
      }
      const row = registry.logMessage({ from_agent_id: null, to_agent_id: recipient, via: "am",
        text: "[Agent Manager] " + (item.kind === "merge-approval" ? item.text : labels[item.kind] + " " + ref), sent_at: now, outcome: "queued", error: null });
      db.prepare("INSERT INTO main_exceptions VALUES(?,?,?,?,?)").run(workstream, kind, ref, row.id, recipient);
      db.exec("COMMIT");
      return row;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  })();
  if ("status" in message) return message;
  // The inbox copy survives a lost wake or process exit. Never automatically
  // wake twice. In particular a queued pointer is not a read receipt.
  const guard = (id: string) => {
    if (id !== thread || !current()) throw Error("Main changed");
  };
  const wake = await wakeAfterQueue({ ...ctx,
    queueCodexNotice: ctx.queueCodexNotice && ((id, n) => { guard(id); return ctx.queueCodexNotice!(id, n); }),
    sendClaudeNotice: ctx.sendClaudeNotice && ((id, cli, n) => { guard(id); return ctx.sendClaudeNotice!(id, cli, n); }),
    sendAgyNotice: ctx.sendAgyNotice && ((id, n) => { guard(id); return ctx.sendAgyNotice!(id, n); }),
  }, to, message);
  return { status: "recorded", id: message.id, wake: wake.claudeNotice ?? wake.codexNotice ?? wake.agyNotice ??
    (wake.wakeCoalescedWith ? "coalesced" : "inbox") } as const;
}
