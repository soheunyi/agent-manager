// List:    node scripts/clear-unknown.ts
// Preview: node scripts/clear-unknown.ts <job ID>
// Clear:   node scripts/clear-unknown.ts <job ID> --confirm <code> --checked "How you checked that the worker ended"
import { parseArgs } from "node:util";
import { clearUnknown, listUnknown, previewUnknown, type JobRow, type Preview } from "../server/clearUnknown.ts";

// Labels come from agents. Quote them, so they cannot control the terminal.
const show = (value: unknown) => JSON.stringify(String(value ?? "unknown")).replace(/[\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "?");
const when = (at: number) => new Date(at).toLocaleString();
const line = (job: JobRow) => `  ${job.id}  ${job.state}  ${show(job.label)}`;

function report({ job }: Preview): string {
  if (job.completion === "record-only") return "The chat asked for no message about a success. It gets no message about this either.";
  if (job.completion === "individual") return "The chat that asked for it gets no result message. Tell it yourself.";
  return "The job is part of a batch. The batch report names it as abandoned. When no other part is missing, the report goes out at the next start.";
}

function print(p: Preview) {
  const { job, others } = p;
  const queued = others.filter(o => o.state === "queued"), held = others.filter(o => o.state !== "queued");
  console.log([
    `Job:      ${job.id}  ${show(job.label)}`,
    `Project:  ${show(p.project)}`,
    `For:      persistent agent ${show(p.idea)}, ${p.sameChat ? "same connected chat as when it asked" : "its connected chat has changed since"}`,
    `Worker:   ${show(job.provider)}, pane ${show(job.pane)}, session ${show(job.session)}`,
    `          ${p.worker?.endedAt ? `last recorded as ended, ${when(p.worker.endedAt)}` : "not recorded as ended"}`,
    `State:    ${job.state} since ${when(job.updatedAt)} (${show(job.reason ?? "no reason")})`,
    "",
  ].join("\n"));
  if (!p.code) return console.log(["This job cannot be cleared now.", ...p.refusals.map(r => "- " + r), "Nothing was changed."].join("\n"));
  console.log([
    "Atlas does not know if this job ran, partly ran or finished. Look at its files, branches and messages first.",
    "",
    "If you clear it:",
    "- It cannot be undone. The record and your note stay in the history.",
    "- A result that arrives later is not recorded and not delivered.",
    `- ${report(p)}`,
    "- Atlas does not run it again. A new request for the same work can repeat what the worker already did.",
    ...(held.length ? [`- ${held.length} other job(s) of this project are not settled and can still hold the queue:`, ...held.map(line)] : []),
    ...(queued.length
      ? [`- ${queued.length} waiting job(s) of this project can start when the server starts. Cancel unwanted ones first, from their chats:`, ...queued.map(line)]
      : ["- No other job of this project is waiting. New ones can start again."]),
    "",
    "Nothing was changed. If you checked that the worker ended, run:",
    `node scripts/clear-unknown.ts ${job.id} --confirm ${p.code} --checked "How you checked it"`,
  ].join("\n"));
}

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { confirm: { type: "string" }, checked: { type: "string" } } });
  const [id, extra] = positionals;
  const { confirm, checked } = values;
  if (extra !== undefined || (id === undefined && (confirm ?? checked) !== undefined) || (confirm === undefined) !== (checked === undefined))
    throw Error('Give one job ID, and both --confirm and --checked to clear it. Put the note in quotes.');
  if (id === undefined) {
    const found = await listUnknown();
    console.log(found.length ? "Jobs with an unknown outcome:" : "No worker job has an unknown outcome.");
    for (const { project, job } of found) console.log(`${line(job)}  in ${show(project)}, since ${when(job.updatedAt)}`);
    if (found.length) console.log("Nothing was changed. To check one: node scripts/clear-unknown.ts <job ID>");
  } else if (confirm === undefined || checked === undefined) print(await previewUnknown(id));
  else {
    const { changed, backup } = await clearUnknown(id, confirm, checked);
    console.log(changed ? `Cleared ${id}. Backup: ${backup}\nRun npm start to continue.` : `${id} was already closed. Nothing was changed.`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
