/**
 * GET /api/email/send-monitor
 *
 * Returns a live snapshot of the queue plus the cloud autopilot's status for
 * the monitor page. Read-only: closing the page never affects sending.
 *
 * An ordinary poll costs a few primary-key reads. Queue counts come from the
 * worker's own record or a shared stored count (src/lib/queueSnapshot.ts);
 * `recount=1` (the page's Recount button) takes a new one, at most once a
 * minute. `log=1` adds the latest 50 recipients.
 *
 * POST /api/email/send-monitor
 *
 * The former browser-triggered worker is intentionally disabled. Browser
 * lifecycles are not durable enough to own an outbound campaign.
 *
 * Auth: browser requests use the signed-in user session. GET requires any
 * account; POST requires can_send. CRON_SECRET bearer auth is still accepted
 * for manual/debug calls.
 */

import { NextResponse } from "next/server";
import { requireCanSendAuthContext, requireServerAuthContext } from "@/lib/authAccess";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { QUOTA_WINDOW_HOURS, todayUTC } from "@/lib/dailyQuota";
import { parseUuid } from "@/lib/ids";
import { effectiveSesSendRate } from "@/lib/queueWorker";
import { DatabaseSlowError, READ_TIMEOUT_MS, getAccountUsage, getActiveQueue, getCampaignCounts, readAutopilotRecords, withTimeout } from "@/lib/queueSnapshot";
import { describeAutopilot, isActiveAutopilot } from "@/lib/sendAutopilot";

export const dynamic = "force-dynamic";

function authCheck(request: Request): boolean {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return false;
  return request.headers.get("authorization") === `Bearer ${cronSecret}`;
}

async function hasReadAccess(request: Request) {
  if (authCheck(request)) return true;
  try {
    await requireServerAuthContext();
    return true;
  } catch {
    return false;
  }
}

async function hasWorkerAccess(request: Request) {
  if (authCheck(request)) return true;
  try {
    await requireCanSendAuthContext();
    return true;
  } catch {
    return false;
  }
}

function optionalEmailId(request: Request): { emailId?: string; error?: string } {
  const raw = new URL(request.url).searchParams.get("emailId");
  if (!raw) return {};
  const emailId = parseUuid(raw);
  return emailId ? { emailId } : { error: "emailId must be a valid UUID" };
}

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    const message = String(error.message ?? "").trim();
    if (message) return message;
  }
  try {
    const serialized = JSON.stringify(error);
    return serialized && serialized !== "{}" ? serialized : fallback;
  } catch {
    return fallback;
  }
}

async function buildMonitorSnapshot(emailId: string | undefined, { force, withLog }: { force: boolean; withLog: boolean }) {
  const supabase = getSupabaseAdmin();
  const today = todayUTC();
  const now = new Date();

  if (!emailId) {
    const [usage, active, records] = await Promise.all([
      getAccountUsage({ force }),
      getActiveQueue({ force }),
      readAutopilotRecords(),
    ]);
    const autopilotQueue = records
      .filter((record) => isActiveAutopilot(record))
      .sort((a, b) => a.approvedAt.localeCompare(b.approvedAt));
    const { quota, sentLast7Days, sesMaxSendRatePerSecond } = usage.value;
    const { pendingDue, pendingHeld, processing } = active.value;
    const effectiveSendRatePerSecond = effectiveSesSendRate(sesMaxSendRatePerSecond);

    const pending = pendingDue + pendingHeld;
    const total = pending + processing;
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      countedAt: active.at,
      countsStale: Boolean(active.stale),
      emailId: null,
      subject: null,
      emailStatus: null,
      displayStatus: autopilotQueue.length
        ? `Autopilot: ${autopilotQueue.length} campaign${autopilotQueue.length === 1 ? "" : "s"} approved`
        : total > 0
          ? "Unsent rows, nothing approved"
          : "Idle",
      statusDetail: autopilotQueue.length
        ? `${(pending + processing).toLocaleString()} unsent recipient${pending + processing === 1 ? "" : "s"} across all campaigns; approved campaigns send one at a time.`
        : total > 0
          ? `${(pending + processing).toLocaleString()} unsent recipient${pending + processing === 1 ? "" : "s"} are waiting. Nothing sends until someone presses Send on the Queue page.`
          : "No unsent queue rows.",
      date: today,
      dailyCap: quota.dailyCap,
      sentToday: quota.acceptedTodayUtc,
      acceptedTodayUtc: quota.acceptedTodayUtc,
      rolling24hSent: quota.rolling24hSent,
      sentLast7Days,
      sentAllTime: null,
      remainingToday: quota.remainingRolling24h,
      remainingRolling24h: quota.remainingRolling24h,
      quotaWindowHours: QUOTA_WINDOW_HOURS,
      sesMaxSendRatePerSecond,
      effectiveSendRatePerSecond,
      total,
      resolved: 0,
      terminalFailures: 0,
      isDrained: total === 0,
      pending,
      pendingDue,
      pendingHeld,
      processing,
      succeeded: 0,
      failed: 0,
      dead: 0,
      canceled: 0,
      autopilot: null,
      autopilotView: null,
      autopilotQueue: autopilotQueue.map((record) => ({
        emailId: record.emailId,
        subject: record.subject ?? null,
        state: record.state,
        view: describeAutopilot(record, now.getTime()),
        progress: record.progress ?? null,
      })),
    };
  }

  const [[autopilot = null], { data: emailData, error: emailError }] = await Promise.all([
    readAutopilotRecords(emailId),
    withTimeout(supabase.from("emails").select("subject, status").eq("id", emailId).maybeSingle(), READ_TIMEOUT_MS),
  ]);
  if (emailError) throw emailError;
  // SES's own rolling figure, recorded by the worker, beats our estimate.
  const sesQuota = autopilot?.quota?.max24HourSend ? autopilot.quota : null;
  const [counted, usage] = await Promise.all([
    getCampaignCounts(emailId, autopilot, { force, emailStatus: emailData?.status ?? null }),
    getAccountUsage(),
  ]);
  const counts = {
    pendingDue: counted.value.pending_due,
    pendingHeld: counted.value.pending_held,
    processing: counted.value.processing,
    succeeded: counted.value.succeeded,
    failed: counted.value.failed,
    dead: counted.value.dead,
    canceled: counted.value.canceled,
  };
  const recentRows = withLog
    ? (await withTimeout(
        supabase
          .from("mail_queue")
          .select("payload, status, attempts, max_attempts, available_at, updated_at, last_error")
          .eq("email_id", emailId)
          .order("updated_at", { ascending: false })
          .limit(50),
        READ_TIMEOUT_MS,
      ).catch(() => ({ data: null }))).data
    : null;
  // Only an unowned campaign with rows mid-send can be stalled.
  const oldestProcessing = counts.processing > 0 && !isActiveAutopilot(autopilot)
    ? (await withTimeout(
        supabase
          .from("mail_queue")
          .select("locked_at")
          .eq("email_id", emailId)
          .eq("status", "processing")
          .order("locked_at", { ascending: true })
          .limit(1)
          .maybeSingle(),
        READ_TIMEOUT_MS,
      )).data
    : null;
  const quota = {
    ...usage.value.quota,
    ...(sesQuota
      ? {
          dailyCap: sesQuota.max24HourSend!,
          rolling24hSent: sesQuota.sentLast24Hours ?? usage.value.quota.rolling24hSent,
          remainingRolling24h: sesQuota.available ?? usage.value.quota.remainingRolling24h,
        }
      : {}),
  };
  const { sentLast7Days, sesMaxSendRatePerSecond } = usage.value;
  const pendingDue = counts.pendingDue;
  const pendingHeld = counts.pendingHeld;
  const pending = pendingDue + pendingHeld;
  const processing = counts.processing;
  const succeeded = counts.succeeded;
  const failed = counts.failed;
  const dead = counts.dead;
  const canceled = counts.canceled;
  const effectiveSendRatePerSecond = effectiveSesSendRate(sesMaxSendRatePerSecond);

  const row = emailData as { subject?: string | null; status?: string | null } | null;
  const subject = row?.subject ?? null;
  const emailStatus = row?.status ?? null;

  const terminalFailures = failed + dead;
  const sentAllTime = succeeded;
  const total = pending + processing + succeeded + failed + dead + canceled;
  const resolved = succeeded + failed + dead + canceled;
  const isDrained = total > 0 && pending === 0 && processing === 0;
  const oldestProcessingLockedAt = oldestProcessing?.locked_at ?? null;
  const stalledProcessing = Boolean(
    oldestProcessingLockedAt && new Date(oldestProcessingLockedAt).getTime() < now.getTime() - 15 * 60 * 1000,
  );
  const autopilotView = describeAutopilot(autopilot, now.getTime());
  const autopilotActive = isActiveAutopilot(autopilot);
  const displayStatus =
    total === 0
      ? emailStatus ?? "No queue rows"
      : stalledProcessing && !autopilotActive
        ? "Stalled — press Send to let autopilot reconcile"
      : (pending > 0 || processing > 0) && autopilotView && (autopilotActive || autopilot?.state === "blocked" || autopilot?.state === "paused")
        ? autopilotView.label
      : (pending > 0 || processing > 0) && emailStatus === "queued"
        ? "Ready — not sending until you press Send"
      : pending > 0 || processing > 0
        ? "Not sending — no worker assigned"
        : succeeded > 0 && terminalFailures > 0
          ? "Complete with permanent failures"
          : succeeded > 0
            ? "Complete"
            : terminalFailures > 0
              ? "Failed"
              : canceled > 0
                ? "Canceled"
                : emailStatus ?? "Unknown";
  const statusDetail =
    total === 0
      ? "No queue rows exist for this email."
      : stalledProcessing && !autopilotActive
        ? `${processing.toLocaleString()} processing row${processing === 1 ? " is" : "s are"} from an interrupted worker. Autopilot parks them (never resends) when the campaign is sent.`
      : (pending > 0 || processing > 0) && autopilotView
        ? `${succeeded.toLocaleString()} of ${total.toLocaleString()} accepted by SES · ${pending.toLocaleString()} unsent${processing ? ` · ${processing.toLocaleString()} in flight` : ""}.`
      : pending > 0 || processing > 0
        ? `${(pending + processing).toLocaleString()} recipient${pending + processing === 1 ? "" : "s"} unsent.`
        : terminalFailures > 0
          ? `${succeeded.toLocaleString()} accepted by SES; ${terminalFailures.toLocaleString()} recipient${
              terminalFailures === 1 ? "" : "s"
            } permanently failed.`
          : `${succeeded.toLocaleString()} recipient${succeeded === 1 ? "" : "s"} accepted by SES.`;

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    countedAt: counted.at,
    countsStale: Boolean(counted.stale),
    emailId,
    subject,
    emailStatus,
    displayStatus,
    statusDetail,
    date: today,
    dailyCap: quota.dailyCap,
    sentToday: quota.acceptedTodayUtc,
    acceptedTodayUtc: quota.acceptedTodayUtc,
    rolling24hSent: quota.rolling24hSent,
    sentLast7Days,
    sentAllTime,
    remainingToday: quota.remainingRolling24h,
    remainingRolling24h: quota.remainingRolling24h,
    quotaWindowHours: QUOTA_WINDOW_HOURS,
    sesMaxSendRatePerSecond,
    effectiveSendRatePerSecond,
    total,
    resolved,
    terminalFailures,
    isDrained,
    pending,
    pendingDue,
    pendingHeld,
    processing,
    oldestProcessingLockedAt,
    stalledProcessing,
    succeeded,
    failed,
    dead,
    canceled,
    autopilot,
    autopilotView,
    autopilotQueue: [],
    recipientLog: recentRows && (recentRows as Array<{
      payload: { to?: string } | null;
      status: string | null;
      attempts: number | null;
      max_attempts: number | null;
      available_at: string | null;
      updated_at: string | null;
      last_error: string | null;
    }>).map((row) => ({
      recipientEmail: row.payload?.to ?? null,
      status: row.status,
      attemptCount: row.attempts,
      maxAttempts: row.max_attempts,
      availableAt: row.available_at,
      updatedAt: row.updated_at,
      lastError: row.last_error,
    })),
  };
}

export async function GET(request: Request) {
  try {
    if (!(await withTimeout(hasReadAccess(request), READ_TIMEOUT_MS))) {
      return NextResponse.json({ error: "Your sign-in could not be confirmed. Sign in again if this persists." }, { status: 401 });
    }
    const parsed = optionalEmailId(request);
    if (parsed.error) return NextResponse.json({ error: parsed.error }, { status: 400 });
    const params = new URL(request.url).searchParams;
    return NextResponse.json(await buildMonitorSnapshot(parsed.emailId, {
      force: params.get("recount") === "1",
      withLog: params.get("log") === "1",
    }), {
      headers: {
        "Cache-Control": "private, no-store, no-cache, max-age=0, must-revalidate",
        Expires: "0",
        Pragma: "no-cache",
      },
    });
  } catch (error) {
    const message = errorMessage(error, "Unable to load queue status");
    console.error("[send-monitor] snapshot error", error);
    return NextResponse.json({ error: message }, { status: error instanceof DatabaseSlowError ? 503 : 500 });
  }
}

export async function POST(request: Request) {
  if (!(await hasWorkerAccess(request))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  return NextResponse.json(
    {
      error:
        "Browser queue workers are disabled. Use the durable campaign worker after reconciling any processing rows.",
    },
    { status: 410 },
  );
}
