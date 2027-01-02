// A made-up project for the Hub pilot (shared/hubPilot.ts). Every name, ID, host and result here is invented.
// Use it in the tests of each part, so that they all agree on the same records.

import { contextDigest, textDigest } from "../../server/hubPilotDigest.ts";
import { HUB_PILOT, type AssistantSession, type ContextFile, type ContextRevocation, type ContextSnapshot, type ContextVersion, type Handback, type PhoneRequest, type TaskReceipt } from "../../shared/hubPilot.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const ids = { project: id(1), otherProject: id(2), conversation: id(3), request: id(4), session: id(5), task: id(6), phone: id(7) };
export const laptop = "laptop";
/** Hub clock. */
export const t0 = Date.UTC(2027, 0, 2, 9);

/** File name to exact content. The second record has an older result that it replaces, in two languages. */
export const texts: Record<string, string> = {
  "2027-01-01_count-tide-pools.md": "---\ndate: 2027-01-01\nsignificance: standard\n---\n\n# Count the tide pools\n\nA first count found 12 pools.\n",
  "2027-01-02_tide-pools-recounted.md":
    "---\ndate: 2027-01-02\nsignificance: major\nrelated:\n  - 2027-01-01_count-tide-pools.md\n---\n\n# Recount at low tide\n\n다시 세어 보니 웅덩이는 14개였다. Small simulations of up to 10 minutes on test-cluster need no question.\n",
  "CURRENT.md": "# Tide pools · 2027-01-02\n\nThere are 14 pools. Next, simulate how they drain.\n",
  "map.md":
    '# Research map\n\n<!-- rm:{"edges":[],"view":{"x":0,"y":0,"zoom":1}} -->\n\n<!-- rm:{"id":"n1","x":0,"y":0,"color":"yellow","group":null,"files":[],"history":["2027-01-02_tide-pools-recounted.md"]} -->\nMaybe wind matters more than the tide?\n',
};

const kindOf = (name: string): ContextFile["kind"] => (name === "map.md" ? "notes" : name === "CURRENT.md" ? "current" : "history");

/** The first copy, or the one after `base`. Pass other `content` for an edited project. */
export function snapshot(base: ContextVersion | null = null, content: Record<string, string> = texts): ContextSnapshot {
  const files = Object.entries(content).map(([name, text]) => ({ kind: kindOf(name), name, bytes: Buffer.byteLength(text), sha256: textDigest(text) }));
  const body = { title: "Tide pools (synthetic)", files, omitted: [] };
  return { protocol: HUB_PILOT, kind: "snapshot", projectId: ids.project, base, seq: (base?.seq ?? 0) + 1, digest: contextDigest(body), ...body };
}
export const versionOf = ({ seq, digest }: ContextSnapshot): ContextVersion => ({ seq, digest });
export const revocation = (base: ContextVersion): ContextRevocation => ({ protocol: HUB_PILOT, kind: "revoke", projectId: ids.project, base, seq: base.seq + 1 });

export const request: PhoneRequest = {
  protocol: HUB_PILOT, requestId: ids.request, projectId: ids.project, conversationId: ids.conversation,
  text: "Run drain.sh on test-cluster and tell me which pool empties first.", seen: versionOf(snapshot()),
};
export const session: AssistantSession = {
  sessionId: ids.session, projectId: ids.project, conversationId: ids.conversation, openedBy: ids.request, context: versionOf(snapshot()), state: "open",
};

const scriptSha256 = textDigest("#!/bin/sh\necho synthetic\n");
export const prepared: TaskReceipt = {
  protocol: HUB_PILOT, taskId: ids.task, sessionId: ids.session, projectId: ids.project, requestId: ids.request, revision: 1,
  host: "test-cluster", script: { path: "atlas-pilot/drain.sh", sha256: scriptSha256 },
  authority: { kind: "user-message", requestId: ids.request, scriptSha256, host: "test-cluster" },
  state: "prepared", jobId: null, outcome: null, note: null,
};
/** The next record of a task. */
export const step = (task: TaskReceipt, state: TaskReceipt["state"], more: Partial<TaskReceipt> = {}): TaskReceipt => ({ ...task, revision: task.revision + 1, state, ...more });

export const handback = (tasks: TaskReceipt[]): Handback => ({
  protocol: HUB_PILOT, sessionId: ids.session, projectId: ids.project, conversationId: ids.conversation, context: session.context,
  summary: "Sent one drain simulation to test-cluster.", tasks,
  findings: [{ text: "Pool 3 seems to empty first.", taskId: tasks[0]?.taskId ?? null, evidence: ["test-cluster:atlas-pilot/drain.out"] }],
  outstanding: ["Compare the result with a second run."],
});
