import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PR_REVIEW_WORKSTREAM, type WorkerEvent } from "./health.ts";

const run = promisify(execFile);
const helper = fileURLToPath(new URL("../plugin/skills/agent-manager/pr_review.py", import.meta.url));

export async function publishFinishedReview(workstream: string, event: WorkerEvent): Promise<void> {
  if (workstream !== PR_REVIEW_WORKSTREAM || event.kind !== "finished") return;
  if (event.label?.startsWith("review-pr-")) await run("python3", [helper, "publish-ready", event.label]);
}
