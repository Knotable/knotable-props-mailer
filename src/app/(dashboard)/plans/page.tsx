import Link from "next/link";
import { KeyRound, RefreshCw } from "lucide-react";
import { requireAdminAuthContext } from "@/lib/authAccess";
import { CopyButton } from "@/components/copy-button";
import { FormStatusButton } from "@/components/form-status-button";
import { getPlanPublicKey, listPlans } from "@/lib/plans";
import { createPlanKeyAction, pastePlanAction, syncPlansAction } from "./actions";

type PlansPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

const pick = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] ?? "" : value ?? "");

const stateBadge = (state: string | null) => {
  const styles: Record<string, string> = {
    new: "bg-blue-50 text-blue-700",
    running: "bg-amber-50 text-amber-700",
    complete: "bg-emerald-50 text-emerald-700",
    failed: "bg-rose-50 text-rose-700",
  };
  const key = state ?? "new";
  return <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${styles[key]}`}>{state ? (state === "complete" ? "ran" : state) : "ready to review"}</span>;
};

export default async function PlansPage({ searchParams }: PlansPageProps) {
  await requireAdminAuthContext();
  const params = (await searchParams) ?? {};
  const error = pick(params.error);
  const synced = pick(params.synced);
  const note = pick(params.note);
  const [key, plans] = await Promise.all([getPlanPublicKey(), listPlans()]);

  return (
    <div className="space-y-6">
      <header>
        <p className="text-xs uppercase tracking-wide text-slate-400">Admin</p>
        <h2 className="text-2xl font-semibold text-slate-900">AI plans</h2>
        <p className="mt-1 max-w-3xl text-sm text-slate-500">
          Step-by-step instructions written by Claude: drafts, tests, queues, sends, lists and user admin. Review every step
          here, then run it with your password. Each plan runs once, exactly as reviewed, and stops at the first failed step.
        </p>
      </header>

      {error ? <p className="whitespace-pre-wrap rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p> : null}
      {synced ? (
        <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">
          Checked GitHub: {synced} plan{synced === "1" ? "" : "s"} available.{note ? ` ${note}` : ""}
        </p>
      ) : null}

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
          <KeyRound aria-hidden="true" className="size-4" /> Plan key
        </h3>
        {key ? (
          <div className="mt-2 space-y-2 text-sm text-slate-600">
            <p>Plans in the public repo are encrypted to this key; only this app can open them. The key below is the public half and safe to share.</p>
            <div className="flex flex-wrap items-center gap-2">
              <code className="break-all rounded bg-slate-100 px-2 py-1 text-xs text-slate-800">{key.publicKey}</code>
              <CopyButton text={key.publicKey} label="Copy key for Claude" />
            </div>
          </div>
        ) : (
          <form action={createPlanKeyAction} className="mt-2 flex flex-wrap items-center gap-3 text-sm text-slate-600">
            <p className="flex-1">Create the key once. The private half stays in the app&apos;s database; you&apos;ll paste the public half to Claude.</p>
            <FormStatusButton pendingLabel="Creating" className="rounded-md bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-700">
              Create plan key
            </FormStatusButton>
          </form>
        )}
      </section>

      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-sm font-semibold text-slate-800">Plans</h3>
          <form action={syncPlansAction}>
            <FormStatusButton pendingLabel="Checking" className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3 py-2 text-sm font-semibold text-white hover:bg-slate-700">
              <RefreshCw aria-hidden="true" className="size-4" /> Check GitHub for new plans
            </FormStatusButton>
          </form>
        </div>
        {plans.length ? (
          <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white">
            {plans.map(({ entry, plan, run }) => (
              <li key={entry.digest}>
                <Link href={`/plans/${entry.digest}`} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 hover:bg-slate-50">
                  <span className="min-w-0">
                    <span className="block font-medium text-slate-900">{plan.title}</span>
                    <span className="text-xs text-slate-500">
                      {plan.steps.length} step{plan.steps.length === 1 ? "" : "s"} · {entry.source === "pasted" ? "pasted" : "from GitHub"} ·{" "}
                      {new Date(entry.importedAt).toLocaleString()}
                    </span>
                  </span>
                  {stateBadge(run?.state ?? null)}
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className="rounded-xl border border-dashed border-slate-300 p-6 text-sm text-slate-500">
            No plans yet. Ask Claude for one, then tap &ldquo;Check GitHub for new plans&rdquo;.
          </p>
        )}
      </section>

      <details className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <summary className="cursor-pointer text-sm font-semibold text-slate-800">Paste a plan instead</summary>
        <form action={pastePlanAction} className="mt-3 space-y-3">
          <textarea
            name="plan"
            required
            rows={8}
            placeholder='{"version":1,"title":"…","steps":[…]} or a sealed plan'
            className="w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-xs"
          />
          <FormStatusButton pendingLabel="Loading" className="rounded-md bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-700">
            Load for review
          </FormStatusButton>
        </form>
      </details>
    </div>
  );
}
