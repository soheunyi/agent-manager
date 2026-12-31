// One session from All sessions: its live output, what was said, what it works on, and the project it belongs to.

import { useState, type ReactNode } from "react";
import type { AgentView, WorkstreamView } from "../../../shared/types.ts";
import { addWorkstreamThread, createWorkstream } from "../api.ts";
import { AppNote, Conversation } from "../Conversation.tsx";
import { TaskEditor } from "../TaskEditor.tsx";
import { activityMetadata } from "../format.ts";
import { Sheet } from "./Frame.tsx";
import type { World } from "./model.ts";
import { isHelper } from "./sessions.ts";
import { NameForm } from "./Sidebar.tsx";
import type { Flash } from "./WorkstreamPage.tsx";

export function SessionSheet({ agent, world, machine, projects, flash, onClose, children }: {
  agent: AgentView;
  world: World;
  /** The name of this computer, where it is known. */
  machine?: string;
  /** Where the chat can go. Null while the home hub holds the projects. */
  projects: readonly WorkstreamView[] | null;
  flash: Flash;
  onClose: () => void;
  /** Its transcript. */
  children?: ReactNode;
}) {
  const pane = agent.herdr?.paneId ?? agent.stopped?.paneId;
  return (
    <Sheet title={agent.title || "Untitled chat"} onClose={onClose}>
      <div className="ov-session">
        <p className="ov-quiet">{[activityMetadata(agent, machine?.trim() || "This computer"), pane && `pane ${pane}`, agent.ideaLabel].filter(Boolean).join(" · ")}</p>
        {agent.herdr ? <Conversation agent={agent} /> : agent.stopped && <AppNote agent={agent} />}
        {projects && world.places.of(agent).kind === "unlinked" && !agent.dispatch && !isHelper(agent) && <AddToProject agent={agent} projects={projects} flash={flash} />}
        {children}
        <TaskEditor agent={agent} onClose={onClose} flash={flash} />
      </div>
    </Sheet>
  );
}

const NEW = "new";

/** Puts a chat that belongs to no project into one, or makes it the Main chat of a new one. */
function AddToProject({ agent, projects, flash }: { agent: AgentView; projects: readonly WorkstreamView[]; flash: Flash }) {
  const [naming, setNaming] = useState(false);
  /** Where the chat goes. It stays after the server agreed, until the page has the news and drops this field. */
  const [going, setGoing] = useState<string | null>(null);
  const put = async (name: string, work: Promise<unknown>) => {
    setGoing(name);
    try {
      await work;
      flash(`Added “${agent.title}” to ${name}`);
    } catch (err) {
      setGoing(null);
      flash(err instanceof Error ? err.message : String(err), true);
      throw err;
    }
  };
  if (naming) return <NameForm label="Project name" action="Create" onSave={(name) => put(name, createWorkstream(name, agent.id))} onClose={() => setNaming(false)} />;
  return (
    <label>
      Project
      <select value="" disabled={going !== null} onChange={(e) => {
        const to = projects.find((w) => w.id === e.target.value);
        if (e.target.value === NEW) setNaming(true);
        else if (to) put(to.name, addWorkstreamThread(to.id, agent.id)).catch(() => {});
      }}>
        <option value="">{going === null ? "In no project. Add to…" : `Adding to ${going}…`}</option>
        {projects.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        <option value={NEW}>New project…</option>
      </select>
    </label>
  );
}
