import { describe, expect, it } from "vitest";
import {
  ANALYTICS_METRICS,
  displayMetrics,
  mergeMetricError,
  mergeMetricValues,
  normalizeSnapshot,
  readProviderMetric,
  refreshPriority,
  snapshotTtlMs,
  staleMetrics,
} from "./analytics-core.mjs";

const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const SES = { at: iso(5 * MIN), series: 6, sent: 13444, delivered: 13020, opened: 9100, clicked: 3100, bounced: 300, complained: 2 };

function freshSnapshot(at) {
  let snapshot = normalizeSnapshot(null, "e1");
  for (const metric of ANALYTICS_METRICS) snapshot = mergeMetricValues(snapshot, metric, {}, at);
  return snapshot;
}

describe("analytics snapshots", () => {
  it("keeps the last good value when a metric fails", () => {
    const good = mergeMetricValues(null, "opened", { opened: 6626 }, iso(60 * MIN));
    const failed = mergeMetricError(good, "opened", "canceling statement due to statement timeout", iso(0));
    expect(failed.opened).toBe(6626);
    expect(failed.metricErrors.opened.message).toMatch(/timeout/);
    const recovered = mergeMetricValues(failed, "opened", { opened: 6700 }, iso(0));
    expect(recovered.opened).toBe(6700);
    expect(recovered.metricErrors.opened).toBeUndefined();
  });

  it("refreshes live sends often and old campaigns rarely", () => {
    expect(snapshotTtlMs({ status: "sending", createdAt: iso(90 * DAY) }, null, NOW)).toBe(5 * MIN);
    expect(snapshotTtlMs({ status: "sent", createdAt: iso(DAY) }, null, NOW)).toBe(30 * MIN);
    expect(snapshotTtlMs({ status: "sent", createdAt: iso(10 * DAY) }, null, NOW)).toBe(12 * 60 * MIN);
    expect(snapshotTtlMs({ status: "sent", createdAt: iso(90 * DAY) }, null, NOW)).toBe(7 * DAY);
  });

  it("only refreshes metrics past their window, and backs off after a failure", () => {
    const old = { status: "sent", createdAt: iso(90 * DAY) };
    expect(staleMetrics(old, null, NOW)).toEqual(ANALYTICS_METRICS);
    expect(staleMetrics(old, freshSnapshot(iso(DAY)), NOW)).toEqual([]);
    const recent = { status: "sent", createdAt: iso(DAY) };
    const failedJustNow = mergeMetricError(freshSnapshot(iso(60 * MIN)), "opened", "timeout", iso(MIN));
    expect(staleMetrics(recent, failedJustNow, NOW)).not.toContain("opened");
    const failedAWhileAgo = mergeMetricError(freshSnapshot(iso(60 * MIN)), "opened", "timeout", iso(20 * MIN));
    expect(staleMetrics(recent, failedAWhileAgo, NOW)).toContain("opened");
  });

  it("does not query delivered/opened/clicked when SES CloudWatch covers them", () => {
    const campaign = { status: "sent", createdAt: iso(DAY) };
    expect(staleMetrics(campaign, null, NOW, SES)).toEqual(["queue", "bounced", "complained"]);
    expect(staleMetrics(campaign, null, NOW, { ...SES, error: "AccessDenied" })).toEqual(ANALYTICS_METRICS);
  });

  it("refreshes live sends first, then never-measured rows", () => {
    const live = refreshPriority({ status: "sending" }, null);
    const never = refreshPriority({ status: "sent" }, null);
    const measured = refreshPriority({ status: "sent" }, freshSnapshot(iso(DAY)));
    expect(live).toBeLessThan(never);
    expect(never).toBeLessThan(measured);
  });
});

describe("row display", () => {
  it("prefers SES totals for delivered/opens/clicks and database uniques for the rest", () => {
    const db = mergeMetricValues(mergeMetricValues(null, "queue", { sent: 13444, pending: 0, failed: 1 }), "bounced", { bounced: 280 });
    const shown = displayMetrics({ ...db, opened: 0, delivered: 0 }, SES);
    expect(shown.accepted).toEqual({ value: 13444, source: "db", unique: true });
    expect(shown.delivered).toEqual({ value: 13020, source: "ses", unique: true });
    expect(shown.opened).toEqual({ value: 9100, source: "ses", unique: false });
    expect(shown.bounced).toEqual({ value: 280, source: "db", unique: true });
    expect(shown.complained).toEqual({ value: 2, source: "ses", unique: true });
  });

  it("falls back to the database when SES stats are missing or failed", () => {
    const db = mergeMetricValues(null, "opened", { opened: 6626 });
    expect(displayMetrics(db, null).opened).toEqual({ value: 6626, source: "db", unique: true });
    expect(displayMetrics(db, { ...SES, error: "AccessDenied" }).opened.source).toBe("db");
    expect(displayMetrics(null, null).opened.value).toBeNull();
  });
});

describe("provider metric reads", () => {
  it("returns unique recipients", async () => {
    const rpc = async () => ({ data: [{ unique_recipients: 42, latest_event_at: iso(0) }], error: null });
    await expect(readProviderMetric(rpc, "e1", "opened")).resolves.toMatchObject({ values: { opened: 42 } });
  });

  it("surfaces errors with their code instead of guessing", async () => {
    const rpc = async () => ({ data: null, error: { code: "57014", message: "canceling statement due to statement timeout" } });
    await expect(readProviderMetric(rpc, "e1", "opened")).rejects.toMatchObject({ code: "57014" });
  });
});
