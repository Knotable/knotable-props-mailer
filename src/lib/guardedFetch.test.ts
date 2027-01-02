import { describe, expect, it, vi } from "vitest";
import { COOL_OFF_MS, TRIP_AFTER, createGuardedFetch } from "./guardedFetch";

const URL_ = "https://x.supabase.co/rest/v1/mail_queue";
const reply = (status: number) => async () => new Response("{}", { status });

describe("guarded fetch", () => {
  it("answers 504 (which supabase-js does not retry) instead of hanging", async () => {
    const hang = ((_: unknown, init?: RequestInit) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
    const response = await createGuardedFetch(hang, { deadlineMs: 10 })(URL_);
    expect(response.status).toBe(504);
  });

  it("stops calling after repeated overload, then lets one call test the water", async () => {
    let clock = 0;
    let status = 522;
    const inner = vi.fn(async () => reply(status)());
    const guarded = createGuardedFetch(inner as unknown as typeof fetch, { now: () => clock });
    for (let i = 0; i < TRIP_AFTER; i += 1) await guarded(URL_);
    for (let i = 0; i < 100; i += 1) expect((await guarded(URL_)).status).toBe(504);
    expect(inner).toHaveBeenCalledTimes(TRIP_AFTER);

    clock += COOL_OFF_MS;
    await Promise.all([guarded(URL_), guarded(URL_), guarded(URL_)]);
    expect(inner).toHaveBeenCalledTimes(TRIP_AFTER + 1);

    clock += COOL_OFF_MS;
    status = 200;
    expect((await guarded(URL_)).status).toBe(200);
    await Promise.all([guarded(URL_), guarded(URL_)]);
    expect(inner).toHaveBeenCalledTimes(TRIP_AFTER + 4);
  });

  it("ignores ordinary errors, caller aborts and storage", async () => {
    const inner = vi.fn(reply(500));
    const guarded = createGuardedFetch(inner as unknown as typeof fetch);
    for (let i = 0; i < TRIP_AFTER * 2; i += 1) expect((await guarded(URL_)).status).toBe(500);
    const storage = vi.fn(reply(504));
    const files = createGuardedFetch(storage as unknown as typeof fetch);
    for (let i = 0; i < TRIP_AFTER * 2; i += 1) await files("https://x.supabase.co/storage/v1/object/a");
    expect(storage).toHaveBeenCalledTimes(TRIP_AFTER * 2);
  });
});
