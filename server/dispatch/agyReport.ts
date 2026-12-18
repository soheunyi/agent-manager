// AGY uses a two-space response block. Its column-zero dot is a tool,
// never the response header. Call only after a verified terminal read.
// A prompt alone is insufficient evidence: it can contain an example.
const tokens = /^\d+(?:\.\d+)?k? in \| \d+(?:\.\d+)?k? out(?: \| \d+(?:\.\d+)?k? thinking)?$/i;
const collapsedTool = /^● [A-Za-z_][\w.:-]*\(.*\) \(ctrl\+o to expand\)$/;
const divider = /^─{8,}$/;
const footer = /^\? for shortcuts\s+(?:accept-edits|auto|plan|default) · Gemini (?:(?:4 )?(?:Hydrogen|Neon)|Helium) · (?:low|medium|high|xhigh|max)$/i;

export function readAgyReport(provider: string, id: string, tail: string) {
  if (provider !== "agy" || !/^att_[a-f0-9]{32}$/.test(id)) return null;
  const lines = tail.replace(/\r\n/g, "\n").split("\n").map(s => s.trimEnd());
  while (lines.length && !lines.at(-1)) lines.pop();
  if (!footer.test(lines.pop() ?? "") || !divider.test(lines.pop() ?? "") ||
      lines.pop() !== ">" || !divider.test(lines.pop() ?? "")) return null;
  while (lines.length && !lines.at(-1)) lines.pop();
  if (lines.pop() !== "  AM-END") return null;

  // Reject concatenated screens. A prompt can echo the complete template,
  // so only examine markers after the first verified response boundary
  // following the last prompt. A later tool cannot hide a second reply.
  if (lines.some(s => footer.test(s))) return null;
  const prompt = lines.findLastIndex(s => /^>(?: |$)/.test(s));
  const begin = lines.findIndex((s, i) => i > prompt && (tokens.test(s) || collapsedTool.test(s)));
  if (begin < 0) return null;
  const prefix = "  AM-RESULT " + id + " ";
  const header = lines.findIndex((s, i) => i > begin && s.startsWith("  AM-RESULT "));
  if (header < 0 || lines.slice(header + 1).some(s => s.startsWith("  AM-RESULT "))) return null;
  const status = lines[header] === prefix + "OK" ? "succeeded" :
    lines[header] === prefix + "FAILED" ? "failed" : null;
  if (!status) return null;
  let boundary = header - 1;
  while (boundary >= 0 && !lines[boundary]) boundary--;
  const prior = lines[boundary] ?? "";
  // A clipped transcript, expanded command output or indented prompt
  // continuation cannot establish where the assistant reply began.
  if (!tokens.test(prior) && !(boundary < header - 1 && collapsedTool.test(prior))) return null;
  const body = lines.slice(header + 1);
  if (body.some(s => s && (!s.startsWith("  ") || /[\x00-\x1f\x7f]/.test(s) ||
      /^(?:[●•⏺>›❯└├│⎿]|AM-END)/.test(s.trimStart()) || s.includes("AM-RESULT ")))) return null;
  const result = body.map(s => s.slice(2)).join("\n").trim();
  if (!result || Buffer.byteLength(result) > 32000) return null;
  return { status, result } as const;
}
