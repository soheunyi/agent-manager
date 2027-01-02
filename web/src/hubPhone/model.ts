// What the phone view shows, as plain data. These types belong to this preview only. The real ones come with the
// shared interfaces of the Hub.

import { clock } from "../overview/model.ts";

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
  id: string;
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

/** After this long without a sign of the laptop, the page says so. */
export const STALE_AFTER = 15 * 60_000;
export const isStale = (p: HubProject, now: number): boolean => p.laptopSeenAt === null || now - p.laptopSeenAt > STALE_AFTER;

export function warnings(p: HubProject, now: number): string[] {
  const out: string[] = [];
  if (p.missing) out.push(`${p.copy ? "A newer" : "The first"} copy did not arrive whole. Missing: ${p.missing.join(", ")}.${p.copy ? " You see the last complete one." : ""}`);
  if (isStale(p, now)) out.push(p.laptopSeenAt === null ? "The laptop has not reported yet." : `Laptop last seen: ${clock(p.laptopSeenAt, now)}.${p.copy ? " Anything it saved after that is not here." : ""}`);
  return out;
}

/** What happens to the jobs while Main takes over, in words. */
export function jobLines(jobs: readonly Job[]): string[] {
  const n = (state: Job["state"]) => jobs.filter((j) => j.state === state).length;
  const running = n("running"), unsure = n("unsure");
  return [
    ...(running ? [running === 1 ? "1 job keeps running." : `${running} jobs keep running.`] : []),
    ...(unsure ? [`${unsure === 1 ? "1 job was" : `${unsure} jobs were`} sent without an answer. Main checks before it tries again.`] : []),
  ];
}
