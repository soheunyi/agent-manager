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
      { kind: "observation_coverage", covered: true },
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

  it("uses common workstream unique ordinary attempts for Idea wakes per 100 (100 worker attempts + 20 Idea wakes = 20 per 100)", () => {
    const events: TransitionEvent[] = [];
    for (let i = 1; i <= 100; i += 1) {
      events.push({
        kind: "attempt",
        attemptId: `worker-att-${i}`,
        attemptKind: "ordinary",
        role: "worker",
        provider: "codex",
      });
    }
    for (let i = 1; i <= 20; i += 1) {
      events.push({
        kind: "wake_request",
        wakeId: `idea-wake-${i}`,
        role: "idea",
        provider: "codex",
      });
    }

    events.push({ kind: "observation_coverage", role: "worker", channels: ["wake_request"] });
    const report = aggregateTransitionMetrics(events);

    expect(report.totals.uniqueOrdinaryAttempts).toBe(100);
    expect(report.byRole.worker.uniqueOrdinaryAttempts).toBe(100);
    expect(report.byRole.idea.uniqueOrdinaryAttempts).toBe(0);
    expect(report.byRole.idea.workstreamDenominatorAttempts).toBe(100);
    expect(report.byRole.idea.wakeRequests).toBe(20);
    expect(report.byRole.idea.wakeRequestsPer100WorkstreamAttempts).toBe(20);
    expect(report.byRole.idea.workstreamRates.wakeRequests).toEqual({
      status: "observed",
      count: 20,
      per100WorkstreamAttempts: 20,
    });
    // Explicit worker wake coverage establishes that zero requests were observed.
    expect(report.byRole.worker.observationCoverage).toBe("observed");
    expect(report.byRole.worker.workstreamRates.wakeRequests).toEqual({
      status: "zero_observed",
      count: 0,
      per100WorkstreamAttempts: 0,
    });
    // Coordinator and main had no events and no observation_coverage -> no_coverage (null).
    expect(report.byRole.coordinator.observationCoverage).toBe("no_coverage");
    expect(report.byRole.coordinator.workstreamRates.wakeRequests).toEqual({
      status: "no_coverage",
      count: 0,
      per100WorkstreamAttempts: null,
    });
    expect(report.byRole.main.observationCoverage).toBe("no_coverage");
    expect(report.byRole.main.wakeRequestsPer100WorkstreamAttempts).toBeNull();
  });

  it("distinguishes explicit zero_observed coverage from no_coverage per role and channel", () => {
    const events: TransitionEvent[] = [
      { kind: "attempt", attemptId: "w-1", attemptKind: "ordinary", role: "worker", provider: "codex" },
      { kind: "attempt", attemptId: "w-2", attemptKind: "ordinary", role: "worker", provider: "codex" },
      { kind: "observation_coverage", role: "coordinator", covered: true },
      { kind: "observation_coverage", role: "main", channels: ["wake_request"], covered: true },
      { kind: "observation_coverage", role: "idea", covered: false },
    ];

    const report = aggregateTransitionMetrics(events);

    expect(report.byRole.coordinator.observationCoverage).toBe("zero_observed");
    expect(report.byRole.coordinator.workstreamRates.wakeRequests).toEqual({
      status: "zero_observed",
      count: 0,
      per100WorkstreamAttempts: 0,
    });
    expect(report.byRole.main.observationCoverage).toBe("zero_observed");
    expect(report.byRole.main.workstreamRates.wakeRequests).toEqual({
      status: "zero_observed",
      count: 0,
      per100WorkstreamAttempts: 0,
    });
    expect(report.byRole.main.workstreamRates.uiExposures).toEqual({
      status: "no_coverage",
      count: 0,
      per100WorkstreamAttempts: null,
    });
    expect(report.byRole.idea.observationCoverage).toBe("no_coverage");
    expect(report.byRole.idea.wakeRequestsPer100WorkstreamAttempts).toBeNull();
  });

  it("marks conflicting token evidence unknown without summing or silently preferring", () => {
    const conflictOnly: TransitionEvent[] = [
      // Conflict 1: two wake_tokens records for same wakeId disagree.
      { kind: "wake_confirmed", wakeId: "wc-1", role: "coordinator", provider: "claude" },
      { kind: "wake_tokens", wakeId: "wc-1", tokens: { attributedTokens: 500, cachedTokens: 300, uncachedTokens: 200 } },
      { kind: "wake_tokens", wakeId: "wc-1", tokens: { attributedTokens: 900, cachedTokens: 500, uncachedTokens: 400 } },
      // Conflict 2: inline tokens on wake_confirmed disagree with turn_confirmed.
      { kind: "wake_confirmed", wakeId: "wc-2", role: "coordinator", provider: "claude", tokens: { attributedTokens: 400 } },
      { kind: "turn_confirmed", turnId: "tc-2", wakeId: "wc-2", role: "coordinator", provider: "claude", tokens: { attributedTokens: 600 } },
      // Conflict 3: single record internally inconsistent (cached + uncached > attributed).
      { kind: "wake_confirmed", wakeId: "wc-3", role: "coordinator", provider: "claude" },
      { kind: "wake_tokens", wakeId: "wc-3", tokens: { attributedTokens: 100, cachedTokens: 80, uncachedTokens: 50 } },
      // Conflict 4: wake_tokens metadata role disagrees with confirmed wake role.
      { kind: "wake_confirmed", wakeId: "wc-4", role: "coordinator", provider: "claude" },
      { kind: "wake_tokens", wakeId: "wc-4", role: "idea", provider: "claude", tokens: { attributedTokens: 250, cachedTokens: 100, uncachedTokens: 150 } },
    ];

    const onlyConflictsReport = aggregateTransitionMetrics(conflictOnly);
    expect(onlyConflictsReport.diagnostics.conflictingTokenEvents).toBe(4);
    expect(onlyConflictsReport.byRole.coordinator.tokens).toMatchObject({
      confirmedWakes: 4,
      attributed: { status: "unknown", totalTokens: null, perConfirmedWake: null, coveredConfirmedWakes: 0, unknownConfirmedWakes: 4 },
      cached: { status: "unknown", totalTokens: null, perConfirmedWake: null, coveredConfirmedWakes: 0, unknownConfirmedWakes: 4 },
      uncached: { status: "unknown", totalTokens: null, perConfirmedWake: null, coveredConfirmedWakes: 0, unknownConfirmedWakes: 4 },
    });

    // Adding one clean wake preserves only the non-conflicting wake in covered counts and totals.
    const withClean = aggregateTransitionMetrics([
      ...conflictOnly,
      { kind: "wake_confirmed", wakeId: "w-clean", role: "coordinator", provider: "claude" },
      { kind: "wake_tokens", wakeId: "w-clean", tokens: { attributedTokens: 200, cachedTokens: 120, uncachedTokens: 80 } },
    ]);
    expect(withClean.byRole.coordinator.tokens).toMatchObject({
      confirmedWakes: 5,
      attributed: { status: "known", totalTokens: 200, perConfirmedWake: 200, coveredConfirmedWakes: 1, unknownConfirmedWakes: 4 },
      cached: { status: "known", totalTokens: 120, perConfirmedWake: 120, coveredConfirmedWakes: 1, unknownConfirmedWakes: 4 },
      uncached: { status: "known", totalTokens: 80, perConfirmedWake: 80, coveredConfirmedWakes: 1, unknownConfirmedWakes: 4 },
    });
  });
});

it("does not infer visibility or confirmed turns from observed worker attempts or wake requests", () => {
  const report = aggregateTransitionMetrics([
    { kind: "attempt", attemptId: "1", attemptKind: "ordinary", role: "worker", provider: "codex" },
    { kind: "wake_request", wakeId: "1", role: "idea", provider: "codex" },
  ]);
  expect(report.totals.uiExposuresPer100Attempts).toBeNull();
  expect(report.byRole.idea.uiExposuresPer100WorkstreamAttempts).toBeNull();
  expect(report.byRole.idea.confirmedTurnsPer100WorkstreamAttempts).toBeNull();
  expect(report.byRole.worker.wakeRequestsPer100WorkstreamAttempts).toBeNull();
});

it("refuses overlapping wake and request-level samples or conflicting provider identities", () => {
  const report = aggregateTransitionMetrics([
    { kind: "wake_confirmed", wakeId: "mixed", role: "idea", tokens: { attributedTokens: 8 } },
    { kind: "wake_tokens", wakeId: "mixed", usageId: "one", tokens: { attributedTokens: 8 } },
    { kind: "wake_confirmed", wakeId: "ambiguous", role: "idea", provider: "codex", tokens: { attributedTokens: 5 } },
    { kind: "turn_confirmed", turnId: "t", wakeId: "ambiguous", role: "idea", provider: "claude" },
  ]);
  expect(report.totals.tokens.attributed.totalTokens).toBeNull();
});

const ordinary = { kind: "attempt", attemptId: "a", role: "worker", provider: "codex", attemptKind: "ordinary" } as const;
function permute(events: TransitionEvent[]) {
  const report = aggregateTransitionMetrics(events);
  expect(aggregateTransitionMetrics([...events].reverse())).toEqual(report);
  return report;
}

it("propagates only covered channels to provider slices and rolls up all four roles", () => {
  const global = permute([ordinary, { kind: "observation_coverage", covered: true }]);
  for (const part of [global.byProvider.codex, global.byRoleProvider["worker:codex"]]) {
    expect(part!.ratesStatus).toBe("known");
    expect(part!.uiExposuresPer100Attempts).toBe(0);
  }
  const roles = TRANSITION_ROLES.map(role => ({ kind: "observation_coverage", role, channels: ["turn_confirmed"] } as const));
  const all = permute([ordinary, ...roles, { kind: "observation_coverage", channels: [] }]);
  expect(all.totals.confirmedTurnsPer100Attempts).toBe(0);
  expect(all.totals.uiExposuresPer100Attempts).toBeNull();
  const partial = permute([ordinary, ...roles.slice(1), { kind: "observation_coverage", provider: "codex", channels: ["ui_exposure"] }]);
  expect(partial.totals.confirmedTurnsPer100Attempts).toBeNull();
  expect(partial.byRoleProvider["worker:codex"]!.confirmedTurnsPer100Attempts).toBe(0);
  expect(partial.byRoleProvider["worker:codex"]!.uiExposuresPer100Attempts).toBe(0);
  expect(partial.totals.uiExposuresPer100Attempts).toBeNull();
});

it("retains only uncontested attribution for a conflicted wake or attempt", () => {
  const report = permute([
    { ...ordinary, provider: null }, ordinary,
    { kind: "wake_confirmed", role: "worker", provider: "agy", wakeId: "w", tokens: { attributedTokens: 9 } },
    { kind: "turn_confirmed", role: "idea", provider: "claude", wakeId: "w", turnId: "t" },
    { kind: "wake_confirmed", role: "idea", provider: "claude", wakeId: "w" },
  ]);
  expect(report.totals.tokens.confirmedWakes).toBe(1);
  expect(report.totals.tokens.attributed.totalTokens).toBeNull();
  expect(report.byRole.idea.tokens.confirmedWakes).toBe(0);
  expect(report.byRole.worker.tokens.confirmedWakes).toBe(0);
  expect(report.byProvider.claude!.tokens.confirmedWakes).toBe(0);
  expect(report.byProvider.codex!.uniqueOrdinaryAttempts).toBe(1);
  expect(report.diagnostics.conflictingTokenEvents).toBe(1);
  const conflict = permute([ordinary, { ...ordinary, provider: "agy" }]);
  expect(conflict.byProvider).toEqual({});
  expect(conflict.byRole.worker.uniqueOrdinaryAttempts).toBe(1);
});

it("counts a rejected overlap once per wake", () => {
  const report = permute([
    { kind: "wake_confirmed", role: "idea", wakeId: "w", tokens: { attributedTokens: 9 } },
    ...["x","y"].map(usageId => ({ kind: "wake_tokens", wakeId: "w", usageId, tokens: { attributedTokens: 3 } } as const)),
  ]);
  expect(report.diagnostics.conflictingTokenEvents).toBe(1);
  expect(report.totals.tokens.attributed.totalTokens).toBeNull();
});

it("handles mixed timestamp and latency evidence, invalid clocks and inline emission time", () => {
  const d = { kind: "result_delivery", resultId: "m", outcome: "delivered" } as const;
  const report = permute([
    { ...d, atMs: 62, emittedAtMs: 50 }, { ...d, deliveryLatencyMs: 20 },
    { ...d, resultId: "bad", emittedAtMs: 45, atMs: 44 },
    { ...d, resultId: "ok", emittedAtMs: 30, atMs: 40 },
  ]);
  expect(report.diagnostics.invalidLatencyEvents).toBe(1);
  expect(report.resultDelivery).toMatchObject({ medianLatencyMs: 11, deliveredCount: 3, duplicateCount: 1, missingLatencyCount: 1 });
});

it("deduplicates delivery observations by result and delivery ID, preserving distinct sends", () => {
  const e = { kind: "result_delivery", resultId: "a", deliveryId: "one", outcome: "delivered", deliveryLatencyMs: 8 } as const;
  const r = permute([e, e, { ...e, eventId: "source2" }, { ...e, resultId: "b" }, { ...e, deliveryId: "two" }]);
  expect(r.resultDelivery).toMatchObject({ totalOutcomes: 3, deliveredCount: 2, duplicateCount: 1 });
  expect(r.diagnostics.deduplicatedEvents).toBe(2);
  expect(permute([e, { ...e, outcome: "failed" }]).resultDelivery).toMatchObject({ totalOutcomes: 1, unknownOutcomeCount: 1 });
});

it("does not combine itemized tokens across providers on an unattributed wake", () => {
  const r = permute([
    { kind: "wake_confirmed", role: "worker", wakeId: "w" },
    { kind: "wake_tokens", wakeId: "w", usageId: "x", provider: "codex", tokens: { attributedTokens: 4 } },
    { kind: "wake_tokens", wakeId: "w", usageId: "y", provider: "claude", tokens: { attributedTokens: 3 } },
  ]);
  expect(r.diagnostics.conflictingTokenEvents).toBe(1);
  expect(r.byRole.worker.tokens.attributed.totalTokens).toBeNull();
  expect(r.totals.tokens.attributed.totalTokens).toBeNull();
});

it("defers implicit totals so partial observations can supply an explicit wider total", () => {
  const r = permute([
    { kind: "wake_confirmed", role: "worker", wakeId: "w" },
    { kind: "wake_tokens", wakeId: "w", tokens: { attributedTokens: 150 } },
    { kind: "wake_tokens", wakeId: "w", tokens: { cachedTokens: 60, uncachedTokens: 40 } },
  ]);
  expect(r.diagnostics.conflictingTokenEvents).toBe(0);
  expect(r.totals.tokens.attributed.totalTokens).toBe(150);
  expect(r.totals.tokens.cached.totalTokens).toBe(60);
  expect(r.totals.tokens.uncached.totalTokens).toBe(40);
});
