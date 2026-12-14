import { requireServerAuthContext } from "@/lib/authAccess";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { getTemplate, listTemplates, summarize, templateHtml } from "@/lib/emailTemplates";
import { ComposerForm } from "./composer-form";

// Bulk queue cleanup (unqueue/delete on large campaigns) runs in bounded
// batches for up to ~40 s; give these server actions room to finish.
export const maxDuration = 60;

type Props = {
  searchParams: Promise<{ id?: string; cloneId?: string; template?: string }>;
};

export default async function ComposerPage({ searchParams }: Props) {
  const { id, cloneId, template: templateId } = await searchParams;
  const startTemplate = !id && !cloneId && templateId ? await getTemplate(templateId).catch(() => null) : null;
  const sourceId = cloneId ?? id;
  const templateMode = Boolean(cloneId) || Boolean(startTemplate);
  const templates = (await listTemplates().catch(() => [])).map(summarize);
  const auth = await requireServerAuthContext();
  const supabase = getSupabaseAdmin();

  // Fetch draft if editing
  let draft: {
    id: string;
    from_address: string;
    reply_to: string | null;
    subject: string;
    html: string;
    scheduled_at: string | null;
    campaigns: string[];
    tags: string[];
    recipients: string[];
    list_ids: string[];
  } | null = null;

  // Fetch available lists for the picker (needed for list detection below too)
  const { data: lists } = await supabase
    .from("lists")
    .select("id, name, address, access_level")
    .order("name");

  if (sourceId) {
    const [{ data: emailRow }, { data: recipientRows }, { data: queueRows }] =
      await Promise.all([
        supabase
          .from("emails")
          .select("id, from_address, reply_to, subject, html, scheduled_at, campaigns, tags")
          .eq("id", sourceId)
          .single(),
        supabase
          .from("email_recipients")
          .select("recipient_address")
          .eq("email_id", sourceId),
        // Every list this draft was already queued to (a campaign can target
        // several lists; the summary RPC avoids scanning large queues).
        supabase.rpc("get_queue_campaign_summaries", {
          p_email_ids: [sourceId],
          p_now: new Date().toISOString(),
        }),
      ]);

    if (emailRow) {
      const recipients = recipientRows?.map((r) => r.recipient_address) ?? [];

      // Prefer the lists from queued rows. Otherwise the Composer saves the
      // selected lists as their addresses in email_recipients, so map those
      // back to lists, but only when EVERY saved recipient is a list address
      // (a mixed set stays in the textarea so nothing is silently dropped).
      const queuedListIds = new Set(
        (queueRows ?? []).map((r) => r.list_id).filter((id): id is string => Boolean(id)),
      );
      let resolvedListIds = (lists ?? []).filter((l) => queuedListIds.has(l.id)).map((l) => l.id);
      if (resolvedListIds.length === 0 && recipients.length > 0) {
        const byAddress = new Map((lists ?? []).map((l) => [l.address.toLowerCase(), l.id]));
        const matched = recipients.map((r) => byAddress.get(r.toLowerCase()));
        if (matched.every(Boolean)) resolvedListIds = [...new Set(matched as string[])];
      }

      draft = {
        ...emailRow,
        recipients,
        list_ids: resolvedListIds,
      };
    }
  }

  if (startTemplate) {
    draft = {
      id: `template:${startTemplate.id}`,
      from_address: startTemplate.fromAddress || "Amol Sarva <amol@lifex.vc>",
      reply_to: startTemplate.replyTo || "amol@lifex.vc",
      subject: startTemplate.subject,
      html: templateHtml(startTemplate),
      scheduled_at: null,
      campaigns: [],
      tags: [],
      recipients: [],
      list_ids: [],
    };
  }

  return (
    <ComposerForm
      key={startTemplate ? `template:${startTemplate.id}` : (sourceId ?? "new")}
      templates={templates}
      activeTemplateId={startTemplate?.id ?? null}
      draft={draft}
      lists={lists ?? []}
      templateMode={templateMode}
      userEmail={auth.email}
      canSend={auth.canSend}
    />
  );
}
