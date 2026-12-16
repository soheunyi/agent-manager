// A worker's verified assignment selects the parser. Never guess the
// provider from the screen or try another profile after a failed match.
export interface ResultProfile {
  readonly provider: string;
  readonly header: (line: string) => string | null;
  readonly composer: (line: string) => boolean;
  readonly above: (lines: readonly string[]) => boolean;
  readonly below: (lines: readonly string[]) => boolean;
}

// Boundaries are checked on a verified terminal read, never used to
// authorize a session or an input action. Unknown formats stay unconfirmed.
export function parseFramedReport(profile: ResultProfile, provider: string, id: string, tail: string) {
  if (provider !== profile.provider || !/^att_[a-f0-9]{32}$/.test(id)) return null;
  const lines = tail.replace(/\r\n/g, "\n").split("\n").map(line => line.trimEnd());
  const prefix = "AM-RESULT " + id + " ";
  let first = -1;
  for (const [i, line] of lines.entries()) {
    const header = profile.header(line);
    if (!header?.startsWith(prefix)) continue;
    if (first >= 0) return null;
    first = i;
  }
  if (first < 0) return null;
  const header = profile.header(lines[first]!);
  const status = header === prefix + "OK" ? "succeeded" : header === prefix + "FAILED" ? "failed" : null;
  const rest = lines.slice(first + 1);
  if (!status || rest.some(s => s.includes("AM-RESULT ") || /[\x00-\x08\x0b-\x1f\x7f]/.test(s))) return null;
  const end = rest.findIndex(s => s.trim() === "AM-END");
  if (end < 1) return null;
  const body = rest.slice(0, end);
  if (body.some(line => /^(?:[>›❯●•⏺└├│⎿]|AM-END)/.test(line.trimStart()))) return null;
  const result = body.join("\n").trim();
  if (!result || Buffer.byteLength(result) > 32000) return null;
  const footer = rest.slice(end + 1);
  if (footer.some(line => line.includes("AM-END"))) return null;
  const index = footer.findIndex(profile.composer);
  if (index < 0 || !profile.above(footer.slice(0, index)) || !profile.below(footer.slice(index + 1))) return null;
  return { status, result } as const;
}
