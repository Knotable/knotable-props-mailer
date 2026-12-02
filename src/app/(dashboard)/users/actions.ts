'use server';

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { ALLOWED_EMAIL, requireAdminAuthContext } from "@/lib/authAccess";
import { logAudit } from "@/lib/logger";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { canSendAuthEmailViaSes, sendAuthEmail } from "@/lib/authEmail";
import { parseInviteEmails } from "@/lib/inviteEmails";

const UpdateUserAccessSchema = z.object({
  id: z.string().uuid(),
  role: z.enum(["admin", "user"]),
  canSend: z.boolean(),
});

export async function updateUserAccessAction(formData: FormData) {
  const auth = await requireAdminAuthContext();
  const parsed = UpdateUserAccessSchema.safeParse({
    id: formData.get("id"),
    role: formData.get("role"),
    canSend: formData.get("canSend") === "on",
  });

  if (!parsed.success) {
    throw new Error(parsed.error.issues[0]?.message ?? "Invalid user access update");
  }

  const supabase = getSupabaseAdmin();
  const { data: target, error: targetError } = await supabase
    .from("profiles")
    .select("id, email")
    .eq("id", parsed.data.id)
    .maybeSingle();

  if (targetError) throw targetError;
  if (!target) throw new Error("User not found");

  const isOwner = target.email.trim().toLowerCase() === ALLOWED_EMAIL.trim().toLowerCase();
  const nextRole = isOwner ? "admin" : parsed.data.role;
  const nextCanSend = isOwner ? true : parsed.data.canSend;

  const { error } = await supabase
    .from("profiles")
    .update({ role: nextRole, can_send: nextCanSend })
    .eq("id", parsed.data.id);
  if (error) throw error;

  logAudit({
    userId: auth.userId,
    action: "user.access_update",
    entity: "profiles",
    entityId: parsed.data.id,
    payload: {
      email: target.email,
      role: nextRole,
      canSend: nextCanSend,
    },
  }).catch(console.error);

  revalidatePath("/users");
}

const MAX_INVITES = 20;

/**
 * Create accounts (if missing) and email each person a one-time sign-in link
 * and code through SES. Existing accounts just get a fresh sign-in email, so
 * this doubles as "resend invite".
 */
export async function inviteUsersAction(formData: FormData) {
  const auth = await requireAdminAuthContext();
  const { valid, invalid } = parseInviteEmails(String(formData.get("emails") ?? ""));
  const canSend = formData.get("canSend") === "on";
  const params = new URLSearchParams();

  if (!canSendAuthEmailViaSes()) {
    params.set("inviteError", "SES SMTP is not configured on this deployment, so invites cannot be emailed.");
  } else if (!valid.length) {
    params.set("inviteError", invalid.length ? `Not a valid email: ${invalid.join(", ")}` : "Enter at least one email address.");
  } else if (valid.length > MAX_INVITES) {
    params.set("inviteError", `Invite at most ${MAX_INVITES} people at a time.`);
  } else {
    const invited: string[] = [];
    const failed: string[] = [];
    const supabase = getSupabaseAdmin();
    for (const email of valid) {
      try {
        const { userId, created } = await sendAuthEmail(email, "invite", {
          invitedBy: auth.email ?? null,
          replyTo: auth.email ?? null,
        });
        if (canSend) {
          const { error } = await supabase.from("profiles").update({ can_send: true }).eq("id", userId);
          if (error) throw error;
        }
        invited.push(email);
        logAudit({
          userId: auth.userId,
          action: "user.invite",
          entity: "profiles",
          entityId: userId,
          payload: { email, created, canSend },
        }).catch(console.error);
      } catch (error) {
        console.error("[users] invite failed", email, error);
        failed.push(`${email} (${error instanceof Error ? error.message : "failed"})`);
      }
    }
    if (invited.length) params.set("invited", invited.join(", "));
    if (failed.length || invalid.length) {
      params.set("inviteError", [...failed, ...invalid.map((value) => `${value} (not a valid email)`)].join("; "));
    }
  }

  revalidatePath("/users");
  redirect(`/users?${params.toString()}`);
}
