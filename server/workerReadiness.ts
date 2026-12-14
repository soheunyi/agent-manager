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
  | "unreadable_input"
  | "agent_unreadable"
  | "waiting_messages";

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
  /(?:^\s*|[·•|]\s*)([1-9]\d*\s+(?:shells?|bash(?:es)?|tasks?|jobs?|background\s+(?:terminals?|tasks?|shells?|jobs?|process(?:es)?|agents?)))\b/i;

// eslint-disable-next-line no-control-regex
// Parameters may use ";" or ":" (ITU T.416 sub-parameters, for example "38:5:245" or "38:2::r:g:b").
const CSI_RE = /\x1b\[([0-9;:?]*)([A-Za-z])/g;
// eslint-disable-next-line no-control-regex
const OTHER_ESC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>]/g;

export function stripAnsi(text: string): string {
  return text.replace(OTHER_ESC_RE, "").replace(CSI_RE, "");
}

// Mid grays only: black and near-black text (for example on a light theme) counts as typed text.
const GRAY_MIN = 64;
const GRAY_MAX = 170;

function grayRgb(r: number, g: number, b: number): boolean {
  const hi = Math.max(r, g, b);
  return hi - Math.min(r, g, b) <= 16 && hi >= GRAY_MIN && hi <= GRAY_MAX;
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
    const groups = (m[1] || "0").split(";");
    for (let i = 0; i < groups.length; i++) {
      const sub = groups[i]!.split(":").map(p => (p === "" ? NaN : Number(p)));
      const p = Number.isNaN(sub[0]!) ? 0 : sub[0]!;
      if (sub.length > 1) {
        // Colon form: one group holds the whole color ("38:5:n", "38:2:r:g:b" or "38:2:cs:r:g:b").
        // Other colon groups (background "48:...", underline style "4:3") do not change ghost state.
        if (p === 38) gray = colonColorIsGray(sub);
        continue;
      }
      if (p === 0) { dim = false; gray = false; }
      else if (p === 2) dim = true;
      else if (p === 22) dim = false;
      else if (p === 39) gray = false;
      else if (p === 90) gray = true;
      else if ((p >= 30 && p <= 37) || (p >= 91 && p <= 97)) gray = false;
      else if (p === 38 && groups[i + 1] === "5") {
        const n = Number(groups[i + 2] ?? -1);
        gray = gray256(n);
        i += 2;
      } else if (p === 38 && groups[i + 1] === "2") {
        // A truncated color (missing or empty components) is not gray: the text stays a draft.
        const rgb = groups.slice(i + 2, i + 5).map(v => (v === "" ? NaN : Number(v)));
        gray = rgb.length === 3 && rgb.every(v => Number.isFinite(v)) && grayRgb(rgb[0]!, rgb[1]!, rgb[2]!);
        i += 4;
      } else if ((p === 48 || p === 58) && groups[i + 1] === "5") i += 2; // background, underline color
      else if ((p === 48 || p === 58) && groups[i + 1] === "2") i += 4;
    }
  }
  push(text.slice(last));
  return out;
}

function gray256(n: number): boolean {
  // Grayscale ramp 232-255 is 8 + 10 * (n - 232); keep the same mid-gray band as grayRgb.
  return n === 8 || (n >= 232 && n <= 255 && grayRgb(8 + 10 * (n - 232), 8 + 10 * (n - 232), 8 + 10 * (n - 232)));
}

/** Colon-delimited foreground color. Unknown forms count as not gray, so the text stays a draft. */
function colonColorIsGray(sub: readonly number[]): boolean {
  if (sub[1] === 5) return gray256(sub[2] ?? -1);
  if (sub[1] === 2) {
    // "38:2:r:g:b" (common) or "38:2:colorspace:r:g:b" (T.416, colorspace often empty).
    const rgb = sub.length >= 6 ? sub.slice(3, 6) : sub.slice(2, 5);
    if (rgb.length < 3 || rgb.some(v => Number.isNaN(v))) return false;
    return grayRgb(rgb[0]!, rgb[1]!, rgb[2]!);
  }
  return false;
}

function allGhost(cells: readonly { ch: string; ghost: boolean }[]): boolean {
  return cells.every(c => !c.ch.trim() || c.ghost);
}

/**
 * State of the input box on the visible screen. Without ANSI styling, any text in the box counts
 * as a draft, because plain text cannot tell a typed draft from a suggestion.
 */
export function composerState(screen: string, ansiScreen?: string | null): ComposerState {
  // Derive the plain lines from the ANSI lines one for one, so both stay aligned even when a
  // trailing line holds only escape codes (for example a final "\x1b[0m").
  const ansiLines = ansiScreen ? ansiScreen.replace(/\r/g, "").split("\n") : null;
  const plainLines = ansiLines ? ansiLines.map(stripAnsi) : screen.replace(/\r/g, "").split("\n");
  while (plainLines.length > 0 && !plainLines[plainLines.length - 1]!.trim()) {
    plainLines.pop();
    ansiLines?.pop();
  }
  if (composerLooksEmpty(plainLines.join("\n"))) return "empty";
  const prompt = plainLines.findLastIndex(line => PROMPT_LINE_RE.test(line));
  if (prompt < 0) return "unreadable";
  if (!ansiLines) return "draft";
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

/**
 * Plain text of the input box on the visible screen: the prompt line and its continuation lines,
 * without the chrome below. Null when the screen shows no input box.
 */
export function composerInputLines(screen: string): string[] | null {
  const lines = stripAnsi(screen).replace(/\r/g, "").trimEnd().split("\n");
  const prompt = lines.findLastIndex(line => PROMPT_LINE_RE.test(line));
  if (prompt < 0) return null;
  const out = [lines[prompt]!.trimEnd()];
  for (let i = prompt + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (isComposerChromeLine(line)) break;
    out.push(line.trimEnd());
  }
  return out;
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
