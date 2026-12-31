import { livePaneOf } from "./snapshot.ts";
import type { PlaceIndex } from "../shared/places.ts";
import type { Snapshot } from "../shared/types.ts";
// 1-click Main thread handoff generator (Phase 2):
// Builds a concise markdown handoff brief from registry state (ideas, findings, todos, live workers)
// plus the last few retained turns from transcripts.db so rotating a desktop Main chat takes one click.

import type {
  AgentView,
  FindingView,
  IdeaView,
  TodoView,
  TranscriptMessageView,
  WorkstreamView,
} from "../shared/types.ts";

export interface MainHandoffWorker {
  ref: string;
  label: string;
  status: string;
  ideaName: string | null;
  task: string | null;
}

export interface MainHandoffInput {
  workstream: Pick<WorkstreamView, "id" | "name" | "workerRouting" | "workerStatus">;
  main: Pick<AgentView, "title" | "source" | "task"> | null;
  rootFinding: FindingView | null;
  ideas: readonly IdeaView[];
  todos: readonly TodoView[];
  workers: readonly MainHandoffWorker[];
  recentTurns: readonly Pick<TranscriptMessageView, "role" | "body" | "at">[];
  transcriptNote?: string | null;
  /** The Project History folder of the project that the user chose for this workstream. */
  historyFolder?: string | null;
  now: number;
}

export interface MainHandoffResult {
  workstreamId: string;
  workstreamName: string;
  mainTitle: string | null;
  handoff: string;
  turnCount: number;
  generatedAt: number;
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

export function buildMainHandoff(input: MainHandoffInput): MainHandoffResult {
  const sections: string[] = [];
  const headerLines = [`# Main Handoff: ${input.workstream.name}`];
  if (input.main) {
    headerLines.push(`- Previous Main: ${input.main.title} (${input.main.source})`);
    if (input.main.task?.text) headerLines.push(`- Current focus: ${clip(input.main.task.text, 220)}`);
  }
  const managed = input.workstream.workerStatus?.managed ?? input.workstream.workerRouting?.mode === "server";
  if (managed) {
    headerLines.push("- Server dispatch: ask the enrolled Idea chat to request workers.");
  }
  if (input.rootFinding?.text) {
    headerLines.push(`- Latest root finding: ${clip(input.rootFinding.text, 240)}`);
  }
  if (input.historyFolder) {
    headerLines.push(`- Project History (decisions and their reasons): ${input.historyFolder}. Start with CURRENT.md.`);
  }
  sections.push(headerLines.join("\n"));

  const activeIdeas = input.ideas.filter((i) => i.status !== "done" && i.status !== "dropped");
  if (activeIdeas.length > 0) {
    const lines = ["## Active & Pending Ideas"];
    for (const idea of activeIdeas.slice(0, 12)) {
      const state = idea.pending ? `pending ${idea.pending}` : idea.status;
      const desc = idea.description ? `: ${clip(idea.description, 120)}` : "";
      const finding = idea.latestFinding?.text ? ` (latest: ${clip(idea.latestFinding.text, 160)})` : "";
      lines.push(`- **${clip(idea.name, 80)}** [${state}]${desc}${finding}`);
    }
    if (activeIdeas.length > 12) lines.push(`- (+${activeIdeas.length - 12} more ideas on the map)`);
    sections.push(lines.join("\n"));
  }

  const openTodos = input.todos.filter((t) => !t.completed);
  if (openTodos.length > 0) {
    const lines = ["## Open To-dos"];
    for (const todo of openTodos.slice(0, 15)) {
      lines.push(`- [ ] ${clip(todo.body, 180)}`);
    }
    if (openTodos.length > 15) lines.push(`- (+${openTodos.length - 15} more open to-dos)`);
    sections.push(lines.join("\n"));
  }

  if (input.workers.length > 0) {
    const lines = ["## Live Workers"];
    for (const w of input.workers.slice(0, 8)) {
      const idea = w.ideaName ? ` on "${clip(w.ideaName, 60)}"` : "";
      const task = w.task ? `: ${clip(w.task, 140)}` : "";
      lines.push(`- \`${w.ref}\` ${clip(w.label, 50)} (${w.status})${idea}${task}`);
    }
    if (input.workers.length > 8) lines.push(`- (+${input.workers.length - 8} more live workers)`);
    sections.push(lines.join("\n"));
  }

  const turns = input.recentTurns.slice(-6);
  if (turns.length > 0) {
    const lines = ["## Recent Main Turns"];
    for (const t of turns) {
      const speaker = t.role === "user" ? "User" : "Assistant";
      lines.push(`- **${speaker}:** ${clip(t.body, 320)}`);
    }
    sections.push(lines.join("\n"));
  } else if (input.transcriptNote) {
    sections.push(`## Recent Main Turns\n- ${input.transcriptNote}`);
  }

  sections.push(
    "## Next Step\nYou are taking over as the **Main** thread for this Project. Use the `project-atlas` skill (`whoami`) to verify your Project and " +
      "eligible Ideas" + ", then continue from the state above.",
  );

  return {
    workstreamId: input.workstream.id,
    workstreamName: input.workstream.name,
    mainTitle: input.main?.title ?? null,
    handoff: sections.join("\n\n"),
    turnCount: turns.length,
    generatedAt: input.now,
  };
}

export function workstreamWorkersForHandoff(snap: Snapshot, wsId: string, placesIdx: PlaceIndex): MainHandoffWorker[] {
  const ideasById = new Map((snap.ideas ?? []).map((i) => [i.id, i]));
  const out: MainHandoffWorker[] = [];
  for (const a of placesIdx.members(wsId)) {
    if (a.stopped) continue;
    const p = placesIdx.of(a);
    if (p.kind !== "worker") continue;
    const ideaName = p.idea ? (ideasById.get(p.idea)?.name ?? null) : null;
    out.push({
      ref: livePaneOf(a) ?? a.key,
      label: p.label ?? a.title,
      status: a.status,
      ideaName,
      task: a.task?.text ?? null,
    });
  }
  return out;
}
