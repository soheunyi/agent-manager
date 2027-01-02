// Shows the phone view with invented data. It has no server: a "sent" message only changes what is on this page.

import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "katex/dist/katex.min.css";
import "../fonts.css";
import "../styles.css";
import "../overview/overview.css";
import "./hubPhone.css";
import { HubPhone } from "./HubPhone.tsx";
import { isScene, NOW, projectsOf, SCENES, type Scene } from "./fixtures.ts";
import type { HubProject } from "./model.ts";
import { createOutbox, type Send } from "./outbox.ts";

const ANSWER_AFTER_MS = 400;
const later = () => new Promise((done) => setTimeout(done, ANSWER_AFTER_MS));

function Stage({ scene }: { scene: Scene }) {
  const [projects, setProjects] = useState<HubProject[]>(() => projectsOf(scene));
  const [outbox] = useState(() => {
    const tries = new Map<string, number>();
    const send: Send = async ({ projectId, id, text }) => {
      await later();
      const before = tries.get(id) ?? 0;
      tries.set(id, before + 1);
      // The first try gets lost on its way, so the second one has to carry the same ID.
      if (scene === "unclear" && before === 0) return "unknown";
      setProjects((all) => all.map((p): HubProject => {
        if (p.id !== projectId || !p.copy || (p.talk.state !== "none" && p.talk.state !== "open")) return p;
        const messages = p.talk.state === "open" ? p.talk.messages : [];
        return { ...p, talk: { state: "open", savedAt: p.copy.savedAt, messages: [...messages, { id, from: "you", at: NOW, text }], working: true } };
      }));
      return "accepted";
    };
    return createOutbox(send);
  });
  return <HubPhone projects={projects} now={NOW} outbox={outbox} startTab={SCENES[scene].tab} />;
}

function Preview() {
  const asked = new URLSearchParams(location.search).get("scene");
  const [scene, setScene] = useState<Scene>(isScene(asked) ? asked : "up-to-date");
  return (
    <div className="hp-preview">
      <label>
        Invented data
        <select value={scene} onChange={(e) => {
          if (!isScene(e.target.value)) return;
          history.replaceState(null, "", `?scene=${e.target.value}`);
          setScene(e.target.value);
        }}>
          {Object.entries(SCENES).map(([id, s]) => <option key={id} value={id}>{s.label}</option>)}
        </select>
      </label>
      <Stage key={scene} scene={scene} />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Preview /></StrictMode>);
