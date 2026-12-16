import { parseFramedReport, type ResultProfile } from "./resultProfile.ts";
import { backgroundWork } from "../workerReadiness.ts";

const duration = /^(?:[▸▹•]\s+)?Worked for \d+[smhd](?: \d+[smhd])*(?: • \d{1,2}:\d{2}(?: [AP]M)?)?$/;
const model = /^(?:gpt-[\w.-]+|o[1-9][\w.-]*|codex[\w.-]*)\s+(?:(?:low|medium|high|xhigh)\s+)?·\s+~?\/[^·>›❯●•⏺]+(?:·\s+[^·>›❯●•⏺]+)?$/i;
const hints = /^(?:← for agents(?: · \? for shortcuts)?|\? for shortcuts)$/;
const status = (line: string) => /^(?:5h\b|7d\b|Worked for\b|\d+ (?:background|shell|terminal|process))/i.test(line) ||
  backgroundWork(line) !== null || duration.test(line) || model.test(line) || hints.test(line);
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
        if (/^[>›❯●•⏺↳✻✽✶✳✢⏵⏸▶]/.test(text) || status(text)) return false;
        i++;
      }
    }
    blanks();
    return i === lines.length;
  },
  below(lines) {
    let i = 0;
    const blanks = () => { while (i < lines.length && !lines[i]) i++; };
    blanks();
    const title = lines[i]?.trimStart() ?? "";
    if (model.test(title)) {
      i++;
      const next = lines[i];
      if (next && !hints.test(next.trimStart())) {
        if (title.split("·").length !== 3 || status(next.trimStart()) ||
            !/^ {2,}[\p{L}\p{N}_.()-][\p{L}\p{N}_.() -]{0,79}$/u.test(next) ||
            lines[i + 1]?.trimStart() !== "← for agents · ? for shortcuts") return false;
        i++;
      }
      blanks();
    }
    if (hints.test(lines[i]?.trimStart() ?? "")) i++;
    blanks();
    return i === lines.length;
  },
};

export const readCodexReport = (provider: string, id: string, tail: string) =>
  parseFramedReport(profile, provider, id, tail);
