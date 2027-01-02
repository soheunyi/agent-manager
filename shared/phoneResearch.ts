// What the private research page on the phone gets from the Hub, and the check of it. docs/phone-research-page.md
// explains each field. The page keeps only the fields that are named here.

export type Significance = "major" | "standard" | "minor";
export interface PhoneRecord {
  id: string;
  /** Plain words, already cleared for the phone. */
  title: string;
  /** YYYY-MM-DD, or only YYYY-MM or YYYY. */
  date: string;
  /** null: the record has no label. The page does not make one up. */
  significance: Significance | null;
  superseded: boolean;
}
export interface PhoneNote {
  id: string;
  title: string;
}
/** One copy of a project. All of it belongs to the version in the ETag and never changes under that version. */
export interface PhoneCopy {
  /** When the laptop had read all of it, in ms. */
  copiedAt: number;
  /** How many files the laptop left out, such as a link or a file that is no text. */
  omitted: number;
  /** If there is a CURRENT. Its text is the item "current". */
  current: boolean;
  /** Newest first. */
  records: PhoneRecord[];
  /** Tentative. The user's own thoughts and never a decision. */
  notes: PhoneNote[];
}
/** What the Hub knows about the laptop now. It can change while the copy and its version stay the same. */
export interface PhoneSync {
  /** When the Hub last heard from the laptop, by the clock of the Hub. */
  laptopSeenAt: number | null;
  /**
   * Why the copy may be behind the laptop, or null. "away": no recent word from the laptop. "incomplete": a newer copy
   * did not arrive whole. "off": the laptop does not send this project any more.
   */
  stale: { reason: "away" | "incomplete" | "off"; since: number } | null;
}
export interface PhoneOverview {
  format: 1;
  /** The project ID that was asked for. */
  project: string;
  title: string;
  copy: PhoneCopy;
  sync: PhoneSync;
}
/** One text. `id` is "current", or the ID of a record or a note in the overview of the same version. */
export interface PhoneItem {
  format: 1;
  id: string;
  /** Markdown, already cleared for the phone. */
  text: string;
}

export const CURRENT = "current";
const ITEM_ID = /^[a-z0-9][a-z0-9-]{0,99}$/;
const DAY = /^\d{4}(-\d\d(-\d\d)?)?$/;
const LEVELS: readonly unknown[] = ["major", "standard", "minor"];
const REASONS: readonly unknown[] = ["away", "incomplete", "off"];

class Unfit extends Error {}
const fields = (v: unknown): Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Unfit();
  return v as Record<string, unknown>;
};
const must = <T>(v: unknown, fits: (v: unknown) => boolean): T => {
  if (!fits(v)) throw new Unfit();
  return v as T;
};
const words = (v: unknown) => must<string>(v, (x) => typeof x === "string");
const yes = (v: unknown) => must<boolean>(v, (x) => typeof x === "boolean");
const time = (v: unknown) => must<number>(v, (x) => Number.isSafeInteger(x) && (x as number) >= 0);
const list = (v: unknown) => must<unknown[]>(v, Array.isArray);

function orNull<T>(read: () => T): T | null {
  try {
    return read();
  } catch (err) {
    if (err instanceof Unfit) return null;
    throw err;
  }
}

/** The overview of this project, or null if it does not have this shape. Fields that are not named here are dropped. */
export const readOverview = (json: unknown, project: string): PhoneOverview | null => orNull(() => {
  const all = fields(json), copy = fields(all.copy), sync = fields(all.sync);
  must(all.format, (x) => x === 1);
  must(all.project, (x) => x === project);
  const seen = new Set<string>([CURRENT]);
  const id = (v: unknown) => {
    const one = must<string>(v, (x) => typeof x === "string" && ITEM_ID.test(x) && !seen.has(x));
    seen.add(one);
    return one;
  };
  const stale = sync.stale === null ? null : fields(sync.stale);
  return {
    format: 1, project, title: words(all.title),
    copy: {
      copiedAt: time(copy.copiedAt), omitted: time(copy.omitted), current: yes(copy.current),
      records: list(copy.records).map(fields).map((r) => ({
        id: id(r.id), title: words(r.title), date: must<string>(r.date, (x) => typeof x === "string" && DAY.test(x)),
        significance: must<Significance | null>(r.significance, (x) => x === null || LEVELS.includes(x)), superseded: yes(r.superseded),
      })),
      notes: list(copy.notes).map(fields).map((n) => ({ id: id(n.id), title: words(n.title) })),
    },
    sync: {
      laptopSeenAt: sync.laptopSeenAt === null ? null : time(sync.laptopSeenAt),
      stale: stale && { reason: must<"away">(stale.reason, (x) => REASONS.includes(x)), since: time(stale.since) },
    },
  };
});

/** The text with this ID, or null if the answer is another one. */
export const readItem = (json: unknown, id: string): PhoneItem | null => orNull(() => {
  const all = fields(json);
  must(all.format, (x) => x === 1);
  return { format: 1, id: must<string>(all.id, (x) => x === id), text: words(all.text) };
});
