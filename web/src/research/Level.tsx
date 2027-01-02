// How much a record matters, as a shape and a word.

import type { Level } from "./notes.ts";

export const LEVEL_NAME: Record<Level, string> = { major: "Major", standard: "Standard", minor: "Minor" };

/** The shape says the same as the word, so the colour is never needed to tell the levels apart. */
export function LevelMark({ level }: { level: Level }) {
  return (
    <svg className={`rs-mark is-${level}`} aria-hidden="true" width="12" height="12" viewBox="0 0 12 12">
      {level === "major" ? <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1" transform="rotate(45 6 6)" /> : <circle cx="6" cy="6" r={level === "minor" ? 3.4 : 3.6} />}
    </svg>
  );
}
