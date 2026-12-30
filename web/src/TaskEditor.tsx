import { useState } from "react";
import type { AgentView } from "../../shared/types.ts";
import { patchAgent } from "./api.ts";

/** What an agent works on now, and the user's own note about it. */
export function TaskEditor({ agent, onClose }: { agent: AgentView; onClose: () => void }) {
  const [note, setNote] = useState(agent.roleNote);
  const [task, setTask] = useState(agent.task?.text ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const taskChanged = task.trim() !== (agent.task?.text ?? "");
      await patchAgent(agent.id, { roleNote: note.trim(), ...(taskChanged ? { task: task.trim() } : {}) });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="editor" onClick={(e) => e.stopPropagation()}>
      <label className="wide">
        Task
        <input value={task} maxLength={300} placeholder="what this agent works on now (agents set it through the skill)" onChange={(e) => setTask(e.target.value)} />
      </label>
      <label className="wide">
        Note
        <input value={note} maxLength={200} placeholder="optional" onChange={(e) => setNote(e.target.value)} />
      </label>
      <div className="actions">
        {error && <span className="error">{error}</span>}
        <button type="button" onClick={onClose}>
          Close
        </button>
        <button type="button" className="primary" disabled={saving || !agent.id} onClick={save}>
          {saving ? "Saving" : "Save"}
        </button>
      </div>
    </div>
  );
}
