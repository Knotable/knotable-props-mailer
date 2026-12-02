#!/usr/bin/env node
// Keeps the Analytics page warm without a browser: refreshes the saved
// per-campaign database snapshots (app_settings `analytics_snapshot:<id>`) that
// are past their freshness window, most urgent first, within a time budget.
// Same RPCs and rules as the app (scripts/lib/analytics-core.mjs). SES
// CloudWatch totals (`ses_stats:<id>`) are the worker's job, not this script's.
// Dependency-free so the scheduled workflow does not need `npm ci`.
import {
  SES_STATS_KEY_PREFIX,
  analyticsSnapshotKey,
  mergeMetricError,
  mergeMetricValues,
  normalizeSnapshot,
  readProviderMetric,
  readQueueMetric,
  refreshPriority,
  staleMetrics,
} from "./lib/analytics-core.mjs";

const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/+$/, "");
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
const arg = (name, fallback) => Number(process.argv.find((value) => value.startsWith(`--${name}=`))?.split("=")[1] ?? fallback);
const budgetSeconds = arg("budget-seconds", 240);
const limit = arg("limit", 50);

if (!url || !key) {
  console.log("Supabase credentials are not configured; nothing to refresh.");
  process.exit(0);
}

const headers = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };

async function rest(path, init = {}) {
  const response = await fetch(`${url}/rest/v1/${path}`, { ...init, headers: { ...headers, ...init.headers } });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { message: text };
  }
  if (!response.ok) return { data: null, error: { code: body?.code ?? String(response.status), message: body?.message ?? text } };
  return { data: body, error: null };
}

const rpc = (fn, args) => rest(`rpc/${fn}`, { method: "POST", body: JSON.stringify(args) });

async function must(result, what) {
  const { data, error } = await result;
  if (error) throw new Error(`${what}: ${error.message} (${error.code})`);
  return data;
}

async function listName(listIds) {
  if (!listIds.length) return null;
  const lists = await must(rest(`lists?select=id,name&id=in.(${listIds.join(",")})`), "list lookup");
  const names = new Map(lists.map((list) => [list.id, list.name]));
  return listIds.map((id) => names.get(id) ?? "Unknown list").join(", ");
}

async function save(emailId, snapshot) {
  await must(
    rest("app_settings?on_conflict=key", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ key: analyticsSnapshotKey(emailId), value: snapshot, updated_at: new Date().toISOString() }),
    }),
    "snapshot save",
  );
}

const deadline = Date.now() + budgetSeconds * 1_000;
const emails = await must(
  rest(`emails?select=id,status,created_at&status=neq.draft&order=created_at.desc&limit=${limit}`),
  "campaign lookup",
);
const keys = emails.flatMap((email) => [analyticsSnapshotKey(email.id), `${SES_STATS_KEY_PREFIX}${email.id}`]);
const stored = keys.length
  ? await must(rest(`app_settings?select=key,value&key=in.(${keys.map((k) => `"${k}"`).join(",")})`), "snapshot lookup")
  : [];
const values = new Map(stored.map((row) => [row.key, row.value]));

const now = Date.now();
const jobs = emails
  .map((email) => {
    const campaign = { status: email.status, createdAt: email.created_at };
    const snapshot = normalizeSnapshot(values.get(analyticsSnapshotKey(email.id)), email.id);
    const sesStats = values.get(`${SES_STATS_KEY_PREFIX}${email.id}`) ?? null;
    return {
      email,
      snapshot,
      metrics: staleMetrics(campaign, snapshot, now, sesStats),
      priority: refreshPriority(campaign, snapshot),
    };
  })
  .filter((job) => job.metrics.length)
  .sort((left, right) => left.priority - right.priority);

console.log(`${jobs.length} of ${emails.length} campaigns need a refresh.`);
let refreshed = 0;
let failures = 0;
for (const job of jobs) {
  if (Date.now() > deadline) break;
  let snapshot = job.snapshot;
  for (const metric of job.metrics) {
    if (Date.now() > deadline) break;
    try {
      if (metric === "queue") {
        const { values: queue, listIds } = await readQueueMetric(rpc, job.email.id);
        snapshot = mergeMetricValues(snapshot, metric, { ...queue, listName: await listName(listIds) });
      } else {
        snapshot = mergeMetricValues(snapshot, metric, (await readProviderMetric(rpc, job.email.id, metric)).values);
      }
    } catch (error) {
      failures += 1;
      console.warn(`  ${job.email.id} ${metric} failed: ${error.message}`);
      snapshot = mergeMetricError(snapshot, metric, error.message);
    }
    await save(job.email.id, snapshot);
  }
  refreshed += 1;
}
console.log(`Refreshed ${refreshed} campaign(s); ${failures} metric failure(s); ${jobs.length - refreshed} left for the next run.`);
