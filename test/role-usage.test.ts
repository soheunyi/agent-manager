import { expect, it } from "vitest";
import { roleUsage, channels, roles, type RoleObservation } from "../server/roleUsage.ts";

const attempt = { channel: "attempt", role: "worker", provider: "agy", id: "a" } as const;
const idea = { role: "idea", provider: "codex" } as const;
const t = { inputIncludingCache: 120, cacheRead: 81, output: 30 };
const wake = { ...idea, channel: "confirmedWake", tokens: t, id: "w" } as const;
const attempts = Array.from({ length: 100 }, (_, i) => ({ ...attempt, id: String(i) }));

it("uses all workstream attempts and independent measurements for each channel", () => {
  const events: RoleObservation[] = [...attempts, ...attempts];
  for (let i = 0; i < 20; i++) events.push({ ...idea, id: String(i), channel: "wakeRequest" });
  events.push(wake, { ...idea, id: "w", channel: "turn" }, { ...idea, id: "x", channel: "turn" });
  const r = roleUsage(events);
  expect(r.totals.denominator).toBe(100);
  expect(r.byRole.idea!.requests.per100Attempts).toBe(20);
  expect(r.byProvider.codex!.wakes.per100Attempts).toBe(1);
  expect(r.byRole.idea!.turns.per100Attempts).toBe(2);
  expect(r.byRole.idea!.visible).toMatchObject({ status: "no_coverage", per100Attempts: null });
  expect(r.byRole.main!.requests.per100Attempts).toBeNull();
  expect(r.byRole.coordinator!.requests.per100Attempts).toBeNull();
});

it("keeps unsupported tokens unknown and uses only directly measured inputs", () => {
  const r = roleUsage([attempt, wake, { ...wake, tokens: { output: 30, cacheRead: 81, inputIncludingCache: 120 } },
    { ...wake, id: "2", tokens: { ...t, cacheRead: null } }, { ...wake, id: "3", tokens: null },
    { ...wake, provider: "agy", id: "4", tokens: null }]);
  expect(r.byRoleProvider.find(s => s.role === "idea" && s.provider === "codex")).toMatchObject({
    tokens: { coveredWakes: 2, total: 300, perCoveredWake: 150, coverage: 2/3 },
    cachedInput: { coveredWakes: 1, total: 81, perCoveredWake: 81, coverage: 1/3 },
    uncachedInput: { coveredWakes: 1, total: 39, perCoveredWake: 39, coverage: 1/3 },
  });
  expect(r.byProvider.agy!.tokens).toMatchObject({ coveredWakes: 0, total: null, coverage: 0 });
  expect(r.totals.tokens.coverage).toBe(.5);
});

it.each(channels)("never reclassifies a conflicted %s across replays or permutations", channel => {
  const first: RoleObservation = channel === "confirmedWake" ? wake : { ...attempt, channel };
  const second = { ...first, provider: "claude" };
  const events = [first, second, first, second, first];
  const r = roleUsage(events, [{ channels }]);
  expect(roleUsage([second, first, first, first, second], [{ channels }])).toEqual(r);
  expect(r.conflictingKeys).toEqual([JSON.stringify([channel, first.id])]);
  const key = { attempt: "attempts", wakeRequest: "requests", confirmedWake: "wakes",
    turn: "turns", visibleMessage: "visible" } as const;
  expect(r.totals[key[channel]]).toEqual({ observed: 0, status: "conflict", per100Attempts: null });
  if (channel === "attempt") expect(r.totals.denominator).toBeNull();
});

it("withholds disputed samples and never fills gaps with a second partial record", () => {
  for (const other of [{ ...wake, tokens: null }, { ...wake, tokens: { ...t, output: 0 } },
    { ...wake, role: "main" } as const]) {
    const r = roleUsage([wake, other, wake, attempt]);
    expect(r.totals.tokens.total).toBeNull();
    expect(r.totals.wakes.status).toBe("conflict");
  }
});

it("propagates coverage only across explicitly covered scopes", () => {
  const r = roleUsage([attempt], [{ channels: [] }, { role: "main", channels: ["turn"] },
    { provider: "agy", channels: ["visibleMessage"] }]);
  expect(r.totals.turns.per100Attempts).toBeNull();
  expect(r.byProvider.agy!.visible.per100Attempts).toBe(0);
  expect(r.byRole.main!.visible.per100Attempts).toBeNull();
  expect(r.byRoleProvider.find(s => s.role === "main")?.turns.status).toBe("zero_observed");
  expect(r.byRoleProvider.find(s => s.role === "idea")?.turns.status).toBe("no_coverage");
  const global = roleUsage([attempt], [{ channels }]);
  expect(roleUsage([attempt], roles.map(role => ({ role, channels })))).toEqual(global);
  expect(global.byRoleProvider.every(s => s.requests.per100Attempts === 0)).toBe(true);
  expect(roleUsage([], [{ channels }]).totals.requests.per100Attempts).toBeNull();
});

it("rejects invalid evidence instead of inventing zero counts", () => {
  for (const cacheRead of [-1, NaN, 121, .5, Infinity]) {
    expect(() => roleUsage([{ ...wake, tokens: { ...t, cacheRead } }])).toThrow();
  }
  expect(() => roleUsage([{ ...attempt, id: "" }])).toThrow();
  expect(() => roleUsage([], [{ channels, provider: " " }])).toThrow();
  expect(() => roleUsage([{ ...wake, tokens: { ...t, inputIncludingCache: Number.MAX_SAFE_INTEGER } }])).toThrow();
});
