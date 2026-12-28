// The chat of an Idea when it runs on another machine: how the connection stands, and what this page can do with it.

import { useState } from "react";
import type { HubChatLinkView } from "../../../shared/hubChats.ts";
import { PushButton } from "./controls.tsx";
import { appOf, hubChatStatus, machineLabel } from "./hubChat.ts";

export function HubChatPlace({ link, hasMain, onChoose, onDisconnect }: {
  link: HubChatLinkView;
  hasMain: boolean;
  onChoose: () => void;
  onDisconnect: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const again = link.state === "reenrolled";
  const where = machineLabel(link.machine);
  return (
    <div className="ov-chat-col is-top ov-connect">
      <section>
        <h2>{link.title}</h2>
        <p>{appOf(link.provider)} on {link.machine === "hub" ? "the Hub Mac" : where}</p>
        <p role="status">{hubChatStatus(link)}</p>
        <div className="ov-connect-acts">
          <PushButton primary={again} onClick={onChoose}>{again ? "Choose again" : "Use another chat"}</PushButton>
          <PushButton disabled={busy} onClick={() => {
            setBusy(true);
            void onDisconnect().finally(() => setBusy(false));
          }}>Disconnect</PushButton>
        </div>
      </section>
      <section>
        <h2>Talk to it on {link.machine === "hub" ? "the Hub Mac" : where}</h2>
        <p>This page keeps the connection only. It cannot show that conversation or send to it, and the chat cannot ask for workers here.
          {hasMain ? " What you write below goes to Main." : ""}</p>
      </section>
    </div>
  );
}
