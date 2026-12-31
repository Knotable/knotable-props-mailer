// The unsubscribe link in campaign emails. POST opts the address out of every
// list; mail apps call it directly for their own Unsubscribe button (RFC 8058).
// GET only asks, because link scanners open every link in an email.
import { esc } from "@/lib/ai/html";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { UNSUBSCRIBE_SECRET_KEY, verifyUnsubscribe } from "../../../../../../scripts/lib/unsubscribe-link.mjs";

type Context = { params: Promise<{ address: string; signature: string }> };

const page = (status: number, title: string, body: string) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head><body style="margin:0;padding:48px 24px;font:18px/1.5 system-ui,sans-serif;color:#1f1f1f;background:#fff"><main style="max-width:32em;margin:auto"><h1 style="font-size:28px;margin:0 0 12px">${title}</h1>${body}</main></body></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } },
  );

async function addressFrom({ params }: Context) {
  const { address, signature } = await params;
  const { data, error } = await getSupabaseAdmin().from("app_settings").select("value").eq("key", UNSUBSCRIBE_SECRET_KEY).maybeSingle();
  if (error) throw error;
  return verifyUnsubscribe((data as { value?: string } | null)?.value, address, signature);
}

const badLink = () => page(400, "This link doesn’t work", "<p>Reply to the email with the word unsubscribe, and you’ll be taken off by hand.</p>");

export async function GET(_request: Request, context: Context) {
  const email = await addressFrom(context);
  if (!email) return badLink();
  return page(200, "Unsubscribe?", `<p>${esc(email)} will stop getting these emails.</p><form method="post"><button type="submit" style="font:inherit;font-weight:600;padding:12px 24px;border:0;border-radius:24px;background:#1f1f1f;color:#fff;cursor:pointer">Unsubscribe</button></form>`);
}

export async function POST(_request: Request, context: Context) {
  const email = await addressFrom(context);
  if (!email) return badLink();
  const { error } = await getSupabaseAdmin()
    .from("list_members")
    .update({ status: "unsubscribed", source: "unsubscribe_link", unsubscribed_at: new Date().toISOString() } as never)
    .eq("email", email)
    .eq("status", "active");
  if (error) return page(500, "That didn’t save", "<p>Please try again in a minute.</p>");
  return page(200, "You’re unsubscribed", `<p>${esc(email)} won’t get these emails anymore.</p>`);
}
