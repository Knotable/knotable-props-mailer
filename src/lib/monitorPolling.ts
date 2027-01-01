// How long the Monitor page waits before asking again. null = stop asking.
const LIVE_STATES = new Set(["preparing", "approved", "running", "waiting_reconcile", "waiting_retry"]);
const WAITING_STATES = new Set(["waiting", "waiting_quota", "waiting_window", "waiting_campaign"]);
const MAX_BACKOFF_MS = 5 * 60_000;

export function nextPollMs(state: string | null, failures: number): number | null {
  if (failures > 0) return Math.min(MAX_BACKOFF_MS, 30_000 * 2 ** (failures - 1));
  if (!state) return null;
  if (LIVE_STATES.has(state)) return 15_000;
  if (WAITING_STATES.has(state)) return 60_000;
  return null;
}
