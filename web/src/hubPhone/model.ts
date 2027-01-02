// What the phone view shows, as plain data. These types belong to this preview only. The real ones come with the
// shared interfaces of the Hub.

export interface HubRecord {
  name: string;
  title: string;
  /** The day in the file name, as YYYY-MM-DD. */
  date: string;
  major: boolean;
  /** A later record took its place. */
  replaced: boolean;
  body: string;
}
export interface HubNote {
  id: string;
  text: string;
}
/** All written context of a project, as it was on the laptop at one moment. */
export interface HubCopy {
  savedAt: number;
  /** The text of CURRENT.md. */
  current: string;
  records: HubRecord[];
  notes: HubNote[];
}

export interface Said {
  /** For a message from the phone, the ID it was sent with. */
  id: string;
  from: "you" | "assistant";
  at: number;
  text: string;
}
export interface Job {
  /** null: the cluster gave no number. */
  id: string | null;
  name: string;
  /** "unsure": nobody knows yet whether the cluster took it. */
  state: "running" | "finished" | "unsure";
}
/** What Main gets, once, when it takes over. */
export interface Handover {
  task: string;
  approvals: string[];
  script: string | null;
  jobs: Job[];
  evidence: string[];
  issues: string[];
}
export type Talk =
  | { state: "none" }
  | { state: "open"; savedAt: number; messages: Said[]; working: boolean }
  /** The laptop is back. The assistant finishes `step`, then Main takes over. */
  | { state: "returning"; savedAt: number; messages: Said[]; step: string; handover: Handover }
  | { state: "returned"; savedAt: number; messages: Said[]; at: number; handover: Handover };

export interface HubProject {
  id: string;
  name: string;
  /** The last copy that arrived whole. */
  copy: HubCopy | null;
  /** What is missing from a newer copy that did not arrive whole. */
  missing: string[] | null;
  laptopSeenAt: number | null;
  talk: Talk;
}

/** When this preview shows a hint. It is a guess. A silent laptop need not be asleep, and its silence gives nobody its role. */
export const DEMO_QUIET_AFTER = 15 * 60_000;
export const isQuiet = (p: HubProject, now: number): boolean => p.laptopSeenAt === null || now - p.laptopSeenAt > DEMO_QUIET_AFTER;

export function warnings(p: HubProject, now: number): string[] {
  const out: string[] = [];
  if (p.missing) out.push(`${p.copy ? "A newer" : "The first"} copy did not arrive whole. Missing: ${p.missing.join(", ")}.${p.copy ? " You see the last complete one." : ""}`);
  if (p.copy && isQuiet(p, now)) out.push("No recent word from the laptop. Its later changes may be missing here.");
  return out;
}

/** What happens to the jobs while Main takes over, in words. */
export function jobLines(jobs: readonly Job[]): string[] {
  const n = (state: Job["state"]) => jobs.filter((j) => j.state === state).length;
  const running = n("running"), unsure = n("unsure");
  return [
    ...(running ? [running === 1 ? "1 job keeps running." : `${running} jobs keep running.`] : []),
    ...(unsure ? [`${unsure === 1 ? "1 submission has" : `${unsure} submissions have`} no answer. Main checks before it tries again.`] : []),
  ];
}
