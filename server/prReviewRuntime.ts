// Repo-specific PR review, merge queue, and approval runtime.
// Loaded dynamically by server/main.ts only when the active local workstream is the review project.
import { desktopInbox } from "./desktopTrial.ts";
import { localReviewService } from "./localReviewService.ts";
import type { LocalPrRuntime } from "./localTrialCore.ts";
import { mainBinding } from "./mainBinding.ts";
import { mainException } from "./mainExceptions.ts";
import { mergeQueue, needsMain } from "./mergeQueue.ts";
import { isReviewProject } from "./reviewProject.ts";
import { finishedReview, trialReview } from "./trialReview.ts";

export function createLocalPrRuntime(): LocalPrRuntime {
  return {
    prepare({ mode, db, ws }) {
      const writer = trialReview(mode, "verify");
      if (!writer) throw Error("Missing review binding");
      // Before the service starts: its owner lookups stop for good when the stored schema changes after that.
      const binding = mainBinding(db, ws);
      return {
        finishedReview,
        attach({ ws: workstream, io, runtime, service, main, mains }) {
          const review = localReviewService(writer, { ...io, runtime, service, main });
          const merge = mergeQueue(writer, {
            current: () => service.admit(workstream) && isReviewProject(io.context().registry.getWorkstream(workstream)?.name),
            lookup: idea => service.owners.byIdea(idea),
            inbox: desktopInbox(io.context),
            issue: io.issue,
            main: () => {
              const chat = mains.get(workstream)!();
              return chat && { ...chat, binding: binding() };
            },
            ask: async (asked, pr, nonce, text) => {
              const permits = (id: string, agent: string, thread: string) => main(id, agent, thread) && binding() === asked;
              return (await mainException(io.context(), { workstream, permits }, { kind: "merge-approval", pr, nonce, text })).status === "recorded";
            },
          });
          return {
            async command(b, job, current) {
              if (b.workstream !== workstream) throw Error("No review writer");
              const result = await review.command(b, job, current) as { state: string; opinion?: { verdict: string } };
              if (!current()) throw Error("Owner changed");
              if (needsMain(job.op, result.opinion?.verdict)) {
                const item = { kind: job.op === "dispute" ? "review-dispute" as const : job.op, pr: job.pr, head: job.head };
                const notice = await mainException(io.context(), { workstream, permits: main }, item);
                return { ...result, notice: notice.status };
              }
              return result;
            },
            async reconcile(reason) {
              const inventory = await review.runtime.reconcile(reason);
              void merge(inventory);
            },
          };
        },
      };
    },
  };
}
