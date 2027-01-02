// Shows the phone view with invented data. It has no server: a "sent" message only changes what is on this page.

import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "katex/dist/katex.min.css";
import "../fonts.css";
import "../styles.css";
import "../overview/overview.css";
import "./hubPhone.css";
import { HubPhone } from "./HubPhone.tsx";
import { isScene, NOW, OWNERS, projectsOf, SCENES, type Scene } from "./fixtures.ts";
import type { HubProject } from "./model.ts";
import { createOutbox, type Send } from "./outbox.ts";
import { createPreviewStore } from "./previewStore.ts";

const ANSWER_AFTER_MS = 400;
const later = () => new Promise((done) => setTimeout(done, ANSWER_AFTER_MS));
type Arrived = { id: string; text: string };

/** Stands for the Hub: what arrived there outlives a reload of the page, and one ID arrives once. Invented words only. */
function pretendHub(scene: Scene, ownerId: string) {
  const key = (projectId: string) => JSON.stringify(["atlas-phone-preview-hub", scene, ownerId, projectId]);
  const arrived = (projectId: string): Arrived[] => JSON.parse(sessionStorage.getItem(key(projectId)) ?? "[]") as Arrived[];
  return {
    arrived,
    take(projectId: string, message: Arrived) {
      const before = arrived(projectId);
      if (!before.some((m) => m.id === message.id)) sessionStorage.setItem(key(projectId), JSON.stringify([...before, { id: message.id, text: message.text }]));
    },
  };
}

function Stage({ scene, ownerId }: { scene: Scene; ownerId: string }) {
  const [hub] = useState(() => pretendHub(scene, ownerId));
  const show = (p: HubProject): HubProject => {
    const added = hub.arrived(p.id).map((m) => ({ ...m, from: "you" as const, at: NOW }));
    if (!p.copy || added.length === 0 || (p.talk.state !== "none" && p.talk.state !== "open")) return p;
    return { ...p, talk: { state: "open", savedAt: p.copy.savedAt, messages: [...(p.talk.state === "open" ? p.talk.messages : []), ...added], working: true } };
  };
  const [projects, setProjects] = useState<HubProject[]>(() => projectsOf(scene).map((p) => (scene === "found" ? show(p) : p)));
  const [outbox] = useState(() => {
    const tries = new Map<string, number>();
    const send: Send = async ({ projectId, id, text }) => {
      const known = hub.arrived(projectId).some((m) => m.id === id);
      if (scene === "lost" || scene === "found") {
        hub.take(projectId, { id, text });
        // It arrived, but the answer never comes.
        if (!known) return new Promise(() => {});
      }
      await later();
      const before = tries.get(id) ?? 0;
      tries.set(id, before + 1);
      // The first try gets lost on its way, so the second one has to carry the same ID.
      if (scene === "unclear" && before === 0) return "unknown";
      hub.take(projectId, { id, text });
      setProjects(projectsOf(scene).map(show));
      return "accepted";
    };
    return createOutbox(send, undefined, { ownerId, store: createPreviewStore(sessionStorage, scene) });
  });
  return <HubPhone projects={projects} now={NOW} outbox={outbox} startTab={SCENES[scene].tab} />;
}

function Preview() {
  const query = new URLSearchParams(location.search), asked = query.get("scene");
  const ownerId = OWNERS.find((o) => o === query.get("owner")) ?? OWNERS[0];
  const [scene, setScene] = useState<Scene>(isScene(asked) ? asked : "up-to-date");
  return (
    <div className="hp-preview">
      <label>
        Invented data
        <select value={scene} onChange={(e) => {
          if (!isScene(e.target.value)) return;
          history.replaceState(null, "", `?scene=${e.target.value}&owner=${ownerId}`);
          setScene(e.target.value);
        }}>
          {Object.entries(SCENES).map(([id, s]) => <option key={id} value={id}>{s.label}</option>)}
        </select>
      </label>
      <Stage key={scene} scene={scene} ownerId={ownerId} />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Preview /></StrictMode>);
