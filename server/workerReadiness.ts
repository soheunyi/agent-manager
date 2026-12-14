// Safe reuse of an idle worker pane (issues #123 and #124).
//
// Herdr owns worker status: its `idle`/`done` status and `interactive_ready` flag are the primary
// signals. This module only adds the point-of-action protections that Herdr does not report:
// an unsent draft in the input box and background work that an exit would stop.
// Eligibility never depends on extracting the worker's final reply or on its punctuation.

import { composerLooksEmpty, isComposerChromeLine } from "./health.ts";

export type PaneRejectionCode =
  | "not_idle"
  | "not_interactive"
  | "background_work"
  | "draft"
  | "unreadable_input";

export interface PaneRejection {
  code: PaneRejectionCode;
  /** One line for the coordinator: why this pane was not reused. */
  detail: string;
}

export type ComposerState = "empty" | "suggestion" | "draft" | "unreadable";

const PROMPT_LINE_RE = /^\s*[>›❯](?:\s|$)/;
// Footer counters for work that continues after the foreground turn ends:
// Claude Code "· 1 shell", Antigravity "· 2 tasks", Codex "1 background terminal running".
const BACKGROUND_RE =
  /(?:^\s*|[·•|]\s*)([1-9]\d*\s+(?:shells?|bash(?:es)?|tasks?|jobs?|background\s+(?:terminals?|tasks?|shells?|jobs?|processes|agents?)))\b/i;

// eslint-disable-next-line no-control-regex
const CSI_RE = /\x1b\[([0-9;?]*)([A-Za-z])/g;
// eslint-disable-next-line no-control-regex
const OTHER_ESC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>]/g;

export function stripAnsi(text: string): string {
  return text.replace(OTHER_ESC_RE, "").replace(CSI_RE, "");
}

function grayRgb(r: number, g: number, b: number): boolean {
  return Math.max(r, g, b) - Math.min(r, g, b) <= 16 && Math.max(r, g, b) <= 170;
}

/**
 * Splits one ANSI line into visible characters with a "ghost" flag: dim (SGR 2) or gray
 * foreground. CLIs draw prompt suggestions and placeholders this way; typed text is not.
 */
function ghostCells(line: string): { ch: string; ghost: boolean }[] {
  const out: { ch: string; ghost: boolean }[] = [];
  let dim = false;
  let gray = false;
  let last = 0;
  const text = line.replace(OTHER_ESC_RE, "");
  const push = (chunk: string) => {
    for (const ch of chunk) out.push({ ch, ghost: dim || gray });
  };
  for (const m of text.matchAll(CSI_RE)) {
    push(text.slice(last, m.index));
    last = m.index! + m[0].length;
    if (m[2] !== "m") continue;
    const params = (m[1] || "0").split(";").map(p => Number(p || "0"));
    for (let i = 0; i < params.length; i++) {
      const p = params[i]!;
      if (p === 0) { dim = false; gray = false; }
      else if (p === 2) dim = true;
      else if (p === 22) dim = false;
      else if (p === 39) gray = false;
      else if (p === 90) gray = true;
      else if ((p >= 30 && p <= 37) || (p >= 91 && p <= 97)) gray = false;
      else if (p === 38 && params[i + 1] === 5) {
        const n = params[i + 2] ?? -1;
        gray = n === 8 || (n >= 232 && n <= 250);
        i += 2;
      } else if (p === 38 && params[i + 1] === 2) {
        gray = grayRgb(params[i + 2] ?? 0, params[i + 3] ?? 0, params[i + 4] ?? 0);
        i += 4;
      } else if ((p === 48 && params[i + 1] === 5)) i += 2;
      else if ((p === 48 && params[i + 1] === 2)) i += 4;
    }
  }
  push(text.slice(last));
  return out;
}

function allGhost(cells: readonly { ch: string; ghost: boolean }[]): boolean {
  return cells.every(c => !c.ch.trim() || c.ghost);
}

/**
 * State of the input box on the visible screen. Without ANSI styling, any text in the box counts
 * as a draft, because plain text cannot tell a typed draft from a suggestion.
 */
export function composerState(screen: string, ansiScreen?: string | null): ComposerState {
  const plain = ansiScreen ? stripAnsi(ansiScreen) : screen;
  if (composerLooksEmpty(plain)) return "empty";
  const plainLines = plain.replace(/\r/g, "").trimEnd().split("\n");
  const prompt = plainLines.findLastIndex(line => PROMPT_LINE_RE.test(line));
  if (prompt < 0) return "unreadable";
  if (!ansiScreen) return "draft";
  const ansiLines = ansiScreen.replace(/\r/g, "").trimEnd().split("\n");
  if (ansiLines.length !== plainLines.length) return "draft";
  const promptCells = ghostCells(ansiLines[prompt]!);
  const glyph = promptCells.findIndex(c => /[>›❯]/.test(c.ch));
  if (glyph < 0 || !allGhost(promptCells.slice(glyph + 1))) return "draft";
  for (let i = prompt + 1; i < plainLines.length; i++) {
    const line = plainLines[i]!;
    if (!line.trim()) continue;
    if (isComposerChromeLine(line)) break;
    if (!allGhost(ghostCells(ansiLines[i]!))) return "draft";
  }
  return "suggestion";
}

/** Background work counter shown under the input box (for example "1 shell"), or null. */
export function backgroundWork(screen: string): string | null {
  const lines = stripAnsi(screen).replace(/\r/g, "").trimEnd().split("\n");
  const prompt = lines.findLastIndex(line => PROMPT_LINE_RE.test(line));
  const region = prompt >= 0 ? lines.slice(prompt + 1) : lines.slice(-4);
  for (const line of region) {
    const m = line.match(BACKGROUND_RE);
    if (m) return m[1]!.replace(/\s+/g, " ");
  }
  return null;
}

export interface PaneReadinessInput {
  pane: string;
  /** Herdr agent status. */
  status: string | null | undefined;
  /** Herdr `interactive_ready` (false while launching or not at its prompt). */
  interactiveReady: boolean | null | undefined;
  /** Plain visible screen. */
  screen: string;
  /** Same screen with ANSI styling, when available. */
  ansiScreen?: string | null;
}

/** Null when the pane can take a new session or prompt now; otherwise the specific reason it cannot. */
export function assessIdleWorker(input: PaneReadinessInput): PaneRejection | null {
  const { pane } = input;
  if (input.status !== "idle" && input.status !== "done") {
    return { code: "not_idle", detail: `pane ${pane} is ${input.status ?? "unknown"} in Herdr` };
  }
  if (input.interactiveReady === false) {
    return { code: "not_interactive", detail: `pane ${pane} is not interactive_ready in Herdr` };
  }
  const screen = input.ansiScreen ?? input.screen;
  const background = backgroundWork(screen);
  if (background) {
    return { code: "background_work", detail: `pane ${pane} still runs background work (${background}); an exit would stop it` };
  }
  const composer = composerState(input.screen, input.ansiScreen);
  if (composer === "draft") {
    return { code: "draft", detail: `pane ${pane} has unsent text in its input box` };
  }
  if (composer === "unreadable") {
    return { code: "unreadable_input", detail: `pane ${pane} shows no input box; it may be in a dialog or menu` };
  }
  return null;
}
