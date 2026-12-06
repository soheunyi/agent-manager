// M3 durable store for push notification deliveries and alert episode deduplication.
// Operates strictly on one additive table in registry.db: `notification_deliveries`.
// Preserves all existing tables/rows and survives restarts for strict episode deduplication.

import type { DatabaseSync } from "node:sqlite";
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_DELIVERY_STATUSES,
  type NotificationChannel,
  type NotificationDeliveryCounts,
  type NotificationDeliveryStatus,
  type NotificationDeliveryView,
  type NotificationEventKind,
} from "../shared/types.ts";

export interface NotificationDeliveryRow {
  id: number;
  episode_id: string;
  episode_key: string;
  event_ref: string;
  kind: NotificationEventKind;
  channel: NotificationChannel;
  status: NotificationDeliveryStatus;
  attempts: number;
  next_retry_at: number | null;
  last_error: string | null;
  summary: string;
  navigate_url: string;
  active: number;
  created_at: number;
  updated_at: number;
  delivered_at: number | null;
  recovered_at: number | null;
}

export interface EnsureEpisodeDeliveryInput {
  episodeId: string;
  episodeKey: string;
  eventRef: string;
  kind: NotificationEventKind;
  channel: NotificationChannel;
  summary: string;
  navigateUrl: string;
  status?: NotificationDeliveryStatus;
  lastError?: string | null;
  now: number;
}

export interface ListDeliveriesOptions {
  limit?: number;
  channel?: NotificationChannel;
  status?: NotificationDeliveryStatus;
}

export function migrateNotificationTables(db: DatabaseSync): void {
  db.exec(`
    create table if not exists notification_deliveries (
      id             integer primary key autoincrement,
      episode_id     text not null,
      episode_key    text not null,
      event_ref      text not null,
      kind           text not null,
      channel        text not null check (channel in ('telegram', 'webhook', 'macos')),
      status         text not null check (status in ('pending', 'delivered', 'failed', 'suppressed', 'recovered')),
      attempts       integer not null default 0,
      next_retry_at  integer,
      last_error     text,
      summary        text not null default '',
      navigate_url   text not null default '',
      active         integer not null default 1 check (active in (0, 1)),
      created_at     integer not null,
      updated_at     integer not null,
      delivered_at   integer,
      recovered_at   integer,
      unique (episode_id, channel)
    );
    create unique index if not exists notification_deliveries_active_key
      on notification_deliveries(episode_key, channel)
      where active = 1;
    create index if not exists notification_deliveries_status
      on notification_deliveries(status, next_retry_at);
    create index if not exists notification_deliveries_channel_updated
      on notification_deliveries(channel, updated_at desc, id desc);
    create index if not exists notification_deliveries_event_ref
      on notification_deliveries(event_ref);
    update notification_deliveries
       set kind = replace(kind, 'orchestrator_', 'coordinator_'),
           episode_key = case when instr(episode_key, kind || ':') = 1
             then replace(kind, 'orchestrator_', 'coordinator_') || substr(episode_key, length(kind) + 1)
             else episode_key end
     where kind in ('orchestrator_blocked', 'orchestrator_stopped');
  `);
}

export function toNotificationDeliveryView(row: NotificationDeliveryRow): NotificationDeliveryView {
  return {
    id: row.id,
    episodeId: row.episode_id,
    eventRef: row.event_ref,
    kind: row.kind,
    channel: row.channel,
    status: row.status,
    attempts: row.attempts,
    nextRetryAt: row.next_retry_at ?? null,
    lastError: row.last_error ?? null,
    summary: row.summary,
    navigateUrl: row.navigate_url,
    active: row.active !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deliveredAt: row.delivered_at ?? null,
    recoveredAt: row.recovered_at ?? null,
  };
}

export class NotificationStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private inTx<T>(fn: () => T): T {
    this.db.exec("begin immediate");
    try {
      const out = fn();
      this.db.exec("commit");
      return out;
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
  }

  getById(id: number): NotificationDeliveryRow | null {
    const row = this.db
      .prepare("select * from notification_deliveries where id = ?")
      .get(id) as unknown as NotificationDeliveryRow | undefined;
    return row ?? null;
  }

  /** Finds the currently active delivery row for `(episodeKey, channel)`, if any. */
  findActive(episodeKey: string, channel: NotificationChannel): NotificationDeliveryRow | null {
    const row = this.db
      .prepare("select * from notification_deliveries where episode_key = ? and channel = ? and active = 1")
      .get(episodeKey, channel) as unknown as NotificationDeliveryRow | undefined;
    return row ?? null;
  }

  /** Finds any active delivery row for `episodeKey` across channels so multi-channel deliveries share one episodeId/eventRef. */
  findAnyActiveByKey(episodeKey: string): NotificationDeliveryRow | null {
    const row = this.db
      .prepare("select * from notification_deliveries where episode_key = ? and active = 1 order by id asc limit 1")
      .get(episodeKey) as unknown as NotificationDeliveryRow | undefined;
    return row ?? null;
  }

  /** Lists all active (unrecovered) delivery rows, optionally filtered by channel. */
  listActive(channel?: NotificationChannel): NotificationDeliveryRow[] {
    if (channel) {
      return this.db
        .prepare("select * from notification_deliveries where active = 1 and channel = ? order by created_at asc, id asc")
        .all(channel) as unknown as NotificationDeliveryRow[];
    }
    return this.db
      .prepare("select * from notification_deliveries where active = 1 order by created_at asc, id asc")
      .all() as unknown as NotificationDeliveryRow[];
  }

  /**
   * Single-producer episode registration: returns the existing active row if one already exists
   * for `(episodeKey, channel)`, otherwise inserts a new durable row atomically.
   */
  ensureActiveEpisode(input: EnsureEpisodeDeliveryInput): { row: NotificationDeliveryRow; created: boolean } {
    return this.inTx(() => {
      const existing = this.findActive(input.episodeKey, input.channel);
      if (existing) return { row: existing, created: false };

      const status: NotificationDeliveryStatus = input.status ?? "pending";
      const nextRetryAt = status === "pending" ? input.now : null;
      const result = this.db
        .prepare(
          `insert into notification_deliveries (
             episode_id, episode_key, event_ref, kind, channel, status,
             attempts, next_retry_at, last_error, summary, navigate_url,
             active, created_at, updated_at, delivered_at, recovered_at
           ) values (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 1, ?, ?, null, null)`,
        )
        .run(
          input.episodeId,
          input.episodeKey,
          input.eventRef,
          input.kind,
          input.channel,
          status,
          nextRetryAt,
          input.lastError ?? null,
          input.summary,
          input.navigateUrl,
          input.now,
          input.now,
        );
      const id = Number(result.lastInsertRowid);
      const inserted = this.getById(id)!;
      return { row: inserted, created: true };
    });
  }

  markDelivered(id: number, attempts: number, now: number): NotificationDeliveryRow {
    this.db
      .prepare(
        `update notification_deliveries
            set status = 'delivered',
                attempts = ?,
                next_retry_at = null,
                last_error = null,
                delivered_at = ?,
                updated_at = ?
          where id = ?`,
      )
      .run(attempts, now, now, id);
    return this.getById(id)!;
  }

  markRetryPending(
    id: number,
    attempts: number,
    nextRetryAt: number,
    lastError: string,
    now: number,
  ): NotificationDeliveryRow {
    this.db
      .prepare(
        `update notification_deliveries
            set status = 'pending',
                attempts = ?,
                next_retry_at = ?,
                last_error = ?,
                updated_at = ?
          where id = ?`,
      )
      .run(attempts, nextRetryAt, lastError, now, id);
    return this.getById(id)!;
  }

  markFailed(
    id: number,
    attempts: number,
    lastError: string,
    now: number,
    opts?: { active?: boolean; recoveredAt?: number | null },
  ): NotificationDeliveryRow {
    const active = opts?.active === undefined ? null : opts.active ? 1 : 0;
    const recoveredAt = opts?.recoveredAt === undefined ? null : opts.recoveredAt;
    if (active === null && opts?.recoveredAt === undefined) {
      this.db
        .prepare(
          `update notification_deliveries
              set status = 'failed',
                  attempts = ?,
                  next_retry_at = null,
                  last_error = ?,
                  updated_at = ?
            where id = ?`,
        )
        .run(attempts, lastError, now, id);
    } else {
      this.db
        .prepare(
          `update notification_deliveries
              set status = 'failed',
                  attempts = ?,
                  next_retry_at = null,
                  last_error = ?,
                  active = coalesce(?, active),
                  recovered_at = coalesce(?, recovered_at),
                  updated_at = ?
            where id = ?`,
        )
        .run(attempts, lastError, active, recoveredAt, now, id);
    }
    return this.getById(id)!;
  }

  markSuppressed(
    id: number,
    reason: string,
    now: number,
    opts?: { active?: boolean; recoveredAt?: number | null },
  ): NotificationDeliveryRow {
    const active = opts?.active === undefined ? null : opts.active ? 1 : 0;
    const recoveredAt = opts?.recoveredAt === undefined ? null : opts.recoveredAt;
    this.db
      .prepare(
        `update notification_deliveries
            set status = 'suppressed',
                next_retry_at = null,
                last_error = ?,
                active = coalesce(?, active),
                recovered_at = coalesce(?, recovered_at),
                updated_at = ?
          where id = ?`,
      )
      .run(reason, active, recoveredAt, now, id);
    return this.getById(id)!;
  }

  /** Marks a cleared episode inactive without changing its terminal status (e.g. failed/suppressed). */
  markInactiveCleared(id: number, now: number): NotificationDeliveryRow {
    this.db
      .prepare(
        `update notification_deliveries
            set active = 0,
                next_retry_at = null,
                recovered_at = coalesce(recovered_at, ?),
                updated_at = ?
          where id = ?`,
      )
      .run(now, now, id);
    return this.getById(id)!;
  }

  /** Marks an episode recovered after a recovery notice was sent (or recorded). */
  markRecovered(id: number, now: number, lastError: string | null = null): NotificationDeliveryRow {
    this.db
      .prepare(
        `update notification_deliveries
            set status = 'recovered',
                active = 0,
                next_retry_at = null,
                last_error = ?,
                recovered_at = ?,
                updated_at = ?
          where id = ?`,
      )
      .run(lastError, now, now, id);
    return this.getById(id)!;
  }

  /** Returns active pending deliveries whose retry time has arrived. */
  dueRetries(now: number, channel?: NotificationChannel): NotificationDeliveryRow[] {
    if (channel) {
      return this.db
        .prepare(
          `select * from notification_deliveries
            where status = 'pending'
              and active = 1
              and channel = ?
              and (next_retry_at is null or next_retry_at <= ?)
            order by next_retry_at asc, id asc`,
        )
        .all(channel, now) as unknown as NotificationDeliveryRow[];
    }
    return this.db
      .prepare(
        `select * from notification_deliveries
          where status = 'pending'
            and active = 1
            and (next_retry_at is null or next_retry_at <= ?)
          order by next_retry_at asc, id asc`,
      )
      .all(now) as unknown as NotificationDeliveryRow[];
  }

  /** Epoch ms of the most recent alert delivery on `channel` (persisted across restarts for cooldown). */
  lastDeliveredAt(channel: NotificationChannel): number | null {
    const row = this.db
      .prepare(
        `select max(delivered_at) as at
           from notification_deliveries
          where channel = ? and delivered_at is not null`,
      )
      .get(channel) as { at: number | null } | undefined;
    return row?.at ?? null;
  }

  channelStats(channel: NotificationChannel): {
    lastAttemptAt: number | null;
    lastDeliveredAt: number | null;
    lastError: string | null;
  } {
    const lastAttempt = this.db
      .prepare(
        `select updated_at as at
           from notification_deliveries
          where channel = ? and attempts > 0
          order by updated_at desc, id desc
          limit 1`,
      )
      .get(channel) as { at: number } | undefined;
    const lastDelivered = this.lastDeliveredAt(channel);
    const lastErr = this.db
      .prepare(
        `select last_error
           from notification_deliveries
          where channel = ? and last_error is not null
          order by updated_at desc, id desc
          limit 1`,
      )
      .get(channel) as { last_error: string } | undefined;
    return {
      lastAttemptAt: lastAttempt?.at ?? null,
      lastDeliveredAt: lastDelivered,
      lastError: lastErr?.last_error ?? null,
    };
  }

  counts(): NotificationDeliveryCounts {
    const rows = this.db
      .prepare("select status, count(*) as n from notification_deliveries group by status")
      .all() as { status: NotificationDeliveryStatus; n: number }[];
    const counts: NotificationDeliveryCounts = {
      pending: 0,
      delivered: 0,
      failed: 0,
      suppressed: 0,
      recovered: 0,
      total: 0,
    };
    for (const r of rows) {
      if ((NOTIFICATION_DELIVERY_STATUSES as readonly string[]).includes(r.status)) {
        counts[r.status] = Number(r.n);
        counts.total += Number(r.n);
      }
    }
    return counts;
  }

  activeEpisodeCount(): number {
    const row = this.db
      .prepare("select count(distinct episode_key) as n from notification_deliveries where active = 1")
      .get() as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  listDeliveries(opts: ListDeliveriesOptions = {}): { deliveries: NotificationDeliveryView[]; total: number } {
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 200);
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (opts.channel && (NOTIFICATION_CHANNELS as readonly string[]).includes(opts.channel)) {
      where.push("channel = ?");
      params.push(opts.channel);
    }
    if (opts.status && (NOTIFICATION_DELIVERY_STATUSES as readonly string[]).includes(opts.status)) {
      where.push("status = ?");
      params.push(opts.status);
    }
    const clause = where.length > 0 ? `where ${where.join(" and ")}` : "";
    const totalRow = this.db
      .prepare(`select count(*) as n from notification_deliveries ${clause}`)
      .get(...params) as { n: number };
    const rows = this.db
      .prepare(
        `select * from notification_deliveries ${clause}
          order by updated_at desc, id desc
          limit ?`,
      )
      .all(...params, limit) as unknown as NotificationDeliveryRow[];
    return {
      deliveries: rows.map(toNotificationDeliveryView),
      total: Number(totalRow?.n ?? 0),
    };
  }
}
