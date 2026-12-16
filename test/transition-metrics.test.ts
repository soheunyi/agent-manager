import { describe, expect, it } from "vitest";
import {
  TRANSITION_ROLES,
  aggregateTransitionMetrics,
  type TransitionEvent,
} from "../server/transitionMetrics.ts";

describe("aggregateTransitionMetrics (offline synthetic fixtures)", () => {
  it("returns explicit unknown statuses and null rates/latencies for empty fixtures", () => {
    const report = aggregateTransitionMetrics([]);

    expect(Object.keys(report.byRole)).toEqual([...TRANSITION_ROLES]);
    expect(report.totals).toMatchObject({
      uniqueOrdinaryAttempts: 0,
      denominatorAttempts: 0,
      excludedNonOrdinaryAttempts: 0,
      wakeRequests: 0,
      confirmedTurns: 0,
      uiExposures: 0,
      ratesStatus: "unknown",
      wakeRequestsPer100Attempts: null,
      confirmedTurnsPer100Attempts: null,
      uiExposuresPer100Attempts: null,
      tokens: {
        confirmedWakes: 0,
        attributed: {
          status: "unknown",
          perConfirmedWake: null,
          totalTokens: null,
          coveredConfirmedWakes: 0,
          unknownConfirmedWakes: 0,
          coverageRatio: null,
        },
        cached: {
          status: "unknown",
          perConfirmedWake: null,
          totalTokens: null,
          coveredConfirmedWakes: 0,
          unknownConfirmedWakes: 0,
          coverageRatio: null,
        },
        uncached: {
          status: "unknown",
          perConfirmedWake: null,
          totalTokens: null,
          coveredConfirmedWakes: 0,
          unknownConfirmedWakes: 0,
          coverageRatio: null,
        },
        fullBreakdownConfirmedWakes: 0,
        fullBreakdownCoverageRatio: null,
      },
    });
    expect(report.byProvider).toEqual({});
    expect(report.byRoleProvider).toEqual({});
    expect(report.resultDelivery).toEqual({
      totalOutcomes: 0,
      uniqueResults: 0,
      deliveredCount: 0,
      duplicateCount: 0,
      misroutedCount: 0,
      failedCount: 0,
      unknownOutcomeCount: 0,
      outcomeRatesStatus: "unknown",
      duplicatePer100Outcomes: null,
      misroutedPer100Outcomes: null,
      latencyStatus: "unknown",
      latencySampleCount: 0,
      missingLatencyCount: 0,
      medianLatencyMs: null,
      p90LatencyMs: null,
    });
  });

  it("counts unique ordinary attempts, excludes non-ordinary attempts, and deduplicates events/IDs", () => {
    const events: TransitionEvent[] = [
      // Duplicate eventId replay should be counted once in diagnostics.deduplicatedEvents.
      {
        eventId: "ev-1",
        kind: "attempt",
        attemptId: "att-1",
        attemptKind: "ordinary",
        role: "coordinator",
        provider: "codex",
      },
      {
        eventId: "ev-1",
        kind: "attempt",
        attemptId: "att-1",
        attemptKind: "ordinary",
        role: "coordinator",
        provider: "codex",
      },
      // Same attemptId without eventId also deduplicates to 1 unique ordinary attempt.
      {
        kind: "attempt",
        attemptId: "att-1",
        attemptKind: "ordinary",
        role: "coordinator",
        provider: "codex",
      },
      {
        kind: "attempt",
        attemptId: "att-2",
        attemptKind: "ordinary",
        role: "coordinator",
        provider: "codex",
      },
      // Wake/turn/exposure linked to att-non-ord appears BEFORE the non_ordinary attempt record.
      {
        kind: "wake_request",
        wakeId: "w-non-ord",
        attemptId: "att-non-ord",
        role: "coordinator",
        provider: "codex",
      },
      {
        kind: "turn_confirmed",
        turnId: "t-non-ord",
        wakeId: "w-non-ord",
        attemptId: "att-non-ord",
        role: "coordinator",
        provider: "codex",
      },
      {
        kind: "ui_exposure",
        exposureId: "ui-non-ord",
        attemptId: "att-non-ord",
        role: "coordinator",
        provider: "codex",
      },
      {
        kind: "attempt",
        attemptId: "att-non-ord",
        attemptKind: "non_ordinary",
        role: "coordinator",
        provider: "codex",
      },
      // Ordinary wakes, turns, and UI exposures (with duplicate IDs to verify set semantics).
      {
        kind: "wake_request",
        wakeId: "w-1",
        attemptId: "att-1",
        role: "coordinator",
        provider: "codex",
      },
      {
        kind: "wake_request",
        wakeId: "w-1",
        attemptId: "att-1",
        role: "coordinator",
        provider: "codex",
      },
      {
        kind: "wake_request",
        wakeId: "w-2",
        attemptId: "att-2",
        role: "coordinator",
        provider: "codex",
      },
      {
        kind: "wake_request",
        wakeId: "w-3",
        attemptId: "att-2",
        role: "coordinator",
        provider: "codex",
      },
      {
        kind: "turn_confirmed",
        turnId: "t-1",
        wakeId: "w-1",
        attemptId: "att-1",
        role: "coordinator",
        provider: "codex",
      },
      {
        kind: "ui_exposure",
        exposureId: "ui-1",
        attemptId: "att-1",
        role: "coordinator",
        provider: "codex",
      },
    ];

    const report = aggregateTransitionMetrics(events);

    expect(report.totals).toMatchObject({
      uniqueOrdinaryAttempts: 2,
      denominatorAttempts: 2,
      excludedNonOrdinaryAttempts: 1,
      wakeRequests: 3,
      confirmedTurns: 1,
      uiExposures: 1,
      ratesStatus: "known",
      wakeRequestsPer100Attempts: 150,
      confirmedTurnsPer100Attempts: 50,
      uiExposuresPer100Attempts: 50,
    });
    expect(report.byRole.coordinator).toMatchObject({
      uniqueOrdinaryAttempts: 2,
      wakeRequestsPer100Attempts: 150,
      confirmedTurnsPer100Attempts: 50,
      uiExposuresPer100Attempts: 50,
    });
    expect(report.byRole.worker).toMatchObject({
      uniqueOrdinaryAttempts: 0,
      ratesStatus: "unknown",
      wakeRequestsPer100Attempts: null,
      confirmedTurnsPer100Attempts: null,
      uiExposuresPer100Attempts: null,
    });
    expect(report.diagnostics.deduplicatedEvents).toBe(1);
    expect(report.diagnostics.excludedNonOrdinaryEvents).toBe(3);
  });

  it("breaks down wake/turn/exposure per 100 across all 4 roles and providers (missing provider as unknown)", () => {
    const events: TransitionEvent[] = [
      { kind: "attempt", attemptId: "c1", attemptKind: "ordinary", role: "coordinator", provider: "claude" },
      { kind: "wake_request", wakeId: "cw1", attemptId: "c1", role: "coordinator", provider: "claude" },
      { kind: "turn_confirmed", turnId: "ct1", wakeId: "cw1", attemptId: "c1", role: "coordinator", provider: "claude" },
      { kind: "ui_exposure", exposureId: "cu1", attemptId: "c1", role: "coordinator", provider: "claude" },

      { kind: "attempt", attemptId: "m1", attemptKind: "ordinary", role: "main", provider: "agy" },
      { kind: "attempt", attemptId: "m2", attemptKind: "ordinary", role: "main", provider: "agy" },
      { kind: "wake_request", wakeId: "mw1", attemptId: "m1", role: "main", provider: "agy" },
      { kind: "ui_exposure", exposureId: "mu1", attemptId: "m1", role: "main", provider: "agy" },
      { kind: "ui_exposure", exposureId: "mu2", attemptId: "m2", role: "main", provider: "agy" },

      { kind: "attempt", attemptId: "i1", attemptKind: "ordinary", role: "idea", provider: "codex" },
      { kind: "wake_request", wakeId: "iw1", attemptId: "i1", role: "idea", provider: "codex" },
      { kind: "turn_confirmed", turnId: "it1", wakeId: "iw1", attemptId: "i1", role: "idea", provider: "codex" },

      // Worker with missing/whitespace provider normalizes to "unknown".
      { kind: "attempt", attemptId: "w1", attemptKind: "ordinary", role: "worker", provider: "   " },
      { kind: "turn_confirmed", turnId: "wt1", attemptId: "w1", role: "worker", provider: null },
    ];

    const report = aggregateTransitionMetrics(events);

    expect(report.byRole.coordinator).toMatchObject({
      uniqueOrdinaryAttempts: 1,
      wakeRequestsPer100Attempts: 100,
      confirmedTurnsPer100Attempts: 100,
      uiExposuresPer100Attempts: 100,
    });
    expect(report.byRole.main).toMatchObject({
      uniqueOrdinaryAttempts: 2,
      wakeRequestsPer100Attempts: 50,
      confirmedTurnsPer100Attempts: 0,
      uiExposuresPer100Attempts: 100,
    });
    expect(report.byRole.idea).toMatchObject({
      uniqueOrdinaryAttempts: 1,
      wakeRequestsPer100Attempts: 100,
      confirmedTurnsPer100Attempts: 100,
      uiExposuresPer100Attempts: 0,
    });
    expect(report.byRole.worker).toMatchObject({
      uniqueOrdinaryAttempts: 1,
      wakeRequestsPer100Attempts: 0,
      confirmedTurnsPer100Attempts: 100,
      uiExposuresPer100Attempts: 0,
    });

    expect(Object.keys(report.byProvider)).toEqual(["agy", "claude", "codex", "unknown"]);
    expect(report.byProvider.unknown).toMatchObject({
      uniqueOrdinaryAttempts: 1,
      confirmedTurns: 1,
      confirmedTurnsPer100Attempts: 100,
    });
    expect(report.byRoleProvider["main:agy"]).toMatchObject({
      role: "main",
      provider: "agy",
      uniqueOrdinaryAttempts: 2,
      uiExposuresPer100Attempts: 100,
    });
  });

  it("computes attributed tokens per confirmed wake with cached/uncached coverage and missing as unknown", () => {
    const events: TransitionEvent[] = [
      // Wake 1: full cached + uncached breakdown (attributed summed from both explicit parts).
      {
        kind: "turn_confirmed",
        turnId: "t1",
        wakeId: "w1",
        role: "coordinator",
        provider: "claude",
      },
      {
        kind: "wake_tokens",
        wakeId: "w1",
        tokens: { cachedTokens: 600, uncachedTokens: 400 },
      },
      // Wake 2: attributedTokens only (cached & uncached missing -> MUST stay unknown, not inferred).
      {
        kind: "wake_confirmed",
        wakeId: "w2",
        role: "coordinator",
        provider: "claude",
        tokens: { attributedTokens: 2000 },
      },
      // Wake 3: cachedTokens only (attributed & uncached missing -> unknown).
      {
        kind: "wake_confirmed",
        wakeId: "w3",
        role: "coordinator",
        provider: "claude",
      },
      {
        kind: "wake_tokens",
        wakeId: "w3",
        tokens: { cachedTokens: 300 },
      },
      // Wake 4: confirmed wake with zero token evidence at all -> unknown across all 3.
      {
        kind: "wake_confirmed",
        wakeId: "w4",
        role: "coordinator",
        provider: "claude",
      },
      // Unconfirmed wake token event -> must NOT enter confirmed-wake averages.
      {
        kind: "wake_tokens",
        wakeId: "w-unconfirmed",
        role: "coordinator",
        provider: "claude",
        tokens: { attributedTokens: 99999, cachedTokens: 99999, uncachedTokens: 0 },
      },
    ];

    const report = aggregateTransitionMetrics(events);
    const tok = report.byRole.coordinator.tokens;

    expect(tok.confirmedWakes).toBe(4);
    expect(tok.attributed).toEqual({
      status: "known",
      perConfirmedWake: 1500, // (1000 + 2000) / 2 covered wakes
      totalTokens: 3000,
      coveredConfirmedWakes: 2,
      unknownConfirmedWakes: 2,
      coverageRatio: 0.5,
    });
    expect(tok.cached).toEqual({
      status: "known",
      perConfirmedWake: 450, // (600 + 300) / 2 covered wakes
      totalTokens: 900,
      coveredConfirmedWakes: 2,
      unknownConfirmedWakes: 2,
      coverageRatio: 0.5,
    });
    expect(tok.uncached).toEqual({
      status: "known",
      perConfirmedWake: 400, // 400 / 1 covered wake
      totalTokens: 400,
      coveredConfirmedWakes: 1,
      unknownConfirmedWakes: 3,
      coverageRatio: 0.25,
    });
    expect(tok.fullBreakdownConfirmedWakes).toBe(1);
    expect(tok.fullBreakdownCoverageRatio).toBe(0.25);
    expect(report.diagnostics.unconfirmedWakeTokenEvents).toBe(1);
  });

  it("keeps multi-part wake token fields unknown if any usageId lacks that field, and avoids double-counting inline tokens", () => {
    const events: TransitionEvent[] = [
      // Redundant inline tokens on both wake_confirmed and turn_confirmed for same wakeId merge without doubling.
      {
        kind: "wake_confirmed",
        wakeId: "w-single",
        role: "idea",
        provider: "codex",
        tokens: { attributedTokens: 500, cachedTokens: 350, uncachedTokens: 150 },
      },
      {
        kind: "turn_confirmed",
        turnId: "t-single",
        wakeId: "w-single",
        role: "idea",
        provider: "codex",
        tokens: { attributedTokens: 500, cachedTokens: 350, uncachedTokens: 150 },
      },
      // Multi-part wake where usageId "u2" omits cachedTokens -> wake cached stays unknown.
      {
        kind: "wake_confirmed",
        wakeId: "w-multi",
        role: "worker",
        provider: "codex",
      },
      {
        kind: "wake_tokens",
        wakeId: "w-multi",
        usageId: "u1",
        tokens: { attributedTokens: 100, cachedTokens: 80, uncachedTokens: 20 },
      },
      {
        kind: "wake_tokens",
        wakeId: "w-multi",
        usageId: "u2",
        tokens: { attributedTokens: 200 },
      },
    ];

    const report = aggregateTransitionMetrics(events);

    expect(report.byRole.idea.tokens.attributed.totalTokens).toBe(500);
    expect(report.byRole.worker.tokens.attributed).toMatchObject({
      status: "known",
      totalTokens: 300,
      perConfirmedWake: 300,
    });
    expect(report.byRole.worker.tokens.cached).toMatchObject({
      status: "unknown",
      totalTokens: null,
      perConfirmedWake: null,
      unknownConfirmedWakes: 1,
    });
    expect(report.byRole.worker.tokens.uncached).toMatchObject({
      status: "unknown",
      totalTokens: null,
      perConfirmedWake: null,
      unknownConfirmedWakes: 1,
    });
  });

  it("computes result delivery median/p90, duplicate, and misrouted outcomes without time inference", () => {
    // Ten delivered results with latencies [10, 20, 30, 40, 50, 60, 70, 80, 90, 100] -> median 55, p90 90.
    const events: TransitionEvent[] = [];
    for (let i = 1; i <= 10; i += 1) {
      if (i % 2 === 0) {
        events.push({
          kind: "result_emitted",
          resultId: `r-${i}`,
          atMs: 1_000,
          expectedTarget: `target-${i}`,
        });
        events.push({
          kind: "result_delivery",
          resultId: `r-${i}`,
          atMs: 1_000 + i * 10,
          outcome: "delivered",
          actualTarget: `target-${i}`,
        });
      } else {
        events.push({
          kind: "result_delivery",
          resultId: `r-${i}`,
          deliveryLatencyMs: i * 10,
          outcome: "delivered",
        });
      }
    }

    // Duplicate of r-1 (arriving as second delivery for r-1) + explicit duplicate outcome.
    events.push(
      {
        kind: "result_delivery",
        resultId: "r-1",
        atMs: 5_000,
        outcome: "delivered",
      },
      {
        kind: "result_delivery",
        resultId: "r-dup-explicit",
        outcome: "duplicate",
      },
      // Target mismatch overrides "delivered" -> misrouted and excluded from latency samples.
      {
        kind: "result_emitted",
        resultId: "r-mis-1",
        atMs: 1_000,
        expectedTarget: "coord-a",
      },
      {
        kind: "result_delivery",
        resultId: "r-mis-1",
        atMs: 1_005,
        outcome: "delivered",
        actualTarget: "coord-b",
      },
      // Explicit misrouted outcome.
      {
        kind: "result_delivery",
        resultId: "r-mis-2",
        outcome: "misrouted",
      },
      // Delivered without latency timestamps -> missingLatencyCount (not synthesized from wall clock).
      {
        kind: "result_delivery",
        resultId: "r-no-lat",
        atMs: 2_000,
        outcome: "delivered",
      },
      // Invalid negative latency -> invalidLatencyEvents + missingLatencyCount.
      {
        kind: "result_delivery",
        resultId: "r-neg-lat",
        deliveryLatencyMs: -15,
        outcome: "delivered",
      },
      {
        kind: "result_delivery",
        resultId: "r-fail",
        outcome: "failed",
      },
      {
        kind: "result_delivery",
        resultId: "r-unk",
      },
    );

    const report = aggregateTransitionMetrics(events);

    expect(report.resultDelivery).toEqual({
      totalOutcomes: 18,
      uniqueResults: 17,
      deliveredCount: 12,
      duplicateCount: 2,
      misroutedCount: 2,
      failedCount: 1,
      unknownOutcomeCount: 1,
      outcomeRatesStatus: "known",
      duplicatePer100Outcomes: (2 / 18) * 100,
      misroutedPer100Outcomes: (2 / 18) * 100,
      latencyStatus: "known",
      latencySampleCount: 10,
      missingLatencyCount: 2,
      medianLatencyMs: 55,
      p90LatencyMs: 90,
    });
    expect(report.diagnostics.invalidLatencyEvents).toBe(1);
  });

  it("is deterministic across event array permutations", () => {
    const forward: TransitionEvent[] = [
      { kind: "attempt", attemptId: "a1", attemptKind: "ordinary", role: "coordinator", provider: "codex" },
      { kind: "wake_request", wakeId: "w1", attemptId: "a1", role: "coordinator", provider: "codex" },
      { kind: "turn_confirmed", turnId: "t1", wakeId: "w1", attemptId: "a1", role: "coordinator", provider: "codex" },
      { kind: "wake_tokens", wakeId: "w1", tokens: { attributedTokens: 250, cachedTokens: 150, uncachedTokens: 100 } },
      { kind: "ui_exposure", exposureId: "u1", attemptId: "a1", role: "coordinator", provider: "codex" },
      { kind: "result_emitted", resultId: "r1", atMs: 100, expectedTarget: "main" },
      { kind: "result_delivery", resultId: "r1", deliveryId: "d1", atMs: 140, outcome: "delivered", actualTarget: "main" },
      { kind: "result_delivery", resultId: "r1", deliveryId: "d2", atMs: 250, outcome: "delivered", actualTarget: "main" },
    ];

    const reversed = [...forward].reverse();

    expect(aggregateTransitionMetrics(forward)).toEqual(aggregateTransitionMetrics(reversed));
  });

  it("ignores negative/non-finite token values and counts unknown runtime roles cleanly", () => {
    const malformed = [
      { kind: "wake_confirmed", wakeId: "w1", role: "coordinator", provider: "claude" },
      {
        kind: "wake_tokens",
        wakeId: "w1",
        tokens: { attributedTokens: Number.NaN, cachedTokens: -5, uncachedTokens: Number.POSITIVE_INFINITY },
      },
      { kind: "attempt", attemptId: "bad-role", attemptKind: "ordinary", role: "subagent" },
    ] as unknown as TransitionEvent[];

    const report = aggregateTransitionMetrics(malformed);

    expect(report.byRole.coordinator.tokens.attributed.status).toBe("unknown");
    expect(report.byRole.coordinator.tokens.cached.status).toBe("unknown");
    expect(report.byRole.coordinator.tokens.uncached.status).toBe("unknown");
    expect(report.diagnostics.unknownRoleEvents).toBe(1);
  });
});
