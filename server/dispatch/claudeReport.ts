import { parseFramedReport, type ResultProfile } from "./resultProfile.ts";

const duration = /^[✻✽✶✳✢]\s+\p{L}+ for \d+[smhd](?: \d+[smhd])*(?: · done \d{1,2}:\d{2}(?: [AP]M)?)?$/u;
const usage = /^(?:5h|7d) \d{1,3}%(?: · (?:5h|7d) \d{1,3}%)?$/;
const mode = /^[⏵⏸▶]{1,2} (?:auto mode on|bypass permissions on|accept edits on|plan mode on)(?: \(shift\+tab to cycle\))?(?: · ← \d+ agents?)?$/;
const divider = /^─{8,}$/;

// Each optional footer element may appear once, in screen order.
function ordered(lines: readonly string[], grammar: RegExp[]) {
  const content = lines.filter(Boolean).map(line => line.trimStart());
  let index = 0;
  for (const element of grammar) if (element.test(content[index] ?? "")) index++;
  return index === content.length;
}

const profile: ResultProfile = {
  provider: "claude",
  header: line => line.startsWith("⏺ ") ? line.slice(2) : null,
  composer: line => line.trimStart() === "❯",
  above: lines => ordered(lines, [duration, usage, divider]),
  below: lines => ordered(lines, [divider, usage, mode, /^\? for shortcuts$/]),
};

export const readClaudeReport = (provider: string, id: string, tail: string) =>
  parseFramedReport(profile, provider, id, tail);
