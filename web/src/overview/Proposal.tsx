// An Idea that an agent proposed and the user has not answered yet: why it came up, and what it would do.

import { useEffect, useState } from "react";
import type { IdeaDetail, IdeaView } from "../../../shared/types.ts";
import { getIdea } from "../api.ts";
import { clock } from "./model.ts";
import { Prose } from "./Prose.tsx";

export function Proposal({ idea, by, now, plan: given, onEdit }: {
  idea: IdeaView;
  by: string | null;
  now: number;
  /** The plan, where the page has it already. Otherwise it is read when there is one. */
  plan?: string | null;
  /** Null where its details cannot be changed before it is accepted. */
  onEdit: (() => void) | null;
}) {
  const [detail, setDetail] = useState<IdeaDetail | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!idea.hasPlan || given !== undefined) return;
    let live = true;
    setFailed(false);
    getIdea(idea.id).then((d) => live && setDetail(d), () => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [idea.id, idea.hasPlan, idea.proposedAt]);
  const plan = given ?? detail?.plan;
  const when = idea.proposedAt === null ? "" : clock(idea.proposedAt, now).replace(/^(?=\d\d:)/, "at ").replace(/^Yesterday/, "yesterday");
  return (
    <div className="ov-chat" tabIndex={0} role="region" aria-label="Proposed agent">
      <div className="ov-chat-col is-top ov-proposal">
        <header>
          <h1>{idea.name}</h1>
          <p className="ov-quiet">
            Proposed{by && ` by ${by}`}{when && ` ${when}`}. It stays dashed on the map until you accept it.{" "}
            {onEdit && <button type="button" className="ov-link" onClick={onEdit}>Edit it first</button>}
          </p>
        </header>
        {idea.description && <section><h2>What it is</h2><Prose source={idea.description} by={idea.proposedBy} /></section>}
        <section>
          <h2>Why now</h2>
          {idea.rationale ? <Prose source={idea.rationale} by={idea.proposedBy} /> : <p className="ov-quiet">No reason was given.</p>}
        </section>
        {(given !== undefined ? given : idea.hasPlan) && (
          <section>
            <h2>Plan</h2>
            {plan ? <Prose source={plan} by={idea.proposedBy} /> : <p className="ov-quiet">{failed ? "The plan could not be loaded." : detail ? "The plan is empty." : "Loading…"}</p>}
          </section>
        )}
      </div>
    </div>
  );
}
