export const CAMPAIGN_ANALYTICS_METRICS = [
  "queue",
  "delivered",
  "opened",
  "clicked",
  "bounced",
  "complained",
] as const;

export type CampaignAnalyticsMetric = (typeof CAMPAIGN_ANALYTICS_METRICS)[number];

/**
 * Persisted per campaign in app_settings (`analytics_snapshot:<emailId>`); see
 * scripts/lib/analytics-core.mjs for the merge and freshness rules.
 */
export type CampaignAnalyticsSnapshot = {
  emailId: string | null;
  sent: number | null;
  failed: number | null;
  pending: number | null;
  canceled: number | null;
  delivered: number | null;
  opened: number | null;
  clicked: number | null;
  bounced: number | null;
  complained: number | null;
  listName: string | null;
  lastActivityAt: string | null;
  /** Last time any metric was successfully refreshed. */
  refreshedAt: string | null;
  metricAt: Partial<Record<CampaignAnalyticsMetric, string>>;
  metricErrors: Partial<Record<CampaignAnalyticsMetric, { message: string; at: string }>>;
};

/** SES CloudWatch totals the worker writes to app_settings `ses_stats:<emailId>`. */
export type SesCampaignStats = {
  at?: string;
  error?: string;
  series?: number;
  sent?: number;
  delivered?: number;
  opened?: number;
  clicked?: number;
  bounced?: number;
  complained?: number;
};

export function metricRate(numerator: number | null, denominator: number | null) {
  if (numerator === null || denominator === null || denominator <= 0) return null;
  return Math.round((numerator / denominator) * 1_000) / 10;
}
