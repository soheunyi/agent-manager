// Parse only a terminal tail verified on both sides of the read. Recognizing a
// report grants neither permission to reuse the pane nor proof of its identity.
const prompt = /^(?:[>›❯]|›\s+Ask Codex to do anything)$/;
const divider = /^(?:[─━═╌┄]{2,}|-{8,})$/;
const duration = /^(?:[✻✽✶✳✢*]\s+\p{L}+|[▸▹•]?\s*Worked)\s+for\s+\d+[smhd](?:\s+\d+[smhd])*(?:\s+[•·]\s+(?:done\s+)?\d{1,2}:\d{2}(?:\s+[AP]M)?)?$/iu;
const shortcuts = /^(?:←\s+for agents(?:\s+·\s+\?\s+for shortcuts)?|\?\s+for shortcuts)$/;
const agy = /^(?:\?\s+for shortcuts\s+)?(?:accept-edits|auto|plan|default)\s+·\s+Gemini\s+\d[\d.]*(?:\s+(?:Hydrogen|Flash|Pro|Lite|Preview))*(?:\s+·\s+(?:low|medium|high|max))?$/i;
const usage = /^(?:5h|7d)\s+\d+%(?:\s*·\s*(?:5h|7d)\s+\d+%)*$/i;
const claude = /^[⏵⏸▶]{1,2}\s+(?:auto mode on|bypass permissions on|accept edits on|plan mode on)(?:\s+\(shift\+tab to cycle\))?(?:\s+·\s+←\s+\d+\s+agents?)?$/i;
const model = /^(?:gpt-[\w.-]+|o[1-9][\w.-]*|codex[\w.-]*)\s+(?:(?:low|medium|high|xhigh)\s+)?·\s+~?\/[^·>›❯●•⏺]+(?:·\s+[^·>›❯●•⏺]+)?$/i;

function footer(lines: string[]) {
  // A second prompt or a populated composer makes the tail ambiguous.
  let composer = false;
  let recap = false;
  for (const [i, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line || divider.test(line)) continue;
    if (prompt.test(line)) {
      if (composer) return false;
      composer = true;
      continue;
    }
    if (/^[>›❯]/.test(line)) return false;
    if (!composer && duration.test(line)) continue;
    if (!composer && !recap && /^↳\s+Recap:\s+\S/.test(line)) { recap = true; continue; }
    if (!composer && recap && /^\s{8,}[\p{L}\d]/u.test(raw)) continue;
    if (composer && model.test(line)) continue;
    // Codex can wrap the workspace title just above the shortcut hint.
    const previous = lines[i - 1]?.trim() ?? "";
    if (composer && /^\s{2,}[\w.-]{1,40}$/.test(raw) && model.test(previous) &&
        previous.split("·").length === 3 && /^←\s+for agents\s+·\s+\?\s+for shortcuts$/.test(lines[i + 1]?.trim() ?? "")) continue;
    if (usage.test(line) || claude.test(line) || shortcuts.test(line) || agy.test(line)) continue;
    return false;
  }
  return composer;
}

export function readLocalReport(id: string, tail: string) {
  if (!/^[\w-]+$/.test(id)) return null;
  const lines = tail.replace(/\r\n/g, "\n").trimEnd().split("\n");
  const start = lines.findLastIndex(line => /^\s*[●•⏺]\s+AM-RESULT /.test(line));
  if (start < 0) return null;
  const prefix = "AM-RESULT " + id + " ";
  if (lines.slice(0, start).some(line => line.trimEnd().endsWith(prefix + "OK") ||
      line.trimEnd().endsWith(prefix + "FAILED"))) return null;
  const header = lines[start]!.trim().replace(/^[●•⏺]\s+/, "");
  const status = header === prefix + "OK" ? "succeeded" : header === prefix + "FAILED" ? "failed" : null;
  const rest = lines.slice(start + 1);
  if (!status || rest.some(line => line.includes("AM-RESULT ") || /[\x00-\x08\x0b-\x1f\x7f]/.test(line))) return null;
  const end = rest.findIndex(line => line.trim() === "AM-END");
  if (end < 1 || !footer(rest.slice(end + 1))) return null;
  const body = rest.slice(0, end).map(line => line.trim());
  if (body.some(line => /^(?:[>›❯●•⏺]|AM-END)/.test(line))) return null;
  const result = body.join("\n").trim();
  if (!result || Buffer.byteLength(result) > 32000) return null;
  return { status, result } as const;
}
