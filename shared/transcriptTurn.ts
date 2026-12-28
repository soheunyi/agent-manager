const IGNORED_PREFIXES = [
  "<environment_context>",
  "<local-command",
  "<command-name>",
  "<system-reminder",
  "<cross-session",
  "<INSTRUCTIONS>",
  "<user_instructions>",
  "[Agent Manager]",
  "[agent-manager]",
  "Another Claude session",
];

export function isIgnoredTranscriptText(body: string): boolean {
  const trimmed = body.trimStart();
  if (!trimmed) return true;
  for (const prefix of IGNORED_PREFIXES) {
    if (trimmed.startsWith(prefix)) return true;
  }
  return false;
}

// A missing completion record must eventually stop lighting the working dot.
const MAX_UNANSWERED_TURN_MS = 30 * 60_000;

export function isFreshTurnStart(at: number, now: number): boolean {
  return at > 0 && at <= now && now - at < MAX_UNANSWERED_TURN_MS;
}

/** Where a chat's latest turn stands, by the records that the app wrote. */
export interface TurnMark {
  /** "prompt" is a message without any work after it yet. */
  state: "prompt" | "open" | "asking" | "closed";
  /** Time of the last record that shows it. */
  at: number;
  /** The tool call that asks the user. Another tool's result does not answer it. */
  ask?: string;
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
const parts = (v: unknown): Rec[] => (Array.isArray(v) ? v.map(rec) : []);

/** Tools that do nothing but wait for the user. A permission prompt leaves no record, so it cannot be told from a long call. */
const ASKING = new Set(["AskUserQuestion", "ExitPlanMode", "request_user_input"]);
const INTERRUPTED = /^\s*\[Request interrupted by user(?: for tool use)?\]\s*$/;
const CLOSING = new Set(["end_turn", "stop_sequence", "max_tokens", "refusal"]);

/** The turn after one more record. Undefined until a record says where it stands. */
export function nextTurn(turn: TurnMark | undefined, provider: "codex" | "claude", record: Rec, at: number): TurnMark | undefined {
  return provider === "codex" ? nextCodexTurn(turn, record, at) : nextClaudeTurn(turn, record, at);
}

function answered(turn: TurnMark | undefined, call: unknown, at: number): TurnMark | undefined {
  return turn?.state === "asking" && turn.ask !== call ? { ...turn, at } : { state: "open", at };
}

function nextCodexTurn(turn: TurnMark | undefined, record: Rec, at: number): TurnMark | undefined {
  const payload = rec(record.payload);
  if (record.type === "event_msg") {
    if (payload.type === "task_started") return { state: "open", at };
    if (["task_complete", "turn_aborted", "error"].includes(String(payload.type))) return turn && { state: "closed", at };
  }
  // Only the start of a task opens a turn: Codex also writes records between turns. Old rollouts have no such start.
  if (!turn || turn.state === "closed") return turn;
  if (record.type === "response_item") {
    if (payload.type === "function_call" && ASKING.has(String(payload.name))) return { state: "asking", at, ask: String(payload.call_id) };
    if (payload.type === "function_call_output") return answered(turn, payload.call_id, at);
  }
  return { ...turn, at };
}

function nextClaudeTurn(turn: TurnMark | undefined, record: Rec, at: number): TurnMark | undefined {
  if (record.isSidechain === true || record.isMeta === true || record.isCompactSummary === true) return turn;
  const message = rec(record.message);
  const content = parts(message.content);
  if (record.type === "assistant") {
    if (record.isApiErrorMessage === true || CLOSING.has(String(message.stop_reason))) return { state: "closed", at };
    const ask = content.find((c) => c.type === "tool_use" && ASKING.has(String(c.name)));
    if (ask) return { state: "asking", at, ask: String(ask.id) };
    // Without a stop reason, text alone is how a reply ends, and a thought or a tool call is not.
    if (message.stop_reason || content.some((c) => c.type === "tool_use" || c.type === "thinking")) {
      return turn?.state === "asking" ? { ...turn, at } : { state: "open", at };
    }
    return content.length > 0 ? { state: "closed", at } : turn;
  }
  if (record.type !== "user") return turn;
  const result = content.find((c) => c.type === "tool_result");
  if (result) return answered(turn, result.tool_use_id, at);
  const text = typeof message.content === "string" ? message.content : content.map((c) => (typeof c.text === "string" ? c.text : "")).join("\n");
  if (INTERRUPTED.test(text)) return { state: "closed", at };
  // A notice can be written without starting a turn. The work that follows it opens one.
  if (isIgnoredTranscriptText(text) || /^\s*<(?:task-notification|bash-)/.test(text)) return turn;
  return turn?.state === "open" || turn?.state === "asking" ? { state: "open", at } : { state: "prompt", at };
}
