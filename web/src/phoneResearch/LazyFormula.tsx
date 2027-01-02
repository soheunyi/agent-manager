// Most texts have no formula, so KaTeX loads with the first one. Until then, and if it does not load, the formula
// shows as it was written.

import { useEffect, useSyncExternalStore } from "react";
import type { FormulaProps } from "../hubPhone/phoneText.tsx";

let typeset: typeof import("./formula.ts").Formula | null = null;
let asking = false;
const waiting = new Set<() => void>();
async function load(): Promise<void> {
  if (typeset || asking) return;
  asking = true;
  try {
    typeset = (await import("./formula.ts")).Formula;
    for (const run of waiting) run();
  } catch {
    // The next formula tries again.
  }
  asking = false;
}
const wait = (run: () => void) => {
  waiting.add(run);
  return () => void waiting.delete(run);
};

export function LazyFormula(formula: FormulaProps) {
  const Typeset = useSyncExternalStore(wait, () => typeset, () => null);
  useEffect(() => void load(), []);
  return Typeset ? <Typeset {...formula} /> : <code className="ov-tex-source">{formula.source}</code>;
}
