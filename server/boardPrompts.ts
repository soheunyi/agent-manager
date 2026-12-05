// Preset roles, one-time seat brief, blind history filter, and around-the-table prompt builders (step 1).

import {
  BOARD_PRESET_ROLES,
  BOARD_STANCES,
  type BoardMessageKind,
  type BoardMessageView,
  type BoardRoundView,
  type BoardSeatKind,
  type BoardSeatPreset,
  type BoardStance,
} from "../shared/types.ts";

export { BOARD_PRESET_ROLES, type BoardSeatPreset };

/** Final-text board message kinds that can be shared with advisors in prompts. */
const FINAL_MESSAGE_KINDS: ReadonlySet<BoardMessageKind> = new Set([
  "say",
  "around",
  "summary",
  "synthesis",
]);

const STANCE_LINE_RE = /(?:^|\n)\s*stance\s*:\s*(held|refined|changed)\s*\.?\s*$/i;

/** Looks up a preset seat role by lowercase handle or display label. */
export function getPresetRole(nameOrLabel: string): BoardSeatPreset | undefined {
  const norm = nameOrLabel.trim().toLowerCase();
  return BOARD_PRESET_ROLES.find(
    (p) => p.name === norm || p.label.toLowerCase() === norm,
  );
}

/** Extracts an explicit or trailing `Stance: held|refined|changed` value from reply text. */
export function parseReplyStance(
  text: string,
  explicit?: BoardStance | null,
): BoardStance | null {
  if (explicit && (BOARD_STANCES as readonly string[]).includes(explicit)) {
    return explicit;
  }
  const match = text.trimEnd().match(STANCE_LINE_RE);
  if (!match) return null;
  const parsed = match[1]!.toLowerCase();
  return (BOARD_STANCES as readonly string[]).includes(parsed)
    ? (parsed as BoardStance)
    : null;
}

export interface ReplyCommandInput {
  seatName: string;
  topicId?: string;
  requestId?: string;
}

export interface OutboxReplyInstructionInput {
  seatName: string;
  requestId: string;
  cwd?: string | null;
}

/** Returns `<cwd>/.agent-manager/board/outbox` (or `.agent-manager/board/outbox` when cwd is omitted). */
export function outboxDirPath(cwd?: string | null): string {
  const clean = cwd?.trim().replace(/\/+$/, "");
  return clean ? `${clean}/.agent-manager/board/outbox` : ".agent-manager/board/outbox";
}

/** Formats exact outbox file instructions (`<requestId>.md`) for direct `agy` or HTTP-fallback replies. */
export function buildBoardOutboxReplyInstructions(input: OutboxReplyInstructionInput): string {
  const dir = outboxDirPath(input.cwd);
  const filePath = `${dir}/${input.requestId}.md`;
  return [
    `Write a regular file (no symlinks; prefer writing \`.tmp-${input.requestId}.md\` then \`mv\` to \`${filePath}\`):`,
    "```markdown",
    `request: ${input.requestId}`,
    `seat: ${input.seatName}`,
    "stance: held",
    "",
    "<your final answer text>",
    "```",
    "- `stance:` is optional (`held`, `refined`, or `changed`); omit it if not responding to another advisor. Keep the blank line between headers and answer.",
  ].join("\n");
}

/**
 * Formats the shell command an advisor runs inside its herdr pane to post via `board reply`.
 * Follows the Agent Manager skill conventions (`localhost`, bearer token, Codex thread ID priority).
 */
export function buildBoardReplyCommand(input: ReplyCommandInput): string {
  const payloadFields = [
    "--arg actor \"$ME\"",
    `--arg seat ${JSON.stringify(input.seatName)}`,
    ...(input.topicId ? [`--arg topicId ${JSON.stringify(input.topicId)}`] : []),
    ...(input.requestId ? [`--arg requestId ${JSON.stringify(input.requestId)}`] : []),
    "--arg text \"$ANSWER\"",
  ];
  const jqObject = [
    "{actor:$actor, seat:$seat",
    input.topicId ? ", topicId:$topicId" : "",
    input.requestId ? ", requestId:$requestId" : "",
    ", text:$text}",
  ].join("");

  return [
    "```sh",
    "AM=\"http://localhost:${AM_PORT:-7777}\"",
    "AM_AUTH=\"Authorization: Bearer $(cat ~/.config/agent-manager/token)\"",
    "if [ -n \"$CODEX_THREAD_ID\" ]; then ME=\"codex-thread:$CODEX_THREAD_ID\"; else ME=\"$HERDR_PANE_ID\"; fi",
    "ANSWER='<your final answer text>'",
    `curl -sS -X POST "$AM/api/act/board/reply" -H "$AM_AUTH" -H "Content-Type: application/json" \\`,
    `  -d "$(jq -n ${payloadFields.join(" ")} '${jqObject}')"`,
    "```",
  ].join("\n");
}

export interface SeatBriefInput {
  seatName: string;
  seatLabel: string;
  roleText: string;
  kind: BoardSeatKind;
  workstreamId: string;
  workstreamName: string;
  peerSeats: readonly { name: string; label: string; roleText: string; kind: BoardSeatKind }[];
  cwd?: string | null;
}

/**
 * Builds the one-time startup brief sent when an advisor seat starts in a herdr pane.
 * Establishes role, workstream/idea-map pointer, read-only & reply rules, rebuttal guards,
 * private 1:1 side-chat rule, and @ask addressing.
 */
export function buildSeatBrief(input: SeatBriefInput): string {
  const peers =
    input.peerSeats.length > 0
      ? input.peerSeats
          .map((p) => `- @${p.name} (${p.label}, ${p.kind}): ${p.roleText}`)
          .join("\n")
      : "- (none yet)";

  const presetFallback = getPresetRole(input.seatName)?.roleText ?? "";
  const effectiveRole = input.roleText.trim() || presetFallback || "Provide independent advisory review.";
  const outboxDir = outboxDirPath(input.cwd);

  const deliveryRules =
    input.kind === "agy"
      ? [
          `- Explicit board reply: write every board answer directly to \`${outboxDir}/<requestId>.md\` (the exact filename and \`requestId\` are included in each board turn prompt; Antigravity does not call localhost HTTP). Use headers \`request: <requestId>\`, \`seat: ${input.seatName}\`, optional \`stance: held|refined|changed\`, a blank line, then your final answer. If your turn ends without posting, the board marks your turn as "no answer".`,
          "- Final answers only: other advisors only ever see your posted final answer, never your tool calls or internal reasoning.",
          `- Private 1:1 chats: if the user chats with you directly in this pane outside a board round, keep it private. Only when the user explicitly asks, post a summary by writing \`${outboxDir}/summary-<topicId>-<ts>.md\` with headers \`topic: <topicId>\`, \`seat: ${input.seatName}\`, a blank line, then the summary.`,
          "- Do not attempt `curl` to `localhost:7777`; write only regular files (no symlinks) inside the outbox directory above.",
        ]
      : [
          `- Explicit board reply: every board answer MUST be posted via \`POST /api/act/board/reply\` (the exact command and \`requestId\` are included in each board turn prompt). Fallback ONLY if localhost HTTP is unreachable or blocked: write \`${outboxDir}/<requestId>.md\` with headers \`request: <requestId>\`, \`seat: ${input.seatName}\`, optional \`stance: held|refined|changed\`, a blank line, then your answer. If your turn ends without posting, the board marks your turn as "no answer".`,
          "- Final answers only: other advisors only ever see your posted final answer, never your tool calls or internal reasoning.",
          `- Private 1:1 chats: if the user chats with you directly in this pane outside a board round, keep it private. Only post a summary (\`POST /api/act/board/summary\`, or file fallback \`${outboxDir}/summary-<topicId>-<ts>.md\` with headers \`topic: <topicId>\`, \`seat: ${input.seatName}\`, a blank line, then the summary) when the user explicitly asks.`,
          "- Sandbox note: use `localhost` (not `127.0.0.1`); if your sandbox blocks `localhost:7777`, re-run outside the sandbox with `--noproxy localhost` only after user approval, or use the outbox file fallback.",
        ];

  return [
    `You are "${input.seatLabel}" (@${input.seatName}, running on ${input.kind}), an advisor on the Advisory Board for workstream "${input.workstreamName}" (id: ${input.workstreamId}).`,
    "",
    "Your role:",
    effectiveRole,
    "",
    "Other seats on this board:",
    peers,
    "",
    "Powers and rules:",
    `- Read only: you may inspect code, papers, the web, the workstream's idea map (\`GET /api/snapshot\` or \`GET /api/act/board/context\`), and run read-only checks. Do not edit code or project files, run mutating scripts, or spawn workers; the ONLY writable directory is \`${outboxDir}/\` for board outbox files.`,
    "- Idea proposals: you may propose a new idea for the workstream's idea map (pending the user's approval, always include a concise reason).",
    ...deliveryRules,
    "",
    "Rebuttal & stance guards:",
    "- Hold your position unless another advisor brings a new fact, measurement, or argument. If you update your view, explicitly state what changed your mind.",
    "- Whenever your reply responds to another advisor, include `stance` (`\"held\"`, `\"refined\"`, or `\"changed\"`) in the payload/headers or end your text with `Stance: held`, `Stance: refined`, or `Stance: changed`.",
    "- To direct a question to another advisor, mention `@<seat-name>` (for example `@skeptic`).",
    "",
    "Acknowledge this brief concisely in your pane and wait for the first board turn prompt (do not post to `board reply` yet).",
  ].join("\n");
}

export interface BlindHistoryItem {
  id: string;
  speaker: string;
  speakerType: "user" | "seat";
  text: string;
  kind: BoardMessageKind;
  stance: BoardStance | null;
  createdAt: number;
}

export interface SelectBlindHistoryOptions {
  topicId: string;
  roundId: string;
  seatId: string;
  /** In-memory cursor of the last message ID actually delivered in a prior prompt to this seat on this topic. */
  deliveredMessageId?: string | null;
  /** Persistent cursor from DB (`seat.last_seen_message_id`), used when no in-memory cursor exists. */
  lastSeenMessageId?: string | null;
  /** Topic rounds (needed on cold fallback so peer replies posted before self's reply in an around round aren't skipped). */
  rounds?: readonly BoardRoundView[];
  /** Explicit message IDs to omit (e.g. the trigger user message rendered separately). */
  excludeMessageIds?: readonly string[];
  limit?: number;
}

export interface BlindHistorySelection {
  items: BlindHistoryItem[];
  latestMessageId: string | null;
  /** Last non-current-round, non-excluded message scanned (for advancing delivery cursor past skipped no-answer entries). */
  cursorMessageId: string | null;
}

/**
 * Selects unseen prior final-text messages for a seat entering a blind around-the-table turn.
 * Strictly excludes current-round peers (`m.roundId === roundId`), system/no-answer entries,
 * thoughts/reasoning, and already-delivered messages.
 */
export function selectBlindTurnHistory(
  messages: readonly BoardMessageView[],
  opts: SelectBlindHistoryOptions,
): BlindHistorySelection {
  const topicMsgs = messages.filter((m) => m.topicId === opts.topicId);
  const excludeIds = new Set(opts.excludeMessageIds ?? []);

  let startIndex = 0;
  if (opts.deliveredMessageId) {
    const idx = topicMsgs.findIndex((m) => m.id === opts.deliveredMessageId);
    if (idx >= 0) startIndex = idx + 1;
  } else if (opts.lastSeenMessageId) {
    const idx = topicMsgs.findIndex((m) => m.id === opts.lastSeenMessageId);
    if (idx >= 0) {
      const anchor = topicMsgs[idx]!;
      const anchorRound = anchor.roundId
        ? opts.rounds?.find((r) => r.id === anchor.roundId)
        : undefined;
      // In a blind around round, peers may post earlier in row order than this seat's own reply;
      // start from the beginning of that round (skipping this seat's own anchor message) so peer replies aren't lost.
      if (anchor.roundId && (!anchorRound || anchorRound.mode === "around")) {
        const roundStart = topicMsgs.findIndex((m) => m.roundId === anchor.roundId);
        startIndex = roundStart >= 0 ? roundStart : idx + 1;
        if (anchor.seatId === opts.seatId) excludeIds.add(anchor.id);
      } else {
        startIndex = idx + 1;
      }
    }
  }

  const candidate = topicMsgs.slice(startIndex);
  const filtered: BlindHistoryItem[] = [];
  let cursorMessageId: string | null = null;
  for (const m of candidate) {
    if (m.roundId === opts.roundId) continue;
    if (excludeIds.has(m.id)) continue;
    cursorMessageId = m.id;
    if (m.speakerType === "system") continue;
    if (!FINAL_MESSAGE_KINDS.has(m.kind)) continue;
    const cleanText = m.text.trim();
    if (!cleanText) continue;
    const speaker =
      m.speakerType === "user"
        ? "user"
        : m.seatName
          ? `@${m.seatName}`
          : m.seatLabel ?? "advisor";
    filtered.push({
      id: m.id,
      speaker,
      speakerType: m.speakerType,
      text: cleanText,
      kind: m.kind,
      stance: m.stance,
      createdAt: m.createdAt,
    });
  }

  const limit = opts.limit ?? 40;
  const bounded = limit > 0 && filtered.length > limit ? filtered.slice(-limit) : filtered;
  return {
    items: bounded,
    latestMessageId: bounded.at(-1)?.id ?? null,
    cursorMessageId,
  };
}

export interface BlindTurnPromptInput {
  seatName: string;
  seatLabel: string;
  topicId: string;
  topicTitle: string;
  roundId: string;
  requestId: string;
  /** Final-text history prior to this round, strictly excluding current-round peers. */
  recentMessages: readonly BlindHistoryItem[];
  /** The user prompt that triggered this blind around-the-table round. */
  userPrompt: string;
  /** Advisor kind; determines whether outbox file is primary (`agy`) or HTTP + fallback (`claude`/`codex`). */
  kind?: BoardSeatKind;
  /** Workstream workspace directory used to render the exact outbox path. */
  cwd?: string | null;
}

/**
 * Builds the blind around-the-table turn prompt for one seat.
 * Includes topic title, unseen final-text messages from earlier rounds/turns only,
 * and the exact `board reply` / outbox submission instructions for `requestId`.
 */
export function buildBlindTurnPrompt(input: BlindTurnPromptInput): string {
  const historyLines =
    input.recentMessages.length > 0
      ? input.recentMessages.map((m) => {
          const stanceTag = m.stance ? ` [stance: ${m.stance}]` : "";
          return `[${m.speaker}${stanceTag}]: ${m.text}`;
        })
      : ["(No new board messages since your last turn on this topic.)"];

  const outboxDir = outboxDirPath(input.cwd);
  const outboxBlock = buildBoardOutboxReplyInstructions({
    seatName: input.seatName,
    requestId: input.requestId,
    cwd: input.cwd,
  });

  const submitLines =
    input.kind === "agy"
      ? [
          `- Post your answer by writing the outbox file directly (Antigravity writes \`${outboxDir}/${input.requestId}.md\` instead of HTTP):`,
          outboxBlock,
        ]
      : input.kind === "claude" || input.kind === "codex"
        ? [
            "- Post your answer with `board reply` via HTTP before finishing your turn:",
            buildBoardReplyCommand({
              seatName: input.seatName,
              topicId: input.topicId,
              requestId: input.requestId,
            }),
            "- File fallback ONLY if localhost HTTP fails or is blocked:",
            outboxBlock,
          ]
        : [
            "- Post your answer via HTTP `board reply` (Claude/Codex):",
            buildBoardReplyCommand({
              seatName: input.seatName,
              topicId: input.topicId,
              requestId: input.requestId,
            }),
            "- If you are `agy` (write outbox directly) or if HTTP fails/is blocked (Claude/Codex fallback), write the outbox file:",
            outboxBlock,
          ];

  return [
    `[Advisory Board — Blind Around-the-Table Round]`,
    `Topic: ${input.topicTitle} (id: ${input.topicId})`,
    `Seat: ${input.seatLabel} (@${input.seatName})`,
    `Round ID: ${input.roundId}`,
    `Request ID: ${input.requestId}`,
    "",
    "New messages since your last turn (final answers only; current-round peer answers are withheld):",
    ...historyLines,
    "",
    "User prompt for this round:",
    input.userPrompt.trim(),
    "",
    "Instructions:",
    "- Answer blind and independently from your role's perspective. Do not read, wait for, or coordinate with other seats on this round.",
    `- Read only except outbox: do not edit files or run mutating commands; only \`${outboxDir}/\` may be written for your board submission.`,
    "- Include only your final answer text in `text` (never tool logs or scratch reasoning).",
    ...submitLines,
  ].join("\n");
}
