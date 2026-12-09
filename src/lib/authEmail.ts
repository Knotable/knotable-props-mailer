// Sign-in, signup and invite emails sent through SES instead of Supabase Auth's
// built-in mailer. Supabase's default mailer allows only a handful of emails
// per hour for the whole project; once spent, every signup and code request
// fails with a bare 429 ("email rate limit exceeded"), which the app showed as
// "Too many account requests. Try again in 60 seconds" even though waiting a
// minute never helped. Here Supabase only *issues* the one-time token
// (auth.admin.generateLink sends nothing) and the app's own SES sender
// delivers it.
import { ensureUserProfile } from "@/lib/authAccess";
import { sendEmail } from "@/lib/emailProvider";
import { env } from "@/lib/env";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";

export type AuthEmailKind = "invite" | "signup" | "login";

export class AuthAccountNotFoundError extends Error {}

/** SES SMTP is configured, so auth emails can bypass Supabase's mailer. */
export function canSendAuthEmailViaSes() {
  return Boolean(
    process.env.AWS_SES_SMTP_ENDPOINT && process.env.AWS_SES_SMTP_USERNAME && process.env.AWS_SES_SMTP_PASSWORD,
  );
}

const appUrl = (path: string) => `${env.appBaseUrl.replace(/\/$/, "")}${path}`;

/** Token types /loginWithToken accepts for an emailed link. */
export const LINK_TOKEN_TYPES = ["magiclink", "signup", "invite"] as const;
export type LinkTokenType = (typeof LINK_TOKEN_TYPES)[number];

export function linkTokenType(value: unknown): LinkTokenType {
  return LINK_TOKEN_TYPES.includes(value as LinkTokenType) ? (value as LinkTokenType) : "magiclink";
}

/** Link to the landing page that holds the one-time token behind a button. */
export function signInLinkUrl(email: string, tokenHash: string, type: LinkTokenType = "magiclink") {
  const typeParam = type === "magiclink" ? "" : `&type=${type}`;
  return appUrl(`/login/link?email=${encodeURIComponent(email)}&token_hash=${encodeURIComponent(tokenHash)}${typeParam}`);
}

function isAlreadyRegistered(error: { message?: string; code?: string; status?: number } | null) {
  return Boolean(
    error && (error.code === "email_exists" || error.status === 422 || /already (been )?registered|exists/i.test(error.message ?? "")),
  );
}

/**
 * Issue a one-time sign-in code and link for `email` without sending anything.
 * With `create`, the account is created (email pre-confirmed) when missing;
 * without it, a missing account throws AuthAccountNotFoundError.
 */
export async function issueSignInToken(email: string, { create }: { create: boolean }) {
  const admin = getSupabaseAdmin().auth.admin;
  let created = false;
  if (create) {
    const { error } = await admin.createUser({ email, email_confirm: true });
    if (error && !isAlreadyRegistered(error)) throw error;
    created = !error;
  }

  const { data, error } = await admin.generateLink({ type: "magiclink", email });
  if (error) {
    if (!create && (error.status === 404 || /not found|no user/i.test(error.message ?? ""))) {
      throw new AuthAccountNotFoundError(error.message);
    }
    throw error;
  }
  const user = data.user;
  const otp = data.properties?.email_otp;
  const tokenHash = data.properties?.hashed_token;
  if (!user?.id || !otp || !tokenHash) throw new Error("Supabase did not return a sign-in token");
  await ensureUserProfile(user.id, email);
  // An account left unconfirmed by an earlier signup attempt gets a "signup"
  // token rather than a "magiclink" one; the link must say which.
  const linkType = linkTokenType(data.properties?.verification_type);
  return { userId: user.id, otp, tokenHash, linkType, created };
}

let cachedFrom: string | null = null;

/** Sender for auth email: AUTH_EMAIL_FROM, SES_NOTIFY_FROM, else the last campaign's verified sender. */
export async function authEmailFrom() {
  const configured = process.env.AUTH_EMAIL_FROM || process.env.SES_NOTIFY_FROM;
  if (configured) return configured;
  if (cachedFrom) return cachedFrom;
  const { data } = await getSupabaseAdmin()
    .from("emails")
    .select("from_address")
    .neq("status", "draft")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const from = (data as { from_address?: string } | null)?.from_address;
  if (!from) throw new Error("No sender configured for sign-in email (set AUTH_EMAIL_FROM)");
  cachedFrom = from;
  return from;
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

export function buildAuthEmail({
  kind,
  email,
  otp,
  link,
  invitedBy,
}: {
  kind: AuthEmailKind;
  email: string;
  otp: string;
  link: string;
  invitedBy?: string | null;
}) {
  const subject =
    kind === "invite"
      ? "You're invited to Knotable Props Mailer"
      : kind === "signup"
        ? `Your Knotable Props account code: ${otp}`
        : `Your Knotable Props sign-in code: ${otp}`;
  const intro =
    kind === "invite"
      ? `${invitedBy ? `${invitedBy} has` : "You've been"} invited ${invitedBy ? "you " : ""}to Knotable Props Mailer, where the LifeX team drafts and reviews email campaigns.`
      : kind === "signup"
        ? "Use this code to finish creating your Knotable Props account."
        : "Use this code to sign in to Knotable Props.";
  const button = kind === "invite" ? "Accept invite and sign in" : "Sign in";
  const codeUrl = appUrl(`/login/code?email=${encodeURIComponent(email)}&sent=1`);
  const after =
    kind === "invite"
      ? "Once you're in, set a password on the Account page so you can sign in with it next time."
      : "If you didn't ask for this, you can ignore this email.";
  const text = [
    intro,
    "",
    `${button}: ${link}`,
    "",
    `Or enter this code at ${codeUrl} : ${otp}`,
    "",
    "The link and code work once and expire in about an hour.",
    after,
  ].join("\n");
  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:480px;color:#0f172a;line-height:1.5">
<p>${escapeHtml(intro)}</p>
<p style="margin:24px 0"><a href="${escapeHtml(link)}" style="background:#0f172a;color:#fff;padding:12px 20px;border-radius:6px;text-decoration:none;font-weight:600">${button}</a></p>
<p>Or enter this code on the <a href="${escapeHtml(codeUrl)}">sign-in page</a>:</p>
<p style="font-size:28px;font-weight:700;letter-spacing:4px;margin:8px 0">${escapeHtml(otp)}</p>
<p style="color:#64748b;font-size:13px">The link and code work once and expire in about an hour. ${escapeHtml(after)}</p>
</div>`;
  return { subject, text, html };
}

/** Issue a token for `email` and deliver it through SES. */
export async function sendAuthEmail(
  email: string,
  kind: AuthEmailKind,
  { invitedBy, replyTo }: { invitedBy?: string | null; replyTo?: string | null } = {},
) {
  const issued = await issueSignInToken(email, { create: kind !== "login" });
  const message = buildAuthEmail({ kind, email, otp: issued.otp, link: signInLinkUrl(email, issued.tokenHash, issued.linkType), invitedBy });
  await sendEmail({ from: await authEmailFrom(), replyTo: replyTo ?? undefined, to: [email], ...message });
  return issued;
}
