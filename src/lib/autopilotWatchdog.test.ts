import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/authEmail", () => ({ authEmailFrom: vi.fn() }));
vi.mock("@/lib/emailProvider", () => ({ sendEmail: vi.fn() }));
vi.mock("@/lib/supabaseAdmin", () => ({ getSupabaseAdmin: vi.fn() }));
import { findStalls } from "./autopilotWatchdog";
import type { AutopilotRecord } from "./sendAutopilot";

const now = Date.parse("2026-12-09T16:00:00Z");
const rec = (p: Partial<AutopilotRecord>): AutopilotRecord => ({ emailId: "e", approvalId: "a", approvedAt: "2026-12-09T15:59:00Z", state: "approved", ...p });

describe("findStalls", () => {
  it("flags the 2026-12-09 case: approved 3h ago, never picked up", () => {
    const s = findStalls([rec({ approvedAt: "2026-12-09T13:00:00Z", heartbeatAt: null })], now);
    expect(s).toHaveLength(1);
    expect(s[0].idleMs).toBe(3 * 3600_000);
  });
  it("ignores fresh approvals, live heartbeats, future schedules and paused sends", () => {
    expect(findStalls([
      rec({}),
      rec({ state: "running", approvedAt: "2026-12-09T10:00:00Z", heartbeatAt: "2026-12-09T15:58:00Z" }),
      rec({ approvedAt: "2026-12-09T10:00:00Z", startAt: "2026-12-10T10:00:00Z" }),
      rec({ state: "paused", approvedAt: "2026-12-09T10:00:00Z" }),
      rec({ state: "waiting_quota", approvedAt: "2026-12-09T10:00:00Z" }),
    ], now)).toEqual([]);
  });
  it("flags a running send whose heartbeat went stale", () => {
    expect(findStalls([rec({ state: "running", approvedAt: "2026-12-09T10:00:00Z", heartbeatAt: "2026-12-09T15:45:00Z", updatedAt: "2026-12-09T15:45:00Z" })], now)).toHaveLength(1);
  });
});
