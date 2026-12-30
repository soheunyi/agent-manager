import { useState } from "react";
import type { AgentView } from "../../shared/types.ts";
import { patchAgent } from "./api.ts";
import { useMounted } from "./useMounted.ts";

/** What an agent works on now, and the user's own note about it. */
export function TaskEditor({ agent, onClose, flash }: {
  agent: AgentView;
  onClose: () => void;
  /** Says that saving failed when the editor closed before that was known. */
  flash: (text: string, error?: boolean) => void;
}) {
  // The agent can set its own task meanwhile, so only what the user changed here is saved.
  const [was] = useState({ note: agent.roleNote, task: agent.task?.text ?? "" });
  const [note, setNote] = useState(was.note);
  const [task, setTask] = useState(was.task);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const mounted = useMounted();
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const patch = { ...(note.trim() !== was.note ? { roleNote: note.trim() } : {}), ...(task.trim() !== was.task ? { task: task.trim() } : {}) };
      if (Object.keys(patch).length > 0) await patchAgent(agent.id, patch);
      // By now another session's editor can be open in this place.
      if (mounted.current) onClose();
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (mounted.current) setError(text);
      else flash(`“${agent.title}” was not saved: ${text}`, true);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="editor" onClick={(e) => e.stopPropagation()}>
      <label className="wide">
        Task
        <input value={task} disabled={saving} maxLength={300} placeholder="what this agent works on now (agents set it through the skill)" onChange={(e) => setTask(e.target.value)} />
      </label>
      <label className="wide">
        Note
        <input value={note} disabled={saving} maxLength={200} placeholder="optional" onChange={(e) => setNote(e.target.value)} />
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
