import { parseFramedReport, type ResultProfile } from "./resultProfile.ts";

const duration = /^(?:[▸▹•]\s+)?Worked for \d+[smhd](?: \d+[smhd])*(?: • \d{1,2}:\d{2}(?: [AP]M)?)?$/;
const model = /^(?:gpt-[\w.-]+|o[1-9][\w.-]*|codex[\w.-]*)\s+(?:(?:low|medium|high|xhigh)\s+)?·\s+~?\/[^·>›❯●•⏺]+(?:·\s+[^·>›❯●•⏺]+)?$/i;
const hints = /^(?:← for agents(?: · \? for shortcuts)?|\? for shortcuts)$/;
const profile: ResultProfile = {
  provider: "codex",
  header: line => line.startsWith("• ") ? line.slice(2) : null,
  composer: line => /^›(?: Ask Codex to do anything)?$/.test(line.trimStart()),
  above(lines) {
    let i = 0;
    const blanks = () => { while (i < lines.length && !lines[i]) i++; };
    blanks();
    if (duration.test(lines[i]?.trimStart() ?? "")) i++;
    blanks();
    if (/^↳ Recap: \S/.test(lines[i]?.trimStart() ?? "")) {
      i++;
      // A continuation must be adjacent to the recap and indented.
      while (i < lines.length && /^ {8,}\S/.test(lines[i]!)) {
        const text = lines[i]!.trimStart();
        if (/^(?:[>›❯●•⏺↳✻✽✶✳✢⏵⏸▶]|AM-END|5h |7d )/.test(text) || hints.test(text)) return false;
        i++;
      }
    }
    blanks();
    return i === lines.length;
  },
  below(lines) {
    const active = lines.filter(Boolean);
    if (active.length && hints.test(active.at(-1)!.trimStart())) active.pop();
    if (!active.length) return true;
    const title = active[0]!.trimStart();
    if (!model.test(title)) return false;
    if (active.length === 1) return true;
    return active.length === 2 && title.split("·").length === 3 &&
      /^ {2,}[\p{L}\p{N}_.()-][\p{L}\p{N}_.() -]{0,79}$/u.test(active[1]!) &&
      !/^(?:5h|7d)\b/.test(active[1]!.trimStart()) &&
      lines.some(line => line.trimStart() === "← for agents · ? for shortcuts");
  },
};

export const readCodexReport = (provider: string, id: string, tail: string) =>
  parseFramedReport(profile, provider, id, tail);
