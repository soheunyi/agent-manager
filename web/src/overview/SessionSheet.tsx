// One session from All sessions: its live output, what it works on, and the project it belongs to.

import { useState } from "react";
import type { AgentView, WorkstreamView } from "../../../shared/types.ts";
import { addWorkstreamThread, createWorkstream } from "../api.ts";
import { AppNote, Conversation } from "../Conversation.tsx";
import { TaskEditor } from "../TaskEditor.tsx";
import { Sheet } from "./Frame.tsx";
import type { World } from "./model.ts";
import { NameForm } from "./Sidebar.tsx";
import type { Flash } from "./WorkstreamPage.tsx";

export function SessionSheet({ agent, world, projects, flash, onClose }: {
  agent: AgentView;
  world: World;
  /** Where the chat can go. Null while the home hub holds the projects. */
  projects: readonly WorkstreamView[] | null;
  flash: Flash;
  onClose: () => void;
}) {
  return (
    <Sheet title={agent.title || "Untitled chat"} onClose={onClose}>
      <div className="ov-session">
        {agent.herdr ? <Conversation agent={agent} /> : agent.stopped && <AppNote agent={agent} />}
        {projects && world.places.of(agent).kind === "unlinked" && !agent.dispatch && <AddToProject agent={agent} projects={projects} flash={flash} />}
        <TaskEditor agent={agent} onClose={onClose} />
      </div>
    </Sheet>
  );
}

const NEW = "new";

/** Puts a chat that belongs to no project into one, or makes it the Main chat of a new one. */
function AddToProject({ agent, projects, flash }: { agent: AgentView; projects: readonly WorkstreamView[]; flash: Flash }) {
  const [naming, setNaming] = useState(false);
  const add = (id: string) => {
    addWorkstreamThread(id, agent.id).then(() => flash(`Added “${agent.title}”`), (err: unknown) => flash(err instanceof Error ? err.message : String(err), true));
  };
  if (naming) return <NameForm label="Project name" action="Create" onSave={(name) => createWorkstream(name, agent.id)} onClose={() => setNaming(false)} />;
  return (
    <label>
      Project
      <select value="" onChange={(e) => (e.target.value === NEW ? setNaming(true) : e.target.value && add(e.target.value))}>
        <option value="">In no project. Add to…</option>
        {projects.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        <option value={NEW}>New project…</option>
      </select>
    </label>
  );
}
