// M3 event-driven, isolated push notification dispatcher & privacy boundary.
//
// Core invariants:
// 1. Disabled by default: anything sending data off this Mac (Telegram, webhooks) requires
//    explicit AM_PUSH_ENABLED=1 AND channel opt-in (AM_TELEGRAM_ENABLED=1 / AM_WEBHOOK_ENABLED=1).
//    Local macOS notifications also default OFF (require AM_MACOS_NOTIFICATIONS=1).
// 2. Privacy boundary: outbound payloads default to minimal non-secret summaries + opaque
//    eventRef (ev_<hash>). Titles require explicit AM_PUSH_INCLUDE_TITLES=1. Tokens, secrets,
//    raw pane output, and filesystem paths are never included in payloads, status, or errors.
// 3. Navigation-only click URLs: `?focusEvent=ev_...` — never approve, prompt, or consume an inbox.
// 4. Complete isolation: runs asynchronously off the refresh/inbox loop; transport/OS failures
//    never throw out of scheduleSync or stall snapshots or inbox delivery.

import crypto from "node:crypto";
import { execFile } from "node:child_process";
import type {
  NotificationChannel,
  NotificationChannelStatusView,
  NotificationDeliveriesResponse,
  NotificationEventKind,
  NotificationStatusView,
  Snapshot,
} from "../shared/types.ts";
import { NOTIFICATION_CHANNELS } from "../shared/types.ts";
import { placeIndex } from "../shared/places.ts";
import { livePaneOf } from "./snapshot.ts";
import type { ListDeliveriesOptions, NotificationDeliveryRow, NotificationStore } from "./notificationStore.ts";

export const DEFAULT_COOLDOWN_MS = 60_000;
export const DEFAULT_MAX_ATTEMPTS = 4;
export const DEFAULT_RETRY_BASE_MS = 5_000;
export const DEFAULT_RETRY_MAX_MS = 300_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
export const DEFAULT_RETRY_POLL_MS = 5_000;

export const SNAPSHOT_EVENT_KINDS: ReadonlySet<NotificationEventKind> = new Set([
  "worker_blocked",
  "coordinator_blocked",
  "coordinator_stopped",
  "provider_auth_error",
]);

export interface UnreadReplyAlertInput {
  /** Stable thread/session key for episode deduplication. */
  threadKey: string;
  /** Optional message sequence number if alerting per reply instead of per thread. */
  seq?: number;
  /** Optional thread title (redacted unless AM_PUSH_INCLUDE_TITLES=1). */
  title?: string | null;
  /** Optional workstream name (redacted unless AM_PUSH_INCLUDE_TITLES=1). */
  workstreamName?: string | null;
}

export interface HostEventAlertInput {
  /** Stable remote machine ID (M4). */
  machineId: string;
  /** Short non-secret event code, e.g. "transport_unreachable" or "run_failed". */
  eventCode: string;
  /** Optional human host label (redacted unless AM_PUSH_INCLUDE_TITLES=1). */
  label?: string | null;
  /** Optional safe short category description (e.g. "host unreachable"). */
  category?: string | null;
}

export interface ExternalAlertInputs {
  /** Explicit opt-out, distinct from an unavailable or unreadable device store. */
  machineControlDisabled?: boolean;
  unavailableMachines?: ReadonlySet<string>;
  machineEvents?: readonly { key: string; kind: "blocked" | "unread" }[];
  unreadReplies?: readonly UnreadReplyAlertInput[];
  hostEvents?: readonly HostEventAlertInput[];
}

export interface NotificationAlertCandidate {
  episodeKey: string;
  kind: NotificationEventKind;
  minimalSummary: string;
  minimalRecoverySummary: string;
  titleContext?: string | null;
}

export interface NotificationChannelConfig {
  enabled: boolean;
  configured: boolean;
  outbound: boolean;
  cooldownMs: number;
  reason: string | null;
}

export interface NotificationConfig {
  pushEnabled: boolean;
  includeTitles: boolean;
  uiBaseUrl: string;
  maxAttempts: number;
  retryBaseMs: number;
  retryMaxMs: number;
  requestTimeoutMs: number;
  retryPollMs: number;
  telegram: NotificationChannelConfig & {
    token: string | null;
    chatId: string | null;
    apiBase: string;
  };
  webhook: NotificationChannelConfig & {
    url: string | null;
    secret: string | null;
  };
  macos: NotificationChannelConfig;
}

export interface ChannelSendInput {
  channel: NotificationChannel;
  type: "alert" | "recovery";
  eventRef: string;
  kind: NotificationEventKind;
  summary: string;
  navigateUrl: string;
  redacted: boolean;
  occurredAt: number;
}

export interface ChannelSendResult {
  ok: boolean;
  retryable: boolean;
  error?: string;
  degradedReason?: string;
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

export interface NotificationDispatcherOptions {
  hubMode?: boolean;
  store: NotificationStore;
  config?: NotificationConfig;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  uiBaseUrl?: string;
  now?: () => number;
  fetchImpl?: typeof fetch;
  execFileImpl?: ExecFileLike;
  logger?: { warn?: (...args: unknown[]) => void; error?: (...args: unknown[]) => void };
}

function envFlag(env: NodeJS.ProcessEnv, key: string): boolean {
  const raw = env[key]?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function envPositiveInt(env: NodeJS.ProcessEnv, key: string, fallback: number, min = 0, max = 86_400_000): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

function parseHttpUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.toString();
  } catch {
    return null;
  }
}

function isHeadlessMacEnv(env: NodeJS.ProcessEnv): boolean {
  if (envFlag(env, "AM_HEADLESS")) return true;
  if (envFlag(env, "AM_MACOS_FORCE_GUI")) return false;
  // SSH sessions without a local macOS GUI environment typically cannot post user notifications.
  if ((env.SSH_CONNECTION || env.SSH_TTY) && !env.TERM_PROGRAM && !env.__CFBundleIdentifier) {
    return true;
  }
  return false;
}

/**
 * Loads notification configuration with strict disabled-by-default semantics.
 * Outbound channels (Telegram, webhook) require BOTH AM_PUSH_ENABLED=1 AND channel opt-in.
 */
export function loadNotificationConfig(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  uiBaseUrlOverride?: string,
): NotificationConfig {
  const pushEnabled = envFlag(env, "AM_PUSH_ENABLED");
  const includeTitles = envFlag(env, "AM_PUSH_INCLUDE_TITLES");
  const port = Number(env.AM_PORT ?? 7777) || 7777;
  const uiBaseUrl = parseHttpUrl(uiBaseUrlOverride ?? env.AM_UI_BASE_URL) ?? `http://127.0.0.1:${port}`;

  const defaultCooldown = envPositiveInt(env, "AM_PUSH_COOLDOWN_MS", DEFAULT_COOLDOWN_MS, 0);
  const maxAttempts = envPositiveInt(env, "AM_PUSH_MAX_ATTEMPTS", DEFAULT_MAX_ATTEMPTS, 1, 20);
  const retryBaseMs = envPositiveInt(env, "AM_PUSH_RETRY_BASE_MS", DEFAULT_RETRY_BASE_MS, 50);
  const retryMaxMs = envPositiveInt(env, "AM_PUSH_RETRY_MAX_MS", DEFAULT_RETRY_MAX_MS, retryBaseMs);
  const requestTimeoutMs = envPositiveInt(env, "AM_PUSH_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS, 100, 60_000);
  const retryPollMs = envPositiveInt(env, "AM_PUSH_RETRY_POLL_MS", DEFAULT_RETRY_POLL_MS, 100, 300_000);

  // Telegram: disabled by default, requires explicit AM_PUSH_ENABLED=1 + AM_TELEGRAM_ENABLED=1.
  const telegramToken = env.AM_TELEGRAM_TOKEN?.trim() || null;
  const telegramChat = env.AM_TELEGRAM_CHAT?.trim() || null;
  const telegramApiBase = (parseHttpUrl(env.AM_TELEGRAM_API_BASE) ?? "https://api.telegram.org").replace(/\/+$/, "");
  const telegramOptIn = envFlag(env, "AM_TELEGRAM_ENABLED");
  const telegramConfigured = Boolean(telegramToken && telegramChat);
  const telegramEnabled = pushEnabled && telegramOptIn && telegramConfigured;
  let telegramReason: string | null = null;
  if (!pushEnabled) telegramReason = "disabled by default (set AM_PUSH_ENABLED=1 and AM_TELEGRAM_ENABLED=1)";
  else if (!telegramOptIn) telegramReason = "disabled (set AM_TELEGRAM_ENABLED=1 to opt in)";
  else if (!telegramConfigured) telegramReason = "missing AM_TELEGRAM_TOKEN or AM_TELEGRAM_CHAT";

  // Webhook: disabled by default, requires explicit AM_PUSH_ENABLED=1 + AM_WEBHOOK_ENABLED=1 + valid URL.
  const webhookUrl = parseHttpUrl(env.AM_WEBHOOK_URL);
  const webhookSecret = env.AM_WEBHOOK_SECRET?.trim() || null;
  const webhookOptIn = envFlag(env, "AM_WEBHOOK_ENABLED");
  const webhookConfigured = Boolean(webhookUrl);
  const webhookEnabled = pushEnabled && webhookOptIn && webhookConfigured;
  let webhookReason: string | null = null;
  if (!pushEnabled) webhookReason = "disabled by default (set AM_PUSH_ENABLED=1 and AM_WEBHOOK_ENABLED=1)";
  else if (!webhookOptIn) webhookReason = "disabled (set AM_WEBHOOK_ENABLED=1 to opt in)";
  else if (!webhookConfigured) {
    webhookReason = env.AM_WEBHOOK_URL?.trim()
      ? "AM_WEBHOOK_URL must be a valid http:// or https:// URL"
      : "missing AM_WEBHOOK_URL";
  }

  // Local macOS notification helper: disabled by default, requires AM_MACOS_NOTIFICATIONS=1.
  const macosOptIn = envFlag(env, "AM_MACOS_NOTIFICATIONS");
  const macosHeadless = isHeadlessMacEnv(env);
  const macosSupported = platform === "darwin";
  const macosEnabled = macosOptIn && macosSupported && !macosHeadless;
  let macosReason: string | null = null;
  if (!macosOptIn) macosReason = "disabled by default (set AM_MACOS_NOTIFICATIONS=1)";
  else if (!macosSupported) macosReason = `unavailable on ${platform} (darwin required)`;
  else if (macosHeadless) macosReason = "disabled in headless session";

  return {
    pushEnabled,
    includeTitles,
    uiBaseUrl,
    maxAttempts,
    retryBaseMs,
    retryMaxMs,
    requestTimeoutMs,
    retryPollMs,
    telegram: {
      enabled: telegramEnabled,
      configured: telegramConfigured,
      outbound: true,
      cooldownMs: envPositiveInt(env, "AM_TELEGRAM_COOLDOWN_MS", defaultCooldown, 0),
      reason: telegramReason,
      token: telegramToken,
      chatId: telegramChat,
      apiBase: telegramApiBase,
    },
    webhook: {
      enabled: webhookEnabled,
      configured: webhookConfigured,
      outbound: true,
      cooldownMs: envPositiveInt(env, "AM_WEBHOOK_COOLDOWN_MS", defaultCooldown, 0),
      reason: webhookReason,
      url: webhookUrl,
      secret: webhookSecret,
    },
    macos: {
      enabled: macosEnabled,
      configured: macosOptIn && macosSupported,
      outbound: false,
      cooldownMs: envPositiveInt(env, "AM_MACOS_COOLDOWN_MS", defaultCooldown, 0),
      reason: macosReason,
    },
  };
}

/** Strips configured credentials and common token/URL secret patterns from log/status strings. */
export function redactSecrets(raw: string, secrets: readonly (string | null | undefined)[] = []): string {
  let out = raw;
  for (const s of secrets) {
    if (!s || s.length < 3) continue;
    out = out.split(s).join("[REDACTED]");
    const encoded = encodeURIComponent(s);
    if (encoded !== s) out = out.split(encoded).join("[REDACTED]");
  }
  out = out
    .replace(/bot\d+:[A-Za-z0-9_-]{10,}/g, "bot[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]")
    .replace(/([?&](?:token|key|secret|auth|api_key|sig|signature)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]:[REDACTED]@");
  return out.length > 300 ? `${out.slice(0, 297)}...` : out;
}

/** Sanitizes an optional user/project title when AM_PUSH_INCLUDE_TITLES=1 is explicitly enabled. */
function sanitizeTitleContext(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const clean = redactSecrets(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\x20-\x7E\u00A0-\uFFFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return null;
  return clean.length > 64 ? `${clean.slice(0, 61)}...` : clean;
}

/**
 * Builds a strictly read-only local UI navigation URL (`/?focusEvent=ev_...`).
 * Never points to `/api/*`, never carries a bearer `?token=`, and never triggers
 * approval, prompt, or inbox-pickup actions.
 */
export function buildNotificationNavigateUrl(uiBaseUrl: string, eventRef: string): string {
  const safeRef = eventRef.replace(/[^A-Za-z0-9_-]/g, "");
  const base = new URL(uiBaseUrl);
  base.pathname = "/";
  base.search = "";
  base.hash = "";
  base.searchParams.set("focusEvent", safeRef);
  return base.toString();
}

/** Computes an opaque external event reference (`ev_<12 hex>`) from a durable episode ID. */
export function opaqueEventRef(episodeId: string): string {
  return `ev_${crypto.createHash("sha256").update(episodeId).digest("hex").slice(0, 12)}`;
}

/** Computes a durable unique episode ID for a new occurrence of `episodeKey`. */
export function makeEpisodeId(episodeKey: string, startedAt: number): string {
  const nonce = crypto.randomBytes(4).toString("hex");
  const hash = crypto.createHash("sha256").update(`${episodeKey}:${startedAt}:${nonce}`).digest("hex").slice(0, 16);
  return `ep_${hash}`;
}

export function buildUnreadReplyAlert(input: UnreadReplyAlertInput): NotificationAlertCandidate {
  const key = input.seq !== undefined ? `unread_reply:${input.threadKey}:${input.seq}` : `unread_reply:${input.threadKey}`;
  const titleParts = [input.workstreamName, input.title].filter(Boolean);
  return {
    episodeKey: key,
    kind: "unread_reply",
    minimalSummary: "New unread reply",
    minimalRecoverySummary: "Unread reply read",
    titleContext: titleParts.length > 0 ? titleParts.join(" / ") : null,
  };
}

export function buildHostEventAlert(input: HostEventAlertInput): NotificationAlertCandidate {
  const safeCode = input.eventCode.replace(/[^A-Za-z0-9_.-]/g, "_");
  const safeCat = input.category?.trim() ? input.category.trim().slice(0, 40) : null;
  return {
    episodeKey: `host_event:${input.machineId}:${safeCode}`,
    kind: "host_event",
    minimalSummary: safeCat ? `Remote host alert (${safeCat})` : "Remote host needs attention",
    minimalRecoverySummary: "Remote host recovered",
    titleContext: input.label ?? null,
  };
}

/**
 * Extracts active alert episodes from an Agent Manager snapshot plus optional M2/M4 inputs.
 * Deduplicates by `episodeKey` so a single producer emits at most one candidate per episode.
 */
export function extractSnapshotAlertEvents(
  snapshot: Snapshot,
  extras?: ExternalAlertInputs,
): NotificationAlertCandidate[] {
  const byKey = new Map<string, NotificationAlertCandidate>();
  const add = (c: NotificationAlertCandidate) => {
    if (!byKey.has(c.episodeKey)) byKey.set(c.episodeKey, c);
  };

  const workstreams = snapshot.workstreams ?? [];
  const ideas = snapshot.ideas ?? [];
  const places = placeIndex(snapshot.agents, workstreams, ideas);

  // 1. Blocked workers & blocked coordinators (live herdr panes awaiting user approval).
  for (const a of snapshot.agents) {
    if (a.stopped || a.status !== "blocked" || !livePaneOf(a)) continue;
    const place = places.of(a);
    if (place.kind === "worker") {
      const id = a.id || a.key;
      const label = [place.ws.name, place.label ?? a.title].filter(Boolean).join(" / ");
      add({
        episodeKey: `worker_blocked:${id}`,
        kind: "worker_blocked",
        minimalSummary: "Worker needs approval",
        minimalRecoverySummary: "Worker approval cleared",
        titleContext: label,
      });
    } else if (place.kind === "coordinator" && place.ws.workerRouting?.mode !== "server") {
      const id = a.id || a.key;
      add({
        episodeKey: `coordinator_blocked:${place.ws.id}:${id}`,
        kind: "coordinator_blocked",
        minimalSummary: "Coordinator needs approval",
        minimalRecoverySummary: "Coordinator approval cleared",
        titleContext: place.ws.name,
      });
    }
  }

  // 2. Stopped coordinators.
  const byId = new Map(snapshot.agents.filter((a) => a.id).map((a) => [a.id, a]));
  for (const ws of workstreams) {
    if (ws.workerRouting?.mode === "server" || !ws.coordinatorId) continue;
    const orch = byId.get(ws.coordinatorId);
    if (!orch || !(orch.stopped || orch.status === "stopped")) continue;
    add({
      episodeKey: `coordinator_stopped:${ws.id}:${orch.id || orch.key}`,
      kind: "coordinator_stopped",
      minimalSummary: "Coordinator stopped",
      minimalRecoverySummary: "Coordinator running again",
      titleContext: ws.name,
    });
  }

  // 3. Provider authentication / sign-in errors.
  for (const u of snapshot.usage ?? []) {
    if (!u.authError) continue;
    add({
      episodeKey: `provider_auth_error:${u.provider}`,
      kind: "provider_auth_error",
      minimalSummary: `Provider sign-in required (${u.provider})`,
      minimalRecoverySummary: `Provider sign-in restored (${u.provider})`,
      titleContext: null,
    });
  }

  // 4. Optional M2 unread reply inputs.
  for (const r of extras?.unreadReplies ?? []) {
    add(buildUnreadReplyAlert(r));
  }

  // 5. Optional M4 remote host/run event inputs.
  for (const h of extras?.hostEvents ?? []) {
    add(buildHostEventAlert(h));
  }

  for (const event of extras?.machineEvents ?? []) {
    const blocked = event.kind === "blocked";
    add({
      episodeKey: "hub:" + event.kind + ":" + event.key,
      kind: blocked ? "worker_blocked" : "unread_reply",
      minimalSummary: blocked ? "Agent needs input" : "New unread reply",
      minimalRecoverySummary: "Agent attention cleared",
      titleContext: null,
    });
  }
  return [...byKey.values()];
}

/**
 * Formats an alert or recovery summary honoring the privacy boundary.
 * Titles are excluded by default and included ONLY when `includeTitles === true`.
 */
export function formatNotificationSummary(
  candidate: Pick<NotificationAlertCandidate, "minimalSummary" | "minimalRecoverySummary" | "titleContext">,
  eventRef: string,
  type: "alert" | "recovery",
  includeTitles: boolean,
): string {
  const base = type === "alert" ? candidate.minimalSummary : candidate.minimalRecoverySummary;
  const title = includeTitles ? sanitizeTitleContext(candidate.titleContext) : null;
  const prefix = type === "alert" ? "Agent Manager alert" : "Agent Manager resolved";
  return title ? `${prefix}: ${base} (${title}) [${eventRef}]` : `${prefix}: ${base} [${eventRef}]`;
}

function formatRecoveryFromStoredRow(row: NotificationDeliveryRow): string {
  const byKind: Record<NotificationEventKind, string> = {
    worker_blocked: "Worker approval cleared",
    coordinator_blocked: "Coordinator approval cleared",
    coordinator_stopped: "Coordinator running again",
    provider_auth_error: "Provider sign-in restored",
    unread_reply: "Unread reply read",
    host_event: "Remote host recovered",
  };
  const label = byKind[row.kind] ?? "Alert cleared";
  return `Agent Manager resolved: ${label} [${row.event_ref}]`;
}

function defaultExecFile(file: string, args: readonly string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        const enriched = err as NodeJS.ErrnoException & { stderr?: string };
        enriched.stderr = typeof stderr === "string" ? stderr : String(stderr ?? "");
        reject(enriched);
        return;
      }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

function isMacOsDegradationError(message: string, code?: string): string | null {
  if (code === "ENOENT") return "notification helper not available";
  const lower = message.toLowerCase();
  if (lower.includes("not authorized") || lower.includes("permission") || lower.includes("denied") || lower.includes("-1743")) {
    return "macOS notification permission denied";
  }
  if (
    lower.includes("windowserver") ||
    lower.includes("no user interaction") ||
    lower.includes("headless") ||
    lower.includes("could not connect to session") ||
    lower.includes("connection invalid")
  ) {
    return "headless macOS session (no GUI notification center)";
  }
  return null;
}

export class NotificationDispatcher {
  private readonly hubMode: boolean;
  private readonly store: NotificationStore;
  private readonly config: NotificationConfig;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly execFileImpl: ExecFileLike;
  private readonly logger: { warn?: (...args: unknown[]) => void; error?: (...args: unknown[]) => void };

  private retryTimer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private queuedWork: { snapshot: Snapshot; extras?: ExternalAlertInputs } | null = null;
  private runtimeDegraded = new Map<NotificationChannel, string>();
  private stopped = false;

  constructor(options: NotificationDispatcherOptions) {
    this.hubMode = options.hubMode ?? false;
    this.store = options.store;
    this.config = options.config ?? loadNotificationConfig(options.env, options.platform, options.uiBaseUrl);
    this.now = options.now ?? (() => Date.now());
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.execFileImpl = options.execFileImpl ?? defaultExecFile;
    this.logger = options.logger ?? console;
  }

  private knownSecrets(): (string | null | undefined)[] {
    return [
      this.config.telegram.token,
      this.config.telegram.chatId,
      this.config.webhook.secret,
      this.config.webhook.url,
    ];
  }

  private safeError(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err);
    return redactSecrets(raw, this.knownSecrets());
  }

  private channelConfig(channel: NotificationChannel): NotificationChannelConfig {
    return this.config[channel];
  }

  private isChannelActive(channel: NotificationChannel): boolean {
    return this.channelConfig(channel).enabled && !this.runtimeDegraded.has(channel);
  }

  private activeChannels(): NotificationChannel[] {
    return NOTIFICATION_CHANNELS.filter((ch) => this.isChannelActive(ch));
  }

  /** Starts the isolated background retry poll timer (no-op if no channels are enabled). */
  start(): void {
    this.stopped = false;
    if (this.retryTimer || this.activeChannels().length === 0) return;
    this.retryTimer = setInterval(() => {
      this.enqueueRun(() => this.processDueRetries(this.now()));
    }, this.config.retryPollMs);
    this.retryTimer.unref?.();
  }

  /** Stops the background retry timer cleanly. */
  stop(): void {
    this.stopped = true;
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
    this.queuedWork = null;
  }

  /**
   * Non-blocking, isolated entry point called from server/main.ts refresh().
   * Returns synchronously; errors and slow transports never throw or stall refresh/inbox.
   */
  scheduleSync(snapshot: Snapshot, extras?: ExternalAlertInputs): void {
    if (this.stopped) return;
    if (this.activeChannels().length === 0) return;
    this.queuedWork = { snapshot, extras };
    if (this.inFlight) return;
    this.drainQueue();
  }

  private drainQueue(): void {
    if (this.inFlight || this.stopped) return;
    const work = this.queuedWork;
    if (!work) return;
    this.queuedWork = null;
    this.enqueueRun(() => this.syncNow(work.snapshot, work.extras, this.now()));
  }

  private enqueueRun(fn: () => Promise<void>): void {
    const run = (this.inFlight ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => (this.stopped ? undefined : fn()))
      .catch((err) => {
        this.logger.error?.("notification dispatcher isolated error:", this.safeError(err));
      })
      .finally(() => {
        if (this.inFlight === run) {
          this.inFlight = null;
          if (this.queuedWork && !this.stopped) this.drainQueue();
        }
      });
    this.inFlight = run;
  }

  /** Waits for any currently queued background dispatch work to settle (useful in tests/shutdown). */
  async waitForIdle(): Promise<void> {
    while (this.inFlight) {
      await this.inFlight;
    }
  }

  /**
   * Evaluates a snapshot (+ optional M2/M4 external alerts), reconciles active episodes,
   * delivers new alerts, sends recovery notices for cleared episodes, and processes due retries.
   * Never throws on channel transport/OS failure.
   */
  async syncNow(snapshot: Snapshot, extras?: ExternalAlertInputs, now = this.now()): Promise<void> {
    const channels = this.activeChannels();
    if (channels.length === 0) return;

    const candidates = extractSnapshotAlertEvents(snapshot, extras).filter(({ kind }) =>
      !this.hubMode || kind === "worker_blocked" || kind === "coordinator_blocked" ||
      kind === "unread_reply" || kind === "host_event");
    const parked = new Set(snapshot.workstreams?.filter(ws => ws.workerRouting?.mode === "server").map(ws => ws.id));
    const activeByKey = new Map(candidates.map((c) => [c.episodeKey, c]));

    const reconcileKinds = new Set<NotificationEventKind>(SNAPSHOT_EVENT_KINDS);
    if (extras?.unreadReplies !== undefined || extras?.machineEvents !== undefined || extras?.machineControlDisabled) {
      reconcileKinds.add("unread_reply");
    }
    if (extras?.hostEvents !== undefined) reconcileKinds.add("host_event");

    for (const channel of channels) {
      try {
        await this.syncChannel(channel, candidates, activeByKey, reconcileKinds, parked, now, extras);
      } catch (err) {
        this.logger.error?.(`notification channel ${channel} sync error:`, this.safeError(err));
      }
    }
  }

  private async syncChannel(
    channel: NotificationChannel,
    candidates: readonly NotificationAlertCandidate[],
    activeByKey: ReadonlyMap<string, NotificationAlertCandidate>,
    reconcileKinds: ReadonlySet<NotificationEventKind>,
    parked: ReadonlySet<string>,
    now: number,
    extras?: ExternalAlertInputs,
  ): Promise<void> {
    // 1. Reconcile cleared episodes first (recovery notices).
    const existingActive = this.store.listActive(channel);
    for (const row of existingActive) {
      if (!reconcileKinds.has(row.kind)) continue;
      // A stale machine or failed database read is not a resolution. Keep
      // delivered episodes active until a fresh report actually clears them.
      const machine = /^hub:(?:blocked|unread):machine:([^:]+):/.exec(row.episode_key)?.[1];
      if (machine) {
        if (!extras?.machineControlDisabled && (!extras?.machineEvents || extras.unavailableMachines?.has(machine))) continue;
      } else if (row.kind === "unread_reply" && !extras?.unreadReplies) continue;
      if (activeByKey.has(row.episode_key)) continue;
      // Switching to server dispatch is not a coordinator recovery.
      if ((row.kind === "coordinator_stopped" || row.kind === "coordinator_blocked") &&
          parked.has(row.episode_key.split(":")[1] ?? "")) {
        this.store.markInactiveCleared(row.id, now);
        continue;
      }
      await this.handleEpisodeCleared(row, now);
    }

    // 2. Register and dispatch new episodes (single producer, deduped across refreshes/restarts).
    const cooldownMs = this.channelConfig(channel).cooldownMs;
    for (const candidate of candidates) {
      if (!this.isChannelActive(channel)) break;
      const existing = this.store.findActive(candidate.episodeKey, channel);
      if (existing) continue;

      const existingAny = this.store.findAnyActiveByKey(candidate.episodeKey);
      const episodeId = existingAny?.episode_id ?? makeEpisodeId(candidate.episodeKey, now);
      const eventRef = existingAny?.event_ref ?? opaqueEventRef(episodeId);
      const summary = formatNotificationSummary(candidate, eventRef, "alert", this.config.includeTitles);
      const navigateUrl = this.hubMode ? this.config.uiBaseUrl : buildNotificationNavigateUrl(this.config.uiBaseUrl, eventRef);

      // Per-channel cooldown check (persisted across restarts).
      const lastDelivered = this.store.lastDeliveredAt(channel);
      if (cooldownMs > 0 && lastDelivered !== null && now - lastDelivered < cooldownMs) {
        this.store.ensureActiveEpisode({
          episodeId,
          episodeKey: candidate.episodeKey,
          eventRef,
          kind: candidate.kind,
          channel,
          summary,
          navigateUrl,
          status: "suppressed",
          lastError: `suppressed by channel cooldown (${cooldownMs}ms)`,
          now,
        });
        continue;
      }

      const { row, created } = this.store.ensureActiveEpisode({
        episodeId,
        episodeKey: candidate.episodeKey,
        eventRef,
        kind: candidate.kind,
        channel,
        summary,
        navigateUrl,
        status: "pending",
        now,
      });
      if (!created) continue;
      await this.attemptAlertDelivery(row, now);
    }

    // 3. Process due retries for this channel.
    await this.processDueRetriesForChannel(channel, now);
  }

  private async handleEpisodeCleared(row: NotificationDeliveryRow, now: number): Promise<void> {
    if (row.status === "delivered") {
      if (this.hubMode || !this.isChannelActive(row.channel)) {
        this.store.markInactiveCleared(row.id, now);
        return;
      }
      const recoverySummary = formatRecoveryFromStoredRow(row);
      const res = await this.sendToChannel({
        channel: row.channel,
        type: "recovery",
        eventRef: row.event_ref,
        kind: row.kind,
        summary: recoverySummary,
        navigateUrl: row.navigate_url || buildNotificationNavigateUrl(this.config.uiBaseUrl, row.event_ref),
        redacted: !this.config.includeTitles,
        occurredAt: now,
      });
      if (res.degradedReason) {
        this.runtimeDegraded.set(row.channel, res.degradedReason);
      }
      if (res.ok) {
        this.store.markRecovered(row.id, now, null);
      } else {
        this.store.markFailed(
          row.id,
          row.attempts + 1,
          redactSecrets(`recovery notice failed: ${res.error ?? "unknown error"}`, this.knownSecrets()),
          now,
          { active: false, recoveredAt: now },
        );
      }
      return;
    }

    if (row.status === "pending") {
      this.store.markSuppressed(row.id, "cleared before delivery", now, { active: false, recoveredAt: now });
      return;
    }

    this.store.markInactiveCleared(row.id, now);
  }

  /** Processes all due pending retries across enabled channels. Never throws. */
  async processDueRetries(now = this.now()): Promise<void> {
    for (const channel of this.activeChannels()) {
      try {
        await this.processDueRetriesForChannel(channel, now);
      } catch (err) {
        this.logger.error?.(`notification retry error on ${channel}:`, this.safeError(err));
      }
    }
  }

  private async processDueRetriesForChannel(channel: NotificationChannel, now: number): Promise<void> {
    if (!this.isChannelActive(channel)) return;
    const due = this.store.dueRetries(now, channel);
    for (const row of due) {
      if (!this.isChannelActive(channel)) break;
      await this.attemptAlertDelivery(row, now);
    }
  }

  private computeBackoffMs(attemptNumber: number): number {
    const exp = Math.max(0, attemptNumber - 1);
    return Math.min(this.config.retryMaxMs, this.config.retryBaseMs * Math.pow(2, exp));
  }

  private async attemptAlertDelivery(row: NotificationDeliveryRow, now: number): Promise<void> {
    const attempt = row.attempts + 1;
    const result = await this.sendToChannel({
      channel: row.channel,
      type: "alert",
      eventRef: row.event_ref,
      kind: row.kind,
      summary: row.summary,
      navigateUrl: row.navigate_url,
      redacted: !this.config.includeTitles,
      occurredAt: now,
    });

    if (result.degradedReason) {
      this.runtimeDegraded.set(row.channel, result.degradedReason);
    }

    if (result.ok) {
      this.store.markDelivered(row.id, attempt, now);
      return;
    }

    const errText = redactSecrets(result.error ?? "delivery failed", this.knownSecrets());
    if (result.retryable && attempt < this.config.maxAttempts && !result.degradedReason) {
      const delay = this.computeBackoffMs(attempt);
      this.store.markRetryPending(row.id, attempt, now + delay, errText, now);
    } else {
      this.store.markFailed(row.id, attempt, errText, now);
    }
  }

  private async sendToChannel(input: ChannelSendInput): Promise<ChannelSendResult> {
    try {
      if (input.channel === "telegram") return await this.sendTelegram(input);
      if (input.channel === "webhook") return await this.sendWebhook(input);
      return await this.sendMacOs(input);
    } catch (err) {
      return {
        ok: false,
        retryable: true,
        error: this.safeError(err),
      };
    }
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`request timed out after ${this.config.requestTimeoutMs}ms`)), this.config.requestTimeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, ...(this.hubMode ? { redirect: "error" } : {}), signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private async sendTelegram(input: ChannelSendInput): Promise<ChannelSendResult> {
    const { token, chatId, apiBase } = this.config.telegram;
    if (!token || !chatId) {
      return { ok: false, retryable: false, error: "telegram not configured" };
    }
    const url = `${apiBase}/bot${token}/sendMessage`;
    const body = JSON.stringify({
      chat_id: chatId,
      text: `${input.summary}\nOpen: ${input.navigateUrl}`,
      disable_web_page_preview: true,
    });
    const res = await this.fetchWithTimeout(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    if (res.ok) return { ok: true, retryable: false };
    const retryable = res.status >= 500 || res.status === 429 || res.status === 408;
    const text = await res.text().catch(() => "");
    return {
      ok: false,
      retryable,
      error: redactSecrets(`telegram HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ""}`, this.knownSecrets()),
    };
  }

  private async sendWebhook(input: ChannelSendInput): Promise<ChannelSendResult> {
    const { url, secret } = this.config.webhook;
    if (!url) {
      return { ok: false, retryable: false, error: "webhook URL not configured" };
    }
    const payload = JSON.stringify({
      version: 1,
      type: input.type,
      eventRef: input.eventRef,
      kind: input.kind,
      summary: input.summary,
      navigateUrl: input.navigateUrl,
      clickAction: "navigate_only",
      redacted: input.redacted,
      occurredAt: input.occurredAt,
    });
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "agent-manager-notifications/1",
      "x-agent-manager-event-ref": input.eventRef,
    };
    if (secret) {
      const sig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
      headers["x-agent-manager-signature"] = `sha256=${sig}`;
    }
    const res = await this.fetchWithTimeout(url, {
      method: "POST",
      headers,
      body: payload,
    });
    if (res.ok) return { ok: true, retryable: false };
    const retryable = res.status >= 500 || res.status === 429 || res.status === 408;
    const text = await res.text().catch(() => "");
    return {
      ok: false,
      retryable,
      error: redactSecrets(`webhook HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ""}`, this.knownSecrets()),
    };
  }

  private async sendMacOs(input: ChannelSendInput): Promise<ChannelSendResult> {
    if (!this.config.macos.enabled) {
      return {
        ok: false,
        retryable: false,
        error: this.config.macos.reason ?? "macOS notifications disabled",
        degradedReason: this.config.macos.reason ?? "macOS notifications disabled",
      };
    }

    // Prefer terminal-notifier for clickable navigation-only URL open, falling back to argv-safe osascript.
    try {
      await this.execFileImpl(
        "terminal-notifier",
        [
          "-title",
          "Agent Manager",
          "-subtitle",
          input.eventRef,
          "-message",
          input.summary,
          "-open",
          input.navigateUrl,
          "-group",
          input.eventRef,
        ],
        this.config.requestTimeoutMs,
      );
      return { ok: true, retryable: false };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string };
      if (e.code !== "ENOENT") {
        const msg = `${e.message ?? ""}${e.stderr ? ` ${e.stderr}` : ""}`.trim();
        const degraded = isMacOsDegradationError(msg, e.code);
        return {
          ok: false,
          retryable: !degraded,
          error: redactSecrets(degraded ?? msg, this.knownSecrets()),
          ...(degraded ? { degradedReason: degraded } : {}),
        };
      }
    }

    // Fallback: osascript passing all user strings via argv (never string interpolation).
    const script = [
      "on run argv",
      "  display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)",
      "end run",
    ].join("\n");
    try {
      await this.execFileImpl(
        "osascript",
        ["-e", script, "--", input.summary, "Agent Manager", input.eventRef],
        this.config.requestTimeoutMs,
      );
      return { ok: true, retryable: false };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string };
      const msg = `${e.message ?? ""}${e.stderr ? ` ${e.stderr}` : ""}`.trim();
      const degraded = isMacOsDegradationError(msg, e.code) ?? "macOS notification helper unavailable";
      return {
        ok: false,
        retryable: false,
        error: redactSecrets(degraded, this.knownSecrets()),
        degradedReason: degraded,
      };
    }
  }

  /** Returns sanitized read-only notification status (never leaks tokens, chat IDs, or secrets). */
  getStatus(now = this.now()): NotificationStatusView {
    const channels: NotificationChannelStatusView[] = NOTIFICATION_CHANNELS.map((ch) => {
      const cfg = this.channelConfig(ch);
      const stats = this.store.channelStats(ch);
      const degraded = this.runtimeDegraded.get(ch) ?? null;
      return {
        channel: ch,
        enabled: cfg.enabled && !degraded,
        configured: cfg.configured,
        outbound: cfg.outbound,
        cooldownMs: cfg.cooldownMs,
        lastAttemptAt: stats.lastAttemptAt,
        lastDeliveredAt: stats.lastDeliveredAt,
        lastError: stats.lastError ? redactSecrets(stats.lastError, this.knownSecrets()) : null,
        reason: degraded ?? cfg.reason,
      };
    });

    return {
      enabled: channels.some((c) => c.enabled),
      privacy: {
        pushEnabled: this.config.pushEnabled,
        includeTitles: this.config.includeTitles,
        redactedByDefault: true,
        clickAction: "navigate_only",
      },
      channels,
      counts: this.store.counts(),
      activeEpisodes: this.store.activeEpisodeCount(),
      updatedAt: now,
    };
  }

  /** Returns recent durable delivery rows (newest first), sanitized of any secrets. */
  listDeliveries(opts?: ListDeliveriesOptions): NotificationDeliveriesResponse {
    const res = this.store.listDeliveries(opts);
    const secrets = this.knownSecrets();
    return {
      total: res.total,
      deliveries: res.deliveries.map((d) => ({
        ...d,
        lastError: d.lastError ? redactSecrets(d.lastError, secrets) : null,
      })),
    };
  }
}
