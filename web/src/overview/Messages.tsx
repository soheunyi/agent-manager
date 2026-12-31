// The transcript of one chat, to read. It opens at its end and stays where the user scrolled to.

import { useEffect, useRef } from "react";
import { parseTyped } from "../../../shared/typedMessage.ts";
import type { TranscriptMessageView } from "../../../shared/types.ts";
import { TypedContext } from "./ChatPane.tsx";
import { clock } from "./model.ts";
import { Prose } from "./Prose.tsx";

export function Messages({ messages, you, chat, by, now, status }: {
  messages: readonly TranscriptMessageView[] | null;
  /** Who writes to the chat. A worker gets its messages from another agent. */
  you: string;
  chat: string;
  /** The chat's agent, by ID. */
  by: string | null;
  now: number;
  status: string | null;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const placed = useRef(false);
  useEffect(() => {
    const el = box.current;
    if (!el || !messages || placed.current) return;
    placed.current = true;
    el.scrollTop = el.scrollHeight;
  }, [messages]);
  return (
    <div className="ov-reader-body" ref={box} tabIndex={0} role="region" aria-label="Messages">
      {status && <p className="ov-quiet">{status}</p>}
      <ol>
        {messages?.map((m) => (
          <li key={m.seq}>
            <div><strong>{m.role === "user" ? you : chat}</strong><time>{clock(m.at, now)}</time></div>
            <Said message={m} by={by} />
          </li>
        ))}
      </ol>
    </div>
  );
}

function Said({ message, by }: { message: TranscriptMessageView; by: string | null }) {
  const typed = message.role === "user" ? parseTyped(message.body) : null;
  if (!typed) return <Prose source={message.body} by={by} />;
  return <><div className="ov-typed"><TypedContext typed={typed} by={by} whole /></div>{typed.request && <Prose source={typed.request} by={by} />}</>;
}
