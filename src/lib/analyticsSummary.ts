import { after } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { isoDaysAgo } from "@/lib/dateWindows";
import { getFlaggedEventActivity } from "@/lib/eventActivity";
import type { Json } from "@/supabase/types";
import { ANALYTICS_SUMMARY_KEY } from "../../scripts/lib/analytics-core.mjs";

export const ANALYTICS_SUMMARY_TTL_MS = 15 * 60_000;

export type AnalyticsSummary = {
  sentAllTime: number;
  sentLast7Days: number;
  failedAllTime: number;
  failedLast7Days: number;
  pending: number;
  opensLast7Days: number;
  clicksLast7Days: number;
  bouncesLast7Days: number;
  opensAllTime: number;
  clicksAllTime: number;
  bouncesAllTime: number;
  eventsAllTime: number;
  computedAt: string;
};

async function computeSummary(): Promise<AnalyticsSummary> {
  const supabase = getSupabaseAdmin();
  const last7Date = isoDaysAgo(7).slice(0, 10);
  const last7Timestamp = isoDaysAgo(7);
  const queue = () => supabase.from("mail_queue").select("id", { count: "exact", head: true });
  const events = () => supabase.from("provider_events").select("id", { count: "exact", head: true });
  const [results, flagged] = await Promise.all([
    Promise.all([
      queue().eq("status", "succeeded"),
      queue().eq("status", "succeeded").gte("send_date", last7Date),
      queue().in("status", ["failed", "dead"]),
      queue().in("status", ["failed", "dead"]).gte("updated_at", last7Timestamp),
      queue().in("status", ["pending", "processing"]),
      events().eq("event_type", "opened").gte("received_at", last7Timestamp),
      events().eq("event_type", "clicked").gte("received_at", last7Timestamp),
      events().eq("event_type", "bounced").gte("received_at", last7Timestamp),
      events().eq("event_type", "opened"),
      events().eq("event_type", "clicked"),
      events().eq("event_type", "bounced"),
      events().eq("provider", "ses"),
    ]),
    // Opens flagged on the delivery ledger are counted per day, not stored as rows.
    getFlaggedEventActivity(supabase, last7Timestamp),
  ]);
  const failure = results.find((result) => result.error);
  if (failure?.error) throw new Error(failure.error.message);
  const [
    sentAllTime,
    sentLast7Days,
    failedAllTime,
    failedLast7Days,
    pending,
    opensLast7Days,
    clicksLast7Days,
    bouncesLast7Days,
    opensAllTime,
    clicksAllTime,
    bouncesAllTime,
    sesEventsAllTime,
  ] = results.map((result) => result.count ?? 0);
  return {
    sentAllTime,
    sentLast7Days,
    failedAllTime,
    failedLast7Days,
    pending,
    opensLast7Days: opensLast7Days + (flagged.recentByType.opened ?? 0),
    clicksLast7Days,
    bouncesLast7Days,
    opensAllTime: opensAllTime + (flagged.totalByType.opened ?? 0),
    clicksAllTime,
    bouncesAllTime,
    eventsAllTime: sesEventsAllTime + flagged.total,
    computedAt: new Date().toISOString(),
  };
}

async function refreshSummary() {
  const summary = await computeSummary();
  const { error } = await getSupabaseAdmin()
    .from("app_settings")
    .upsert(
      { key: ANALYTICS_SUMMARY_KEY, value: summary as unknown as Json, updated_at: summary.computedAt },
      { onConflict: "key" },
    );
  if (error) console.warn("[analytics] summary save failed", error.message);
  return summary;
}

/**
 * Page-level totals, served from the saved copy. A copy older than 15 minutes
 * is shown immediately and recomputed after the response; only the very first
 * load (no copy yet) waits for the counts.
 */
export async function getAnalyticsSummary(): Promise<AnalyticsSummary> {
  const { data } = await getSupabaseAdmin()
    .from("app_settings")
    .select("value")
    .eq("key", ANALYTICS_SUMMARY_KEY)
    .maybeSingle();
  const stored = ((data as { value?: unknown } | null)?.value ?? null) as AnalyticsSummary | null;
  if (!stored?.computedAt || typeof stored.eventsAllTime !== "number") return refreshSummary();
  if (Date.now() - Date.parse(stored.computedAt) >= ANALYTICS_SUMMARY_TTL_MS) {
    after(() => refreshSummary().catch((error) => console.warn("[analytics] summary refresh failed", error)));
  }
  return stored;
}
