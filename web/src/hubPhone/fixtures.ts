// Invented projects, for the preview and its checks. Nothing here comes from a real project, person or machine.

import type { Handover, HubCopy, HubProject, Said } from "./model.ts";

const at = (hour: number, minute: number, day = 12): number => new Date(2031, 4, day, hour, minute).getTime();
export const NOW = at(21, 30);

const copy: HubCopy = {
  savedAt: at(18, 42),
  current: "Testing whether the **north gauge** drifts in cold weather. The corrected series agrees with the harbor log to within 4 mm. Next: repeat with the winter readings.",
  records: [
    { name: "2031-05-12_correct-for-air-pressure.md", title: "Correct the readings for air pressure first", date: "2031-05-12", major: true, replaced: false, body: "Without the correction, a storm looks like drift.\n\n- Checked on 31 days.\n- Largest remaining error: $4$ mm.\n\nThe script is [correct.py](/workspace/gauges/correct.py)." },
    { name: "2031-05-09_drop-the-south-gauge.md", title: "Leave out the south gauge", date: "2031-05-09", major: false, replaced: false, body: "It was moved during the trial, so its series has a jump that nobody can explain." },
    { name: "2031-05-02_use-daily-means.md", title: "Compare daily means", date: "2031-05-02", major: false, replaced: true, body: "Hourly values are noisy. Daily means were enough for a first look." },
  ],
  notes: [
    { id: "n1", text: "**Is it the float or the clock?**\nBoth would look the same in daily means." },
    { id: "n2", text: "Maybe ice holds the float. Compare nights below zero with the rest." },
    { id: "n3", text: "Ask the harbor for the older logs?" },
  ],
};
const other: HubProject = { id: "ovens", name: "Bread oven timer", copy: { savedAt: at(9, 5, 11), current: "Waiting for a new sensor.", records: [], notes: [] }, missing: null, laptopSeenAt: at(21, 28), talk: { state: "none" } };
const gauges: HubProject = { id: "gauges", name: "Tide gauges", copy, missing: null, laptopSeenAt: at(21, 28), talk: { state: "none" } };

const messages: Said[] = [
  { id: "m1", from: "you", at: at(20, 2), text: "Compare the cold nights with the other nights, and check the cold ones on the second sensor too. Does the drift stay? You may use up to three short jobs on the small queue." },
  { id: "m2", from: "assistant", at: at(20, 9), text: "I wrote `split_nights.py`, which splits the nights at 0 °C, and submitted three jobs.\n\n- `4101` cold nights: running\n- `4102` other nights: finished, no drift\n- cold nights, second sensor: no answer from the cluster, so I do not know whether it took the job. I have not tried again." },
];
// The same three jobs as in the messages above.
const handover: Handover = {
  task: "Compare the drift on cold nights with the other nights, and check the cold nights on the second sensor",
  approvals: ["Up to three short jobs on the small queue, 20:02"],
  script: "split_nights.py, revision 3",
  jobs: [
    { id: "4101", name: "cold nights", state: "running" },
    { id: "4102", name: "other nights", state: "finished" },
    { id: null, name: "cold nights, second sensor", state: "unsure" },
  ],
  evidence: ["Result of job 4102: no drift, 212 nights"],
  issues: ["Cold nights are not done, so nothing is concluded", "Look for the second sensor’s job on the cluster before submitting it again"],
};
const savedAt = copy.savedAt, away = at(18, 43);

export const SCENES = {
  "up-to-date": { label: "Up to date", tab: "History", project: gauges },
  stale: { label: "Laptop not seen lately", tab: "History", project: { ...gauges, laptopSeenAt: away } },
  partial: { label: "Newer copy incomplete", tab: "History", project: { ...gauges, laptopSeenAt: away, missing: ["2 records", "Notes"] } },
  empty: { label: "No complete copy", tab: "History", project: { ...gauges, copy: null, missing: ["Notes"], laptopSeenAt: away } },
  first: { label: "Before the first message", tab: "Conversation", project: { ...gauges, laptopSeenAt: away } },
  unclear: { label: "First message, answer lost", tab: "Conversation", project: { ...gauges, laptopSeenAt: away } },
  lost: { label: "No answer, then a reload", tab: "Conversation", project: { ...gauges, laptopSeenAt: away } },
  found: { label: "No answer, and the reload shows it", tab: "Conversation", project: { ...gauges, laptopSeenAt: away } },
  talking: { label: "Conversation", tab: "Conversation", project: { ...gauges, laptopSeenAt: away, talk: { state: "open", savedAt, messages, working: false } } },
  returning: { label: "Main is taking over", tab: "Conversation", project: { ...gauges, talk: { state: "returning", savedAt, messages, step: "checking job 4101.", handover } } },
  returned: { label: "Main took over", tab: "Conversation", project: { ...gauges, talk: { state: "returned", savedAt, messages, at: at(21, 24), handover } } },
} satisfies Record<string, { label: string; tab: "History" | "Notes" | "Conversation"; project: HubProject }>;
export type Scene = keyof typeof SCENES;
export const isScene = (name: string | null): name is Scene => name !== null && Object.hasOwn(SCENES, name);
/** Invented people, to see that one never gets the words of the other. */
export const OWNERS = ["owner-a", "owner-b"] as const;
export const projectsOf = (scene: Scene): HubProject[] => [SCENES[scene].project, other];
