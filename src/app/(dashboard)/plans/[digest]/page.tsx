import Link from "next/link";
import { notFound } from "next/navigation";
import { AlertTriangle, CheckCircle2, CircleAlert, Play } from "lucide-react";
import { requireAdminAuthContext } from "@/lib/authAccess";
import { CopyButton } from "@/components/copy-button";
import { FormStatusButton } from "@/components/form-status-button";
import { getPlan, reviewPlan } from "@/lib/plans";
import { formatRunReport } from "../../../../../scripts/lib/plan-core.mjs";
import { runPlanAction } from "../actions";

// Plans can chain many steps (each a full server action); allow the run time.
export const maxDuration = 300;

type PlanPageProps = {
  params: Promise<{ digest: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

const pick = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] ?? "" : value ?? "");

export default async function PlanPage({ params, searchParams }: PlanPageProps) {
  const auth = await requireAdminAuthContext();
  const { digest } = await params;
  const query = (await searchParams) ?? {};
  const error = pick(query.error);
  const found = await getPlan(digest);
  if (!found) notFound();
  const { plan, run, entry } = found;
  const steps = await reviewPlan(plan);
  const consequential = steps.filter((step) => step.consequential);
  const failedChecks = steps.flatMap((step) => step.checks.filter((check) => !check.ok));
  const report = run ? formatRunReport(plan, digest, run) : "";

  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <Link href="/plans" className="text-xs uppercase tracking-wide text-slate-400 hover:text-slate-600">← AI plans</Link>
        <h2 className="text-2xl font-semibold text-slate-900">{plan.title}</h2>
        {plan.summary ? <p className="max-w-3xl whitespace-pre-wrap text-sm text-slate-600">{plan.summary}</p> : null}
        <p className="text-xs text-slate-400">
          {plan.steps.length} steps · {entry.source === "pasted" ? "pasted" : entry.source.replace(/^github:/, "GitHub ")} · digest {digest.slice(0, 12)}
        </p>
      </header>

      {error ? <p className="whitespace-pre-wrap rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p> : null}

      {run ? (
        <section className={`rounded-xl border p-4 ${run.state === "complete" ? "border-emerald-200 bg-emerald-50" : run.state === "failed" ? "border-rose-200 bg-rose-50" : "border-amber-200 bg-amber-50"}`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm font-semibold text-slate-900">
              {run.state === "complete" ? "Ran successfully" : run.state === "failed" ? "Stopped at a failed step" : "Running (or interrupted)"} · by {run.by} ·{" "}
              {new Date(run.startedAt).toLocaleString()}
            </p>
            <CopyButton text={report} label="Copy results for Claude" />
          </div>
          {run.state === "running" ? (
            <p className="mt-2 text-xs text-amber-800">If this stays &ldquo;running&rdquo;, the run was cut off. It will not run again; ask Claude for a follow-up plan covering the remaining steps.</p>
          ) : null}
        </section>
      ) : null}

      <ol className="space-y-3">
        {steps.map((step) => {
          const result = run?.steps[step.number - 1];
          return (
            <li key={step.number} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="text-sm font-semibold text-slate-900">
                    {step.number}. {step.label}
                    {step.consequential ? <span className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold uppercase text-amber-700">emails people / changes access</span> : null}
                  </p>
                  {step.note ? <p className="mt-0.5 text-sm text-slate-600">{step.note}</p> : null}
                </div>
                {result ? (
                  <span className={`inline-flex items-center gap-1 text-xs font-semibold ${result.ok ? "text-emerald-700" : "text-rose-700"}`}>
                    {result.ok ? <CheckCircle2 className="size-4" /> : <CircleAlert className="size-4" />}
                    {result.ok ? "Done" : "Failed"}
                  </span>
                ) : null}
              </div>
              <dl className="mt-2 grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[10rem_1fr]">
                {step.fields.map((field) => (
                  <div key={field.name} className="contents">
                    <dt className="font-medium text-slate-500">{field.name}</dt>
                    <dd className="break-words text-slate-800">{field.value || <span className="text-slate-400">(blank)</span>}</dd>
                  </div>
                ))}
              </dl>
              {step.checks.length ? (
                <ul className="mt-2 space-y-0.5 text-xs">
                  {step.checks.map((check, index) => (
                    <li key={index} className={`flex items-start gap-1 ${check.ok ? "text-slate-600" : "text-rose-700"}`}>
                      {check.ok ? <CheckCircle2 className="mt-px size-3.5 shrink-0 text-emerald-600" /> : <AlertTriangle className="mt-px size-3.5 shrink-0" />}
                      {check.text}
                    </li>
                  ))}
                </ul>
              ) : null}
              {result ? <p className={`mt-2 rounded-md px-2 py-1 text-xs ${result.ok ? "bg-emerald-50 text-emerald-800" : "bg-rose-50 text-rose-800"}`}>{result.message}</p> : null}
            </li>
          );
        })}
      </ol>

      {!run ? (
        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <h3 className="text-sm font-semibold text-slate-800">Run this plan</h3>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-slate-600">
            <li>Runs once, as {auth.email}, top to bottom, and stops at the first failed step.</li>
            {consequential.length ? (
              <li className="text-amber-700">
                Steps {consequential.map((step) => step.number).join(", ")} email people or change access.
              </li>
            ) : null}
            {failedChecks.length ? <li className="text-rose-700">{failedChecks.length} check{failedChecks.length === 1 ? "" : "s"} above failed; those steps will likely fail.</li> : null}
          </ul>
          <form action={runPlanAction} className="mt-3 flex flex-wrap items-end gap-3">
            <input type="hidden" name="digest" value={digest} />
            <label className="text-sm font-medium text-slate-700">
              {auth.isBypass ? "Bypass password" : "Your password"}
              <input
                name="password"
                type="password"
                required
                autoComplete="current-password"
                className="mt-1 block w-64 max-w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
              />
            </label>
            <FormStatusButton pendingLabel="Running" className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-700">
              <Play aria-hidden="true" className="size-4" /> Run plan
            </FormStatusButton>
          </form>
        </section>
      ) : null}
    </div>
  );
}
