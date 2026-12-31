// Exact words only, no case folding. The Korean pair stays valid for challenges
// issued before the English notice.
const APPROVE = new Set(["approve", "승인"]);
const DENY = new Set(["decline", "거절"]);

// Codex logs text that Agent Manager types into a chat as the user's own,
// so a merge approval or refusal line must never be typed there.
export function isMergeAnswerLine(text: string): boolean {
  const line = /^(\S+) #\d+ [a-f0-9]{16}$/.exec(text.trim());
  return !!line && (APPROVE.has(line[1]!) || DENY.has(line[1]!));
}
