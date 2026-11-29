// Open action: brings an agent to the front in the tool that runs it.
// herdr agents: focus the pane in herdr, then raise the terminal app that shows herdr (if one is open).
// App agents: each app's own link scheme where one opens a single session, else the app itself.
// Links were found in the app bundles (2026-11-28): Claude app `claude://code/continue?session=local_<id>`,
// ChatGPT app `codex://threads/<uuid>`. Antigravity has no known per-conversation link.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentView } from "../shared/types.ts";

const run = promisify(execFile);

export type OpenTarget =
  | { kind: "herdr"; paneId: string }
  | { kind: "url"; url: string }
  | { kind: "app"; app: string };

const CLAUDE_SESSION = /^local_[A-Za-z0-9-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Where to open an agent. A Claude subagent opens its parent session (it has no window of its own).
 * Returns null when nothing can be opened.
 */
export function openTarget(agent: AgentView, byKey: Map<string, AgentView>): OpenTarget | null {
  const seen = new Set<string>();
  let a: AgentView | undefined = agent;
  while (a && a.source === "claude-subagent" && !seen.has(a.key)) {
    seen.add(a.key);
    a = a.parentKey ? byKey.get(a.parentKey) : undefined;
  }
  if (!a) return null;
  switch (a.source) {
    case "herdr":
      return a.herdr ? { kind: "herdr", paneId: a.herdr.paneId } : null;
    case "claude-app":
      return a.app && CLAUDE_SESSION.test(a.app.id)
        ? { kind: "url", url: `claude://code/continue?session=${a.app.id}` }
        : { kind: "app", app: "Claude" };
    case "codex-app":
      return a.app && UUID.test(a.app.id) ? { kind: "url", url: `codex://threads/${a.app.id}` } : { kind: "app", app: "ChatGPT" };
    case "agy-app":
      return { kind: "app", app: "Antigravity" };
    default:
      return null;
  }
}

/** Opens a link or an app with macOS `open`. Arguments go to execFile, never through a shell. */
export async function openOnMac(target: Exclude<OpenTarget, { kind: "herdr" }>): Promise<void> {
  await run("open", target.kind === "url" ? [target.url] : ["-a", target.app]);
}

interface Proc {
  ppid: number;
  args: string;
}

/**
 * The .app bundle of the terminal that runs a herdr client window, or null when no herdr window is open.
 * Walks up from each herdr client process (not `herdr server`) to the first ancestor inside an .app bundle.
 */
export function herdrTerminalApp(ps: string): string | null {
  const procs = new Map<number, Proc>();
  for (const line of ps.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), args: m[3]! });
  }
  for (const [pid, p] of procs) {
    const exe = p.args.split(" ")[0] ?? "";
    if (!/(^|\/)herdr$/.test(exe) || /\sserver(\s|$)/.test(p.args)) continue;
    const seen = new Set<number>();
    for (let cur = procs.get(pid)?.ppid; cur && cur > 1 && !seen.has(cur); cur = procs.get(cur)?.ppid) {
      seen.add(cur);
      const bundle = procs.get(cur)?.args.match(/^(\/.+?\.app)\/Contents\/MacOS\//)?.[1];
      if (bundle) return bundle;
    }
  }
  return null;
}

/** Raises the terminal app that shows herdr. Returns its bundle path, or null if no herdr window is open. */
export async function raiseHerdrTerminal(): Promise<string | null> {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,args="], { maxBuffer: 16 * 1024 * 1024 });
  const app = herdrTerminalApp(stdout);
  if (app) await run("open", ["-a", app]);
  return app;
}
