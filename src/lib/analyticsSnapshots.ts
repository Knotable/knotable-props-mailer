import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import type { Json } from "@/supabase/types";
import type { CampaignAnalyticsMetric, CampaignAnalyticsSnapshot, SesCampaignStats } from "@/lib/lazyAnalytics";
import {
  ANALYTICS_SNAPSHOT_KEY_PREFIX,
  SES_STATS_KEY_PREFIX,
  analyticsSnapshotKey,
  mergeMetricError,
  mergeMetricValues,
  normalizeSnapshot,
  readProviderMetric,
  readQueueMetric,
} from "../../scripts/lib/analytics-core.mjs";

type RpcResult = { data: unknown; error: { code?: string; message?: string } | null };
type RpcClient = { rpc(fn: string, args: Record<string, unknown>): PromiseLike<RpcResult> };

/**
 * Persisted database snapshots and SES CloudWatch totals for these campaigns,
 * in one query for the whole page.
 */
export async function getCampaignAnalytics(emailIds: string[]) {
  const snapshots = new Map<string, CampaignAnalyticsSnapshot>();
  const sesStats = new Map<string, SesCampaignStats>();
  if (!emailIds.length) return { snapshots, sesStats };
  const keys = emailIds.flatMap((id) => [analyticsSnapshotKey(id), `${SES_STATS_KEY_PREFIX}${id}`]);
  const { data, error } = await getSupabaseAdmin().from("app_settings").select("key, value").in("key", keys);
  if (error) {
    console.warn("[analytics] snapshot lookup failed", error.message);
    return { snapshots, sesStats };
  }
  for (const row of (data ?? []) as { key: string; value: Json }[]) {
    if (row.key.startsWith(ANALYTICS_SNAPSHOT_KEY_PREFIX)) {
      const emailId = row.key.slice(ANALYTICS_SNAPSHOT_KEY_PREFIX.length);
      snapshots.set(emailId, normalizeSnapshot(row.value, emailId) as CampaignAnalyticsSnapshot);
    } else if (row.value && typeof row.value === "object" && !Array.isArray(row.value)) {
      sesStats.set(row.key.slice(SES_STATS_KEY_PREFIX.length), row.value as SesCampaignStats);
    }
  }
  return { snapshots, sesStats };
}

async function saveSnapshot(emailId: string, snapshot: CampaignAnalyticsSnapshot) {
  const { error } = await getSupabaseAdmin()
    .from("app_settings")
    .upsert(
      { key: analyticsSnapshotKey(emailId), value: snapshot as unknown as Json, updated_at: new Date().toISOString() },
      { onConflict: "key" },
    );
  if (error) console.warn("[analytics] snapshot save failed", error.message);
}

/**
 * Recompute one database metric for one campaign, merge it into the persisted
 * snapshot, and return the merged snapshot. A failure is recorded next to the
 * last good value rather than replacing it.
 */
export async function refreshCampaignMetric(emailId: string, metric: CampaignAnalyticsMetric) {
  const supabase = getSupabaseAdmin();
  const client = supabase as unknown as RpcClient;
  const rpc = (fn: string, args: Record<string, unknown>) => Promise.resolve(client.rpc(fn, args));
  const previous =
    (await getCampaignAnalytics([emailId])).snapshots.get(emailId) ??
    (normalizeSnapshot(null, emailId) as CampaignAnalyticsSnapshot);

  let snapshot: CampaignAnalyticsSnapshot;
  let error: { message: string; code: string | null } | null = null;
  try {
    if (metric === "queue") {
      const { values, listIds } = await readQueueMetric(rpc, emailId);
      let listName: string | null = null;
      if (listIds.length) {
        const { data: lists } = await supabase.from("lists").select("id, name").in("id", listIds);
        const names = new Map(((lists ?? []) as { id: string; name: string }[]).map((list) => [list.id, list.name]));
        listName = listIds.map((id: string) => names.get(id) ?? "Unknown list").join(", ");
      }
      snapshot = mergeMetricValues(previous, metric, { ...values, listName }) as CampaignAnalyticsSnapshot;
    } else {
      const { values } = await readProviderMetric(rpc, emailId, metric);
      snapshot = mergeMetricValues(previous, metric, values) as CampaignAnalyticsSnapshot;
    }
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : `${metric} analytics failed`;
    error = { message, code: (caught as { code?: string } | null)?.code ?? null };
    snapshot = mergeMetricError(previous, metric, message) as CampaignAnalyticsSnapshot;
  }
  await saveSnapshot(emailId, snapshot);
  return { snapshot, error };
}
