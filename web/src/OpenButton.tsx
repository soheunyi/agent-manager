// Opens an agent's chat or pane where it runs.

import { useState } from "react";
import type { AgentSource, AgentView } from "../../shared/types.ts";
import { openAgent } from "./api.ts";
import type { Flash } from "./Toast.tsx";

const OPEN_HINT: Record<AgentSource, string> = {
  herdr: "Focus this pane in herdr",
  "claude-app": "Open this session in the Claude app",
  "codex-app": "Open this thread in the ChatGPT app",
  "agy-app": "Open this chat's folder in Antigravity (it has no link to one chat); the page then names the chat to click",
  "claude-subagent": "Open the parent session",
};

export function OpenButton({ agent, flash }: { agent: AgentView; flash: Flash }) {
  const [busy, setBusy] = useState(false);
  if (!agent.id || (agent.source === "claude-subagent" && !agent.parentKey)) return <span className="open-slot" />;
  return (
    <button
      type="button"
      className="open"
      title={
        agent.stopped
          ? agent.stopped.agentSession
            ? "Resume this session in herdr"
            : "Focus its old pane in herdr (no session ID to resume)"
          : OPEN_HINT[agent.source]
      }
      disabled={busy}
      onClick={async (e) => {
        e.stopPropagation();
        setBusy(true);
        try {
          flash(`Opened: ${(await openAgent(agent.id)).opened}`);
        } catch (err) {
          flash(err instanceof Error ? err.message : String(err), true);
        } finally {
          setBusy(false);
        }
      }}
    >
      Open
    </button>
  );
}
