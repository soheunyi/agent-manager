// When the user last looked at each workstream, so its page can lead with what is new.
// Kept in this browser: it describes a person at a screen, not the research, so it stays out of the registry.

/** Coming back after this long starts a new look. A shorter absence continues the same one. */
export const LOOK_GAP_MS = 30 * 60_000;
export const LAST_LOOK_KEY = "am-last-look";

export interface Look {
  /** The end of the look before this one: what came later is new. Null on the first look. */
  since: number | null;
  /** The last time the user did something on this page. */
  seen: number;
}

export function nextLook(look: Look | undefined, now: number): Look {
  if (!look) return { since: null, seen: now };
  return { since: now - look.seen > LOOK_GAP_MS ? look.seen : look.since, seen: Math.max(look.seen, now) };
}

function isLook(v: unknown): v is Look {
  const look = v as Partial<Look> | null;
  return typeof look === "object" && look !== null && Number.isFinite(look.seen) &&
    (look.since === null || Number.isFinite(look.since));
}

export function readLooks(raw: string | null): Record<string, Look> {
  try {
    const parsed = JSON.parse(raw ?? "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, Look] => isLook(entry[1])));
  } catch {
    return {};
  }
}

/** Records that the user is on this workstream now. Reads storage each time, because another tab may have written. */
export function recordLook(wsId: string, now: number, storage?: Pick<Storage, "getItem" | "setItem">): Look {
  try {
    storage ??= localStorage;
    const looks = readLooks(storage.getItem(LAST_LOOK_KEY));
    const look = nextLook(looks[wsId], now);
    storage.setItem(LAST_LOOK_KEY, JSON.stringify({ ...looks, [wsId]: look }));
    return look;
  } catch {
    return { since: null, seen: now };
  }
}
