// Native TypeScript EN/KO deterministic router scoring & Korean particle stripping for M2b.
// Scores ONLY eligible linked AM destinations (never workers, board advisors, unlinked, or stopped agents).

import { placeIndex } from "./places.ts";
import type {
  AgentView,
  BoardSeatView,
  IdeaView,
  RouterCandidateView,
  RouterFindResponse,
  RouterMatchSource,
  TranscriptSearchHit,
  WorkstreamView,
} from "./types.ts";

/** Minimum score and margin required to unlock gated Auto routing without extra confirmation. */
export const AUTO_MIN_SCORE = 60;
export const AUTO_MIN_MARGIN = 22;
/** Transcript hits older than this age always require explicit confirmation (never Auto). */
export const OLDER_TRANSCRIPT_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Common Korean postpositions/particles sorted longest-first for conservative suffix stripping.
 * Stripped only when the remaining Hangul stem has at least 2 characters so short stems are not mangled.
 */
const KO_PARTICLES = [
  "에서는",
  "에서도",
  "에게서",
  "으로는",
  "으로도",
  "까지는",
  "부터는",
  "이라는",
  "에서는",
  "에서",
  "에게",
  "한테",
  "으로",
  "까지",
  "부터",
  "처럼",
  "보다",
  "라도",
  "이나",
  "이랑",
  "하고",
  "에는",
  "에도",
  "과는",
  "와는",
  "은",
  "는",
  "이",
  "가",
  "을",
  "를",
  "에",
  "로",
  "와",
  "과",
  "도",
  "만",
  "의",
  "께",
  "나",
  "랑",
] as const;

const EN_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "about",
  "into",
  "your",
  "please",
  "check",
  "send",
  "to",
  "in",
  "on",
  "of",
  "at",
  "is",
  "be",
  "a",
  "an",
]);

function isHangulWord(token: string): boolean {
  return /^[\uAC00-\uD7A3]+$/.test(token);
}

/** Strips a trailing Korean particle from a Hangul token when the stem remains >= 2 Hangul syllables. */
export function stripKoreanParticle(token: string): string {
  if (!isHangulWord(token) || token.length < 3) return token;
  for (const p of KO_PARTICLES) {
    if (token.endsWith(p) && token.length - p.length >= 2) {
      return token.slice(0, token.length - p.length);
    }
  }
  return token;
}

/**
 * Normalizes EN/KO text into deduplicated searchable terms with Korean particle stripping
 * and light English plural/suffix normalization.
 */
export function tokenizeRouterText(raw: string): string[] {
  const normalized = raw.normalize("NFKC").toLowerCase();
  const rawTokens = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  const out = new Set<string>();
  for (const tok of rawTokens) {
    if (tok.length < 2) continue;
    if (EN_STOPWORDS.has(tok)) continue;
    if (isHangulWord(tok)) {
      const stem = stripKoreanParticle(tok);
      out.add(stem);
      if (stem !== tok) out.add(tok);
    } else {
      out.add(tok);
      if (/^[a-z]{4,}s$/.test(tok) && !tok.endsWith("ss")) {
        out.add(tok.slice(0, -1));
      }
    }
  }
  return [...out];
}

export interface EligibleDestination {
  agent: AgentView;
  placeKind: "main" | "idea" | "thread";
  workstreamId: string;
  workstreamName: string;
  ideaId: string | null;
  ideaName: string | null;
  targetRef: string;
  liveSessionId: string | null;
  livePaneId: string | null;
}

/**
 * Collects ONLY eligible linked AM destinations:
 * - Workstream Main thread, top-level workstream threads, and idea-linked user threads.
 * - Explicitly EXCLUDES workers (`role === "executor"` or `place.kind === "worker"`),
 *   orchestrators, advisory board seats, unlinked/hidden agents, and stopped agents.
 */
export function listEligibleRouterDestinations(
  agents: readonly AgentView[],
  workstreams: readonly WorkstreamView[],
  ideas: readonly IdeaView[],
  boardSeats: readonly BoardSeatView[] = [],
  workstreamFilter?: string,
): EligibleDestination[] {
  const places = placeIndex([...agents], [...workstreams], [...ideas], [...boardSeats]);
  const ideaById = new Map(ideas.map((i) => [i.id, i]));
  const out: EligibleDestination[] = [];

  for (const agent of agents) {
    if (!agent.id || agent.stopped) continue;
    if (agent.role === "executor" || agent.role === "orchestrator") continue;
    const place = places.of(agent);
    if (place.kind !== "main" && place.kind !== "idea") continue;
    if (workstreamFilter && place.ws.id !== workstreamFilter) continue;

    const ideaObj = agent.ideaId && agent.ideaId !== place.ws.id ? ideaById.get(agent.ideaId) ?? null : null;
    // Reject pending-new ideas as automatic routing destinations.
    if (ideaObj && ideaObj.pending === "new") continue;

    const placeKind: "main" | "idea" | "thread" =
      place.kind === "main" ? "main" : ideaObj ? "idea" : "thread";
    const livePaneId = agent.location?.kind === "herdr" ? agent.location.paneId : (agent.herdr?.paneId ?? null);
    const liveSessionId =
      agent.app?.cliSessionId ??
      agent.app?.id ??
      (agent.sessionUnknown ? null : (agent.session?.id ?? agent.herdr?.agentSession ?? null));
    const targetRef = livePaneId ?? agent.key;

    out.push({
      agent,
      placeKind,
      workstreamId: place.ws.id,
      workstreamName: place.ws.name,
      ideaId: ideaObj ? ideaObj.id : null,
      ideaName: ideaObj ? ideaObj.name : null,
      targetRef,
      liveSessionId,
      livePaneId,
    });
  }
  return out;
}

function overlapCount(queryTerms: readonly string[], fieldTerms: readonly string[]): string[] {
  const fieldSet = new Set(fieldTerms);
  const matched: string[] = [];
  for (const qt of queryTerms) {
    if (fieldSet.has(qt)) {
      matched.push(qt);
      continue;
    }
    // Allow Korean stem prefix match (e.g. "배포" matching "배포했습니다").
    if (isHangulWord(qt) && qt.length >= 2) {
      for (const ft of fieldTerms) {
        if (isHangulWord(ft) && (ft.startsWith(qt) || qt.startsWith(ft))) {
          matched.push(qt);
          break;
        }
      }
    }
  }
  return matched;
}

/**
 * Deterministically ranks eligible linked AM destinations for an EN/KO user query.
 * Incorporates optional M2a transcript search hits while gating Auto on strict score/margin
 * thresholds and requiring explicit confirmation for inferred or older-transcript matches.
 */
export function scoreRouterCandidates(input: {
  query: string;
  agents: readonly AgentView[];
  workstreams: readonly WorkstreamView[];
  ideas: readonly IdeaView[];
  boardSeats?: readonly BoardSeatView[];
  workstreamId?: string;
  transcriptHits?: readonly TranscriptSearchHit[];
  now?: number;
  limit?: number;
}): RouterFindResponse {
  const query = input.query.trim();
  const now = input.now ?? Date.now();
  const limit = Math.max(1, Math.min(20, input.limit ?? 8));
  if (!query) {
    return { query: "", candidates: [], autoEligible: false, ambiguityReason: "Enter a query to find destinations." };
  }

  const eligible = listEligibleRouterDestinations(
    input.agents,
    input.workstreams,
    input.ideas,
    input.boardSeats ?? [],
    input.workstreamId,
  );
  if (eligible.length === 0) {
    return { query, candidates: [], autoEligible: false, ambiguityReason: "No eligible linked threads found." };
  }

  const normQuery = query.normalize("NFKC").toLowerCase();
  const queryTerms = tokenizeRouterText(query);

  // Index optional transcript hits by agentKey.
  const bestHitByAgent = new Map<string, TranscriptSearchHit>();
  for (const hit of input.transcriptHits ?? []) {
    if (!hit.agentKey) continue;
    const prev = bestHitByAgent.get(hit.agentKey);
    if (!prev || hit.at > prev.at) bestHitByAgent.set(hit.agentKey, hit);
  }

  const scored: RouterCandidateView[] = [];
  for (const dest of eligible) {
    const titleTerms = tokenizeRouterText(dest.agent.title);
    const ideaTerms = dest.ideaName ? tokenizeRouterText(dest.ideaName) : [];
    const wsTerms = tokenizeRouterText(dest.workstreamName);
    const taskTerms = dest.agent.task?.text ? tokenizeRouterText(dest.agent.task.text) : [];

    const titleNorm = dest.agent.title.normalize("NFKC").toLowerCase();
    const ideaNorm = dest.ideaName ? dest.ideaName.normalize("NFKC").toLowerCase() : "";

    let score = 0;
    const matchedSet = new Set<string>();
    let matchSource: RouterMatchSource = "title";
    let snippet: string | null = null;

    // Exact phrase match on idea name or thread title.
    const exactIdea = ideaNorm.length >= 3 && (normQuery.includes(ideaNorm) || ideaNorm === normQuery);
    const exactTitle = titleNorm.length >= 3 && (normQuery.includes(titleNorm) || titleNorm === normQuery);
    if (exactIdea) {
      score += 85;
      matchSource = "exact";
      matchedSet.add(dest.ideaName!);
    } else if (exactTitle) {
      score += 80;
      matchSource = "exact";
      matchedSet.add(dest.agent.title);
    }

    const mIdea = overlapCount(queryTerms, ideaTerms);
    const mTitle = overlapCount(queryTerms, titleTerms);
    const mWs = overlapCount(queryTerms, wsTerms);
    const mTask = overlapCount(queryTerms, taskTerms);

    for (const t of [...mIdea, ...mTitle, ...mWs, ...mTask]) matchedSet.add(t);

    score += mIdea.length * 34 + mTitle.length * 28 + mTask.length * 16 + mWs.length * 12;

    if (matchSource !== "exact") {
      if (mIdea.length >= mTitle.length && mIdea.length > 0) matchSource = "idea";
      else if (mTitle.length > 0) matchSource = "title";
    }

    // Coverage bonus when most query terms match this candidate's canonical metadata.
    const directMatches = new Set([...mIdea, ...mTitle, ...mWs, ...mTask]).size;
    if (queryTerms.length > 0 && directMatches === queryTerms.length && directMatches >= 2) {
      score += 20;
    }

    const hit = bestHitByAgent.get(dest.agent.key);
    if (hit) {
      const isOlder = now - hit.at > OLDER_TRANSCRIPT_AGE_MS;
      snippet = hit.snippet;
      if (score === 0) {
        score += isOlder ? 24 : 38;
        matchSource = isOlder ? "older_transcript" : "recent_transcript";
      } else {
        score += isOlder ? 6 : 14;
      }
    }

    if (score <= 0) continue;

    // Inferred matches (weak score, transcript-only, or older transcript) require confirmation.
    const requiresConfirmation =
      matchSource === "older_transcript" ||
      matchSource === "recent_transcript" ||
      score < AUTO_MIN_SCORE;

    scored.push({
      agentId: dest.agent.id,
      agentKey: dest.agent.key,
      title: dest.agent.title,
      provider: dest.agent.source,
      kind: dest.agent.kind,
      placeKind: dest.placeKind,
      workstreamId: dest.workstreamId,
      workstreamName: dest.workstreamName,
      ideaId: dest.ideaId,
      ideaName: dest.ideaName,
      targetRef: dest.targetRef,
      liveSessionId: dest.liveSessionId,
      livePaneId: dest.livePaneId,
      score,
      matchSource,
      matchedTerms: [...matchedSet],
      requiresConfirmation,
      snippet,
    });
  }

  scored.sort((a, b) => b.score - a.score || a.agentKey.localeCompare(b.agentKey));
  const candidates = scored.slice(0, limit);

  if (candidates.length === 0) {
    return { query, candidates: [], autoEligible: false, ambiguityReason: "No linked thread matched this query." };
  }

  const top = candidates[0]!;
  const second = candidates[1];
  const margin = second ? top.score - second.score : top.score;

  let autoEligible = true;
  let ambiguityReason: string | null = null;

  if (top.matchSource === "older_transcript") {
    autoEligible = false;
    ambiguityReason = "Matched an older transcript message (>24h); explicit confirmation required.";
  } else if (top.matchSource === "recent_transcript") {
    autoEligible = false;
    ambiguityReason = "Inferred from transcript snippet only; explicit confirmation required.";
  } else if (top.score < AUTO_MIN_SCORE) {
    autoEligible = false;
    ambiguityReason = `Top match confidence (${top.score}) is below the Auto threshold (${AUTO_MIN_SCORE}); confirm target first.`;
  } else if (second && margin < AUTO_MIN_MARGIN) {
    autoEligible = false;
    ambiguityReason = `Ambiguous match between "${top.title}" (${top.score}) and "${second.title}" (${second.score}); choose target explicitly.`;
  }

  // If Auto is gated due to ambiguity, mark top candidate as requiring confirmation too.
  if (!autoEligible) {
    top.requiresConfirmation = true;
  }

  return { query, candidates, autoEligible, ambiguityReason };
}
