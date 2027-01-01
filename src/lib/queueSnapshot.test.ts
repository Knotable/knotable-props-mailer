import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AutopilotRecord } from "./sendAutopilot";

const store = new Map<string, unknown>();
let summaryCalls = 0;
let summaryError: { message: string } | null = null;
const client = {
  from: () => ({
    select: () => ({ eq: (_: string, key: string) => ({ maybeSingle: async () => ({ data: store.has(key) ? { value: store.get(key) } : null, error: null }) }) }),
    upsert: async (row: { key: string; value: unknown }) => {
      store.set(row.key, row.value);
      return { error: null };
    },
  }),
  rpc: async () => {
    summaryCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 1));
    return summaryError ? { data: null, error: summaryError } : { data: [{ pending_held: 5, succeeded: 3, total: 8 }], error: null };
  },
};
vi.mock("@/lib/supabaseAdmin", () => ({ getSupabaseAdmin: () => client }));

import { nextPollMs } from "./monitorPolling";
import { getCampaignCounts, isReusable, withTimeout, workerCounts } from "./queueSnapshot";

const record = (patch: Partial<AutopilotRecord>) => ({ emailId: "e", approvalId: "a", approvedAt: "", state: "running", ...patch }) as AutopilotRecord;
const counts = { pending_due: 0, pending_held: 9, processing: 0, succeeded: 1, failed: 0, dead: 0, canceled: 0, total: 10 };

beforeEach(() => {
  store.clear();
  summaryCalls = 0;
  summaryError = null;
});

describe("queue snapshot", () => {
  it("never counts the queue while the worker reports its own numbers", async () => {
    const result = await getCampaignCounts("w", record({ queueCounts: counts }));
    expect(result.value.pending_held).toBe(9);
    expect(summaryCalls).toBe(0);
  });

  it("does not trust worker numbers after the campaign was paused or edited", () => {
    expect(workerCounts(record({ state: "paused", queueCounts: counts }))).toBeNull();
    expect(workerCounts(record({ state: "complete", totals: { succeeded: 4, total: 4 } }))?.value.succeeded).toBe(4);
  });

  it("counts once however many polls and heartbeats follow", async () => {
    await Promise.all([getCampaignCounts("p", record({})), getCampaignCounts("p", record({}))]);
    for (let poll = 0; poll < 50; poll += 1) await getCampaignCounts("p", record({ heartbeatAt: String(poll), updatedAt: String(poll) }));
    expect(summaryCalls).toBe(1);
  });

  it("recounts when the state changes, but at most once a minute", () => {
    const at = new Date(0).toISOString();
    const cached = { value: 1, at, signature: "x" };
    expect(isReusable(cached, { signature: "y", ttlMs: 1e9, force: true }, 59_000)).toBe(true);
    expect(isReusable(cached, { signature: "y", ttlMs: 1e9 }, 61_000)).toBe(false);
    expect(isReusable(cached, { signature: "x", ttlMs: 1e9 }, 61_000)).toBe(true);
    expect(isReusable(cached, { signature: "x", ttlMs: 1e9, force: true }, 61_000)).toBe(false);
  });

  it("shows the last good numbers and holds off after a failed count", async () => {
    store.set("monitor_cache:campaign:f", { value: counts, at: new Date(0).toISOString(), signature: "old" });
    summaryError = { message: "canceling statement due to statement timeout" };
    for (let poll = 0; poll < 5; poll += 1) {
      const result = await getCampaignCounts("f", record({}));
      expect(result).toMatchObject({ stale: true, value: { succeeded: 1 } });
    }
    expect(summaryCalls).toBe(1);
  });

  it("gives up on a database that does not answer", async () => {
    await expect(withTimeout(new Promise(() => {}), 5)).rejects.toThrow(/not responding/);
  });
});

describe("monitor polling", () => {
  it("follows the campaign, stops when nothing is sending, and backs off on errors", () => {
    expect(nextPollMs("running", 0)).toBe(15_000);
    expect(nextPollMs("waiting_quota", 0)).toBe(60_000);
    for (const state of ["complete", "paused", "blocked", "canceled", null]) expect(nextPollMs(state, 0)).toBeNull();
    expect([1, 2, 3, 4, 5, 9].map((failures) => nextPollMs("running", failures))).toEqual([30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
  });
});
