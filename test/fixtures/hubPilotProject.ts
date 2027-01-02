// A made-up project for the Hub pilot (shared/hubPilot.ts). Every name, ID, host, path and result here is invented.
// Use it in the tests of each part, so that they all agree on the same records.

import { contextDigest, recordResolver, textDigest } from "../../server/hubPilotDigest.ts";
import {
  grantFromUser, HUB_PILOT, projectText, scopeOf, type AssistantSession, type ComputeGrant, type ContextItem, type ContextRevocation, type ContextSnapshot,
  type ContextVersion, type HandbackDraft, type PhoneRequest, type PilotPrincipal, type Projected, type TaskApproval, type TaskReceipt,
} from "../../shared/hubPilot.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const ids = {
  project: id(1), otherProject: id(2), conversation: id(3), request: id(4), session: id(5), otherSession: id(6), phone: id(7), approval: id(8), task: id(100),
};
/** More task IDs: taskId(0) is ids.task. */
export const taskId = (n: number) => id(100 + n);
export const laptop = "laptop";
/** Hub clock. */
export const t0 = Date.UTC(2027, 0, 2, 9);

export const source: PilotPrincipal = { kind: "source", machine: laptop };
export const owner: PilotPrincipal = { kind: "owner", phoneId: ids.phone };
export const assistant: PilotPrincipal = { kind: "assistant", sessionId: ids.session, projectId: ids.project };

const recordId = (name: string) => `record-${textDigest(name)}`;
const noteId = (name: string) => `note-${textDigest(JSON.stringify(name))}`;
export const first = recordId("2027-01-01_count-tide-pools.md");
export const second = recordId("2027-01-02_tide-pools-recounted.md");
export const notes = [noteId("n1"), noteId("n2")] as const;

/** Item ID to the text on the laptop. This is not what the Hub gets: it has a local path, file names and links. */
export const sources: Record<string, string> = {
  [first]: "# Count the tide pools\n\nA first count found 12 pools.\n",
  [second]: "# Recount at low tide\n\n다시 세어 보니 웅덩이는 14개였다. Photos are in `/Users/example/Tide photos/day 2`. This corrects [the first count](./2027-01-01_[superseded]_count-tide-pools.md#result).\n\nSmall simulations on test-cluster need no question.\n",
  current: "# Tide pools · 2027-01-02\n\nThere are [14 pools](project-history/2027-01-02_tide-pools-recounted.md), not as in 2026-12-30_old-guess.md. Next, simulate how they drain.\n",
  [notes[0]]: "Maybe wind matters more than the tide?",
  [notes[1]]: "Ask about the wind records.",
};

/** A made-up sign-in of the laptop. */
export const secrets = ["5ec2e7".repeat(10) + "abcd"];
/** What is sent for a text, or null if it is held. */
export function project(text: string, known: Iterable<string> = [first, second]): Projected | null {
  const projected = projectText(text, { record: recordResolver(known), secrets });
  return typeof projected === "string" ? null : projected;
}

function item(itemId: string, text: string, known: readonly string[]): ContextItem {
  const projected = project(text, known);
  if (!projected) throw new Error("the made-up project has no credentials");
  const kind = itemId === "current" ? "current" : itemId.startsWith("note-") ? "note" : "history";
  return {
    kind, id: itemId, bytes: Buffer.byteLength(projected.text), sha256: textDigest(projected.text), cuts: projected.cuts,
    links: itemId === second || itemId === notes[0] ? [first] : itemId === "current" ? [second] : [],
    record: kind === "history" ? { date: itemId === first ? "2027-01-01" : "2027-01-02", significance: itemId === first ? "standard" : "major", superseded: false } : null,
  };
}

/** The first copy, or the one after `base`. Pass other `content` for an edited project. */
export function snapshot(base: ContextVersion | null = null, content: Record<string, string> = sources): ContextSnapshot {
  const body = {
    title: "Tide pools (synthetic)", items: Object.entries(content).map(([itemId, text]) => item(itemId, text, Object.keys(content))),
    edges: [{ from: notes[0], to: notes[1] }], leftOut: [],
  };
  return { protocol: HUB_PILOT, kind: "snapshot", projectId: ids.project, base, seq: (base?.seq ?? 0) + 1, digest: contextDigest(body), ...body };
}
export const versionOf = ({ seq, digest }: ContextSnapshot): ContextVersion => ({ seq, digest });
export const revocation = (base: ContextVersion): ContextRevocation => ({ protocol: HUB_PILOT, kind: "revoke", projectId: ids.project, base, seq: base.seq + 1 });

export const request: PhoneRequest = {
  protocol: HUB_PILOT, requestId: ids.request, projectId: ids.project, conversationId: ids.conversation,
  text: "Run drain.sh on test-cluster and tell me which pool empties first.", seen: versionOf(snapshot()),
};
export const session: AssistantSession = {
  sessionId: ids.session, projectId: ids.project, conversationId: ids.conversation, openedBy: ids.request, context: versionOf(snapshot()), turn: "idle", state: "open",
};

export const prepared: TaskReceipt = {
  protocol: HUB_PILOT, taskId: ids.task, sessionId: ids.session, projectId: ids.project, requestId: ids.request,
  host: "test-cluster", script: { path: "atlas-pilot/drain.sh", sha256: textDigest("#!/bin/sh\necho synthetic\n"), args: ["--pools", "14"] },
  resources: { partition: "test", account: null, qos: null, jobs: 1, nodes: 1, cpus: 2, gpus: 0, memoryGb: 4, minutes: 10 },
  revision: 1, state: "prepared", grant: null, jobId: null, outcome: null, note: null,
};
/** What the phone sends after the user allowed `task`. */
export const approval = (task: TaskReceipt): TaskApproval => ({ protocol: HUB_PILOT, approvalId: ids.approval, scope: scopeOf(task) });
export function granted(task: TaskReceipt): ComputeGrant {
  const grant = grantFromUser(owner, task, approval(task), t0);
  if (!grant) throw new Error("not granted");
  return grant;
}
/** The next record of a task. */
export const step = (task: TaskReceipt, state: TaskReceipt["state"], more: Partial<TaskReceipt> = {}): TaskReceipt => ({ ...task, revision: task.revision + 1, state, ...more });
export const submitting = step(prepared, "submitting", { grant: granted(prepared) });
export const uncertain = step(submitting, "uncertain");

export const draft: HandbackDraft = {
  protocol: HUB_PILOT, sessionId: ids.session, summary: "Sent one drain simulation to test-cluster.",
  findings: [{ text: "Pool 3 seems to empty first.", taskId: ids.task, evidence: ["test-cluster:atlas-pilot/drain.out"] }],
  outstanding: ["Compare the result with a second run."],
};
