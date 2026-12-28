// Synthetic data for the workstream overview: an invented bird-call project, never real research.
// Times count back from now, because the page is about what is recent.

import type { AgentView, FindingView, IdeaView, MessageView, TranscriptMessageView, WorkstreamView } from "../../../shared/types.ts";
import type { FixtureDataset } from "./m1aFixtures.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

const BIRDS = "ws-birds";

export function buildOverviewDataset(now = Date.now()): FixtureDataset {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  /** Yesterday evening, before and after the last look that a preview can set at 18:40. */
  const lastNight = midnight - 24 * HOUR + 22 * HOUR + 5 * MIN;

  const workstreams: WorkstreamView[] = [
    { id: BIRDS, name: "Bird-call detection in noisy field recordings", mainId: "ag-main", threadIds: ["ag-main", "ag-priors", "ag-denoiser", "ag-lost"] },
    { id: "ws-floods", name: "Coastal flood nowcasting from tide gauges", mainId: "ag-floods", threadIds: ["ag-floods"] },
    { id: "ws-heat", name: "Low-cost urban heat sensor calibration", mainId: null, threadIds: [] },
  ];

  const idea = (id: string, parentId: string | null, name: string, more: Partial<IdeaView> = {}): IdeaView => ({
    id, workstreamId: BIRDS, parentId, name,
    description: "", status: "active", pending: null, latestFinding: null,
    rationale: null, pendingReason: null, proposedBy: null, proposedAt: null, hasPlan: false,
    ...more,
  });
  const ideas: IdeaView[] = [
    idea("i-denoise", null, "Denoise before classifying"),
    idea("i-gating", "i-denoise", "Spectral gating with per-site noise profiles", {
      latestFinding: { text: "Spectral gating helps at windy sites (+0.06 F1) and does nothing at quiet ones.", at: now - 6 * HOUR, by: "ag-w-sweep" },
    }),
    idea("i-denoiser", "i-denoise", "Learned denoiser pretrained on rain and wind recordings"),
    idea("i-overlap", null, "Cut false positives from overlapping species"),
    idea("i-priors", "i-overlap", "Multi-label head with species co-occurrence priors", {
      description: "Predict all species in a clip at once, and use which species call together to rule out unlikely pairs.",
      latestFinding: { text: "Co-occurrence priors cut false positives from 18% to 11%, with recall unchanged at 0.83.", at: now - 2 * HOUR - 30 * MIN, by: "ag-priors" },
      pending: "done", pendingReason: "The target was 12% false positives. It reached 11%.", proposedBy: "ag-main", proposedAt: now - 2 * HOUR,
    }),
    idea("i-separate", "i-overlap", "Separate overlapping calls before classification, starting with the dawn chorus recordings", {
      status: "open", pending: "new", rationale: "7 of the 10 worst remaining clips are dawn chorus.", proposedBy: "ag-main", proposedAt: now - 25 * MIN, hasPlan: true,
    }),
    idea("i-shrink", null, "Shrink the model to run on field recorders"),
    idea("i-student", "i-shrink", "Distil to a 4 MB student model", {
      latestFinding: { text: "The teacher is 31 MB; there is no student yet.", at: now - 50 * HOUR, by: "ag-w-export" },
    }),
    idea("i-quant", "i-shrink", "8-bit quantisation", {
      status: "done", latestFinding: { text: "8-bit quantisation is done: 3.8 times smaller for a 0.01 loss in F1.", at: lastNight, by: "ag-main" },
    }),
    idea("i-labels", null, "Audit label quality at the three wetland sites", { status: "open" }),
    { ...idea("i-gauges", null, "Fill gaps in the gauge record"), workstreamId: "ws-floods" },
  ];

  const agent = (id: string, kind: string, title: string, status: AgentView["status"], more: Partial<AgentView>): AgentView => ({
    id, kind, title, status,
    key: `${kind}-app:${id}`, source: `${kind}-app` as AgentView["source"],
    projects: ["/workspace/bird-calls"], lastActivityAt: null, firstSeenAt: now - 48 * HOUR,
    role: "unassigned", roleNote: "", parentKey: null, parentSource: null,
    ...(more.herdr ? {} : { app: { id: `app-${id}`, model: null, ...(kind === "claude" ? { cliSessionId: id } : {}) } }),
    ...more,
  });
  const pane = (id: string, paneId: string, task: string, since: number): Partial<AgentView> => ({
    key: `herdr:${id}`, source: "herdr", role: "executor",
    dispatch: { by: "server", at: now - since, task },
    task: { text: task, at: now - since, by: id },
    herdr: { paneId, workspaceId: "w1", tabId: "w1:t1", name: id, focused: false, agentSession: id },
  });
  const agents: AgentView[] = [
    agent("ag-main", "claude", "Bird calls, Main", "active", { lastActivityAt: now - 4 * MIN }),
    agent("ag-priors", "claude", "Co-occurrence priors", "recent", {
      ideaId: "i-priors", lastActivityAt: now - 12 * MIN,
      task: { text: "Compare priors on held-out sites recorded after the storm season", at: now - 40 * MIN, by: "ag-priors" },
    }),
    agent("ag-denoiser", "claude", "Learned denoiser", "recent", { ideaId: "i-denoiser", lastActivityAt: now - 30 * HOUR }),
    agent("ag-w-export", "codex", "wrk-export", "blocked", { ideaId: "i-student", lastActivityAt: now - 6 * MIN, ...pane("ag-w-export", "w1:p4", "Export calibration set for distillation", 30 * MIN) }),
    agent("ag-w-sweep", "codex", "wrk-sweep", "working", { ideaId: "i-gating", ...pane("ag-w-sweep", "w1:p2", "Sweep gate thresholds across 14 sites", 38 * MIN) }),
    agent("ag-w-pretrain", "claude", "wrk-pretrain", "working", { ideaId: "i-denoiser", ...pane("ag-w-pretrain", "w1:p3", "Pretrain on 60 h of rain and wind", 130 * MIN) }),
    agent("ag-floods", "codex", "Floods, Main", "recent", { lastActivityAt: now - 3 * HOUR }),
    agent("ag-w-tides", "codex", "wrk-tides", "working", { ideaId: "i-gauges", ...pane("ag-w-tides", "w2:p1", "Interpolate short gauge gaps", 12 * MIN) }),
    agent("ag-w-surge", "claude", "wrk-surge", "working", { ideaId: "i-gauges", ...pane("ag-w-surge", "w2:p2", "Flag storm surges", 55 * MIN) }),
  ];

  const message = (id: number, from: string | null, text: string, ago: number): MessageView => ({
    id, fromAgentId: from, text, sentAt: now - ago, via: from ? "am" : "web", outcome: "submitted", error: null, readAt: now - ago + MIN,
  });
  const findings: Record<string, FindingView[]> = Object.fromEntries(ideas.flatMap((i) => (i.latestFinding ? [[i.id, [i.latestFinding]]] : [])));

  let seq = 0;
  const said = (id: string, role: "user" | "assistant", at: number, body: string): TranscriptMessageView => ({
    seq: ++seq, messageUid: `uuid:${id}-${seq}`, sessionId: `claude:${id}`, provider: "claude", sourceSessionId: id, role, body, at,
  });
  const transcripts: TranscriptMessageView[] = [
    said("ag-main", "user", lastNight - 4 * HOUR, "Start the threshold sweep, and tell me in the morning where gating is worth it."),
    said("ag-main", "assistant", lastNight - 4 * HOUR + 2 * MIN, "The sweep over 14 sites is running in **Spectral gating**. I will compare windy and quiet sites separately."),
    said("ag-main", "assistant", now - 118 * MIN, "**The species priors beat the target.** False positives fell from 18% to 11%, and recall stayed at 0.83, so I think the multi-label head is finished.\n\nThe errors left are mostly dawn chorus, and I have proposed an Idea for them."),
    said("ag-main", "assistant", now - 94 * MIN, "Held. Spectral gating is checking the noise samples now. I will bring you the answer. The false positives by site are in [site-errors.pdf](/Users/sam/bird calls/out/site-errors.pdf), drawn by [plot.py](/Users/sam/bird calls/src/plot.py:42)."),
    said("ag-main", "user", now - 30 * MIN, "Why does dawn chorus need its own Idea?"),
    said("ag-main", "assistant", now - 29 * MIN, "The priors help when two species overlap. At dawn four or more call at once, so each clip has to be separated before it can be classified."),
    said("ag-main", "assistant", now - 27 * MIN, "> Can we stop picking noise samples by hand?\n\nYes. The quietest 10 seconds match the hand-picked sample at 11 of 14 sites. I now use that everywhere except these:\n\n- Sites 3 and 9: a generator runs all night\n- Site 12: a generator runs until 02:00"),
    said("ag-priors", "assistant", now - 150 * MIN, "False positives are down to 11%, and recall is unchanged at 0.83.\n\n| Sites | Before | After |\n|---|---|---|\n| 9 mixed | 21% | 12% |\n| 3 single-species | 9% | 9% |\n\nIt took eight runs with `lambda = 0.3`; the last two changed little."),
    said("ag-priors", "user", now - 14 * MIN, "Does it hurt sites where only one species calls?"),
    said("ag-priors", "assistant", now - 12 * MIN, "No. At the three single-species sites the priors change nothing, because there is no pair to rule out."),
  ];

  return {
    name: "overview",
    snapshot: {
      localMachine: "studio-mac",
      generatedAt: now,
      agents,
      health: [{ source: "registry", ok: true, error: null, count: agents.length }],
      workstreams,
      ideas,
      rootFindings: {},
      usage: [
        { provider: "codex", plan: "plus", updatedAt: now - 4 * MIN, stale: false, headroom: 28, note: null, windows: [
          { name: "primary", usedPercent: 41, resetsAt: now + 90 * MIN, windowMinutes: 300 },
          { name: "secondary", usedPercent: 72, resetsAt: now + 80 * HOUR, windowMinutes: 10080 },
        ] },
        { provider: "claude", plan: "max", updatedAt: now - 2 * MIN, stale: false, headroom: 62, note: null, windows: [
          { name: "five_hour", usedPercent: 23, resetsAt: now + 175 * MIN, windowMinutes: 300 },
          { name: "seven_day", usedPercent: 38, resetsAt: now + 45 * HOUR, windowMinutes: 10080 },
        ] },
        { provider: "agy", plan: null, updatedAt: null, stale: true, headroom: null, note: null, windows: [], authError: "the sign-in expired" },
      ],
      followedUnavailable: [{ id: "ag-lost", source: "claude-app", kind: "claude", title: "First look at the recordings", reason: "Archived in the Claude app" }],
      followedMissing: 1,
      peerHeldExchanges: [],
    },
    details: Object.fromEntries(ideas.map((i) => [i.id, {
      id: i.id, name: i.name, description: i.description, rationale: i.rationale, pendingReason: i.pendingReason,
      proposedBy: i.proposedBy, proposedAt: i.proposedAt,
      plan: i.hasPlan ? "1. Cut the dawn chorus clips into 2 s windows.\n2. Separate the calls.\n3. Compare with the current head on the 10 worst clips." : null,
    }])),
    findings,
    messages: {
      // Claude chats read messages from an inbox, so their transcripts do not hold these.
      "ag-main": [
        message(9001, null, "Good. Hold the 8-bit model until the student is trained. And can we stop picking noise samples by hand?", 96 * MIN),
        message(9004, "ag-w-sweep", "Noise samples: the quietest 10 seconds match the hand-picked sample at 11 of 14 sites. Sites 3, 9 and 12 have a generator that runs all night.", 32 * MIN),
      ],
      "ag-priors": [message(9002, "ag-main", "Test the priors on the held-out sites. The target is 12% false positives. Stop if recall drops below 0.80.", 200 * MIN)],
      "ag-denoiser": [message(9003, "ag-w-export", "Which checkpoint should I distil from?", 72 * MIN)],
    },
    outputs: {},
    timeline: { since: now - 24 * HOUR, until: now, events: {
      "ag-main": [["active", 236], ["recent", 214], ["active", 150], ["recent", 90], ["active", 34]].map(([status, ago]) => ({ status: status as AgentView["status"], at: now - Number(ago) * MIN })),
      "ag-priors": [{ status: "active", at: now - 210 * MIN }, { status: "recent", at: now - 140 * MIN }, { status: "active", at: now - 16 * MIN }],
      "ag-w-export": [{ status: "working", at: now - 30 * MIN }, { status: "blocked", at: now - 6 * MIN }],
      "ag-w-sweep": [{ status: "working", at: now - 112 * MIN }, { status: "idle", at: now - 55 * MIN }, { status: "working", at: now - 38 * MIN }],
      "ag-w-pretrain": [{ status: "working", at: now - 130 * MIN }],
      "ag-w-tides": [{ status: "working", at: now - 12 * MIN }],
      "ag-w-surge": [{ status: "working", at: now - 55 * MIN }],
    } },
    todos: [],
    transcripts,
    readCursors: {},
    peerExchanges: [],
    peerEdgeCursors: [],
  };
}
