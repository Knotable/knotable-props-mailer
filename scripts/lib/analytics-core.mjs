// Shared analytics rules for the Next.js Analytics page
// (src/lib/analyticsSnapshots.ts) and the scheduled refresher
// (scripts/refresh-analytics.mjs). Dependency-free.
//
// Two sources per campaign, both one row in app_settings:
//   * `analytics_snapshot:<id>` — database metrics (queue acceptance and
//     unique bounced/complained, plus delivered/opened/clicked for campaigns
//     sent before those stopped being recorded per recipient). Each metric
//     carries its own refresh time and last error, so a metric that fails keeps
//     its last good value instead of blanking the row, and old campaigns are not
//     recomputed on every page view.
//   * `ses_stats:<id>` — SES CloudWatch totals the worker writes
//     (scripts/lib/ses-aggregate.mjs). Since the webhook stopped persisting
//     Delivery/Open/Click, these are the only source of those numbers for new
//     campaigns. Opens and clicks there are totals, not unique people.

import { SES_STATS_KEY_PREFIX } from "./ses-aggregate.mjs";

export const ANALYTICS_SNAPSHOT_KEY_PREFIX = "analytics_snapshot:";
export const ANALYTICS_SUMMARY_KEY = "analytics_summary";
export { SES_STATS_KEY_PREFIX };

export const ANALYTICS_METRICS = ["queue", "delivered", "opened", "clicked", "bounced", "complained"];
export const PROVIDER_METRICS = ANALYTICS_METRICS.filter((metric) => metric !== "queue");
// Metrics SES CloudWatch covers for campaigns whose per-recipient events are no
// longer stored. Bounces/complaints are still stored, so the unique database
// count stays preferred for those.
export const SES_COVERED_METRICS = ["delivered", "opened", "clicked"];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const ACTIVE_STATUSES = new Set(["queued", "sending", "scheduled", "paused"]);

export function analyticsSnapshotKey(emailId) {
  return `${ANALYTICS_SNAPSHOT_KEY_PREFIX}${emailId}`;
}

/** @param {string | null} [emailId] */
export function emptySnapshot(emailId = null) {
  return {
    emailId,
    sent: null,
    failed: null,
    pending: null,
    canceled: null,
    delivered: null,
    opened: null,
    clicked: null,
    bounced: null,
    complained: null,
    listName: null,
    lastActivityAt: null,
    refreshedAt: null,
    metricAt: {},
    metricErrors: {},
  };
}

/**
 * @param {unknown} value
 * @param {string | null} [emailId]
 */
export function normalizeSnapshot(value, emailId = null) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return emptySnapshot(emailId);
  const record = /** @type {Record<string, any>} */ (value);
  return {
    ...emptySnapshot(emailId ?? record.emailId ?? null),
    ...record,
    metricAt: record.metricAt && typeof record.metricAt === "object" ? { ...record.metricAt } : {},
    metricErrors: record.metricErrors && typeof record.metricErrors === "object" ? { ...record.metricErrors } : {},
  };
}

function laterTimestamp(left, right) {
  if (!left) return right ?? null;
  if (!right) return left;
  return Date.parse(left) >= Date.parse(right) ? left : right;
}

/** Record a successful metric read. */
export function mergeMetricValues(snapshot, metric, values, at = new Date().toISOString()) {
  const current = normalizeSnapshot(snapshot);
  const { lastActivityAt, ...rest } = values ?? {};
  const metricErrors = { ...current.metricErrors };
  delete metricErrors[metric];
  return {
    ...current,
    ...rest,
    lastActivityAt: laterTimestamp(current.lastActivityAt, lastActivityAt),
    refreshedAt: at,
    metricAt: { ...current.metricAt, [metric]: at },
    metricErrors,
  };
}

/** Record a failed metric read without discarding the last good value. */
export function mergeMetricError(snapshot, metric, message, at = new Date().toISOString()) {
  const current = normalizeSnapshot(snapshot);
  return { ...current, metricErrors: { ...current.metricErrors, [metric]: { message, at } } };
}

/**
 * SES CloudWatch totals that can be shown: written without error and with data.
 * @param {any} stats
 */
export function usableSesStats(stats) {
  if (!stats || typeof stats !== "object" || stats.error) return null;
  if (!Number.isFinite(Date.parse(stats.at ?? ""))) return null;
  return Number(stats.series ?? 0) > 0 ? stats : null;
}

/**
 * How long a campaign's numbers stay fresh. Live sends change by the minute;
 * a campaign from last month barely changes at all.
 */
export function snapshotTtlMs(campaign, snapshot, now = Date.now()) {
  if (ACTIVE_STATUSES.has(campaign?.status) || (snapshot?.pending ?? 0) > 0) return 5 * MINUTE;
  const reference = laterTimestamp(campaign?.createdAt ?? null, snapshot?.lastActivityAt ?? null);
  const age = reference ? now - Date.parse(reference) : Infinity;
  if (age < 3 * DAY) return 30 * MINUTE;
  if (age < 30 * DAY) return 12 * HOUR;
  return 7 * DAY;
}

/**
 * Database metrics to recompute: never read, or older than the campaign's
 * freshness window. A metric that just failed waits before an automatic retry.
 * When SES CloudWatch totals exist, the database no longer holds
 * delivered/opened/clicked for that campaign, so those are not queried.
 */
/**
 * @param {{ status?: string | null, createdAt?: string | null }} campaign
 * @param {unknown} snapshot
 * @param {number} [now]
 * @param {unknown} [sesStats]
 */
export function staleMetrics(campaign, snapshot, now = Date.now(), sesStats = null) {
  const current = normalizeSnapshot(snapshot);
  const ttl = snapshotTtlMs(campaign, current, now);
  const skip = usableSesStats(sesStats) ? new Set(SES_COVERED_METRICS) : new Set();
  return ANALYTICS_METRICS.filter((metric) => {
    if (skip.has(metric)) return false;
    const lastError = current.metricErrors[metric];
    if (lastError && now - Date.parse(lastError.at) < Math.min(ttl, 15 * MINUTE)) return false;
    const at = current.metricAt[metric];
    if (!at) return true;
    const age = now - Date.parse(at);
    return !Number.isFinite(age) || age >= ttl;
  });
}

/** Lower sorts first: live sends, then never-measured rows, then the stalest. */
export function refreshPriority(campaign, snapshot) {
  const current = normalizeSnapshot(snapshot);
  if (ACTIVE_STATUSES.has(campaign?.status) || (current.pending ?? 0) > 0) return 0;
  const times = ANALYTICS_METRICS.map((metric) => Date.parse(current.metricAt[metric] ?? "")).filter(Number.isFinite);
  if (times.length === 0) return 1;
  return 2 + Math.min(...times) / 1e15;
}

/**
 * The numbers a row shows, and where each came from. `unique` is false when a
 * figure is an SES total (repeat opens/clicks counted), so no rate is derived.
 */
/**
 * @typedef {{ value: number | null, source: "ses" | "db" | null, unique: boolean }} Figure
 * @param {unknown} snapshot
 * @param {unknown} sesStats
 * @returns {{ accepted: Figure, delivered: Figure, opened: Figure, clicked: Figure, bounced: Figure,
 *   complained: Figure, pending: number | null, failed: number | null, sesAt: string | null }}
 */
export function displayMetrics(snapshot, sesStats) {
  const db = normalizeSnapshot(snapshot);
  const ses = usableSesStats(sesStats);
  /** @returns {Figure} */
  const pick = (field, preferSes) => {
    const fromSes = ses && Number.isFinite(Number(ses[field])) ? Number(ses[field]) : null;
    if (preferSes && fromSes !== null) return { value: fromSes, source: "ses", unique: field !== "opened" && field !== "clicked" };
    if (db[field] !== null && db[field] !== undefined) return { value: db[field], source: "db", unique: true };
    if (fromSes !== null) return { value: fromSes, source: "ses", unique: field !== "opened" && field !== "clicked" };
    return { value: null, source: null, unique: true };
  };
  return {
    accepted: pick("sent", false),
    delivered: pick("delivered", true),
    opened: pick("opened", true),
    clicked: pick("clicked", true),
    bounced: pick("bounced", false),
    complained: pick("complained", false),
    pending: db.pending,
    failed: db.failed,
    sesAt: ses?.at ?? null,
  };
}

function describeError(error, fallback) {
  const message = error?.message || fallback;
  return error?.code ? `${message} (${error.code})` : message;
}

function num(row, key) {
  const value = Number(row?.[key] ?? 0);
  return Number.isFinite(value) ? value : 0;
}

/**
 * Read the queue metric. `rpc(fn, args)` must resolve to `{ data, error }`
 * (supabase-js and the scripts' fetch client both do).
 */
export async function readQueueMetric(rpc, emailId) {
  const { data, error } = await rpc("get_email_queue_analytics_metric", { p_email_id: emailId });
  if (error) throw Object.assign(new Error(describeError(error, "Queue analytics failed")), { code: error.code });
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) throw new Error("Queue analytics returned no row");
  return {
    values: {
      sent: num(row, "sent"),
      failed: num(row, "failed"),
      pending: num(row, "pending"),
      canceled: num(row, "canceled"),
      lastActivityAt: typeof row.last_queued_at === "string" ? row.last_queued_at : null,
    },
    listIds: Array.isArray(row.list_ids) ? row.list_ids.filter((id) => typeof id === "string") : [],
  };
}

/** Read one database provider metric (unique recipients). */
export async function readProviderMetric(rpc, emailId, metric) {
  if (!PROVIDER_METRICS.includes(metric)) throw new Error(`Unsupported provider metric ${metric}`);
  const { data, error } = await rpc("get_email_provider_analytics_metric", { p_email_id: emailId, p_event_type: metric });
  if (error) throw Object.assign(new Error(describeError(error, `${metric} analytics failed`)), { code: error.code });
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) throw new Error(`${metric} analytics returned no row`);
  return {
    values: {
      [metric]: num(row, "unique_recipients"),
      lastActivityAt: typeof row.latest_event_at === "string" ? row.latest_event_at : null,
    },
  };
}
