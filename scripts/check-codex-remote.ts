// Host-side diagnostic only. Do not start, pair, resume or send to a chat.
import { getAgent, type HerdrAgent } from "../server/herdr.ts";
import { codexThreadLoaded } from "../server/codexDirect.ts";

type ProbeAgent = Pick<HerdrAgent, "agent" | "agent_session" | "pane_id">;
type Lookup = (pane: string) => Promise<ProbeAgent | null>;

function session(pane: string, agent: ProbeAgent | null) {
  const id = agent?.agent_session?.value;
  if (agent?.pane_id !== pane || agent.agent !== "codex" ||
      (agent.agent_session?.agent && agent.agent_session.agent !== "codex") ||
      !id || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
    throw new Error("Expected a live Codex pane with a session ID");
  }
  return id;
}

export async function probeCodexPane(
  pane: string,
  lookup: Lookup = target => getAgent(target, process.env.AM_HERDR_SOCKET || undefined),
  loaded: (id: string) => Promise<boolean | null> = codexThreadLoaded,
) {
  if (!/^w[0-9A-Za-z]+:p[0-9A-Za-z]+$/.test(pane)) throw new Error("Supply the disposable pane ID");
  const id = session(pane, await lookup(pane));
  const result = await loaded(id);
  if (session(pane, await lookup(pane)) !== id) throw new Error("Pane changed sessions during the probe");
  return result === null ? "unknown" : result ? "loaded" : "not-loaded";
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw new Error("Usage: node scripts/check-codex-remote.ts <disposable-pane-id>");
    const result = await probeCodexPane(process.argv[2]!);
    console.log("Local Codex app-server session: " + result + ". Phone reachability requires a separate round trip.");
    if (result !== "loaded") process.exitCode = result === "unknown" ? 2 : 1;
  } catch {
    console.error("Could not verify a stable, disposable Codex pane. Check the pane ID, session and local herdr socket.");
    process.exitCode = 2;
  }
}
