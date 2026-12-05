import { describe, expect, it } from "vitest";
import { placeIndex } from "../shared/places.ts";
import type { AgentView, BoardMessageView, BoardRequestView, BoardRoundView, BoardSeatView, Snapshot, WorkstreamView } from "../shared/types.ts";
import { advisorPlaceText, advisorPlaceTitle, buildBoardTimeline } from "../web/src/advisoryBoardModel.ts";

const seats: BoardSeatView[] = [
  {
    id: "s1",
    boardId: "b1",
    workstreamId: "ws1",
    name: "skeptic",
    label: "Skeptic",
    roleText: "Checks flaws",
    kind: "claude",
    model: "claude-sonnet",
    paneId: "w1:p1",
    agentId: "a1",
    position: 0,
    active: true,
    state: "idle",
    lastSeenMessageId: null,
    lastRepliedAt: null,
    createdAt: 100,
    updatedAt: 100,
  },
  {
    id: "s2",
    boardId: "b1",
    workstreamId: "ws1",
    name: "theorist",
    label: "Theorist",
    roleText: "Checks rigor",
    kind: "codex",
    model: "gpt-5.4",
    paneId: "w1:p2",
    agentId: "a2",
    position: 1,
    active: true,
    state: "idle",
    lastSeenMessageId: null,
    lastRepliedAt: null,
    createdAt: 101,
    updatedAt: 101,
  },
  {
    id: "s3",
    boardId: "b1",
    workstreamId: "ws1",
    name: "big-picture",
    label: "Big Picture",
    roleText: "Checks significance",
    kind: "agy",
    model: "gemini-4-hydrogen-medium",
    paneId: "w1:p3",
    agentId: "a3",
    position: 2,
    active: true,
    state: "idle",
    lastSeenMessageId: null,
    lastRepliedAt: null,
    createdAt: 102,
    updatedAt: 102,
  },
];

function makeMessage(overrides: Partial<BoardMessageView> & Pick<BoardMessageView, "id" | "speakerType" | "text" | "kind" | "createdAt">): BoardMessageView {
  return {
    boardId: "b1",
    topicId: "t1",
    roundId: null,
    requestId: null,
    seatId: null,
    seatName: null,
    seatLabel: null,
    stance: null,
    replyToMessageId: null,
    askedSeatIds: [],
    ...overrides,
  };
}

describe("advisory board timeline model", () => {
  it("withholds partial answers while an around-the-table round is open", () => {
    const messages: BoardMessageView[] = [
      makeMessage({ id: "m1", speakerType: "user", text: "Should we pivot?", kind: "around", createdAt: 1000 }),
      makeMessage({
        id: "m2",
        roundId: "r1",
        requestId: "req1",
        speakerType: "seat",
        seatId: "s1",
        seatName: "skeptic",
        seatLabel: "Skeptic",
        text: "Secret early answer",
        kind: "around",
        createdAt: 1500,
      }),
    ];
    const rounds: BoardRoundView[] = [
      {
        id: "r1",
        boardId: "b1",
        topicId: "t1",
        mode: "around",
        triggerMessageId: "m1",
        status: "open",
        turnCount: 1,
        createdAt: 1001,
        completedAt: null,
      },
    ];
    const openRequests: BoardRequestView[] = [
      {
        id: "req2",
        boardId: "b1",
        topicId: "t1",
        roundId: "r1",
        seatId: "s2",
        seatName: "theorist",
        mode: "around",
        promptMessageId: "m1",
        status: "open",
        replyMessageId: null,
        promptedAt: 1001,
        expiresAt: null,
        closedAt: null,
      },
      {
        id: "req3",
        boardId: "b1",
        topicId: "t1",
        roundId: "r1",
        seatId: "s3",
        seatName: "big-picture",
        mode: "around",
        promptMessageId: "m1",
        status: "open",
        replyMessageId: null,
        promptedAt: 1001,
        expiresAt: null,
        closedAt: null,
      },
    ];

    const timeline = buildBoardTimeline(seats, messages, rounds, openRequests);
    expect(timeline).toHaveLength(2);
    expect(timeline[0]).toEqual({ type: "user", id: "m1", text: "Should we pivot?", createdAt: 1000 });
    expect(timeline[1]).toEqual({
      type: "round",
      id: "r1",
      status: "open",
      createdAt: 1001,
      completedAt: null,
      disclosed: false,
      pendingCount: 2,
      totalSeats: 3,
      cells: [],
    });
  });

  it("shows completed blind round answers side-by-side and marks missing or no-answer seats as null", () => {
    const messages: BoardMessageView[] = [
      makeMessage({ id: "m1", speakerType: "user", text: "Evaluate idea X", kind: "around", createdAt: 2000 }),
      makeMessage({
        id: "m2",
        roundId: "r1",
        requestId: "req1",
        speakerType: "seat",
        seatId: "s1",
        seatName: "skeptic",
        seatLabel: "Skeptic",
        text: "Too costly.",
        kind: "around",
        createdAt: 2100,
      }),
      makeMessage({
        id: "m3",
        roundId: "r1",
        requestId: "req2",
        speakerType: "system",
        seatId: "s2",
        seatName: "theorist",
        seatLabel: "Theorist",
        text: "no answer",
        kind: "no-answer",
        createdAt: 2200,
      }),
      makeMessage({
        id: "m4",
        roundId: "r1",
        requestId: "req3",
        speakerType: "seat",
        seatId: "s3",
        seatName: "big-picture",
        seatLabel: "Big Picture",
        text: "High impact if it works.",
        kind: "around",
        createdAt: 2400,
      }),
    ];
    const rounds: BoardRoundView[] = [
      {
        id: "r1",
        boardId: "b1",
        topicId: "t1",
        mode: "around",
        triggerMessageId: "m1",
        status: "completed",
        turnCount: 2,
        createdAt: 2001,
        completedAt: 2500,
      },
    ];

    const timeline = buildBoardTimeline(seats, messages, rounds);
    expect(timeline).toHaveLength(2);
    const round = timeline[1];
    expect(round?.type).toBe("round");
    if (round?.type === "round") {
      expect(round.disclosed).toBe(true);
      expect(round.cells).toEqual([
        { seatId: "s1", seatName: "skeptic", seatLabel: "Skeptic", kind: "claude", model: "claude-sonnet", text: "Too costly.", stance: null },
        { seatId: "s2", seatName: "theorist", seatLabel: "Theorist", kind: "codex", model: "gpt-5.4", text: null, stance: null },
        { seatId: "s3", seatName: "big-picture", seatLabel: "Big Picture", kind: "agy", model: "gemini-4-hydrogen-medium", text: "High impact if it works.", stance: null },
      ]);
    }
  });

  it("discloses timed-out rounds with null for unanswered seats and withholds cancelled rounds", () => {
    const messages: BoardMessageView[] = [
      makeMessage({ id: "m1", speakerType: "user", text: "Q1", kind: "around", createdAt: 1000 }),
      makeMessage({ id: "m2", roundId: "r1", speakerType: "seat", seatId: "s1", text: "Answer 1", kind: "around", createdAt: 1100 }),
      makeMessage({ id: "m3", speakerType: "user", text: "Q2", kind: "around", createdAt: 2000 }),
      makeMessage({ id: "m4", roundId: "r2", speakerType: "seat", seatId: "s1", text: "Cancelled partial", kind: "around", createdAt: 2100 }),
    ];
    const rounds: BoardRoundView[] = [
      { id: "r1", boardId: "b1", topicId: "t1", mode: "around", triggerMessageId: "m1", status: "timed_out", turnCount: 1, createdAt: 1001, completedAt: 1500 },
      { id: "r2", boardId: "b1", topicId: "t1", mode: "around", triggerMessageId: "m3", status: "cancelled", turnCount: 1, createdAt: 2001, completedAt: 2200 },
    ];

    const timeline = buildBoardTimeline(seats, messages, rounds);
    expect(timeline).toHaveLength(4);
    const r1 = timeline[1];
    const r2 = timeline[3];
    expect(r1?.type === "round" && r1.disclosed).toBe(true);
    if (r1?.type === "round") {
      expect(r1.cells[0]?.text).toBe("Answer 1");
      expect(r1.cells[1]?.text).toBeNull();
      expect(r1.cells[2]?.text).toBeNull();
    }
    expect(r2?.type === "round" && r2.disclosed).toBe(false);
    if (r2?.type === "round") {
      expect(r2.cells).toEqual([]);
    }
  });
});

describe("advisor place wiring and labeling", () => {
  const ws: WorkstreamView = { id: "ws1", name: "Theory", mainId: "m1", threadIds: ["m1"], orchestratorId: null };
  const advisorAgent: AgentView = {
    key: "herdr:w1:p1",
    id: "a1",
    source: "herdr",
    kind: "claude",
    title: "Skeptic seat",
    status: "idle",
    projects: ["/repo"],
    lastActivityAt: 1000,
    role: "unassigned",
    roleNote: "",
    parentKey: null,
    parentSource: null,
    herdr: { paneId: "w1:p1", workspaceId: "w1", tabId: "t1", name: null, focused: false, agentSession: null },
  };
  const paneOnlyAdvisor: AgentView = {
    ...advisorAgent,
    key: "herdr:w1:p2",
    id: "a2",
    title: "Theorist seat",
    herdr: { paneId: "w1:p2", workspaceId: "w1", tabId: "t1", name: null, focused: false, agentSession: null },
  };

  it("handles older or empty snapshots where boardSeats is omitted or empty", () => {
    const olderSnapshot: Pick<Snapshot, "agents" | "workstreams" | "ideas" | "boardSeats"> = {
      agents: [advisorAgent],
      workstreams: [ws],
      ideas: [],
    };
    const idx = placeIndex(olderSnapshot.agents, olderSnapshot.workstreams ?? [], olderSnapshot.ideas ?? [], olderSnapshot.boardSeats ?? []);
    expect(idx.of(advisorAgent).kind).toBe("unlinked");
    expect(idx.members("ws1")).toEqual([]);
  });

  it("places active board seats as advisors and formats advisor labels", () => {
    const inactiveSeat: BoardSeatView = { ...seats[2]!, agentId: "a3", active: false };
    const paneBoundSeat: BoardSeatView = { ...seats[1]!, agentId: null, paneId: "w1:p2", active: true };
    const idx = placeIndex([advisorAgent, paneOnlyAdvisor], [ws], [], [seats[0]!, paneBoundSeat, inactiveSeat]);

    const p1 = idx.of(advisorAgent);
    expect(p1.kind).toBe("advisor");
    if (p1.kind === "advisor") {
      expect(advisorPlaceText(p1.seatLabel, p1.seatName)).toBe("advisor · Skeptic");
      expect(advisorPlaceTitle(p1.seatLabel, p1.seatName, p1.ws.name)).toBe('Advisory board seat "Skeptic" (@skeptic) in "Theory"');
    }

    const p2 = idx.of(paneOnlyAdvisor);
    expect(p2.kind).toBe("advisor");
    if (p2.kind === "advisor") {
      expect(advisorPlaceText("", p2.seatName)).toBe("advisor · theorist");
    }

    expect(idx.members("ws1").map((a) => a.id)).toEqual(["a1", "a2"]);
  });
});
