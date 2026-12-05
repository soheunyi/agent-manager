// Pure view-model helpers for the Step 1 per-workstream advisory board.

import type {
  BoardMessageView,
  BoardRequestView,
  BoardRoundStatus,
  BoardRoundView,
  BoardSeatKind,
  BoardSeatView,
  BoardStance,
} from "../../shared/types.ts";

export interface RoundSeatCell {
  seatId: string;
  seatName: string;
  seatLabel: string;
  kind: BoardSeatKind;
  model: string | null;
  text: string | null;
  stance: BoardStance | null;
  startupError?: string | null;
}

export type TimelineBlock =
  | {
      type: "user";
      id: string;
      text: string;
      createdAt: number;
    }
  | {
      type: "seat";
      id: string;
      speaker: string;
      kind: BoardSeatKind | null;
      text: string;
      createdAt: number;
    }
  | {
      type: "round";
      id: string;
      status: BoardRoundStatus;
      createdAt: number;
      completedAt: number | null;
      disclosed: boolean;
      pendingCount: number;
      totalSeats: number;
      /** Empty until `disclosed` is true so partial blind-round answers are never shown early. */
      cells: RoundSeatCell[];
    };

/** Blind around-the-table results are disclosed only after the round completes or times out. */
export function isRoundDisclosed(round: BoardRoundView): boolean {
  return round.status === "completed" || round.status === "timed_out";
}

/** Short chip text for an advisor seat place. */
export function advisorPlaceText(seatLabel: string, seatName: string): string {
  const name = seatLabel.trim() || seatName.trim();
  return name ? `advisor · ${name}` : "advisor";
}

/** Tooltip text for an advisor seat place chip. */
export function advisorPlaceTitle(seatLabel: string, seatName: string, workstreamName?: string): string {
  const who = seatLabel.trim() || seatName.trim() || "seat";
  const handle = seatName.trim() ? ` (@${seatName.trim()})` : "";
  return workstreamName
    ? `Advisory board seat "${who}"${handle} in "${workstreamName}"`
    : `Advisory board seat "${who}"${handle}`;
}

export type OpenRoundSeatState = "waiting" | "late" | "answered" | "no_answer" | "start_failed";

export interface OpenRoundSeatStatus {
  seatId: string;
  seatName: string;
  seatLabel: string;
  kind: BoardSeatKind;
  model: string | null;
  status: OpenRoundSeatState;
  placeholder: string;
}

/**
 * Builds per-seat progress placeholders for an open blind round without leaking any answer text or stance.
 * Seats with `late` requests display "no answer yet"; `start_failed` displays the concrete startup error;
 * answered seats display a redacted placeholder until completion.
 */
export function buildOpenRoundSeats(
  seats: readonly BoardSeatView[],
  roundId: string,
  messages: readonly BoardMessageView[],
  openRequests: readonly BoardRequestView[] = [],
  roundRequests: readonly BoardRequestView[] = [],
): OpenRoundSeatStatus[] {
  const activeSeats = seats
    .filter((s) => s.active)
    .slice()
    .sort((a, b) => a.position - b.position || a.createdAt - b.createdAt);

  const allReqs = [...roundRequests, ...openRequests];
  const roundSeatIds = new Set(activeSeats.map((s) => s.id));
  for (const m of messages) {
    if (m.roundId === roundId && m.seatId) roundSeatIds.add(m.seatId);
  }
  for (const r of allReqs) {
    if (r.roundId === roundId) roundSeatIds.add(r.seatId);
  }

  const roundSeats = seats
    .filter((s) => roundSeatIds.has(s.id))
    .slice()
    .sort((a, b) => a.position - b.position || a.createdAt - b.createdAt);

  const reqBySeat = new Map<string, BoardRequestView>();
  for (const r of allReqs) {
    if (r.roundId === roundId) {
      reqBySeat.set(r.seatId, r);
    }
  }
  const msgBySeat = new Map<string, BoardMessageView>();
  for (const m of messages) {
    if (m.roundId === roundId && m.seatId) {
      msgBySeat.set(m.seatId, m);
    }
  }

  return roundSeats.map((seat) => {
    const req = reqBySeat.get(seat.id);
    const msg = msgBySeat.get(seat.id);
    let status: OpenRoundSeatState = "waiting";
    let placeholder = "waiting…";
    if (req?.status === "late") {
      status = "late";
      placeholder = "no answer yet";
    } else if (req?.status === "open") {
      status = "waiting";
      placeholder = "waiting…";
    } else if (msg && msg.kind !== "no-answer" && msg.speakerType === "seat" && msg.text.trim() !== "") {
      status = "answered";
      placeholder = "answered (hidden until round completes)";
    } else if (req?.status === "start_failed" || (!req && !msg && seat.state === "failed")) {
      status = "start_failed";
      placeholder = req?.error || seat.startupError || "Seat failed to start.";
    } else if (
      (msg && msg.kind === "no-answer") ||
      req?.status === "no_answer" ||
      req?.status === "timed_out"
    ) {
      status = "no_answer";
      placeholder = "no answer";
    }
    return {
      seatId: seat.id,
      seatName: seat.name,
      seatLabel: seat.label || seat.name,
      kind: seat.kind,
      model: seat.model,
      status,
      placeholder,
    };
  });
}

/**
 * Builds the chronological timeline for a topic, pairing blind around-the-table rounds with seats.
 * Partial answers in an open or cancelled round are withheld to prevent premature disclosure.
 */
export function buildBoardTimeline(
  seats: readonly BoardSeatView[],
  messages: readonly BoardMessageView[],
  rounds: readonly BoardRoundView[],
  openRequests: readonly BoardRequestView[] = [],
  roundRequests: readonly BoardRequestView[] = [],
): TimelineBlock[] {
  const items: Array<{ sortAt: number; order: number; block: TimelineBlock }> = [];
  const roundById = new Map(rounds.map((r) => [r.id, r]));
  const seatById = new Map(seats.map((s) => [s.id, s]));
  const activeSeats = seats
    .filter((s) => s.active)
    .slice()
    .sort((a, b) => a.position - b.position || a.createdAt - b.createdAt);

  const msgByRoundSeat = new Map<string, BoardMessageView>();
  for (const m of messages) {
    if (m.roundId && m.seatId) {
      msgByRoundSeat.set(`${m.roundId}:${m.seatId}`, m);
    }
  }

  for (const m of messages) {
    const round = m.roundId ? roundById.get(m.roundId) : undefined;
    // Around-the-table seat/system replies belong inside their round block, never loose in the timeline.
    if (round && round.mode === "around" && m.speakerType !== "user") continue;
    if (m.kind === "around" && m.speakerType !== "user") continue;

    if (m.speakerType === "user") {
      items.push({
        sortAt: m.createdAt,
        order: 0,
        block: {
          type: "user",
          id: m.id,
          text: m.text,
          createdAt: m.createdAt,
        },
      });
      continue;
    }

    if (m.speakerType === "seat") {
      const seat = m.seatId ? seatById.get(m.seatId) : undefined;
      items.push({
        sortAt: m.createdAt,
        order: 0,
        block: {
          type: "seat",
          id: m.id,
          speaker: m.seatLabel ?? m.seatName ?? seat?.label ?? "Advisor",
          kind: seat?.kind ?? null,
          text: m.text,
          createdAt: m.createdAt,
        },
      });
    }
  }

  for (const r of rounds) {
    if (r.mode !== "around") continue;
    const disclosed = isRoundDisclosed(r);
    const pendingCount = openRequests.filter(
      (req) => req.roundId === r.id && (req.status === "open" || req.status === "late"),
    ).length;

    const roundSeatIds = new Set(activeSeats.map((s) => s.id));
    for (const m of messages) {
      if (m.roundId === r.id && m.seatId) roundSeatIds.add(m.seatId);
    }
    const allReqs = [...roundRequests, ...openRequests];
    const failedBySeat = new Map<string, string>();
    for (const req of allReqs) {
      if (req.roundId !== r.id) continue;
      roundSeatIds.add(req.seatId);
      if (req.status === "start_failed") {
        failedBySeat.set(req.seatId, req.error || seatById.get(req.seatId)?.startupError || "Seat failed to start.");
      } else {
        failedBySeat.delete(req.seatId);
      }
    }
    const roundSeats = seats
      .filter((s) => roundSeatIds.has(s.id))
      .slice()
      .sort((a, b) => a.position - b.position || a.createdAt - b.createdAt);

    const cells: RoundSeatCell[] = disclosed
      ? roundSeats.map((seat) => {
          const reply = msgByRoundSeat.get(`${r.id}:${seat.id}`);
          const answered = reply && reply.kind !== "no-answer" && reply.speakerType === "seat" && reply.text.trim() !== "";
          const startupError = !answered ? failedBySeat.get(seat.id) : undefined;
          const cell: RoundSeatCell = {
            seatId: seat.id,
            seatName: seat.name,
            seatLabel: seat.label || seat.name,
            kind: seat.kind,
            model: seat.model,
            text: answered ? reply.text : null,
            stance: answered ? reply.stance : null,
          };
          if (startupError) cell.startupError = startupError;
          return cell;
        })
      : [];

    items.push({
      sortAt: r.createdAt,
      order: 1,
      block: {
        type: "round",
        id: r.id,
        status: r.status,
        createdAt: r.createdAt,
        completedAt: r.completedAt,
        disclosed,
        pendingCount,
        totalSeats: roundSeats.length,
        cells,
      },
    });
  }

  items.sort((a, b) => a.sortAt - b.sortAt || a.order - b.order);
  return items.map((x) => x.block);
}
