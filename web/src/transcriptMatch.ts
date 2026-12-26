import type { TranscriptHistoryResponse, TranscriptMessageView, TranscriptSearchHit } from "../../shared/types.ts";
import type { TriageScope } from "../../shared/triage.ts";
import { readTranscriptHistory, searchTranscripts } from "./api.ts";

export interface MatchSelection {
  hit: TranscriptSearchHit;
  query: string;
  scope: TriageScope;
  workstreamId?: string;
}

function sameSession(a: TranscriptSearchHit, b: TranscriptSearchHit): boolean {
  return a.sessionId === b.sessionId && a.provider === b.provider && a.agentKey === b.agentKey &&
    a.workstreamId === b.workstreamId && a.ideaId === b.ideaId;
}

function sameTurn(hit: TranscriptSearchHit, row: TranscriptSearchHit | TranscriptMessageView): boolean {
  return row.sessionId === hit.sessionId && row.provider === hit.provider && row.messageUid === hit.messageUid &&
    row.at === hit.at && row.role === hit.role && row.body === hit.body;
}

export async function openTranscriptMatch(
  { hit, query, scope, workstreamId }: MatchSelection,
  cancelled: () => boolean,
): Promise<{ history: TranscriptHistoryResponse; seq: number } | null> {
  const { sessionId } = hit;
  const filters = { sessionId, scope, workstreamId };
  // Check current session membership. The selected message need not still rank on the first page.
  const [member] = (await searchTranscripts(query, { ...filters, limit: 1 })).hits;
  if (cancelled() || !member || !sameSession(hit, member)) return null;

  const readWindow = async (anchor: TranscriptSearchHit) => {
    // beforeSeq is exclusive. The session may end fewer than five turns after the hit.
    const page = await readTranscriptHistory(sessionId, {
      beforeSeq: (anchor.contextEndSeq ?? anchor.seq) + 1,
      limit: 11,
    });
    if (cancelled() || page.sessionId !== sessionId) return null;
    const index = page.messages.findIndex(m => m.seq === anchor.seq && sameTurn(hit, m));
    if (index < 0) return null;
    const messages = page.messages.slice(Math.max(0, index - 5), index + 6);
    return { history: { ...page, messages }, seq: anchor.seq };
  };

  const result = await readWindow(hit);
  if (result || cancelled() || !hit.messageUid) return result;
  // The disposable cache may have been rebuilt. Retry once only for the same
  // source UID and unchanged body if the anchor or its neighbors were renumbered.
  const fresh = await searchTranscripts(query, { ...filters, limit: 100 });
  const moved = fresh.hits.find(m =>
    (m.seq !== hit.seq || m.contextEndSeq !== hit.contextEndSeq) && sameSession(hit, m) && sameTurn(hit, m)
  );
  return moved && !cancelled() ? readWindow(moved) : null;
}
