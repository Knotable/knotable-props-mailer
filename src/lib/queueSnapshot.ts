import { getMailerRuntimeLimits } from "@/lib/dailyQuota";
import { ACTIVE_AUTOPILOT_STATES, type AutopilotRecord, type QueueCounts } from "@/lib/sendAutopilot";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import type { Json } from "@/supabase/types";

// Counting a campaign reads every one of its mail_queue rows (4-5 s at 144k),
// so status pages must never count on a timer. The worker already knows the
// numbers and writes them on the approval record; anything else goes through a
// stored result shared by every tab, user and server instance.
export const SHARED_COUNT_PREFIX = "monitor_cache:";
const RECOUNT_FLOOR_MS = 60_000;
const FAILURE_COOLDOWN_MS = 2 * 60_000;
const COUNT_TIMEOUT_MS = 20_000;
export const READ_TIMEOUT_MS = 8_000;

const COUNT_KEYS = ["pending_due", "pending_held", "processing", "succeeded", "failed", "dead", "canceled", "total"] as const;

export class DatabaseSlowError extends Error {
  constructor() {
    super("The database is not responding. Sending is unaffected by this page; it will retry by itself, less often.");
  }
}

export async function withTimeout<T>(work: PromiseLike<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DatabaseSlowError()), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ── Shared stored results ──

export type Shared<T> = { value: T; at: string; signature: string; stale?: boolean };

export function isReusable(cached: Shared<unknown> | null, options: { signature: string; ttlMs: number; force?: boolean }, nowMs: number) {
  if (!cached) return false;
  const age = nowMs - Date.parse(cached.at);
  if (!Number.isFinite(age)) return false;
  // However often someone presses Recount, a count is good for a minute.
  if (age < RECOUNT_FLOOR_MS) return true;
  if (options.force) return false;
  return cached.signature === options.signature && age < options.ttlMs;
}

const inflight = new Map<string, Promise<Shared<unknown>>>();
const failedAt = new Map<string, number>();

export async function shared<T>(
  name: string,
  options: { signature?: string; ttlMs: number; force?: boolean },
  compute: () => Promise<T>,
): Promise<Shared<T>> {
  const key = `${SHARED_COUNT_PREFIX}${name}`;
  const signature = options.signature ?? "";
  const db = getSupabaseAdmin();
  const { data, error } = await withTimeout(db.from("app_settings").select("value").eq("key", key).maybeSingle(), READ_TIMEOUT_MS);
  if (error) throw error;
  const cached = (data?.value ?? null) as unknown as Shared<T> | null;
  if (cached && isReusable(cached, { ...options, signature }, Date.now())) return cached;

  const running = inflight.get(key) as Promise<Shared<T>> | undefined;
  if (running) return running;
  // A count that just failed is not retried at once: piling more counts onto
  // a struggling database is what turns slow into down.
  if (Date.now() - (failedAt.get(key) ?? 0) < FAILURE_COOLDOWN_MS) {
    if (cached) return { ...cached, stale: true };
    throw new DatabaseSlowError();
  }

  const work = (async () => {
    try {
      const value = await withTimeout(compute(), COUNT_TIMEOUT_MS);
      const next: Shared<T> = { value, at: new Date().toISOString(), signature };
      failedAt.delete(key);
      const { error: writeError } = await db
        .from("app_settings")
        .upsert({ key, value: next as unknown as Json, updated_at: next.at }, { onConflict: "key" });
      if (writeError) console.warn("[queue-snapshot] cache write failed", writeError.message);
      return next;
    } catch (err) {
      failedAt.set(key, Date.now());
      if (cached) return { ...cached, stale: true };
      throw err;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, work as Promise<Shared<unknown>>);
  return work;
}

// ── What the pages need ──

/** Counts the worker reported. Trusted only while it owns the campaign, or once it finished. */
export function workerCounts(record: AutopilotRecord | null): Shared<QueueCounts> | null {
  if (!record) return null;
  const active = (ACTIVE_AUTOPILOT_STATES as readonly string[]).includes(record.state);
  if (active && record.queueCounts) return { value: record.queueCounts, at: record.queueCounts.at ?? record.updatedAt ?? "", signature: "worker" };
  if (record.state === "complete" && record.totals) {
    return { value: normalizeCounts([record.totals]), at: record.completedAt ?? record.updatedAt ?? "", signature: "worker" };
  }
  return null;
}

export function normalizeCounts(rows: Array<Partial<Record<(typeof COUNT_KEYS)[number], unknown>>>): QueueCounts {
  const total = Object.fromEntries(COUNT_KEYS.map((key) => [key, 0])) as unknown as QueueCounts;
  for (const row of rows) for (const key of COUNT_KEYS) total[key] += Number(row[key] ?? 0);
  return total;
}

export async function getCampaignCounts(emailId: string, record: AutopilotRecord | null, options: { force?: boolean; emailStatus?: string | null } = {}) {
  if (!options.force) {
    const reported = workerCounts(record);
    if (reported) return reported;
  }
  // State, not heartbeat: a heartbeat every 15 s must not trigger a recount.
  const signature = `${record?.approvalId ?? "none"}:${record?.state ?? "none"}:${options.emailStatus ?? ""}`;
  return shared<QueueCounts>(`campaign:${emailId}`, { signature, ttlMs: 30 * 60_000, force: options.force }, async () => {
    const { data, error } = await getSupabaseAdmin().rpc("get_queue_campaign_summaries", { p_email_ids: [emailId], p_now: new Date().toISOString() });
    if (error) throw error;
    return normalizeCounts(data ?? []);
  });
}

export type ActiveQueue = { pendingDue: number; pendingHeld: number; processing: number };

export async function getActiveQueue(options: { force?: boolean } = {}) {
  return shared<ActiveQueue>("active", { ttlMs: 15 * 60_000, force: options.force }, async () => {
    const { data, error } = await getSupabaseAdmin().rpc("get_global_active_queue_summary", { p_now: new Date().toISOString() });
    if (error) throw error;
    const row = data?.[0];
    return { pendingDue: Number(row?.pending_due ?? 0), pendingHeld: Number(row?.pending_held ?? 0), processing: Number(row?.processing ?? 0) };
  });
}

export type AccountUsage = Awaited<ReturnType<typeof getMailerRuntimeLimits>>;

export async function getAccountUsage(options: { force?: boolean } = {}) {
  return shared<AccountUsage>("usage", { ttlMs: 15 * 60_000, force: options.force }, () => getMailerRuntimeLimits(null));
}

/** Members per list and status, for every list at once. Totals lag by up to 30 minutes unless a list action clears them. */
export async function getListCounts(): Promise<Map<string, { total: number; active: number }>> {
  const { value } = await shared<Array<[string, { total: number; active: number }]>>("list-counts", { ttlMs: 30 * 60_000 }, async () => {
    const db = getSupabaseAdmin();
    const { data: lists, error: listsError } = await db.from("lists").select("id");
    if (listsError) throw listsError;
    const { data, error } = await db.rpc("get_list_member_status_summaries", { p_list_ids: (lists ?? []).map((list) => list.id) });
    if (error) throw error;
    const counts = new Map<string, { total: number; active: number }>();
    for (const row of data ?? []) {
      const entry = counts.get(row.list_id) ?? { total: 0, active: 0 };
      entry.total += Number(row.member_count);
      if (row.status === "active") entry.active += Number(row.member_count);
      counts.set(row.list_id, entry);
    }
    return [...counts];
  });
  return new Map(value);
}

export async function forgetListCounts() {
  await getSupabaseAdmin().from("app_settings").delete().eq("key", `${SHARED_COUNT_PREFIX}list-counts`);
}

// Unlike getAutopilotRecord, a failed read throws: "no record" would otherwise
// be shown as "nobody is sending this" during a database outage.
export async function readAutopilotRecords(emailId?: string): Promise<AutopilotRecord[]> {
  const query = getSupabaseAdmin().from("app_settings").select("value");
  const { data, error } = await withTimeout(
    emailId ? query.eq("key", `send_autopilot:${emailId}`) : query.like("key", "send_autopilot:%"),
    READ_TIMEOUT_MS,
  );
  if (error) throw error;
  return (data ?? [])
    .map((row) => row.value as unknown as AutopilotRecord | null)
    .filter((record): record is AutopilotRecord => Boolean(record?.emailId && record.state));
}
