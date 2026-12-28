// Typesets a formula. One that KaTeX cannot read is shown as it was written.

import katex from "katex";
import { memo } from "react";
import { splitMath, type Tex } from "./tex.ts";

// Copying a formula then gives its LaTeX, and not the same symbols twice.
if (typeof document !== "undefined") void import("katex/contrib/copy-tex");

function typeset(tex: string, display: boolean): string | null {
  try {
    // KaTeX escapes what it is given. Without `trust` it makes no links and loads nothing.
    return katex.renderToString(tex, { displayMode: display, throwOnError: true, strict: "ignore", trust: false, maxSize: 20, maxExpand: 500 });
  } catch {
    return null;
  }
}

export const Formula = memo(function Formula({ tex, display, source }: Pick<Tex, "tex" | "display" | "source">) {
  const html = typeset(tex, display);
  if (html === null) return <code className="ov-tex-source">{source}</code>;
  // A wide formula scrolls by itself, so the keyboard has to reach it.
  return <span className={display ? "ov-tex is-display" : "ov-tex"} tabIndex={display ? 0 : undefined} dangerouslySetInnerHTML={{ __html: html }} />;
});

/** Text exactly as the user wrote it, except for its formulas. */
export function WithMath({ text }: { text: string }) {
  return <>{splitMath(text).map((p, i) => (typeof p === "string" ? p : <Formula key={i} tex={p.tex} display={p.display} source={p.source} />))}</>;
}
