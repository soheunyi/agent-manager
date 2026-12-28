/** The project that reviews pull requests was called "Agent Manager". Both names count, so a rename needs no change of
 * stored data. A name gives no authority: callers also compare the pinned workstream id. */
export const PR_REVIEW_WORKSTREAM = "Agent Manager";
const NAMES: readonly unknown[] = [PR_REVIEW_WORKSTREAM, "Project Atlas"];

export const isReviewProject = (name: unknown): boolean => NAMES.includes(name);

/** Whether a stored project name still fits the current name of the workstream with the same id. */
export const sameProject = (stored: unknown, current: unknown): boolean =>
  stored === current || (isReviewProject(stored) && isReviewProject(current));
