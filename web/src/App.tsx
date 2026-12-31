import { useEffect, useMemo, useState } from "react";
import { placeIndex } from "../../shared/places.ts";
import { visibleSnapshot } from "./visibleSnapshot.ts";
import { NotificationStatus } from "./NotificationStatus.tsx";
import { InboxMessage } from "./InboxMessage.tsx";
import { useStored } from "./useStored.ts";
import { useNoticeLinks } from "./noticeLinks.ts";
import { OpenButton } from "./OpenButton.tsx";
import { Toast, useToast } from "./Toast.tsx";
import { useSnapshot } from "./useSnapshot.ts";
import { PhoneAccess } from "./PhoneAccess.tsx";
import { OverviewShell } from "./overview/OverviewShell.tsx";
import type { Section } from "./overview/Sidebar.tsx";

export { useSnapshot };

/** Projects or all sessions, and how the sessions are shown. Kept, so that a reload comes back to them. */
type Tab = "following" | "all";
const TAB_KEY = "am-tab";
type ViewMode = "tree" | "timeline";
const VIEW_KEY = "am-view";

export function App() {
  const { snapshot: raw, conn, streamEpoch, fixtureError } = useSnapshot();
  const snapshot = useMemo(() => visibleSnapshot(raw), [raw]);
  const [tab, setTab] = useStored<Tab>(TAB_KEY, "following", (v): v is Tab => v === "following" || v === "all");
  const [mode, setMode] = useStored<ViewMode>(VIEW_KEY, "tree", (v): v is ViewMode => v === "tree" || v === "timeline");
  /** A page that a reload does not come back to. */
  const [aside, setAside] = useState<"search" | "phone" | null>(null);
  const { focusEvent, dismissFocusEvent, openMessage, closeMessage } = useNoticeLinks();
  // Wait for the token: React runs the dialog's fetch effect before useSnapshot's effect sets it.
  const tokenReady = conn === "live" || conn === "lost" || conn === "fixture";
  const messageDialog = openMessage !== null && tokenReady && <InboxMessage id={openMessage} onClose={closeMessage} />;
  // The link in a notice (?focusEvent=) opens All sessions, which has the delivery log.
  useEffect(() => {
    if (!focusEvent) return;
    setTab("all");
    setMode("tree");
  }, []);
  const { toast, flash } = useToast();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  const places = useMemo(() => placeIndex(snapshot?.agents ?? [], snapshot?.workstreams ?? [], snapshot?.ideas ?? []), [snapshot]);

  if (conn === "fixture-error") {
    return (
      <div className="page">
        <header>
          <h1>Project Atlas</h1>
          <span className="conn c-fixture-error">preview error</span>
        </header>
        <div className="fixture-fail-closed" role="alert">
          <h2>Fixture Preview Failed Closed</h2>
          <p>{fixtureError ?? "Missing or invalid fixture configuration."}</p>
          <p className="sub">
            Live server fallback, tokens, personal home directories, provider CLIs, and writes are disabled in fixture mode.
          </p>
        </div>
      </div>
    );
  }

  if (conn === "no-token") {
    return (
      <div className="page">
        <header>
          <h1>Project Atlas</h1>
          <span className="conn c-no-token">no token</span>
        </header>
        <p className="notice">
          Open the link that the server printed at startup. It contains the access token.
          {openMessage !== null && ` Then open the link to inbox message #${openMessage} again, while that tab stays open.`}
        </p>
      </div>
    );
  }

  const section: Section = aside ?? (tab === "following" ? "workstreams" : mode === "timeline" ? "timeline" : "sessions");
  const onSection = (next: Section) => {
    if (next === "search" || next === "phone") return setAside(next);
    setAside(null);
    setTab(next === "workstreams" ? "following" : "all");
    if (next !== "workstreams") setMode(next === "timeline" ? "timeline" : "tree");
  };
  return (
    <>
      <OverviewShell
        snapshot={snapshot}
        places={places}
        now={now}
        lost={conn === "lost"}
        section={section}
        onSection={onSection}
        flash={flash}
        renderOpen={(a) => <OpenButton agent={a} flash={flash} />}
        streamEpoch={streamEpoch}
        notices={<NotificationStatus now={now} focusEvent={focusEvent} onDismissFocusEvent={dismissFocusEvent} />}
        noticeOpen={Boolean(focusEvent)}
      >
        <h1>Settings</h1>
        <h2>Phone access</h2>
        {snapshot && <PhoneAccess snapshot={snapshot} now={now} flash={flash} />}
      </OverviewShell>
      {messageDialog}
      <Toast toast={toast} />
    </>
  );
}
