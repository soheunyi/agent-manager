import type { FindingView, IdeaLinkView, IdeaStatus, IdeaView, WorkstreamView } from "./types.ts";

export type MapEdit =
  | { op: "create"; name: string }
  | { op: "add"; node: string; name: string }
  | { op: "rename"; node: string; name: string }
  | { op: "edit"; node: string; name: string; description: string; status: IdeaStatus }
  | { op: "resolve"; node: string; accept: boolean }
  | { op: "finding"; node: string; text: string }
  | { op: "link"; node: string; other: string; approve: boolean };

export interface HubMapView {
  ws: WorkstreamView;
  revision: string;
  ideas: (IdeaView & { plan: string | null })[];
  links: IdeaLinkView[];
  routes: { node: string; machine: string; pane: string; paused: number }[];
  coordinator: string | null;
  coordinatorGeneration: number;
  findings: (FindingView & { node: string })[];
}
