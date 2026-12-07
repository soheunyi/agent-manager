// The server prints a URL with ?token=. Keep the token for this tab and remove it from the address bar.

const KEY = "am-token";

export function takeToken(): string | null {
  const url = new URL(window.location.href);
  const fromUrl = url.searchParams.get("token");
  if (fromUrl) {
    try {
      sessionStorage.setItem(KEY, fromUrl);
    } catch {
      // Storage can be blocked; the token still works for this page load.
    }
    url.searchParams.delete("token");
    window.history.replaceState(null, "", url.toString());
    return fromUrl;
  }
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

// A link opened from a notice lands in a new tab, which has no sessionStorage token. Tabs of this
// origin hand the token over on a BroadcastChannel (same origin only). The token is not stored anywhere new.
const CHANNEL = "am-token";

/** Answers token requests from other tabs of this origin. Returns a function that stops answering. */
export function shareToken(value: string): () => void {
  if (typeof BroadcastChannel === "undefined") return () => undefined;
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (e: MessageEvent<unknown>) => {
    if ((e.data as { type?: unknown } | null)?.type === "request") channel.postMessage({ type: "token", token: value });
  };
  return () => channel.close();
}

/** Asks other open tabs of this origin for the token; null when no tab answers in time. Keeps it for this tab. */
export function requestToken(timeoutMs = 500): Promise<string | null> {
  if (typeof BroadcastChannel === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const channel = new BroadcastChannel(CHANNEL);
    const finish = (value: string | null) => {
      clearTimeout(timer);
      channel.close();
      if (value) {
        try {
          sessionStorage.setItem(KEY, value);
        } catch {
          // Storage can be blocked; the token still works for this page load.
        }
      }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    channel.onmessage = (e: MessageEvent<unknown>) => {
      const data = e.data as { type?: unknown; token?: unknown } | null;
      if (data?.type === "token" && typeof data.token === "string" && data.token) finish(data.token);
    };
    channel.postMessage({ type: "request" });
  });
}
