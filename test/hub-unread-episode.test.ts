import { expect, it, vi } from "vitest";
import { HubStore } from "../server/hubStore.ts";
import { Registry } from "../server/registry.ts";
import { NotificationDispatcher, loadNotificationConfig } from "../server/notificationDispatcher.ts";

it("alerts once per continuous unread period even when desktop activity changes every poll", async () => {
  const hub = new HubStore(":memory:");
  const registry = new Registry(":memory:");
  const token = hub.enroll("laptop");
  const send = vi.fn(async () => new Response("ok"));
  const dispatcher = new NotificationDispatcher({
    store: registry.notifications,
    hubMode: true,
    config: loadNotificationConfig({
      AM_PUSH_ENABLED: "1", AM_WEBHOOK_ENABLED: "1", AM_WEBHOOK_URL: "https://fixture.invalid/",
      AM_PUSH_COOLDOWN_MS: "0",
    }),
    fetchImpl: send,
  });
  async function poll(revision: string, unread: boolean) {
    hub.poll(token, [{ provider: "codex-app", session: "chat", pane: "codex-app:chat",
      status: "active", revision, unread }], [], () => true);
    await dispatcher.syncNow({ generatedAt: Date.now(), agents: [], health: [] },
      { machineEvents: hub.attention(["laptop"]) });
  }
  try {
    for (let i = 0; i < 5; i++) await poll("r" + i, true);
    expect(send).toHaveBeenCalledTimes(1);
    await poll("r5", false);
    expect(send).toHaveBeenCalledTimes(1);
    await poll("r6", true);
    await poll("r7", true);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    dispatcher.stop();
    hub.close();
    registry.close();
  }
});
