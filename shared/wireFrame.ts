// SSE frames that leave out unchanged triage (`triageDelta=1`) or send revisioned snapshot patches
// (`snapshotDelta=1`, server/snapshotWire.ts), and how the page resolves them into full Snapshots.

import type {
  AgentView,
  AttentionTriageSnapshot,
  ProviderUsage,
  SessionAttentionView,
  Snapshot,
  SnapshotDeltaPatch,
  TriageDeltaPatch,
} from "./types.ts";

/** Frame field naming the triage revision the page already holds when `triage` is left out. */
export const TRIAGE_OMITTED_KEY = "triageOmitted";

/** Optional frame field carrying a fresh `triage.lastIndexedAt` on omission frames without resending session maps. */
export const TRIAGE_LAST_INDEXED_AT_KEY = "triageLastIndexedAt";

/** Query parameter on `GET /api/events` opting an SSE client into `triageOmitted` delta frames. */
export const TRIAGE_DELTA_PARAM = "triageDelta";

/** Query parameter on `GET /api/events` opting an SSE client into revisioned `SnapshotDeltaPatch` frames. */
export const SNAPSHOT_DELTA_PARAM = "snapshotDelta";

/** Full-frame revision token sent to `snapshotDelta=1` clients so subsequent patches can verify continuity. */
export const SNAPSHOT_REV_KEY = "snapshotRev";

/** Marker key identifying a `SnapshotDeltaPatch` frame on the wire. */
export const SNAPSHOT_PATCH_KEY = "snapshotPatch";

export type WireFrame = Snapshot & {
  [TRIAGE_OMITTED_KEY]?: string;
  [TRIAGE_LAST_INDEXED_AT_KEY]?: number | null;
  [SNAPSHOT_REV_KEY]?: number;
};

export type StreamWireFrame = WireFrame | SnapshotDeltaPatch;

const CONTROL_KEYS = new Set<string>([
  "generatedAt",
  "agents",
  "usage",
  "triage",
  TRIAGE_OMITTED_KEY,
  TRIAGE_LAST_INDEXED_AT_KEY,
  SNAPSHOT_REV_KEY,
  SNAPSHOT_PATCH_KEY,
]);

/** Tracks the wire revision of resolved snapshots without adding extra enumerable properties to Snapshot. */
const snapshotRevisions = new WeakMap<Snapshot, number>();

export function snapshotRevisionOf(snapshot: Snapshot | null | undefined): number | undefined {
  return snapshot ? snapshotRevisions.get(snapshot) : undefined;
}

export function isSnapshotDeltaPatch(frame: unknown): frame is SnapshotDeltaPatch {
  return (
    frame !== null &&
    typeof frame === "object" &&
    !Array.isArray(frame) &&
    (frame as Record<string, unknown>)[SNAPSHOT_PATCH_KEY] === 1
  );
}

/** Exact JSON-value structural equality (distinguishes missing vs undefined properties cleanly). */
export function deepEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!(k in objB) || objB[k] === undefined) return false;
    if (!deepEqualJson(objA[k], objB[k])) return false;
  }
  return true;
}

function sameStringOrder(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function diffKeyedArray<T, K extends string>(
  prev: readonly T[],
  next: readonly T[],
  keyOf: (item: T) => K,
): { upsert?: T[]; remove?: K[]; order?: K[] } {
  const prevByKey = new Map<K, T>();
  for (const item of prev) prevByKey.set(keyOf(item), item);
  const nextByKey = new Map<K, T>();
  for (const item of next) nextByKey.set(keyOf(item), item);

  const upsert: T[] = [];
  for (const item of next) {
    const k = keyOf(item);
    const old = prevByKey.get(k);
    if (old === undefined || !deepEqualJson(old, item)) upsert.push(item);
  }

  const remove: K[] = [];
  for (const item of prev) {
    const k = keyOf(item);
    if (!nextByKey.has(k)) remove.push(k);
  }

  // Compute the implicit order produced by removing `remove` from `prev` and appending newly added keys.
  const removeSet = new Set<K>(remove);
  const implicitOrder: K[] = [];
  for (const item of prev) {
    const k = keyOf(item);
    if (!removeSet.has(k)) implicitOrder.push(k);
  }
  for (const item of upsert) {
    const k = keyOf(item);
    if (!prevByKey.has(k)) implicitOrder.push(k);
  }
  const nextOrder = next.map(keyOf);
  const order = sameStringOrder(implicitOrder, nextOrder) ? undefined : nextOrder;

  return {
    ...(upsert.length > 0 ? { upsert } : {}),
    ...(remove.length > 0 ? { remove } : {}),
    ...(order ? { order } : {}),
  };
}

function applyKeyedArray<T, K extends string>(
  prev: readonly T[],
  keyOf: (item: T) => K,
  upsert?: readonly T[],
  remove?: readonly K[],
  order?: readonly K[],
): T[] | null {
  if (!upsert?.length && !remove?.length && !order) return prev as T[];
  const byKey = new Map<K, T>();
  const curOrder: K[] = [];
  const removeSet = new Set<K>(remove ?? []);

  for (const item of prev) {
    const k = keyOf(item);
    if (removeSet.has(k)) continue;
    byKey.set(k, item);
    curOrder.push(k);
  }
  for (const item of upsert ?? []) {
    const k = keyOf(item);
    if (!byKey.has(k)) curOrder.push(k);
    byKey.set(k, item);
  }

  const finalOrder = order ?? curOrder;
  if (finalOrder.length !== byKey.size) return null;
  const out: T[] = [];
  const seen = new Set<K>();
  for (const k of finalOrder) {
    if (seen.has(k)) return null;
    const item = byKey.get(k);
    if (item === undefined) return null;
    seen.add(k);
    out.push(item);
  }
  return out;
}

function diffRecord<T>(
  prev: Readonly<Record<string, T>>,
  next: Readonly<Record<string, T>>,
): { upsert?: Record<string, T>; remove?: string[] } {
  const upsert: Record<string, T> = {};
  let upsertCount = 0;
  for (const [k, v] of Object.entries(next)) {
    if (!(k in prev) || !deepEqualJson(prev[k], v)) {
      upsert[k] = v;
      upsertCount++;
    }
  }
  const remove: string[] = [];
  for (const k of Object.keys(prev)) {
    if (!(k in next)) remove.push(k);
  }
  return {
    ...(upsertCount > 0 ? { upsert } : {}),
    ...(remove.length > 0 ? { remove } : {}),
  };
}

function applyRecord<T>(
  prev: Readonly<Record<string, T>>,
  upsert?: Readonly<Record<string, T>>,
  remove?: readonly string[],
): Record<string, T> {
  if (!upsert && (!remove || remove.length === 0)) return prev as Record<string, T>;
  const next: Record<string, T> = { ...prev };
  if (remove) {
    for (const k of remove) delete next[k];
  }
  if (upsert) {
    for (const [k, v] of Object.entries(upsert)) next[k] = v;
  }
  return next;
}

function diffTriage(prev: AttentionTriageSnapshot, next: AttentionTriageSnapshot): TriageDeltaPatch | undefined {
  const patch: TriageDeltaPatch = {};
  let changed = false;

  if (prev.revision !== next.revision) {
    patch.revision = next.revision;
    changed = true;
  }
  if (prev.lastIndexedAt !== next.lastIndexedAt) {
    patch.lastIndexedAt = next.lastIndexedAt;
    changed = true;
  }
  if (prev.indexing !== next.indexing) {
    patch.indexing = next.indexing;
    changed = true;
  }
  if (prev.totalUnread !== next.totalUnread) {
    patch.totalUnread = next.totalUnread;
    changed = true;
  }
  if (prev.totalNew !== next.totalNew) {
    patch.totalNew = next.totalNew;
    changed = true;
  }

  const byAgent = diffRecord<SessionAttentionView>(prev.byAgentKey, next.byAgentKey);
  if (byAgent.upsert) {
    patch.byAgentKeyUpsert = byAgent.upsert;
    changed = true;
  }
  if (byAgent.remove) {
    patch.byAgentKeyRemove = byAgent.remove;
    changed = true;
  }

  const bySession = diffRecord<SessionAttentionView>(prev.bySessionId, next.bySessionId);
  if (bySession.upsert) {
    patch.bySessionIdUpsert = bySession.upsert;
    changed = true;
  }
  if (bySession.remove) {
    patch.bySessionIdRemove = bySession.remove;
    changed = true;
  }

  return changed ? patch : undefined;
}

function applyTriagePatch(prev: AttentionTriageSnapshot, patch: TriageDeltaPatch): AttentionTriageSnapshot {
  return {
    revision: patch.revision !== undefined ? patch.revision : prev.revision,
    lastIndexedAt: patch.lastIndexedAt !== undefined ? patch.lastIndexedAt : prev.lastIndexedAt,
    indexing: patch.indexing !== undefined ? patch.indexing : prev.indexing,
    byAgentKey: applyRecord(prev.byAgentKey, patch.byAgentKeyUpsert, patch.byAgentKeyRemove),
    bySessionId: applyRecord(prev.bySessionId, patch.bySessionIdUpsert, patch.bySessionIdRemove),
    totalUnread: patch.totalUnread !== undefined ? patch.totalUnread : prev.totalUnread,
    totalNew: patch.totalNew !== undefined ? patch.totalNew : prev.totalNew,
  };
}

/** Builds a minimal `SnapshotDeltaPatch` transforming `prev` (at `baseRev`) into `next` (at `rev`). */
export function diffSnapshotToPatch(
  prev: Snapshot,
  next: Snapshot,
  baseRev: number,
  rev: number,
): SnapshotDeltaPatch {
  const patch: SnapshotDeltaPatch = {
    [SNAPSHOT_PATCH_KEY]: 1,
    baseRev,
    rev,
    generatedAt: next.generatedAt,
  };

  // 1. Agents (keyed by AgentView.key, preserving order).
  const agentsDiff = diffKeyedArray<AgentView, string>(prev.agents, next.agents, (a) => a.key);
  if (agentsDiff.upsert) patch.agentsUpsert = agentsDiff.upsert;
  if (agentsDiff.remove) patch.agentsRemove = agentsDiff.remove;
  if (agentsDiff.order) patch.agentsOrder = agentsDiff.order;

  // 2. Usage (keyed by ProviderUsage.provider, keeping updatedAt & stale exact).
  if (prev.usage === undefined && next.usage !== undefined) {
    patch.usagePresent = true;
    if (next.usage.length > 0) patch.usageUpsert = next.usage;
  } else if (prev.usage !== undefined && next.usage === undefined) {
    patch.usageRemoved = true;
  } else if (prev.usage !== undefined && next.usage !== undefined) {
    const usageDiff = diffKeyedArray<ProviderUsage, ProviderUsage["provider"]>(
      prev.usage,
      next.usage,
      (u) => u.provider,
    );
    if (usageDiff.upsert) patch.usageUpsert = usageDiff.upsert;
    if (usageDiff.remove) patch.usageRemove = usageDiff.remove;
    if (usageDiff.order) patch.usageOrder = usageDiff.order;
  }

  // 3. Triage (fine-grained per-session and per-agent diffs).
  if (prev.triage === undefined && next.triage !== undefined) {
    patch.triage = next.triage;
  } else if (prev.triage !== undefined && next.triage === undefined) {
    patch.triage = null;
  } else if (prev.triage !== undefined && next.triage !== undefined) {
    const tp = diffTriage(prev.triage, next.triage);
    if (tp) patch.triagePatch = tp;
  }

  // 4. All other top-level Snapshot fields (including any future fields).
  const prevRec = prev as unknown as Record<string, unknown>;
  const nextRec = next as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(prevRec), ...Object.keys(nextRec)]);
  const setFields: Record<string, unknown> = {};
  let setCount = 0;
  const unsetFields: string[] = [];

  for (const k of keys) {
    if (CONTROL_KEYS.has(k)) continue;
    const prevVal = prevRec[k];
    const nextVal = nextRec[k];
    if (nextVal === undefined) {
      if (prevVal !== undefined) unsetFields.push(k);
    } else if (prevVal === undefined || !deepEqualJson(prevVal, nextVal)) {
      setFields[k] = nextVal;
      setCount++;
    }
  }
  if (setCount > 0) patch.set = setFields;
  if (unsetFields.length > 0) patch.unset = unsetFields;

  return patch;
}

/**
 * Applies a `SnapshotDeltaPatch` onto `previous`, returning a complete Snapshot.
 * Returns null if `previous` is missing, its revision does not match `patch.baseRev`,
 * `patch.rev` does not advance, or array ordering metadata is inconsistent.
 */
export function applySnapshotPatch(previous: Snapshot | null, patch: SnapshotDeltaPatch): Snapshot | null {
  if (!previous) return null;
  const prevRev = snapshotRevisions.get(previous);
  if (
    prevRev === undefined ||
    !Number.isInteger(patch.baseRev) ||
    !Number.isInteger(patch.rev) ||
    prevRev !== patch.baseRev ||
    patch.rev <= patch.baseRev
  ) {
    return null;
  }

  const nextAgents = applyKeyedArray<AgentView, string>(
    previous.agents,
    (a) => a.key,
    patch.agentsUpsert,
    patch.agentsRemove,
    patch.agentsOrder,
  );
  if (nextAgents === null) return null;

  let nextUsage: ProviderUsage[] | undefined = previous.usage;
  let hasUsage = previous.usage !== undefined;
  if (patch.usageRemoved) {
    nextUsage = undefined;
    hasUsage = false;
  } else if (patch.usagePresent) {
    nextUsage = patch.usageUpsert ? [...patch.usageUpsert] : [];
    hasUsage = true;
  } else if (patch.usageUpsert || patch.usageRemove || patch.usageOrder) {
    if (!previous.usage) return null;
    const applied = applyKeyedArray<ProviderUsage, ProviderUsage["provider"]>(
      previous.usage,
      (u) => u.provider,
      patch.usageUpsert,
      patch.usageRemove,
      patch.usageOrder,
    );
    if (applied === null) return null;
    nextUsage = applied;
    hasUsage = true;
  }

  let nextTriage: AttentionTriageSnapshot | undefined = previous.triage;
  let hasTriage = previous.triage !== undefined;
  if ("triage" in patch) {
    if (patch.triage === null || patch.triage === undefined) {
      nextTriage = undefined;
      hasTriage = false;
    } else {
      nextTriage = patch.triage;
      hasTriage = true;
    }
  } else if (patch.triagePatch) {
    if (!previous.triage) return null;
    nextTriage = applyTriagePatch(previous.triage, patch.triagePatch);
    hasTriage = true;
  }

  const result: Record<string, unknown> = { ...(previous as unknown as Record<string, unknown>) };
  result.generatedAt = patch.generatedAt;
  result.agents = nextAgents;
  if (hasUsage) result.usage = nextUsage;
  else delete result.usage;
  if (hasTriage) result.triage = nextTriage;
  else delete result.triage;

  if (patch.unset) {
    for (const k of patch.unset) {
      if (!CONTROL_KEYS.has(k)) delete result[k];
    }
  }
  if (patch.set) {
    for (const [k, v] of Object.entries(patch.set)) {
      if (!CONTROL_KEYS.has(k)) result[k] = v;
    }
  }

  const snapshot = result as unknown as Snapshot;
  snapshotRevisions.set(snapshot, patch.rev);
  return snapshot;
}

/**
 * Turns a parsed frame into a snapshot.
 * - For `SnapshotDeltaPatch` frames (`snapshotDelta=1`), verifies `baseRev` and applies the patch.
 * - For `triageOmitted` frames (`triageDelta=1`), reuses `triage` from `previous` when the revision matches.
 * - For full frames, strips wire metadata and records `snapshotRev` when present.
 * Returns null when the page cannot resolve the frame (gap or mismatch): the page then reconnects.
 */
export function resolveWireFrame(frame: StreamWireFrame, previous: Snapshot | null): Snapshot | null {
  if (isSnapshotDeltaPatch(frame)) {
    return applySnapshotPatch(previous, frame);
  }
  const {
    [TRIAGE_OMITTED_KEY]: omitted,
    [TRIAGE_LAST_INDEXED_AT_KEY]: lastIndexedAt,
    [SNAPSHOT_REV_KEY]: snapshotRev,
    ...snapshot
  } = frame;

  let resolved: Snapshot;
  if (omitted === undefined) {
    resolved = snapshot;
  } else {
    if (previous?.triage?.revision !== omitted) return null;
    const triage =
      lastIndexedAt !== undefined && lastIndexedAt !== previous.triage.lastIndexedAt
        ? { ...previous.triage, lastIndexedAt }
        : previous.triage;
    resolved = { ...snapshot, triage };
  }

  if (typeof snapshotRev === "number" && Number.isInteger(snapshotRev)) {
    snapshotRevisions.set(resolved, snapshotRev);
  }
  return resolved;
}
