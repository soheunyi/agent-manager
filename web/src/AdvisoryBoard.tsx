// Per-workstream advisory board (Step 1): seat row & setup, topic list/create,
// labeled timeline with completed side-by-side blind round results, and around-the-table input.

import { useCallback, useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import type { AgentView, BoardReadView, BoardSeatKind, BoardSeatView, BoardTopicDetailView, WorkstreamView } from "../../shared/types.ts";
import {
  addAdvisorySeat,
  createAdvisoryTopic,
  getAdvisoryBoard,
  getAdvisoryTopic,
  postAdvisoryUserMessage,
  setupAdvisoryBoard,
  startAdvisorySeat,
} from "./api.ts";
import { buildBoardTimeline, buildOpenRoundSeats, type OpenRoundSeatStatus, type TimelineBlock } from "./advisoryBoardModel.ts";
import { ago } from "./format.ts";

const POLL_MS = 2000;

type Flash = (text: string, bad?: boolean) => void;

export interface AdvisoryBoardProps {
  ws: WorkstreamView;
  agents: AgentView[];
  now: number;
  flash: Flash;
  renderOpen: (agent: AgentView) => ReactNode;
}

function findSeatAgent(seat: BoardSeatView, agents: AgentView[]): AgentView | null {
  return (
    agents.find((a) => (seat.agentId && a.id === seat.agentId) || (seat.paneId && a.herdr?.paneId === seat.paneId)) ?? null
  );
}

export function SeatCard({
  seat,
  agent,
  starting,
  onStart,
  renderOpen,
}: {
  seat: BoardSeatView;
  agent: AgentView | null;
  starting: boolean;
  onStart: (seat: BoardSeatView) => void;
  renderOpen: (agent: AgentView) => ReactNode;
}) {
  const pane = seat.paneId ?? agent?.herdr?.paneId ?? null;
  const effectiveState = starting ? "starting" : seat.state;
  const stateClass = effectiveState === "blocked" ? "s-blocked" : `s-${effectiveState}`;
  const canStart = effectiveState === "unstarted" || effectiveState === "failed";
  return (
    <div className="board-seat">
      <div className="board-seat-head">
        <span className="board-seat-name" title={`${seat.label} (@${seat.name})`}>
          {seat.label}
        </span>
        <span className="board-seat-handle">@{seat.name}</span>
        <span className="kind" title={seat.model ?? seat.kind}>
          {seat.model ? `${seat.kind} · ${seat.model}` : seat.kind}
        </span>
      </div>
      <div className="board-seat-role" title={seat.roleText}>
        {seat.roleText || "No role text"}
      </div>
      {effectiveState === "failed" && (
        <div className="board-seat-error" title={seat.startupError || "Seat failed to start."}>
          {seat.startupError || "Seat failed to start."}
        </div>
      )}
      <div className="board-seat-foot">
        <span className={`board-seat-state ${stateClass}`}>{effectiveState}</span>
        {pane && <span className="where">{pane}</span>}
        {canStart && (
          <button type="button" className="open" disabled={starting} onClick={() => onStart(seat)}>
            {starting ? "Starting…" : effectiveState === "failed" ? "Retry" : "Start"}
          </button>
        )}
        {agent && <span onClick={(e) => e.stopPropagation()}>{renderOpen(agent)}</span>}
      </div>
    </div>
  );
}

export function BoardRoundBlock({
  block,
  openSeats,
  now,
}: {
  block: Extract<TimelineBlock, { type: "round" }>;
  openSeats: readonly OpenRoundSeatStatus[];
  now: number;
}) {
  return (
    <div className="board-round">
      <div className="board-round-head">
        <span>
          Around the table (blind round
          {block.status === "timed_out"
            ? " · timed out"
            : block.status === "cancelled"
              ? " · cancelled"
              : ""}
          )
        </span>
        <span className="board-msg-time">
          {block.disclosed
            ? `Completed ${ago(block.completedAt ?? block.createdAt, now)}`
            : block.status === "open"
              ? `${Math.max(0, block.totalSeats - block.pendingCount)} of ${block.totalSeats} finished`
              : ago(block.createdAt, now)}
        </span>
      </div>
      {block.disclosed ? (
        <div className="board-round-grid">
          {block.cells.map((cell) => (
            <div key={cell.seatId} className="board-answer">
              <div className="board-answer-head">
                <span className="board-speaker">{cell.seatLabel}</span>
                <span className="kind">{cell.model ? `${cell.kind} · ${cell.model}` : cell.kind}</span>
              </div>
              {cell.text !== null ? (
                <div className="board-msg-text">{cell.text}</div>
              ) : cell.startupError ? (
                <div className="board-start-failed">Startup failed: {cell.startupError}</div>
              ) : (
                <div className="board-no-answer">no answer</div>
              )}
            </div>
          ))}
        </div>
      ) : block.status === "cancelled" ? (
        <div className="board-no-answer">Round cancelled before completion.</div>
      ) : (
        <>
          <div className="board-round-grid">
            {openSeats.map((seat) => (
              <div key={seat.seatId} className="board-answer board-answer-pending">
                <div className="board-answer-head">
                  <span className="board-speaker">{seat.seatLabel}</span>
                  <span className="kind">{seat.model ? `${seat.kind} · ${seat.model}` : seat.kind}</span>
                </div>
                <div
                  className={
                    seat.status === "start_failed"
                      ? "board-start-failed"
                      : seat.status === "late" || seat.status === "no_answer"
                        ? "board-no-answer"
                        : seat.status === "answered"
                          ? "board-round-answered"
                          : "board-round-pending"
                  }
                >
                  {seat.status === "start_failed" ? `Startup failed: ${seat.placeholder}` : seat.placeholder}
                </div>
              </div>
            ))}
          </div>
          <div className="board-round-pending">
            Waiting for all seats to finish before showing answers.
          </div>
        </>
      )}
    </div>
  );
}

export function BoardCompose({
  draft,
  onDraftChange,
  onKeyDown,
  onSend,
  submitting,
  hasOpenRound,
  hasNoSeats,
}: {
  draft: string;
  onDraftChange: (value: string) => void;
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  onSend: () => void;
  submitting: boolean;
  hasOpenRound: boolean;
  hasNoSeats: boolean;
}) {
  const inputDisabled = submitting || hasOpenRound || hasNoSeats;
  const buttonDisabled = inputDisabled || !draft.trim();
  return (
    <div className="board-compose">
      <div className="send">
        <textarea
          value={draft}
          rows={2}
          placeholder={
            hasNoSeats
              ? "Add at least one advisor seat to ask the board"
              : "Ask the board around the table (blind round; Enter to send, Shift+Enter for a new line)"
          }
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={onKeyDown}
          disabled={inputDisabled}
        />
        <button
          type="button"
          className="primary"
          disabled={buttonDisabled}
          onClick={onSend}
        >
          {submitting ? "Sending…" : "Around the table"}
        </button>
      </div>
      {hasNoSeats && (
        <span className="board-compose-note board-compose-warn">
          Add at least one advisor seat before sending a question to the board.
        </span>
      )}
      {hasOpenRound && (
        <span className="board-compose-note">
          An around-the-table round is running. Answers stay hidden until every seat finishes.
        </span>
      )}
    </div>
  );
}

export function AdvisoryBoard({ ws, agents, now, flash, renderOpen }: AdvisoryBoardProps) {
  const [boardData, setBoardData] = useState<BoardReadView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedTopicId, setSelectedTopicId] = useState<string | null>(null);
  const [topicDetail, setTopicDetail] = useState<BoardTopicDetailView | null>(null);

  const [settingUp, setSettingUp] = useState(false);
  const [startingSeats, setStartingSeats] = useState<Record<string, boolean>>({});
  const [addingSeat, setAddingSeat] = useState(false);
  const [seatName, setSeatName] = useState("");
  const [seatLabel, setSeatLabel] = useState("");
  const [seatKind, setSeatKind] = useState<BoardSeatKind>("claude");
  const [seatRole, setSeatRole] = useState("");
  const [savingSeat, setSavingSeat] = useState(false);

  const [newTopic, setNewTopic] = useState("");
  const [creatingTopic, setCreatingTopic] = useState(false);
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const loadBoard = useCallback(async () => {
    try {
      const next = await getAdvisoryBoard(ws.id, selectedTopicId ?? undefined);
      setBoardData(next);
      setLoadError(null);
      setSelectedTopicId((cur) => {
        const visible = next.topics.filter((t) => !t.archived);
        if (cur && visible.some((t) => t.id === cur)) return cur;
        return next.activeTopic?.id ?? visible[0]?.id ?? null;
      });
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [ws.id, selectedTopicId]);

  const loadTopic = useCallback(async (topicId: string) => {
    try {
      const detail = await getAdvisoryTopic(topicId);
      setTopicDetail(detail);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    let alive = true;
    const tick = () => {
      if (!alive) return;
      void loadBoard();
    };
    tick();
    const timer = setInterval(tick, POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [loadBoard]);

  useEffect(() => {
    if (!selectedTopicId) {
      setTopicDetail(null);
      return;
    }
    let alive = true;
    const tick = () => {
      if (!alive) return;
      void loadTopic(selectedTopicId);
    };
    tick();
    const timer = setInterval(tick, POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [selectedTopicId, loadTopic]);

  const seats = useMemo(
    () =>
      (topicDetail?.topic.id === selectedTopicId ? topicDetail.seats : boardData?.seats ?? [])
        .filter((s) => s.active)
        .slice()
        .sort((a, b) => a.position - b.position || a.createdAt - b.createdAt),
    [boardData?.seats, topicDetail, selectedTopicId],
  );
  const topics = useMemo(() => (boardData?.topics ?? []).filter((t) => !t.archived), [boardData?.topics]);

  const timeline = useMemo(() => {
    if (!topicDetail || topicDetail.topic.id !== selectedTopicId) return [];
    return buildBoardTimeline(
      topicDetail.seats,
      topicDetail.messages,
      topicDetail.rounds,
      topicDetail.openRequests,
      topicDetail.roundRequests ?? [],
    );
  }, [topicDetail, selectedTopicId]);

  const openSeatsByRound = useMemo(() => {
    const map = new Map<string, OpenRoundSeatStatus[]>();
    if (!topicDetail || topicDetail.topic.id !== selectedTopicId) return map;
    for (const block of timeline) {
      if (block.type === "round" && !block.disclosed && block.status === "open") {
        map.set(
          block.id,
          buildOpenRoundSeats(
            topicDetail.seats,
            block.id,
            topicDetail.messages,
            topicDetail.openRequests,
            topicDetail.roundRequests ?? [],
          ),
        );
      }
    }
    return map;
  }, [topicDetail, selectedTopicId, timeline]);

  const hasNoSeats = seats.length === 0;
  const hasOpenRound =
    (topicDetail?.topic.id === selectedTopicId && topicDetail.activeRound?.status === "open") ||
    timeline.some((b) => b.type === "round" && b.status === "open");

  const onSetup = async () => {
    if (settingUp) return;
    setSettingUp(true);
    try {
      const next = await setupAdvisoryBoard(ws.id, { seedPresets: true });
      setBoardData(next);
      setLoadError(null);
      flash(`Advisory board created for ${ws.name}`);
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSettingUp(false);
    }
  };

  const onStartSeat = async (seat: BoardSeatView) => {
    if (startingSeats[seat.id]) return;
    setStartingSeats((prev) => ({ ...prev, [seat.id]: true }));
    try {
      const res = await startAdvisorySeat(seat.id);
      flash(res.message || `Started ${seat.label} in ${res.paneId}`);
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      await loadBoard();
      if (selectedTopicId) await loadTopic(selectedTopicId);
      setStartingSeats((prev) => ({ ...prev, [seat.id]: false }));
    }
  };

  const onAddSeat = async () => {
    const rawName = seatName.trim().toLowerCase().replace(/\s+/g, "-");
    if (!rawName || savingSeat) return;
    setSavingSeat(true);
    try {
      const created = await addAdvisorySeat(ws.id, {
        name: rawName,
        label: seatLabel.trim() || undefined,
        kind: seatKind,
        roleText: seatRole.trim(),
      });
      setSeatName("");
      setSeatLabel("");
      setSeatRole("");
      setAddingSeat(false);
      await loadBoard();
      flash(`Seat added: ${created.label}`);
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSavingSeat(false);
    }
  };

  const onCreateTopic = async () => {
    const title = newTopic.trim();
    if (!title || creatingTopic) return;
    setCreatingTopic(true);
    try {
      const created = await createAdvisoryTopic(ws.id, { title, mode: "around" });
      setNewTopic("");
      setSelectedTopicId(created.id);
      await loadBoard();
      await loadTopic(created.id);
      flash(`Topic added: ${created.title}`);
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCreatingTopic(false);
    }
  };

  const onAround = async () => {
    const text = draft.trim();
    if (!text || !selectedTopicId || submitting || hasOpenRound || hasNoSeats) return;
    setSubmitting(true);
    try {
      await postAdvisoryUserMessage(selectedTopicId, { text, mode: "around" });
      setDraft("");
      await loadTopic(selectedTopicId);
      await loadBoard();
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSubmitting(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void onAround();
    }
  };

  if (boardData === null) {
    return (
      <div className="board" onClick={(e) => e.stopPropagation()}>
        <div className="board-setup">
          <span className="sub">{loadError ? `Advisory board unavailable: ${loadError}` : "Loading advisory board…"}</span>
        </div>
      </div>
    );
  }

  if (!boardData.board) {
    return (
      <div className="board" onClick={(e) => e.stopPropagation()}>
        <div className="board-setup">
          <div className="board-setup-copy">
            <strong>Advisory board</strong>
            <span>
              Set up {boardData.presets.length} preset seats (
              {boardData.presets.map((p) => `${p.label} · ${p.defaultKind}`).join(", ")}) for {ws.name}.
            </span>
          </div>
          <button type="button" className="open" disabled={settingUp} onClick={() => void onSetup()}>
            {settingUp ? "Setting up…" : "Set up board"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="board" onClick={(e) => e.stopPropagation()}>
      <div className="board-seats-bar">
        <div className="board-seats">
          {seats.map((seat) => (
            <SeatCard
              key={seat.id}
              seat={seat}
              agent={findSeatAgent(seat, agents)}
              starting={!!startingSeats[seat.id]}
              onStart={(s) => void onStartSeat(s)}
              renderOpen={renderOpen}
            />
          ))}
          {seats.length === 0 && <span className="sub">No active seats yet. Add a seat to start.</span>}
        </div>
        <div className="board-seats-actions">
          {!addingSeat ? (
            <button type="button" className="link" onClick={() => setAddingSeat(true)}>
              + Add seat
            </button>
          ) : (
            <form
              className="board-seat-form"
              onSubmit={(e) => {
                e.preventDefault();
                void onAddSeat();
              }}
            >
              <input
                value={seatName}
                maxLength={32}
                placeholder="handle (e.g. pragmatist)"
                aria-label="Seat handle"
                onChange={(e) => setSeatName(e.target.value)}
              />
              <input
                value={seatLabel}
                maxLength={64}
                placeholder="Display name"
                aria-label="Seat display name"
                onChange={(e) => setSeatLabel(e.target.value)}
              />
              <select aria-label="Seat kind" value={seatKind} onChange={(e) => setSeatKind(e.target.value as BoardSeatKind)}>
                <option value="claude">claude</option>
                <option value="codex">codex</option>
                <option value="agy">agy</option>
              </select>
              <input
                className="board-seat-role-input"
                value={seatRole}
                maxLength={4000}
                placeholder="Role perspective"
                aria-label="Seat role"
                onChange={(e) => setSeatRole(e.target.value)}
              />
              <button type="submit" className="open" disabled={savingSeat || !seatName.trim()}>
                {savingSeat ? "Adding…" : "Add"}
              </button>
              <button type="button" className="link" onClick={() => setAddingSeat(false)}>
                Cancel
              </button>
            </form>
          )}
        </div>
      </div>

      <div className="board-body">
        <aside className="board-topics" aria-label="Advisory board topics">
          <div className="board-topics-head">Topics</div>
          <form
            className="board-topic-new"
            onSubmit={(e) => {
              e.preventDefault();
              void onCreateTopic();
            }}
          >
            <input
              value={newTopic}
              maxLength={120}
              placeholder="New topic"
              aria-label="New topic"
              onChange={(e) => setNewTopic(e.target.value)}
            />
            <button type="submit" className="link" disabled={creatingTopic || !newTopic.trim()}>
              Add
            </button>
          </form>
          {topics.length === 0 ? (
            <span className="sub">No topics yet.</span>
          ) : (
            <div className="board-topic-list">
              {topics.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className={`board-topic-btn ${t.id === selectedTopicId ? "active" : ""}`}
                  onClick={() => setSelectedTopicId(t.id)}
                >
                  <span className="board-topic-title">{t.title}</span>
                  {t.messageCount > 0 && <span className="board-topic-count">{t.messageCount}</span>}
                </button>
              ))}
            </div>
          )}
        </aside>

        <div className="board-main">
          {!selectedTopicId ? (
            <div className="board-timeline">
              <p className="empty small">Create or select a topic to run an around-the-table round.</p>
            </div>
          ) : (
            <>
              <div className="board-timeline">
                {timeline.length === 0 ? (
                  <p className="empty small">No messages in this topic yet. Ask a question around the table below.</p>
                ) : (
                  timeline.map((block) =>
                    block.type === "user" ? (
                      <div key={block.id} className="board-msg user">
                        <div className="board-msg-head">
                          <span className="board-speaker">You</span>
                          <span className="board-msg-time">{ago(block.createdAt, now)}</span>
                        </div>
                        <div className="board-msg-text">{block.text}</div>
                      </div>
                    ) : block.type === "seat" ? (
                      <div key={block.id} className="board-msg">
                        <div className="board-msg-head">
                          <span className="board-speaker">{block.speaker}</span>
                          {block.kind && <span className="kind">{block.kind}</span>}
                          <span className="board-msg-time">{ago(block.createdAt, now)}</span>
                        </div>
                        <div className="board-msg-text">{block.text}</div>
                      </div>
                    ) : (
                      <BoardRoundBlock
                        key={block.id}
                        block={block}
                        openSeats={openSeatsByRound.get(block.id) ?? []}
                        now={now}
                      />
                    ),
                  )
                )}
              </div>

              <BoardCompose
                draft={draft}
                onDraftChange={setDraft}
                onKeyDown={onKeyDown}
                onSend={() => void onAround()}
                submitting={submitting}
                hasOpenRound={hasOpenRound}
                hasNoSeats={hasNoSeats}
              />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
