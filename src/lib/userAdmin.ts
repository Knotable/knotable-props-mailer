// User administration shared by the Users page and AI plans (src/lib/plans.ts).
// Callers must already hold an admin auth context.
import { ALLOWED_EMAIL, type ServerAuthContext } from "@/lib/authAccess";
import { canSendAuthEmailViaSes, sendAuthEmail } from "@/lib/authEmail";
import { parseInviteEmails } from "@/lib/inviteEmails";
import { logAudit } from "@/lib/logger";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";

type Admin = NonNullable<ServerAuthContext>;

export const MAX_INVITES = 20;

const isOwner = (email: string) => email.trim().toLowerCase() === ALLOWED_EMAIL.trim().toLowerCase();

/**
 * Create accounts (if missing) and email each person a one-time sign-in link
 * and code through SES. Existing accounts just get a fresh sign-in email, so
 * this doubles as "resend invite".
 */
export async function inviteUsers(auth: Admin, rawEmails: string, canSend: boolean) {
  const { valid, invalid } = parseInviteEmails(rawEmails);
  const invited: string[] = [];
  const failed: string[] = invalid.map((value) => `${value} (not a valid email)`);
  if (!canSendAuthEmailViaSes()) {
    return { invited, failed, error: "SES SMTP is not configured on this deployment, so invites cannot be emailed." };
  }
  if (!valid.length) return { invited, failed, error: invalid.length ? `Not a valid email: ${invalid.join(", ")}` : "Enter at least one email address." };
  if (valid.length > MAX_INVITES) return { invited, failed, error: `Invite at most ${MAX_INVITES} people at a time.` };

  const supabase = getSupabaseAdmin();
  for (const email of valid) {
    try {
      const { userId, created } = await sendAuthEmail(email, "invite", { invitedBy: auth.email ?? null, replyTo: auth.email ?? null });
      if (canSend) {
        const { error } = await supabase.from("profiles").update({ can_send: true } as never).eq("id", userId);
        if (error) throw error;
      }
      invited.push(email);
      logAudit({ userId: auth.userId, action: "user.invite", entity: "profiles", entityId: userId, payload: { email, created, canSend } }).catch(console.error);
    } catch (error) {
      console.error("[users] invite failed", email, error);
      failed.push(`${email} (${error instanceof Error ? error.message : "failed"})`);
    }
  }
  return { invited, failed, error: null as string | null };
}

/**
 * Change a user's role and/or send access by email. The owner account always
 * stays an admin with send access. Omitted settings are left as they are.
 */
export async function setUserAccess(
  auth: Admin,
  email: string,
  { role, canSend }: { role?: "admin" | "user"; canSend?: boolean },
) {
  const target = email.trim().toLowerCase();
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase.from("profiles").select("id, email, role, can_send").eq("email", target).maybeSingle();
  if (error) throw error;
  const profile = data as { id: string; email: string; role: string; can_send: boolean | null } | null;
  if (!profile) throw new Error(`No account for ${target}. Invite them first.`);
  const nextRole = isOwner(target) ? "admin" : role ?? (profile.role === "admin" ? "admin" : "user");
  const nextCanSend = isOwner(target) ? true : canSend ?? Boolean(profile.can_send);
  const { error: updateError } = await supabase
    .from("profiles")
    .update({ role: nextRole, can_send: nextCanSend } as never)
    .eq("id", profile.id);
  if (updateError) throw updateError;
  logAudit({ userId: auth.userId, action: "user.access_update", entity: "profiles", entityId: profile.id, payload: { email: target, role: nextRole, canSend: nextCanSend } }).catch(console.error);
  return { email: target, role: nextRole, canSend: nextCanSend };
}
