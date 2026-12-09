// Stall watchdog for approved sends. Incident 2026-12-09: a campaign approved
// at 11:00 ET sat "Waiting for a cloud worker" for ~3h because GitHub's cron
// is best-effort (runs 4-11h apart) and the instant-dispatch token was not set,
// so dispatch silently fell back to the schedule. Nothing alerted anyone.
import { authEmailFrom } from "@/lib/authEmail";
import { sendEmail } from "@/lib/emailProvider";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import type { AutopilotRecord } from "@/lib/sendAutopilot";

export const STALL_REDISPATCH_MS = 10 * 60_000;
export const STALL_ALERT_MS = 20 * 60_000;
const ALERT_REPEAT_MS = 2 * 60 * 60_000;
const WORKER_STATES = new Set(["approved", "running", "waiting_reconcile", "waiting_retry", "preparing"]);

export type Stall = { emailId: string; subject?: string; state: string; idleMs: number };

/** Records that should have a live worker but have shown no sign of one. */
export function findStalls(records: AutopilotRecord[], nowMs = Date.now()): Stall[] {
  const stalls: Stall[] = [];
  for (const r of records) {
    if (!WORKER_STATES.has(r.state)) continue;
    const start = Date.parse(r.startAt ?? "");
    if (Number.isFinite(start) && start > nowMs) continue;
    const next = Date.parse(r.nextCheckAt ?? "");
    if (r.state === "waiting_retry" && Number.isFinite(next) && next > nowMs) continue;
    const last = Math.max(
      ...[r.heartbeatAt, r.approvedAt, r.startAt, r.updatedAt].map((v) => Date.parse(v ?? "")).filter(Number.isFinite),
    );
    if (!Number.isFinite(last)) continue;
    const idleMs = nowMs - last;
    if (idleMs >= STALL_REDISPATCH_MS) stalls.push({ emailId: r.emailId, subject: r.subject, state: r.state, idleMs });
  }
  return stalls;
}

export function alertRecipients() {
  return (process.env.OPS_ALERT_EMAIL || "amol@lifex.vc").split(",").map((s) => s.trim()).filter(Boolean);
}

/** Emails the operator; de-duplicated per key for 2 hours via app_settings. */
export async function sendOpsAlert(key: string, subject: string, lines: string[], nowMs = Date.now()) {
  const db = getSupabaseAdmin();
  const settingKey = `ops_alert:${key}`;
  const { data } = await db.from("app_settings").select("updated_at").eq("key", settingKey).maybeSingle();
  const last = Date.parse((data as { updated_at?: string } | null)?.updated_at ?? "");
  if (Number.isFinite(last) && nowMs - last < ALERT_REPEAT_MS) return false;
  const text = [...lines, "", "Sent by Props Mailer watchdog."].join("\n");
  const html = `<pre style="font:14px/1.4 ui-monospace,monospace;white-space:pre-wrap">${text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)}</pre>`;
  await sendEmail({ from: await authEmailFrom(), to: alertRecipients(), subject: `[Props Mailer ALERT] ${subject}`, html, text });
  const at = new Date(nowMs).toISOString();
  await db.from("app_settings").upsert({ key: settingKey, value: { subject, at }, description: "Ops alert de-duplication", updated_at: at }, { onConflict: "key" });
  return true;
}
