// The invented bird-call project with a research map and a history behind it. Never real research.

import type { AtlasMapSaveRequest, AtlasLinkRequest, AtlasNote, AtlasRecord, AtlasSource, AtlasView } from "../../../shared/projectAtlas.ts";
import type { AgentView } from "../../../shared/types.ts";
import type { FixtureDataset } from "./m1aFixtures.ts";
import { buildOverviewDataset } from "./overviewFixtures.ts";

type Ready = Extract<AtlasView, { state: "ready" }>;
/** A project a workstream can be connected to, and whether it is. */
export interface AtlasFixture {
  on: boolean;
  view: Ready;
  /** By path inside the project. */
  sources: Record<string, AtlasSource>;
}

const ROOT = "/workspace/bird-calls";
const DAY = 86_400_000;

export function buildResearchDataset(now = Date.now()): FixtureDataset {
  const base = buildOverviewDataset(now);
  const date = (days: number): string => {
    const d = new Date(now - days * DAY);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const record = (days: number, slug: string, title: string, body: string, more: Partial<AtlasRecord> = {}): AtlasRecord => ({
    name: `${date(days)}_${more.superseded ? "[superseded]_" : ""}${slug}.md`, title, date: date(days), significance: "standard", superseded: false, related: [], body: `# ${title}\n\n${body}`, ...more,
  });
  const gating = record(18, "energy-threshold-dropped", "Drop the plain energy threshold",
    "The threshold missed 8 of the 14 calls that were really there on windy nights. With a noise profile per site it misses 3.\n\n> Eight misses is too many to use. Let us drop the plain threshold.\n\nWe also looked at tuning the threshold itself. It only helped at the quiet sites.\n\n- Table: [windy nights](../results/windy-nights.csv)\n- Notes: [how the clips were chosen](../notes/clip-choice.md)", { significance: "major" });
  const profile = record(11, "noise-profile-per-site", "Use one noise profile per site", "The quietest ten seconds match the hand-picked sample at 11 of 14 sites.", { related: [gating.name], significance: "major" });
  const early = record(40, "threshold-looked-good", "The energy threshold looks good enough", "It found every call on the four quiet recordings we had then.", { superseded: true });
  const records = [record(2, "wetland-sites-first", "Start the label audit at the wetland sites", "Three sites hold half of the doubtful labels.", { significance: "minor" }), profile, gating, early,
    ...["Record at 32 kHz", "Keep clips at two seconds", "Leave out the harbour site", "Score by species, then average", "Ask two listeners per clip", "Freeze the held-out sites"].map((t, i) => record(50 + i * 6, t.toLowerCase().replaceAll(" ", "-"), t, "Agreed before the first sweep.", { significance: i < 2 ? "standard" : "" }))];

  const note = (id: string, x: number, y: number, width: number, text: string, more: Partial<AtlasNote> = {}): AtlasNote =>
    ({ id, x, y, width, text, color: "", group: null, files: [], history: [], ...more });
  const notes = [
    note("n-ask", 0, 0, 288, "# Can we hear one bird when it rains and the wind blows?"),
    note("n-wind", 326, 14, 226, "Maybe wind is not the problem\n61% of the misses are within 20 m of a road.", { files: ["results/road-distance.csv"] }),
    note("n-profile", 22, 134, 246, "Noise differs more between sites than between days\nSo one profile per site could be enough.", { history: [profile.name], files: ["results/sites.png", "results/windy-nights.csv"] }),
    note("n-listen", 322, 158, 232, "Listeners disagree about faint calls\nThree people heard 24 clips and split on 9.", { files: ["notes/clip-choice.md"], color: "amber" }),
    note("n-threshold", 0, 306, 250, "Only an energy threshold\nDropped, but it may still do at sites without any traffic. Later again.", { history: [gating.name], files: ["results/windy-nights.csv"] }),
    note("n-loss", 306, 330, 250, "Loss with pair priors\n$$L = \\sum_i w_i\\,\\ell_i + \\lambda\\,\\Omega(P)$$"),
    note("n-korean", 336, 478, 220, "현장 담당자는 확률 숫자보다 지도 한 장을 원한다\n“빨간 점이면 충분합니다.”", { group: "g-field" }),
    note("n-map", 26, 470, 236, "A map with red dots for the field team", { group: "g-field" }),
    note("n-quiet", 300, 626, 256, "Two sites reported nothing at all in the August storm. Why were they so quiet?"),
  ];
  const source = (path: string, more: Partial<AtlasSource>): [string, AtlasSource] => [path, { path, title: path.split("/").at(-1)!, kind: "text", modifiedAt: now - 18 * DAY, ...more }];
  const dot = "data:image/svg+xml;utf8," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 120"><rect width="320" height="120" fill="#fff"/><path d="M24 8V100H310" fill="none" stroke="#999"/><g fill="#2a63c9"><circle cx="50" cy="90" r="4"/><circle cx="110" cy="70" r="4"/><circle cx="180" cy="50" r="4"/><circle cx="270" cy="24" r="4"/></g></svg>');

  const threadIds = [...base.snapshot.workstreams![0]!.threadIds, "ag-next"];
  const main = base.snapshot.agents.find((a) => a.id === "ag-main")!;
  const { ideaId: _, ...plain } = structuredClone(main);
  const next: AgentView = { ...plain, id: "ag-next", key: "codex-app:ag-next", source: "codex-app" as const, kind: "codex", title: "Bird calls, second reader", lastActivityAt: now - 3 * 3_600_000, app: { id: "app-ag-next", model: "model-two" } };
  return {
    ...base,
    name: "research",
    snapshot: {
      ...base.snapshot,
      agents: [...base.snapshot.agents.map((a) => (a.id === "ag-main" ? { ...a, app: { ...a.app!, model: "model-one" } } : a)), next],
      workstreams: base.snapshot.workstreams!.map((w, i) => (i === 0 ? { ...w, threadIds } : w)),
    },
    transcripts: [
      ...(base.transcripts ?? []),
      { seq: 900, messageUid: "uuid:ag-main-900", sessionId: "claude:ag-main", provider: "claude", sourceSessionId: "ag-main", role: "user", body: "Why did we give up the plain threshold?", at: now - 6 * 60_000 },
      { seq: 901, messageUid: "uuid:ag-main-901", sessionId: "claude:ag-main", provider: "claude", sourceSessionId: "ag-main", role: "assistant", at: now - 5 * 60_000,
        body: `**We dropped the plain threshold 18 days ago.** It missed 8 of the 14 real calls on windy nights, and a profile per site misses 3.\n\n- Record: [Drop the plain energy threshold](project-history/${gating.name})\n- Source: [windy nights](${ROOT}/results/windy-nights.csv)\n- Paper: [the draft](${ROOT}/paper/draft.pdf)` },
    ],
    atlas: {
      "ws-birds": {
        on: true,
        view: {
          state: "ready", root: ROOT, project: "bird-calls", revision: "r1", skipped: [], records,
          links: [{ noteId: "n-listen", place: "i-labels" }],
          map: { notes, edges: [["n-ask", "n-wind"], ["n-ask", "n-profile"], ["n-wind", "n-listen"], ["n-profile", "n-threshold"], ["n-listen", "n-loss"], ["n-korean", "n-map"]].map(([from, to]) => ({ from: from!, to: to! })) },
        },
        sources: Object.fromEntries([
          source("results/windy-nights.csv", { text: "Method,Heard,Missed\nEnergy threshold,6,8\n\"Profile, per site\",11,3\n" }),
          source("results/road-distance.csv", { text: "Distance,Clips,Missed\nwithin 20 m,168,61%\n20 to 50 m,131,27%\nfarther,113,12%\n" }),
          source("results/sites.png", { kind: "image", dataUrl: dot }),
          source("notes/clip-choice.md", { text: "# How the clips were chosen\n\nEvery clip has wind above 6 m/s. The counts are in [windy nights](../results/windy-nights.csv)." }),
        ]),
      },
      "ws-floods": {
        on: false,
        view: { state: "ready", root: "/workspace/tides", project: "tides", revision: "new", skipped: [], records: [], links: [], map: { notes: [], edges: [] } },
        sources: {},
      },
    },
  };
}

const refuse = (status: number, message: string): never => {
  throw Object.assign(new Error(message), { status });
};

/** Answers the page the way the server does. */
export function answerAtlas(fixture: AtlasFixture | undefined, method: string, rest: string, body: unknown, query: URLSearchParams): unknown {
  const view = (): AtlasView => (fixture?.on ? fixture.view : { state: "off" });
  if (rest === "/choices") return { choices: fixture ? [{ root: fixture.view.root, map: fixture.view.map.notes.length > 0, history: fixture.view.records.length > 0 }] : [] };
  if (rest === "/project") {
    if (method === "DELETE") {
      if (fixture) fixture.on = false;
    } else if (!fixture || (body as { root: string }).root !== fixture.view.root) return refuse(404, "there is no such folder");
    else fixture.on = true;
    return view();
  }
  if (rest === "") return view();
  if (!fixture?.on) return refuse(409, "this workstream has no project");
  const at = fixture.view;
  if ((rest === "/source" ? query.get("root") : (body as { root?: string } | undefined)?.root) !== at.root) return refuse(409, "the workstream has another project now");
  if (rest === "/map" && method === "PUT") {
    const { revision, map } = body as AtlasMapSaveRequest;
    if (revision !== at.revision) return refuse(409, "the map changed in another window");
    at.map = structuredClone(map);
    at.revision = `r${Number(/\d+/.exec(at.revision)?.[0] ?? 0) + 1}`;
    return { revision: at.revision };
  }
  if (rest === "/links" && method === "PUT") {
    const { noteId, place, on } = body as AtlasLinkRequest;
    if (!at.map.notes.some((n) => n.id === noteId)) return refuse(404, "there is no such note");
    at.links = [...at.links.filter((l) => l.noteId !== noteId || l.place !== place), ...(on ? [{ noteId, place }] : [])];
    return { links: at.links };
  }
  const written = rest === "/source" ? query.get("path") : (body as { path?: string } | undefined)?.path;
  const source = fixture.sources[(written ?? "").replace(/^\.\.\//, "")];
  if (rest === "/source") return source ?? refuse(404, "there is no such file in the project");
  if (rest === "/source/open") return { result: source ? "opened" : "missing" };
  return refuse(404, "not found");
}
