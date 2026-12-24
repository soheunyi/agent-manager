export interface HistoryNote { name: string; at: number }
export interface HistoryNews { dir: string; since: number; notes: HistoryNote[] }
export interface HistoryState { seen: Record<string, number>; turnEnded?: boolean; pending?: Array<Pick<HistoryNews, "dir" | "since"> & { until: number }> }
export const MAX_NAMES: number;
export function historyDir(cwd: unknown): string | null;
export function notesSince(dir: string, since: number): HistoryNote[];
export function readState(home: string, session: string): HistoryState;
export function writeState(home: string, session: string, state: HistoryState): void;
export function takeNews(home: string, session: string, cwds: unknown[]): HistoryNews[];
export function formatNews(news: Array<Pick<HistoryNews, "dir" | "notes">>): string;
