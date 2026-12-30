import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { AgentView, MessageView } from "../../shared/types.ts";
import { listMessages, readOutput, sendPrompt } from "./api.ts";
import { leftOf } from "./leftOf.ts";

const POLL_MS = 2000;

function time(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** Live output, send box and message log for one herdr agent. */
export function Conversation({ agent }: { agent: AgentView }) {
  const [output, setOutput] = useState<string>("");
  const [outputError, setOutputError] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageView[]>([]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const outRef = useRef<HTMLPreElement>(null);
  const stickToBottom = useRef(true);
  const blocked = agent.status === "blocked";

  const loadMessages = useCallback(() => {
    listMessages(agent.id).then(setMessages, () => undefined);
  }, [agent.id]);

  useEffect(() => {
    let alive = true;
    const tick = () =>
      readOutput(agent.id).then(
        (r) => {
          if (!alive) return;
          setOutput(r.text);
          setOutputError(null);
        },
        (err: unknown) => alive && setOutputError(err instanceof Error ? err.message : String(err)),
      );
    tick();
    loadMessages();
    const t = setInterval(tick, POLL_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [agent.id, loadMessages]);

  // Keep the view pinned to the newest output unless the user scrolled up to read.
  useEffect(() => {
    const el = outRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [output]);

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    setSendError(null);
    try {
      await sendPrompt(agent.id, text);
      setDraft((now) => leftOf(now, draft));
      stickToBottom.current = true;
    } catch (err) {
      setSendError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
      loadMessages();
    }
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter sends; Shift+Enter adds a line. Ignore Enter while an IME is composing.
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <div className="convo">
      <div className="convo-head">
        <span>Output · {agent.herdr?.paneId}</span>
        {outputError && <span className="error">{outputError}</span>}
      </div>
      <pre
        ref={outRef}
        className="output"
        onScroll={(e) => {
          const el = e.currentTarget;
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {output || (outputError ? "" : "Loading…")}
      </pre>

      {blocked && (
        <p className="warn">
          This agent is waiting at an approval or question. Answer it in its terminal; prompts are refused until then.
        </p>
      )}
      <div className="send">
        <textarea
          value={draft}
          rows={2}
          placeholder={`Message ${agent.title.slice(0, 40)}  (Enter to send, Shift+Enter for a new line)`}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          disabled={blocked}
        />
        <button type="button" className="primary" onClick={() => void send()} disabled={sending || blocked || !draft.trim()}>
          {sending ? "Sending" : "Send"}
        </button>
      </div>
      {sendError && <p className="error">{sendError}</p>}

      {messages.length > 0 && (
        <ul className="log">
          {messages.slice(0, 5).map((m) => (
            <li key={m.id} className={m.outcome === "error" ? "failed" : ""}>
              <span className="when">{time(m.sentAt)}</span>
              <span className="who">{m.fromAgentId ? "agent" : "you"}</span>
              <span className="text" title={m.text}>
                {m.text}
              </span>
              {m.outcome === "error" && <span className="error">{m.error}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const APP_NAME: Record<string, string> = {
  "claude-app": "the Claude app",
  "codex-app": "the ChatGPT app (Codex)",
  "agy-app": "the Antigravity app",
  "claude-subagent": "its parent Claude session",
};

/** Shown for agents that live in a desktop app: the manager cannot read or prompt them. */
export function AppNote({ agent }: { agent: AgentView }) {
  if (agent.stopped) {
    return (
      <p className="appnote">
        This herdr agent has stopped{agent.stopped.paneId ? ` (it ran in pane ${agent.stopped.paneId})` : ""}.{" "}
        {agent.stopped.agentSession
          ? "Open resumes its session in herdr."
          : "herdr has no session ID for it, so Open can only focus its old pane."}
      </p>
    );
  }
  return (
    <p className="appnote">
      This agent runs in {APP_NAME[agent.source] ?? "a desktop app"}. Talk to it there; the manager can only read and
      prompt herdr agents.
    </p>
  );
}
