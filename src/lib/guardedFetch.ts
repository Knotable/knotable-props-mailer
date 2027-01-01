// Every server-side call to Supabase goes through this. Without it, a request
// to a struggling database hangs for 90-300 s, and a few hundred hung requests
// are what keep it down (2027-01-01: 2,912 function timeouts in a day).
//
//  - Nothing waits longer than 12 s. Supabase itself cancels any API statement
//    at 8 s, so a longer wait can only be an overloaded database.
//  - After 3 such failures in a row, calls are refused at once for 30 s, then
//    a single call tries again. The database gets room to recover.
export const DEADLINE_MS = 12_000;
export const TRIP_AFTER = 3;
export const COOL_OFF_MS = 30_000;

// Gateway answers that mean "the database did not respond", not "bad request".
const OVERLOADED = new Set([502, 503, 504, 520, 521, 522, 523, 524, 544]);

// 504, not 503: supabase-js silently retries a 503 three times (and honors
// Retry-After), which turned one refused call into a 90 s wait.
const unavailable = () =>
  new Response(JSON.stringify({ code: "DB_BUSY", message: "The database is not responding; holding off for a few seconds." }), {
    status: 504,
    headers: { "content-type": "application/json" },
  });

export function createGuardedFetch(
  doFetch: typeof fetch = (...args) => fetch(...args),
  { deadlineMs = DEADLINE_MS, now = Date.now }: { deadlineMs?: number; now?: () => number } = {},
): typeof fetch {
  let failures = 0;
  let closedUntil = 0;
  let probing = false;

  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    // File uploads can legitimately take long and do not touch the queue.
    if (url.includes("/storage/v1/")) return doFetch(input, init);

    const tripped = failures >= TRIP_AFTER;
    if (tripped && (now() < closedUntil || probing)) return unavailable();
    if (tripped) probing = true;

    const deadline = AbortSignal.timeout(deadlineMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    let overloaded = false;
    try {
      const response = await doFetch(input, { ...init, signal });
      overloaded = OVERLOADED.has(response.status);
      return response;
    } catch (error) {
      // The caller giving up says nothing about the database.
      if (init?.signal?.aborted) throw error;
      overloaded = true;
      if (deadline.aborted) return unavailable();
      throw error;
    } finally {
      if (tripped) probing = false;
      if (overloaded) {
        failures += 1;
        if (failures >= TRIP_AFTER) closedUntil = now() + COOL_OFF_MS;
      } else if (!init?.signal?.aborted) {
        failures = 0;
      }
    }
  };
}

export const guardedFetch = createGuardedFetch();
