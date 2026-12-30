// The live connection to the server: one snapshot, kept current by its frames. In fixture mode the sample data stands in.

import { useEffect, useState } from "react";
import type { Snapshot } from "../../shared/types.ts";
import { SNAPSHOT_DELTA_PARAM, TRIAGE_DELTA_PARAM } from "../../shared/wireFrame.ts";
import { applyWireFrame, setToken } from "./api.ts";
import { getRuntimeFixture } from "./fixtureMode.ts";
import { requestToken, shareToken, takeToken } from "./token.ts";

export type Conn = "connecting" | "live" | "lost" | "no-token" | "fixture" | "fixture-error";

export function useSnapshot(): {
  snapshot: Snapshot | null;
  conn: Conn;
  streamEpoch: number;
  fixtureError: string | null;
  fixtureName: string | null;
} {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [conn, setConn] = useState<Conn>("connecting");
  const [streamEpoch, setStreamEpoch] = useState(0);
  const [fixtureError, setFixtureError] = useState<string | null>(null);
  const [fixtureName, setFixtureName] = useState<string | null>(null);
  useEffect(() => {
    const fixture = getRuntimeFixture();
    if (fixture.active) {
      setToken(null);
      if (!fixture.store) {
        setFixtureError(fixture.error ?? "Fixture mode failed closed.");
        setConn("fixture-error");
        return;
      }
      setFixtureError(null);
      setFixtureName(fixture.store.datasetName);
      setConn("fixture");
      return fixture.store.subscribe((next) => {
        setSnapshot(next);
        setConn("fixture");
      });
    }
    let alive = true;
    let es: EventSource | null = null;
    let stopSharing = () => {};
    // The last snapshot of this page: a frame that leaves out an unchanged triage reuses its triage.
    let last: Snapshot | null = null;
    // Track stream outages and manual reconnects so views caching off-stream data (All sessions) revalidate on recovery.
    let disconnected = false;
    const markConnected = () => {
      if (disconnected) {
        disconnected = false;
        setStreamEpoch((n) => n + 1);
      }
    };
    const connect = (token: string) => {
      // EventSource cannot set headers, so the token and delta opt-in go in the query string (local only).
      const source = new EventSource(
        `/api/events?token=${encodeURIComponent(token)}&${TRIAGE_DELTA_PARAM}=1&${SNAPSHOT_DELTA_PARAM}=1`,
      );
      es = source;
      source.onopen = () => {
        if (!alive || es !== source) return;
        markConnected();
        setConn("live");
      };
      source.onmessage = (e: MessageEvent<string>) => {
        if (!alive || es !== source) return;
        const next = applyWireFrame(e.data, last);
        if (!next) {
          // The frame names a triage revision this page does not hold. A new connection starts complete.
          disconnected = true;
          es = null;
          source.close();
          if (alive) connect(token);
          return;
        }
        markConnected();
        last = next;
        setSnapshot(next);
        setConn("live");
      };
      source.onerror = () => {
        if (!alive || es !== source) return;
        disconnected = true;
        setConn("lost");
      };
    };
    const start = (token: string) => {
      setToken(token);
      stopSharing = shareToken(token);
      connect(token);
    };
    const token = takeToken();
    if (token) start(token);
    else {
      // A new tab (for example one opened from a notice link) can borrow the token from an open tab.
      void requestToken().then((borrowed) => {
        if (!alive) return;
        if (borrowed) start(borrowed);
        else {
          setToken(null);
          setConn("no-token");
        }
      });
    }
    return () => {
      alive = false;
      const current = es;
      es = null;
      current?.close();
      stopSharing();
    };
  }, []);
  return { snapshot, conn, streamEpoch, fixtureError, fixtureName };
}
