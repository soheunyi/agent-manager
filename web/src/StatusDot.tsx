import type { ResolvedDot } from "../../shared/statusDot.ts";

/**
 * Single passive status dot shared across all views.
 * Shows state + time (+ waiting names when orange) on hover; clicking does nothing.
 */
export function StatusDot({ dot, className = "" }: { dot: ResolvedDot; className?: string }) {
  return (
    <span
      className={`dot s-${dot.status}${className ? ` ${className}` : ""}`}
      title={dot.tooltip}
      aria-label={dot.tooltip}
      onClick={(e) => {
        e.stopPropagation();
      }}
    />
  );
}
