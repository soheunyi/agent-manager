/** The coordinator kinds the Start coordinator control offers (the API's `kind` values). */
export type CoordinatorStartKind = "claude" | "codex" | "agy-cli";

/**
 * The kind preselected for Start coordinator: the kind of the coordinator it replaces, so a restart
 * keeps the provider unless the user picks another one. Claude when there is no earlier coordinator.
 */
export function defaultCoordinatorKind(previousKind: string | null | undefined): CoordinatorStartKind {
  if (previousKind === "codex") return "codex";
  if (previousKind === "agy" || previousKind === "agy-cli") return "agy-cli";
  return "claude";
}

/** A user's manual dropdown pick, scoped to the workstream and coordinator identity it was chosen for. */
export interface CoordinatorKindPick {
  forScope: string;
  kind: CoordinatorStartKind;
}

/** Scope key combining workstream ID and current coordinator identity; changes invalidate stale manual picks. */
export function coordinatorKindScope(
  wsId: string,
  orch: { id?: string | null; kind?: string | null } | null | undefined,
): string {
  return `${wsId}:${orch?.id ?? ""}:${orch?.kind ?? ""}`;
}

/** Resolves the active Start coordinator kind: keeps a manual pick only while its scope matches. */
export function effectiveCoordinatorKind(
  pick: CoordinatorKindPick | null,
  wsId: string,
  orch: { id?: string | null; kind?: string | null } | null | undefined,
): CoordinatorStartKind {
  if (pick && pick.forScope === coordinatorKindScope(wsId, orch)) return pick.kind;
  return defaultCoordinatorKind(orch?.kind);
}
