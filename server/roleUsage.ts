// Offline, one workstream and observation window per call. The producer
// supplies ordinary work only. IDs are stable across polling and restart,
// unique within a channel. A wake request, a turn and a rendered message
// require independent evidence. No inference from delivery or elapsed time.
export const roles = ["coordinator", "main", "idea", "worker"] as const;
export const channels = ["attempt", "wakeRequest", "confirmedWake", "turn", "visibleMessage"] as const;
type Role = typeof roles[number];
type Channel = typeof channels[number];
type Identity = { id: string; role: Role; provider: string };
type Tokens = { inputIncludingCache: number; cacheRead: number | null; output: number };
export type RoleObservation = Identity & (
  { channel: "confirmedWake"; tokens: Tokens | null } |
  { channel: Exclude<Channel, "confirmedWake">; tokens?: never }
);
export type Coverage = { role?: Role; provider?: string; channels: readonly Channel[] };

const count = (v: number) => Number.isSafeInteger(v) && v >= 0;
const text = (v: string) => typeof v === "string" && !!v.trim() && v === v.trim() && !v.includes("\0");
function canonical(row: RoleObservation) {
  if (!channels.includes(row.channel) || !roles.includes(row.role) || !text(row.id) || !text(row.provider))
    throw Error("Invalid observation identity");
  const t = row.tokens;
  if (row.channel === "confirmedWake" ? t !== null && (!t ||
      !count(t.inputIncludingCache) || !count(t.output) || !count(t.inputIncludingCache + t.output) ||
      (t.cacheRead !== null && (!count(t.cacheRead) || t.cacheRead > t.inputIncludingCache)))
    : t !== undefined) throw Error("Invalid wake evidence");
  // Fixed field order. A second partial sample never completes the first.
  return JSON.stringify([row.role, row.provider, t?.inputIncludingCache, t?.cacheRead, t?.output]);
}

function checkedAdd(a: number, b: number) {
  if (!count(a+b)) throw Error("Token count overflow");
  return a+b;
}

function summarize(rows: RoleObservation[], covered: (channel: Channel) => boolean,
    denominator: number | null, conflicts: Set<Channel>) {
  const totals = { attempt: 0, wakeRequest: 0, confirmedWake: 0, turn: 0, visibleMessage: 0 };
  let tokens = 0, cache = 0, uncached = 0, samples = 0, withCache = 0;
  for (const row of rows) {
    totals[row.channel]++;
    if (!row.tokens) continue;
    const { inputIncludingCache, cacheRead, output } = row.tokens;
    tokens = checkedAdd(tokens, inputIncludingCache + output);
    samples++;
    if (cacheRead === null) continue;
    cache = checkedAdd(cache, cacheRead);
    uncached = checkedAdd(uncached, inputIncludingCache - cacheRead);
    withCache++;
  }
  function metric(channel: Channel) {
    const observed = totals[channel];
    // A conflict can affect any slice. Preserve uncontested evidence as a
    // lower bound, but withhold the rate and any claim of a measured zero.
    const status = conflicts.has(channel) ? "conflict" : observed ? "observed" :
      covered(channel) ? "zero_observed" : "no_coverage";
    return { observed, status, per100Attempts: denominator && (status === "observed" || status === "zero_observed")
      ? 100 * observed / denominator : null };
  }
  const tokenMetric = (sum: number, n: number) => ({
    coveredWakes: n, total: n ? sum : null, perCoveredWake: n ? sum / n : null,
    coverage: totals.confirmedWake && !conflicts.has("confirmedWake") ? n / totals.confirmedWake : null,
  });
  return { denominator, attempts: metric("attempt"), requests: metric("wakeRequest"), wakes: metric("confirmedWake"),
    turns: metric("turn"), visible: metric("visibleMessage"),
    tokens: tokenMetric(tokens, samples), cachedInput: tokenMetric(cache, withCache),
    uncachedInput: tokenMetric(uncached, withCache) };
}

export function roleUsage(events: readonly RoleObservation[], coverage: readonly Coverage[] = []) {
  const seen = new Map<string, { row: RoleObservation; signature: string; conflict: boolean }>();
  const providers = new Set<string>();
  const conflicts = new Set<Channel>();
  for (const row of events) {
    const signature = canonical(row);
    providers.add(row.provider);
    const key = JSON.stringify([row.channel, row.id]);
    const previous = seen.get(key);
    if (!previous) seen.set(key, { row, signature, conflict: false });
    else if (previous.signature !== signature) {
      previous.conflict = true;
      conflicts.add(row.channel);
    }
  }
  for (const c of coverage) {
    if ((c.role !== undefined && !roles.includes(c.role)) ||
        (c.provider !== undefined && !text(c.provider)) || !Array.isArray(c.channels) ||
        !c.channels.every(ch => channels.includes(ch))) throw Error("Invalid coverage");
    if (c.provider && c.channels.length) providers.add(c.provider);
  }
  const rows: RoleObservation[] = [];
  const rejected: string[] = [];
  for (const [key, record] of seen) {
    if (record.conflict) rejected.push(key);
    else rows.push(record.row);
  }
  const denominator = conflicts.has("attempt") ? null : rows.filter(r => r.channel === "attempt").length;
  function slice(role?: Role, provider?: string) {
    // All four roles exhaust the role axis. Seeing one provider never
    // proves that all providers were observed.
    const covered = (channel: Channel) => (role ? [role] : roles).every(r =>
      coverage.some(c => (!c.role || c.role === r) && (!c.provider || c.provider === provider) &&
        c.channels.includes(channel)));
    return summarize(rows.filter(r => (!role || r.role === role) && (!provider || r.provider === provider)),
      covered, denominator, conflicts);
  }
  const names = [...providers].sort();
  return {
    totals: slice(),
    byRole: Object.fromEntries(roles.map(role => [role, slice(role)])),
    byProvider: Object.fromEntries(names.map(name => [name, slice(undefined, name)])),
    byRoleProvider: roles.flatMap(role => names.map(provider => ({ role, provider, ...slice(role, provider) }))),
    conflictingKeys: rejected.sort(),
  };
}
