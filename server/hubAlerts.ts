import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { HubStore } from "./hubStore.ts";
import { machineName } from "../shared/hubProtocol.ts";
import { placeIndex } from "../shared/places.ts";
import type { Snapshot } from "../shared/types.ts";
import { loadNotificationConfig, type ExternalAlertInputs } from "./notificationDispatcher.ts";
import { SlurmWatcher, type Cluster } from "./slurmWatcher.ts";

interface Settings {
  clusters: Cluster[];
  alertMachines: string[];
  pushEnabled?: boolean;
  webhookUrl?: string;
  webhookSecret?: string;
}

export function readHubAlerts(env: NodeJS.ProcessEnv, dir = path.join(homedir(), ".config", "agent-manager")) {
  if (env.AM_HUB_MODE !== "1") return;
  const file = path.join(dir, "hub-alerts.json");
  const settings: Settings = { clusters: [], alertMachines: [] };
  if (fs.existsSync(file)) {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
      throw new Error("Expected private, user-owned hub-alerts.json");
    }
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid hub settings");
    settings.clusters = raw.clusters;
    if (raw.alertMachines !== undefined) {
      if (!Array.isArray(raw.alertMachines) || !raw.alertMachines.every((id: unknown) =>
        typeof id === "string" && machineName.test(id))) throw new Error("Invalid alertMachines");
      settings.alertMachines = [...new Set<string>(raw.alertMachines)];
    }
    if (raw.pushEnabled === true) {
      if (typeof raw.webhookUrl !== "string" || (raw.webhookSecret !== undefined && typeof raw.webhookSecret !== "string")) {
        throw new Error("Expected a webhook URL and optional signing secret");
      }
      settings.pushEnabled = true;
      const url = new URL(raw.webhookUrl);
      if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("Expected HTTPS webhook");
      settings.webhookUrl = url.href;
      settings.webhookSecret = raw.webhookSecret;
    }
  }
  const host = env.AM_PHONE_ALLOWED_HOSTS;
  if (!host || !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(host)) throw new Error("Expected one phone host");
  // Opt into only the configured phone webhook. Never inherit desktop notification channels.
  const config = loadNotificationConfig({
    AM_PUSH_ENABLED: settings.pushEnabled ? "1" : "0", AM_WEBHOOK_ENABLED: settings.pushEnabled ? "1" : "0",
    AM_WEBHOOK_URL: settings.webhookUrl, AM_WEBHOOK_SECRET: settings.webhookSecret,
    AM_PUSH_COOLDOWN_MS: "0",
  }, process.platform, "https://" + host + "/phone/");
  let watcher: SlurmWatcher | undefined;
  try {
    if (!Array.isArray(settings.clusters)) throw new Error("Expected clusters in hub-alerts.json");
    watcher = new SlurmWatcher(settings.clusters, path.join(dir, "slurm"));
  } catch {
    console.warn("Job watcher disabled. Check cluster settings and Slurm history.");
  }
  return { watcher, config, alertMachines: settings.alertMachines, controlEnabled: env.AM_HUB_CONTROL === "1" };
}

export function hubInputs(snapshot: Snapshot, watcher: SlurmWatcher | undefined): ExternalAlertInputs {
  const places = placeIndex(snapshot.agents, snapshot.workstreams ?? [], snapshot.ideas ?? []);
  const triage = snapshot.triage;
  const unreadReplies = triage?.lastIndexedAt && !triage.indexing ? snapshot.agents.flatMap(agent => {
    const role = places.of(agent).kind;
    if (role !== "main" && role !== "idea") return [];
    const attention = triage.byAgentKey[agent.key];
    if (!attention?.unreadCount || attention.turnInProgress) return [];
    const uid = attention.latestAssistantUid ?? attention.latestAssistantSeq;
    return [{ threadKey: attention.sessionId + ":" + uid }];
  }) : undefined;
  return { unreadReplies, hostEvents: watcher?.alerts() };
}

// Invalid local alert settings must not take down the control page or silently
// fall back to desktop channels. The parser error could contain a secret.
export function hubRuntime(env: NodeJS.ProcessEnv, dir?: string) {
  try {
    return readHubAlerts(env, dir);
  } catch {
    console.warn("Hub alerts disabled. Check the private hub-alerts.json and phone host.");
    return { config: loadNotificationConfig({}), watcher: undefined, alertMachines: [], controlEnabled: false };
  }
}

export function refreshHubAlerts(snapshot: Snapshot, hub: ReturnType<typeof hubRuntime>,
    control: { store: Pick<HubStore, "attention"> } | undefined) {
  if (!hub) return;
  const inputs = hubInputs(snapshot, hub.watcher);
  if (control) {
    try {
      const unavailable = new Set<string>();
      inputs.machineEvents = control.store.attention(hub.alertMachines, Date.now(), unavailable);
      inputs.unavailableMachines = unavailable;
    } catch {
      // A locked or closing device store must not drop job or local alerts.
      console.warn("Machine attention unavailable. Keeping previous device alerts.");
    }
  } else if (!hub.controlEnabled) {
    inputs.machineControlDisabled = true;
  }
  return inputs;
}
