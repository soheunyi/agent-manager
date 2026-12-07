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
