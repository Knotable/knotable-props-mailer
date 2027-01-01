"use client";

import Link from "next/link";
import { AlertTriangle, Clock3, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  CAMPAIGN_ANALYTICS_METRICS,
  metricRate,
  type CampaignAnalyticsMetric,
  type CampaignAnalyticsSnapshot,
  type SesCampaignStats,
} from "@/lib/lazyAnalytics";
import {
  ACTIVE_STATUSES,
  SES_COVERED_METRICS,
  displayMetrics,
  refreshPriority,
  staleMetrics,
  usableSesStats,
} from "../../../../../scripts/lib/analytics-core.mjs";

export type CampaignAnalyticsSeed = {
  emailId: string;
  subject: string;
  status: string;
  createdAt: string | null;
  /** Server-persisted database snapshot, or null if never measured. */
  snapshot: CampaignAnalyticsSnapshot | null;
  /** SES CloudWatch totals written by the worker, if any. */
  sesStats: SesCampaignStats | null;
};

type Job = { emailId: string; metrics: CampaignAnalyticsMetric[] };
type MetricResponse = { snapshot?: CampaignAnalyticsSnapshot };
type Figure = { value: number | null; source: "ses" | "db" | null; unique: boolean };
type RowState = {
  snapshot: CampaignAnalyticsSnapshot | null;
  sesStats: SesCampaignStats | null;
  loadingMetric: CampaignAnalyticsMetric | null;
  queued: boolean;
};

const TEST_SEND_THRESHOLD = 10;
const METRIC_LABELS: Record<CampaignAnalyticsMetric, string> = {
  queue: "queue",
  delivered: "delivered",
  opened: "opens",
  clicked: "clicks",
  bounced: "bounces",
  complained: "complaints",
};

function formatMetric(value: number | null | undefined) {
  return value === null || value === undefined ? "—" : value.toLocaleString();
}

function formatAge(timestamp: string | null | undefined, now: number) {
  if (!timestamp) return "never";
  const minutes = Math.max(0, Math.floor((now - new Date(timestamp).getTime()) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function formatDate(timestamp: string | null) {
  if (!timestamp) return null;
  return new Date(timestamp).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function acceptedCount(snapshot: CampaignAnalyticsSnapshot | null, sesStats: SesCampaignStats | null) {
  return displayMetrics(snapshot, sesStats).accepted.value;
}

function isTestSend(campaign: CampaignAnalyticsSeed, snapshot: CampaignAnalyticsSnapshot | null) {
  if (ACTIVE_STATUSES.has(campaign.status)) return false;
  const accepted = acceptedCount(snapshot, campaign.sesStats);
  return accepted !== null && accepted < TEST_SEND_THRESHOLD;
}

/** Rate only for unique counts: SES opens/clicks are totals and can exceed 100%. */
function rateOf(figure: Figure, base: number | null) {
  return figure.unique ? metricRate(figure.value, base) : null;
}

export function CampaignAnalyticsList({ campaigns }: { campaigns: CampaignAnalyticsSeed[] }) {
  const [snapshots, setSnapshots] = useState<Record<string, CampaignAnalyticsSnapshot | null>>(() =>
    Object.fromEntries(campaigns.map((campaign) => [campaign.emailId, campaign.snapshot])),
  );
  const [queue, setQueue] = useState<Job[]>([]);
  const [active, setActive] = useState<{ emailId: string; metric: CampaignAnalyticsMetric } | null>(null);
  const [showTests, setShowTests] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const snapshotsRef = useRef(snapshots);
  const busyRef = useRef(false);
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    snapshotsRef.current = snapshots;
  }, [snapshots]);

  useEffect(
    () => () => {
      controllerRef.current?.abort();
      busyRef.current = false;
    },
    [],
  );

  // Queue every campaign whose saved numbers are older than its freshness
  // window (minutes for live sends, days for last month's campaigns).
  const enqueueStale = useCallback(() => {
    const at = Date.now();
    setQueue((current) => {
      const queued = new Set(current.map((job) => job.emailId));
      const jobs = campaigns
        .filter((campaign) => !queued.has(campaign.emailId))
        .map((campaign) => {
          const snapshot = snapshotsRef.current[campaign.emailId];
          return {
            emailId: campaign.emailId,
            metrics: staleMetrics(campaign, snapshot, at, campaign.sesStats) as CampaignAnalyticsMetric[],
            priority: refreshPriority(campaign, snapshot),
          };
        })
        .filter((job) => job.metrics.length > 0)
        .sort((left, right) => left.priority - right.priority)
        .map(({ emailId, metrics }) => ({ emailId, metrics }));
      return jobs.length ? [...current, ...jobs] : current;
    });
  }, [campaigns]);

  useEffect(() => {
    enqueueStale();
    const timer = window.setInterval(() => {
      // A tab left open overnight must not keep refreshing analytics.
      if (document.hidden) return;
      setNow(Date.now());
      enqueueStale();
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [enqueueStale]);

  useEffect(() => {
    if (busyRef.current || queue.length === 0) return;
    // Deliberately no per-run cleanup: appending to the queue must not restart
    // the campaign that is already refreshing. Unmount aborts it (above).
    const job = queue[0];
    busyRef.current = true;
    const controller = new AbortController();
    controllerRef.current = controller;

    const run = async () => {
      for (const metric of job.metrics) {
        if (controller.signal.aborted) return;
        setActive({ emailId: job.emailId, metric });
        try {
          const response = await fetch(
            `/api/email/analytics/${encodeURIComponent(job.emailId)}?metric=${metric}`,
            { cache: "no-store", signal: controller.signal },
          );
          const payload = (await response.json().catch(() => ({}))) as MetricResponse;
          const snapshot = payload.snapshot;
          if (snapshot) setSnapshots((current) => ({ ...current, [job.emailId]: snapshot }));
          // A failed metric is recorded server-side; carry on with the others.
        } catch {
          if (controller.signal.aborted) return;
        }
      }
    };

    void run().finally(() => {
      if (controller.signal.aborted) return;
      busyRef.current = false;
      controllerRef.current = null;
      setActive(null);
      setNow(Date.now());
      setQueue((current) => current.filter((queued) => queued !== job));
    });
  }, [queue]);

  const requestRefresh = (campaign: CampaignAnalyticsSeed) => {
    if (active?.emailId === campaign.emailId) return;
    const skip = usableSesStats(campaign.sesStats) ? new Set<string>(SES_COVERED_METRICS) : new Set<string>();
    const job = { emailId: campaign.emailId, metrics: CAMPAIGN_ANALYTICS_METRICS.filter((metric) => !skip.has(metric)) };
    setQueue((current) => {
      const [head, ...rest] = current;
      // Keep the in-flight job at the head so its effect is not restarted.
      if (head && active?.emailId === head.emailId) {
        return [head, job, ...rest.filter((queued) => queued.emailId !== campaign.emailId)];
      }
      return [job, ...current.filter((queued) => queued.emailId !== campaign.emailId)];
    });
  };

  if (campaigns.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-slate-300 p-6 text-sm text-slate-500">
        No campaigns sent yet.
      </div>
    );
  }

  const testCount = campaigns.filter((campaign) => isTestSend(campaign, snapshots[campaign.emailId])).length;
  const visible = showTests
    ? campaigns
    : campaigns.filter((campaign) => !isTestSend(campaign, snapshots[campaign.emailId]));
  const queuedIds = new Set(queue.map((job) => job.emailId));
  const rowState = (campaign: CampaignAnalyticsSeed): RowState => ({
    snapshot: snapshots[campaign.emailId] ?? null,
    sesStats: campaign.sesStats,
    loadingMetric: active?.emailId === campaign.emailId ? active.metric : null,
    queued: queuedIds.has(campaign.emailId) && active?.emailId !== campaign.emailId,
  });

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-xs text-blue-800">
        <p className="max-w-3xl">
          Numbers are saved on the server and show instantly on any device. Delivered, opens and clicks for recent
          campaigns come from SES (<span className="font-semibold">SES</span> tag; opens and clicks there are totals,
          not unique people). Live sends refresh every 5 minutes, older campaigns less often;{" "}
          <strong>Update now</strong> refreshes a row immediately.
          {queue.length > 0 ? ` ${queue.length} campaign${queue.length === 1 ? "" : "s"} refreshing…` : null}
        </p>
        {testCount > 0 && (
          <button
            type="button"
            onClick={() => setShowTests((value) => !value)}
            className="shrink-0 rounded-md border border-blue-200 bg-white px-2 py-1 font-medium text-blue-800 hover:bg-blue-100"
          >
            {showTests ? "Hide" : "Show"} {testCount} test send{testCount === 1 ? "" : "s"}
          </button>
        )}
      </div>

      <div className="space-y-3 md:hidden">
        {visible.map((campaign) => {
          const row = rowState(campaign);
          const shown = displayMetrics(row.snapshot, row.sesStats);
          const base = shown.delivered.value ?? shown.accepted.value;
          return (
            <article key={campaign.emailId} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <Link href={`/email/sends/${campaign.emailId}`} className="break-words text-sm font-semibold text-slate-900 hover:text-blue-700 hover:underline">
                    {campaign.subject || "Untitled campaign"}
                  </Link>
                  <p className="mt-1 truncate text-xs text-slate-500">
                    {[formatDate(campaign.createdAt), row.snapshot?.listName].filter(Boolean).join(" · ") || "List pending"}
                  </p>
                </div>
                <StatusBadge status={campaign.status} />
              </div>
              <div className="mt-4 grid grid-cols-3 gap-2">
                <MiniMetric label="accepted" figure={shown.accepted} tone="green" />
                <MiniMetric label="delivered" figure={shown.delivered} tone="green" />
                <MiniMetric label="opened" figure={shown.opened} tone="blue" />
                <MiniMetric label="clicked" figure={shown.clicked} tone="blue" />
                <MiniMetric label="bounced" figure={shown.bounced} tone="amber" />
                <MiniMetric label="pending" figure={{ value: shown.pending, source: "db", unique: true }} tone="amber" />
              </div>
              <div className="mt-3 flex flex-wrap gap-2 text-xs">
                <RatePill label="open" value={rateOf(shown.opened, base)} />
                <RatePill label="click" value={rateOf(shown.clicked, base)} />
                <RatePill label="bounce" value={rateOf(shown.bounced, shown.accepted.value)} />
              </div>
              <RefreshControl row={row} now={now} onRefresh={() => requestRefresh(campaign)} />
            </article>
          );
        })}
      </div>

      <div className="hidden overflow-x-auto rounded-xl border border-slate-200 md:block">
        <table className="w-full min-w-[960px] text-sm">
          <thead className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            <tr className="whitespace-nowrap">
              <th className="px-4 py-3">Campaign</th>
              <th className="px-3 py-3 text-right" title="Recipients SES accepted for delivery">Accepted</th>
              <th className="px-3 py-3 text-right" title="SES delivery confirmations">Delivered</th>
              <th className="px-3 py-3 text-right" title="Unique openers (rate of delivered), or SES total opens">Opens</th>
              <th className="px-3 py-3 text-right" title="Unique clickers (rate of delivered), or SES total clicks">Clicks</th>
              <th className="px-3 py-3 text-right">Bounces</th>
              <th className="px-3 py-3 text-right">Complaints</th>
              <th className="px-3 py-3 text-right" title="Recipients still pending / permanently failed">Pending / Failed</th>
              <th className="px-4 py-3">Updated</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {visible.map((campaign) => {
              const row = rowState(campaign);
              const snapshot = row.snapshot;
              const shown = displayMetrics(snapshot, row.sesStats);
              const base = shown.delivered.value ?? shown.accepted.value;
              const errors = snapshot?.metricErrors ?? {};
              return (
                <tr key={campaign.emailId} className="bg-white align-top hover:bg-slate-50">
                  <td className="px-4 py-3">
                    <div className="max-w-[22rem]">
                      <Link
                        href={`/email/sends/${campaign.emailId}`}
                        title={campaign.subject}
                        className="block truncate font-medium text-slate-800 hover:text-blue-700 hover:underline"
                      >
                        {campaign.subject || <span className="italic text-slate-400">untitled</span>}
                      </Link>
                      <div className="mt-0.5 flex items-center gap-2 text-xs text-slate-500">
                        <StatusBadge status={campaign.status} compact />
                        <span className="whitespace-nowrap">{formatDate(campaign.createdAt)}</span>
                        {snapshot?.listName && <span className="truncate" title={snapshot.listName}>· {snapshot.listName}</span>}
                      </div>
                    </div>
                  </td>
                  <NumberCell figure={shown.accepted} error={errors.queue} />
                  <NumberCell figure={shown.delivered} error={shown.delivered.source === "db" ? errors.delivered : undefined} />
                  <NumberCell figure={shown.opened} rate={rateOf(shown.opened, base)} error={shown.opened.source === "db" ? errors.opened : undefined} />
                  <NumberCell figure={shown.clicked} rate={rateOf(shown.clicked, base)} error={shown.clicked.source === "db" ? errors.clicked : undefined} />
                  <NumberCell figure={shown.bounced} rate={rateOf(shown.bounced, shown.accepted.value)} error={errors.bounced} />
                  <NumberCell figure={shown.complained} error={errors.complained} />
                  <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums text-slate-600">
                    {formatMetric(shown.pending)} / {formatMetric(shown.failed)}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3">
                    <RefreshControl row={row} now={now} onRefresh={() => requestRefresh(campaign)} compact />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

function NumberCell({ figure, rate, error }: { figure: Figure; rate?: number | null; error?: { message: string } }) {
  const title = [
    figure.source === "ses" ? `SES CloudWatch ${figure.unique ? "count" : "total (includes repeats)"}` : null,
    error ? `Last refresh failed: ${error.message}` : null,
  ].filter(Boolean).join("\n");
  return (
    <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums text-slate-700" title={title || undefined}>
      <span className="inline-flex items-center gap-1">
        {error && <AlertTriangle className="size-3 text-amber-500" aria-label="Last refresh failed" />}
        {formatMetric(figure.value)}
      </span>
      {figure.source === "ses" && !figure.unique ? (
        <div className="text-[10px] font-semibold uppercase tracking-wide text-violet-500">SES total</div>
      ) : rate !== undefined && rate !== null ? (
        <div className="text-[11px] text-slate-400">{rate}%</div>
      ) : figure.source === "ses" ? (
        <div className="text-[10px] font-semibold uppercase tracking-wide text-violet-500">SES</div>
      ) : null}
    </td>
  );
}

function RefreshControl({ row, now, onRefresh, compact = false }: { row: RowState; now: number; onRefresh: () => void; compact?: boolean }) {
  const loading = row.loadingMetric !== null;
  const failed = Object.keys(row.snapshot?.metricErrors ?? {}) as CampaignAnalyticsMetric[];
  const updated = compact ? "" : "Updated ";
  const age = formatAge(row.snapshot?.refreshedAt, now);
  const label = loading
    ? `Loading ${METRIC_LABELS[row.loadingMetric!]}…`
    : row.queued
      ? row.snapshot?.refreshedAt ? `${updated}${age} · queued` : "Queued"
      : row.snapshot?.refreshedAt ? `${updated}${age}` : "Not measured yet";
  const ses = usableSesStats(row.sesStats);
  return (
    <div className={`${compact ? "space-y-1" : "mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3"} text-xs`} aria-live="polite">
      <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap text-slate-500">
        {loading ? <RefreshCw className="size-3.5 shrink-0 animate-spin text-blue-600" /> : <Clock3 className="size-3.5 shrink-0" />}
        <span>{label}</span>
      </span>
      {ses?.at && <span className="block whitespace-nowrap text-violet-600">SES {formatAge(ses.at, now)}</span>}
      {failed.length > 0 && !loading && (
        <span
          className="block whitespace-nowrap text-amber-700"
          title={failed.map((metric) => `${METRIC_LABELS[metric]}: ${row.snapshot?.metricErrors[metric]?.message}`).join("\n")}
        >
          {failed.map((metric) => METRIC_LABELS[metric]).join(", ")} failed; last value kept
        </span>
      )}
      <button type="button" onClick={onRefresh} disabled={loading} className="shrink-0 rounded-md border border-slate-200 bg-white px-2 py-1 font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50">
        Update now
      </button>
    </div>
  );
}

function MiniMetric({ label, figure, tone }: { label: string; figure: Figure; tone: "green" | "blue" | "amber" | "red" }) {
  const toneClasses = { green: "text-emerald-700", blue: "text-blue-700", amber: "text-amber-700", red: "text-red-700" };
  return (
    <div className="rounded-lg border border-slate-100 bg-slate-50 px-2 py-2">
      <p className={`text-base font-semibold tabular-nums ${toneClasses[tone]}`}>{formatMetric(figure.value)}</p>
      <p className="text-[11px] uppercase tracking-wide text-slate-400">
        {label}
        {figure.source === "ses" && !figure.unique ? " · SES total" : ""}
      </p>
    </div>
  );
}

function RatePill({ label, value }: { label: string; value: number | null }) {
  return <span className="rounded-full border border-slate-200 bg-slate-50 px-2 py-1 font-medium text-slate-600">{label} {value === null ? "—" : `${value}%`}</span>;
}

function StatusBadge({ status, compact = false }: { status: string; compact?: boolean }) {
  const statusClass = status === "sent" ? "bg-emerald-50 text-emerald-700" : status === "queued" || status === "sending" ? "bg-blue-50 text-blue-700" : status === "failed" ? "bg-red-50 text-red-700" : "bg-slate-100 text-slate-600";
  return <span className={`shrink-0 rounded-full font-semibold uppercase tracking-wide ${compact ? "px-1.5 py-0.5 text-[10px]" : "px-2 py-1 text-[11px]"} ${statusClass}`}>{status}</span>;
}
