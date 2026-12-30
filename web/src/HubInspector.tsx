import type { HubMapView, MapEdit } from "../../shared/hubMap.ts";
import { IDEA_STATUSES, type IdeaStatus } from "../../shared/types.ts";
import { eligibleCollabTargets } from "./ideaLinksLayout.ts";

// What the home hub knows about one agent, or about Main, and what can be changed there.
export function Inspector({
  map,
  node,
  busy,
  save,
}: {
  map: HubMapView;
  node: string;
  busy: boolean;
  save: (edit: MapEdit) => Promise<boolean>;
}) {
  const idea = map.ideas.find((i) => i.id === node);
  const route = map.routes.find((r) => r.node === node);
  const links = map.links.filter((l) => [l.ideaAId, l.ideaBId].includes(node));
  const targets = idea ? eligibleCollabTargets(idea, map.ideas, map.links) : [];
  const findings = map.findings.filter((f) => f.node === node);
  return (
    <fieldset disabled={busy}>
      <div className="idea-section">
        {!idea && <span className="sub">{map.coordinator && !map.coordinatorGeneration ? "Original coordinator (suspended)" : "Assigned hub coordinator"} · {map.coordinator ?? "Unassigned"}</span>}
        {route && (
          <span className="sub">
            Relay · {route.machine} · {route.pane}
            {route.paused ? " · paused" : ""}
          </span>
        )}
        {idea?.rationale && <span>{idea.rationale}</span>}
        {idea?.plan && (
          <details>
            <summary>Plan</summary>
            <div>{idea.plan}</div>
          </details>
        )}
        {idea?.pending ? (
          <>
            <strong>Proposed · {idea.pending}</strong>
            <span>{idea.description}</span>
            {idea.pendingReason && <span>{idea.pendingReason}</span>}
            <button onClick={() => void save({ op: "resolve", node, accept: true })}>Accept proposal</button>
            <button
              onClick={() => {
                if (idea.pending !== "new" || window.confirm("Reject and remove this proposed agent and its plan?"))
                  void save({ op: "resolve", node, accept: false });
              }}
            >
              Reject proposal
            </button>
          </>
        ) : (
          <form
            key={JSON.stringify([idea?.name, idea?.description, idea?.status, map.ws.name])}
            onSubmit={(e) => {
              e.preventDefault();
              const data = new FormData(e.currentTarget);
              const name = String(data.get("name"));
              void save(
                idea
                  ? {
                      op: "edit",
                      node,
                      name,
                      status: data.get("status") as IdeaStatus,
                      description: String(data.get("description")),
                    }
                  : { op: "rename", node, name },
              );
            }}
          >
            <label>
              Name
              <input name="name" required defaultValue={idea?.name ?? map.ws.name} maxLength={idea ? 120 : 80} />
            </label>
            {idea && (
              <>
                <label>
                  Description
                  <textarea name="description" rows={3} defaultValue={idea.description} maxLength={4000} />
                </label>
                <label>
                  Status
                  <select name="status" defaultValue={idea.status}>
                    {IDEA_STATUSES.map((s) => (
                      <option key={s}>{s}</option>
                    ))}
                  </select>
                </label>
              </>
            )}
            <button className="primary">Save changes</button>
          </form>
        )}
      </div>
      {idea?.pending !== "new" && (
        <>
          <form
            className="idea-section"
            onSubmit={(e) => {
              e.preventDefault();
              const form = e.currentTarget;
              void save({ op: "add", node, name: String(new FormData(form).get("child")) }).then((ok) => {
                if (ok) form.reset();
              });
            }}
          >
            <label>
              New agent under this one
              <input name="child" maxLength={120} required />
            </label>
            <button>Add agent</button>
          </form>
          {idea && (
            <div className="idea-section">
              <strong>Collaboration</strong>
              {links.map((l) => {
                const other = l.ideaAId === node ? l.ideaBId : l.ideaAId;
                const change = (approve: boolean) => void save({ op: "link", node, other, approve });
                return (
                  <div key={l.id}>
                    <span>
                      {map.ideas.find((i) => i.id === other)?.name} · {l.status}
                    </span>
                    {l.rationale && <p>{l.rationale}</p>}
                    {l.status !== "approved" && <button onClick={() => change(true)}>Approve</button>}
                    {l.status !== "revoked" && (
                      <button onClick={() => change(false)}>{l.status === "proposed" ? "Reject" : "Revoke"}</button>
                    )}
                  </div>
                );
              })}
              {targets.length > 0 ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void save({
                      op: "link",
                      node,
                      other: String(new FormData(e.currentTarget).get("other")),
                      approve: true,
                    });
                  }}
                >
                  <select name="other" aria-label="Related agent" required defaultValue="">
                    <option value="" disabled>
                      Choose an agent
                    </option>
                    {targets.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                  <button>Link agents</button>
                </form>
              ) : (
                !links.length && <span className="sub">No other eligible agents</span>
              )}
            </div>
          )}
          <form
            className="idea-section"
            onSubmit={(e) => {
              e.preventDefault();
              const form = e.currentTarget;
              void save({ op: "finding", node, text: String(new FormData(form).get("finding")) }).then((ok) => {
                if (ok) form.reset();
              });
            }}
          >
            <label>
              New finding
              <textarea name="finding" required rows={3} maxLength={500} />
            </label>
            <button>Record finding</button>
          </form>
        </>
      )}
      <div className="idea-section">
        <strong>Recent findings</strong>
        {findings.length ? (
          findings.map((f, i) => (
            <div key={i}>
              <span className="sub">
                {new Date(f.at).toLocaleString()} · {f.by === "user" ? "You" : f.by}
              </span>
              <div>{f.text}</div>
            </div>
          ))
        ) : (
          <span className="sub">No findings yet</span>
        )}
      </div>
    </fieldset>
  );
}
