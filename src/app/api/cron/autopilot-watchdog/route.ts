/**
 * GET /api/cron/autopilot-watchdog  (Bearer CRON_SECRET)
 * Finds approved sends with no worker heartbeat, re-dispatches the GitHub
 * worker, and emails the operator once a stall passes 20 minutes. Called by
 * the Vercel cron (daily on Hobby) or any external pinger; safe to hit by hand.
 */
import { NextResponse } from "next/server";
import { dispatchAutopilotWorker, listActiveAutopilotRecords } from "@/lib/sendAutopilot";
import { findStalls, sendOpsAlert, STALL_ALERT_MS } from "@/lib/autopilotWatchdog";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const stalls = findStalls(await listActiveAutopilotRecords());
  const results = [];
  for (const stall of stalls) {
    const dispatch = await dispatchAutopilotWorker(stall.emailId, { alertOnFailure: false });
    let alerted = false;
    if (stall.idleMs >= STALL_ALERT_MS || !dispatch.dispatched) {
      const base = (process.env.APP_BASE_URL ?? "").replace(/\/$/, "");
      alerted = await sendOpsAlert(`stall:${stall.emailId}`, `Send stalled: ${stall.subject ?? stall.emailId}`, [
        `Campaign ${stall.emailId} (${stall.subject ?? "untitled"}) is "${stall.state}" with no worker for ${Math.round(stall.idleMs / 60_000)} minutes.`,
        dispatch.dispatched ? "Watchdog re-dispatched the worker; check that it starts." : `Re-dispatch FAILED: ${dispatch.detail}`,
        "",
        `Monitor: ${base}/email/monitor?emailId=${stall.emailId}`,
        "Manual fix: GitHub -> Actions -> SES Autopilot -> Run workflow (mode autopilot).",
      ]).catch((e) => { console.error("[watchdog] alert failed", e); return false; });
    }
    results.push({ ...stall, dispatched: dispatch.dispatched, alerted });
  }
  return NextResponse.json({ ok: true, checked: new Date().toISOString(), stalls: results });
}
