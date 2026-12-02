import { NextResponse } from "next/server";
import { requireAdminAuthContext } from "@/lib/authAccess";
import { parseUuid } from "@/lib/ids";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { refreshCampaignMetric } from "@/lib/analyticsSnapshots";
import { CAMPAIGN_ANALYTICS_METRICS, type CampaignAnalyticsMetric } from "@/lib/lazyAnalytics";

export const dynamic = "force-dynamic";
export const revalidate = 0;

function noStoreJson(body: unknown, init?: ResponseInit) {
  const headers = new Headers(init?.headers);
  headers.set("Cache-Control", "no-store");
  return NextResponse.json(body, { ...init, headers });
}

/**
 * Refresh one database metric for one campaign and persist it server-side. The
 * response always carries the merged snapshot, so a failed metric still returns
 * the last good values for the rest of the row.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ emailId: string }> },
) {
  try {
    await requireAdminAuthContext();
  } catch {
    return noStoreJson({ error: "Admin access required" }, { status: 403 });
  }

  const emailId = parseUuid((await params).emailId);
  if (!emailId) return noStoreJson({ error: "Invalid email id" }, { status: 400 });

  const metric = new URL(request.url).searchParams.get("metric") as CampaignAnalyticsMetric | null;
  if (!metric || !CAMPAIGN_ANALYTICS_METRICS.includes(metric)) {
    return noStoreJson({ error: "Invalid analytics metric" }, { status: 400 });
  }

  const { data: campaign, error: campaignError } = await getSupabaseAdmin()
    .from("emails")
    .select("id")
    .eq("id", emailId)
    .maybeSingle();
  if (campaignError) return noStoreJson({ error: campaignError.message }, { status: 500 });
  if (!(campaign as { id?: string } | null)?.id) return noStoreJson({ error: "Campaign not found" }, { status: 404 });

  const { snapshot, error } = await refreshCampaignMetric(emailId, metric);
  if (error) {
    return noStoreJson(
      { metric, snapshot, error: error.message, code: error.code },
      { status: error.code === "57014" ? 504 : 500 },
    );
  }
  return noStoreJson({ metric, snapshot });
}
