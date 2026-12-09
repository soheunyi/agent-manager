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
