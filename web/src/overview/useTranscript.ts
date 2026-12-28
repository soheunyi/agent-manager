import { useCallback, useEffect, useRef, useState } from "react";
import { resolveExplicitTranscriptSession } from "../../../shared/triage.ts";
import type { AgentView, AttentionTriageSnapshot, TranscriptHistoryResponse } from "../../../shared/types.ts";
import { markTriageRead, readTranscriptHistory } from "../api.ts";
import { withEarlier, withLatest } from "./conversation.ts";

const PAGE = 60;

export interface Transcript {
  /** Null while it loads, and when this chat has none that can be read. */
  history: TranscriptHistoryResponse | null;
  /** "none": this provider's chats cannot be read here. "missing": nothing is indexed for this chat yet. */
  state: "loading" | "ready" | "none" | "missing" | "failed";
  loadEarlier: () => Promise<void>;
  /** Call when the newest message was on screen, so that the reply no longer counts as new. */
  markSeen: () => void;
}

/** What was said in a chat, read again whenever the snapshot says that it changed. */
export function useTranscript(agent: AgentView | null, triage: AttentionTriageSnapshot | undefined): Transcript {
  const attention = agent ? triage?.byAgentKey[agent.key] : undefined;
  const join = agent ? resolveExplicitTranscriptSession(agent) : null;
  const readable = join !== null && join.sessionId !== null && join.provider !== "agy" && attention?.coverage !== "ambiguous";
  const sessionId = readable ? join.sessionId : null;
  const [loaded, setLoaded] = useState<{ id: string; history: TranscriptHistoryResponse | null } | null>(null);
  const current = loaded && loaded.id === sessionId ? loaded : null;
  const version = JSON.stringify([attention?.latestAssistantSeq, attention?.latestTurnAt, attention?.freshnessAt, attention?.coverage]);

  useEffect(() => {
    if (!sessionId) return;
    let live = true;
    readTranscriptHistory(sessionId, { limit: PAGE }).then((latest) => {
      if (live) setLoaded((prev) => ({ id: sessionId, history: withLatest(prev?.id === sessionId ? prev.history : null, latest) }));
    }, () => {
      // What is already on screen stays there. The next change of the chat reads it again.
      if (live) setLoaded((prev) => (prev?.id === sessionId && prev.history ? prev : { id: sessionId, history: null }));
    });
    return () => {
      live = false;
    };
  }, [sessionId, version]);

  const loadEarlier = useCallback(async () => {
    const first = current?.history?.messages[0];
    if (!sessionId || !first) return;
    const earlier = await readTranscriptHistory(sessionId, { limit: PAGE, beforeSeq: first.seq });
    setLoaded((prev) => (prev?.id === sessionId && prev.history ? { id: sessionId, history: withEarlier(prev.history, earlier) } : prev));
  }, [sessionId, current]);

  const marked = useRef("");
  const history = current?.history ?? null;
  const markSeen = () => {
    if (!sessionId || !history || !attention || (attention.unreadCount === 0 && !attention.unseenAssistant && !attention.hasNew)) return;
    const what = `${sessionId}:${history.latestAssistantSeq}`;
    // Only what was on screen is marked, and only once: a newer reply has a higher number.
    if (marked.current === what) return;
    marked.current = what;
    markTriageRead({
      items: [{ sessionId, displayedHighWaterSeq: history.latestAssistantSeq, ...(history.latestAssistantUid ? { displayedHighWaterUid: history.latestAssistantUid } : {}) }],
    }).catch(() => {
      if (marked.current === what) marked.current = "";
    });
  };

  const state = !readable ? "none" : !current ? "loading" : !current.history ? "failed" : current.history.messages.length === 0 ? "missing" : "ready";
  return { history, state, loadEarlier, markSeen };
}
