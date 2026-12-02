'use server';

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireAdminAuthContext } from "@/lib/authAccess";
import { ensurePlanKey, importPlan, runPlan, syncGithubPlans } from "@/lib/plans";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function createPlanKeyAction() {
  await requireAdminAuthContext();
  await ensurePlanKey();
  revalidatePath("/plans");
}

export async function syncPlansAction() {
  await requireAdminAuthContext();
  const params = new URLSearchParams();
  try {
    const { imported, errors, note } = await syncGithubPlans();
    params.set("synced", String(imported.length));
    if (note) params.set("note", note);
    if (errors.length) params.set("error", errors.join("\n"));
  } catch (error) {
    params.set("error", `Could not read plans from GitHub: ${message(error)}`);
  }
  revalidatePath("/plans");
  redirect(`/plans?${params.toString()}`);
}

export async function pastePlanAction(formData: FormData) {
  await requireAdminAuthContext();
  let digest: string;
  try {
    digest = (await importPlan(String(formData.get("plan") ?? ""), "pasted")).digest;
  } catch (error) {
    redirect(`/plans?error=${encodeURIComponent(message(error))}`);
  }
  redirect(`/plans/${digest}`);
}

export async function runPlanAction(formData: FormData) {
  const auth = await requireAdminAuthContext();
  const digest = String(formData.get("digest") ?? "");
  const result = await runPlan(auth, digest, String(formData.get("password") ?? ""));
  revalidatePath("/plans");
  if ("error" in result) redirect(`/plans/${digest}?error=${encodeURIComponent(result.error)}`);
  redirect(`/plans/${digest}?ran=1`);
}
