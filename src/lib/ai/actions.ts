// Every state-changing capability of the web app, exposed as a plain form
// POST for browser-driving agents. Handlers delegate to the same server
// actions the human UI uses, so validation, permissions, and send safety
// (exact-count approval, content digest, deliverability guards) are identical.
import { buildQueueReleaseConfirmation } from "@/lib/queueReleaseGuard";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import type { ActionSpec } from "@/lib/ai/html";
import {
  cancelEmailAction,
  deleteEmailAction,
  editQueuedEmailAction,
  importOneTimeAudienceAction,
  markCampaignSentAction,
  pauseQueuedEmailAction,
  prepareInCloudAction,
  queueCampaignAction,
  requeueDeadAction,
  saveDraftAction,
  sendQueuedEmailAction,
  sendQueuedTestAction,
  sendTestAction,
} from "@/app/(dashboard)/email/actions";
import { createSendRequestAction } from "@/app/(dashboard)/approve/[token]/actions";
import { templateFromCampaign } from "@/app/(dashboard)/email/templates/actions";
import { replaceCampaignLinkAction } from "@/app/(dashboard)/email/link-fix-actions";
import { importMembersAction, suppressListMemberAction, suppressListTargetsAction, upsertListAction } from "@/app/(dashboard)/lists/actions";
import { importPeople, personInputFromForm, savePerson } from "@/lib/people";
import { bypassLogin, signInWithPassword, signOutAction } from "@/app/(auth)/login/actions";
import { missingMergeValues, parseOneTimeAudienceCsv } from "@/lib/client/oneTimeAudience";
import { buildRecipientPersonalization, personalizeSubject } from "@/lib/personalization";
import { subjectPlaceholderTerms } from "@/lib/subjectReadiness";

export type ActionResult = { ok: boolean; message: string; next?: string; data?: Record<string, unknown> };
type Handler = (input: FormData) => Promise<ActionResult>;

const CLOUD_PREP_THRESHOLD = 5_000;
const id = (input: FormData, name = "id") => String(input.get(name) ?? "").trim();
const campaignPage = (emailId: string) => `/ai/campaigns/${emailId}`;
const fd = (entries: Record<string, string | undefined | null>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) if (value !== undefined && value !== null) data.set(key, value);
  return data;
};
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Login/logout server actions end in redirect(); read the destination from
// Next's redirect error instead of letting it escape the route handler.
async function followRedirect(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (error) {
    const digest = (error as { digest?: string })?.digest;
    if (typeof digest === "string" && digest.startsWith("NEXT_REDIRECT")) return digest.split(";")[2] ?? "/";
    throw error;
  }
}

// No "skip exact duplicates" field: the worker's cross-campaign guard already
// cancels recipients a same-subject campaign reached, so there is nothing to tick.
async function queueToLists(emailId: string, listIds: string[], confirmRecent: boolean): Promise<ActionResult> {
  const exclude: string[] = [];
  const skip = confirmRecent;
  let queued = 0;
  let needsCloud = false;
  for (const listId of listIds) {
    let offset = 0;
    for (;;) {
      const res = await queueCampaignAction(fd({
        emailId,
        listId,
        audienceListIds: JSON.stringify(listIds),
        offset: String(offset),
        skipDuplicateCheck: skip ? "true" : undefined,
        excludeRecipients: exclude.length ? JSON.stringify(exclude) : undefined,
      }));
      if (!res.ok) {
        if (!res.requiresConfirmation) return { ok: false, message: res.error };
        return {
          ok: false,
          message: `Recent-contact check: ${res.duplicateCount} recipients already received this exact email and ${res.recentlySentCount} got another email to this list in the last 30 days. Recipients a same-subject campaign already reached are canceled automatically before each batch; resubmit with confirm_recent_contact=yes to queue the rest anyway.`,
          data: { duplicateCount: res.duplicateCount, recentlySentCount: res.recentlySentCount, warningGroups: res.warningGroups.map((group) => ({ date: group.date, subject: group.subject, recipients: group.recipientAddresses.length })) },
        };
      }
      queued = Math.max(queued, res.queuedRecipients);
      if (!res.hasMore || !res.nextOffset) break;
      if (res.totalRecipients > CLOUD_PREP_THRESHOLD) {
        needsCloud = true;
        break;
      }
      offset = res.nextOffset;
    }
  }
  if (needsCloud) {
    const prep = await prepareInCloudAction(fd({
      emailId,
      listIds: JSON.stringify(listIds),
      excludeRecipients: JSON.stringify(exclude),
      sendAfterPrepare: "false",
    }));
    if (prep.error) return { ok: false, message: prep.error };
    return { ok: true, message: `Large audience: preparing up to ${prep.maxRecipients} recipients in the cloud. Reload this campaign until autopilot shows "prepared", then use send. ${prep.detail ?? ""}`, next: campaignPage(emailId) };
  }
  return { ok: true, message: `Queued. Review the unsent count on the campaign page, then use send.`, next: campaignPage(emailId), data: { queued } };
}

const yes = (input: FormData, name: string) => ["yes", "true", "on", "1"].includes(String(input.get(name) ?? "").trim().toLowerCase());

/**
 * Check a mail merge before anything is written: CSV shape, every merge tag
 * filled for every recipient, and no rendered subject that the send guards
 * would refuse. Returns the parsed audience or a readable problem.
 */
export function checkMailMerge(csv: string, subject: string, html: string) {
  const parsed = parseOneTimeAudienceCsv(csv);
  if (parsed.errors.length) return { ok: false as const, message: parsed.errors[0] };
  if (!parsed.members.length) return { ok: false as const, message: "CSV did not contain any valid recipients." };
  const missing = missingMergeValues(`${subject}\n${html}`, parsed.members);
  if (missing.length) {
    return {
      ok: false as const,
      message: `Merge check failed, nothing was imported: ${missing.map((m) => `{{${m.tag}}} is empty for ${m.missing} recipient(s), e.g. ${m.examples.join(", ")}`).join("; ")}. Add the column or use {{tag|fallback}}.`,
    };
  }
  const badSubjects = parsed.members.flatMap((member) => {
    const rendered = personalizeSubject(subject, buildRecipientPersonalization({ email: member.email, displayName: member.name, firstName: member.firstName, mergeData: member.mergeData }));
    const terms = subjectPlaceholderTerms(rendered);
    return terms.length ? [`${member.email}: "${rendered}" (${terms.join(", ")})`] : [];
  });
  if (badSubjects.length) {
    return { ok: false as const, message: `Subject check failed for ${badSubjects.length} recipient(s); words like draft/test/TBD block sending. ${badSubjects.slice(0, 3).join("; ")}` };
  }
  return { ok: true as const, parsed };
}

export const ACTION_SPECS: ActionSpec[] = [
  {
    action: "login_password",
    label: "Sign in with password",
    description: "Supabase email + password sign-in. Sets a session cookie.",
    fields: [
      { name: "email", label: "Email", type: "email", required: true },
      { name: "password", label: "Password", type: "password", required: true },
    ],
  },
  {
    action: "login_bypass",
    label: "Sign in with bypass password",
    description: "Emergency bypass (signs in as the owner for 12 hours). Rate-limited to 5 attempts per 15 minutes.",
    fields: [{ name: "password", label: "Bypass password", type: "password", required: true }],
  },
  { action: "logout", label: "Sign out", description: "Clears the session.", fields: [] },
  {
    action: "save_draft",
    label: "Save draft",
    description: "Create (omit id) or update a draft. Saving an existing queued campaign returns it to draft.",
    fields: [
      { name: "id", label: "Campaign id (blank = new)", type: "text" },
      { name: "from", label: "From", type: "text", required: true, help: "e.g. Amol Sarva <a@sarva.co>" },
      { name: "replyTo", label: "Reply-To", type: "email" },
      { name: "subject", label: "Subject", type: "text", required: true, help: "Merge tags like {{firstName | friend}} allowed. Words like draft/test/TBD block sending." },
      { name: "html", label: "HTML body", type: "textarea", required: true },
      { name: "recipients", label: "Direct recipients (comma/newline separated, optional)", type: "textarea" },
      { name: "campaigns", label: "Campaign labels (comma separated)", type: "text" },
      { name: "tags", label: "Tags (comma separated)", type: "text" },
    ],
  },
  {
    action: "template_from_campaign",
    label: "Save as template",
    description: "Copy this campaign's subject, sender and HTML into a reusable template (Templates tab, Composer menu).",
    fields: [
      { name: "id", label: "Campaign id", type: "hidden" },
      { name: "name", label: "Template name (blank = subject)", type: "text" },
    ],
  },
  {
    action: "campaign_replace_link",
    label: "Replace a link",
    description: "Swap one URL in this campaign's body without unqueueing recipients (refused while actively sending). Optionally fix every template too. The campaign then needs a fresh approval.",
    fields: [
      { name: "id", label: "Campaign id", type: "hidden" },
      { name: "find", label: "Old URL", type: "text", required: true },
      { name: "replace", label: "New URL", type: "text", required: true },
      { name: "templates", label: "Also fix every template", type: "checkbox" },
    ],
  },
  { action: "duplicate", label: "Duplicate", description: "Copy this campaign into a new draft.", fields: [{ name: "id", label: "Campaign id", type: "hidden" }] },
  { action: "test_to_me", label: "Test to me", description: "Email the signed-in user this exact content, personalized as the first unsent recipient.", fields: [{ name: "id", label: "Campaign id", type: "hidden" }] },
  {
    action: "test_send",
    label: "Send test",
    description: "Send the saved content to specific addresses as a test (does not change campaign status).",
    fields: [
      { name: "id", label: "Campaign id", type: "hidden" },
      { name: "recipients", label: "Test recipients (comma separated)", type: "text", required: true },
    ],
  },
  {
    action: "queue",
    label: "Queue to lists",
    description: "Build the held recipient queue from one or more lists. Each recipient is queued once across the selected lists, and the worker cancels anyone a same-subject campaign already reached. Nothing sends until 'send'. Lists over 5,000 finish preparing in the cloud.",
    fields: [
      { name: "id", label: "Campaign id", type: "hidden" },
      { name: "list_id", label: "Lists", type: "checkbox", options: [] },
      { name: "confirm_recent_contact", label: "Queue even if recipients were contacted recently", type: "checkbox" },
    ],
  },
  {
    action: "request_send",
    label: "Request human approval to send",
    description: "Creates a one-time approval link (valid 24h) for the operator. Nothing sends until a person opens the link, reviews the preview, audience and count, and approves with their password. Return data.approvalUrl to the operator.",
    fields: [
      { name: "id", label: "Campaign id", type: "hidden" },
      { name: "send_window", label: "Send window (optional, e.g. 07:00-21:00 America/New_York)", type: "text" },
      { name: "send_at", label: "Send at (optional ISO-8601)", type: "text" },
      { name: "note", label: "Note for the approver (optional)", type: "text" },
    ],
  },
  {
    action: "send",
    label: "Send (approve for autopilot)",
    description: "Approves the exact unsent count for the cloud sender. confirm_recipients must equal the current unsent count shown on the campaign page.",
    danger: true,
    fields: [
      { name: "id", label: "Campaign id", type: "hidden" },
      { name: "confirm_recipients", label: "Confirm unsent recipient count", type: "number", required: true },
      { name: "send_at", label: "Send at (optional ISO-8601, e.g. 2026-10-01T13:00:00Z)", type: "text" },
      { name: "send_window", label: "Send window (optional, e.g. 07:00-21:00 America/New_York)", type: "text" },
      { name: "after_campaign_id", label: "Optional: send after this campaign completes", type: "text" },
      { name: "after_approval_id", label: "Earlier campaign's exact approvalId (required with after_campaign_id)", type: "text" },
      { name: "after_delay_minutes", label: "Delay after completion in minutes (0–86400)", type: "number" },
    ],
  },
  { action: "pause", label: "Pause", description: "Stop sending within ~15 seconds; unsent recipients are kept. Resume with send.", fields: [{ name: "id", label: "Campaign id", type: "hidden" }] },
  { action: "unqueue", label: "Unqueue", description: "Cancel unsent recipients and return the campaign to draft.", danger: true, fields: [{ name: "id", label: "Campaign id", type: "hidden" }] },
  { action: "edit", label: "Reopen for editing", description: "Cancel unsent recipients and return to draft so content can change.", fields: [{ name: "id", label: "Campaign id", type: "hidden" }] },
  { action: "mark_sent", label: "Mark as sent", description: "Close out a campaign with nothing left to send.", fields: [{ name: "id", label: "Campaign id", type: "hidden" }] },
  { action: "retry_failed", label: "Retry failed", description: "Requeue permanently failed recipients (never ambiguous ones); then send again.", fields: [{ name: "id", label: "Campaign id", type: "hidden" }] },
  { action: "delete", label: "Delete", description: "Delete the campaign and its queue rows.", danger: true, fields: [{ name: "id", label: "Campaign id", type: "hidden" }, { name: "confirm", label: "Type delete to confirm", type: "text", required: true }] },
  {
    action: "list_upsert",
    label: "Create or update list",
    description: "Address is the unique key.",
    fields: [
      { name: "name", label: "Name", type: "text", required: true },
      { name: "address", label: "Address", type: "email", required: true },
      { name: "description", label: "Description", type: "text" },
    ],
  },
  {
    action: "list_import",
    label: "Import members",
    description: "CSV/TSV or one email per line; optional name column. Upserts; invalid rows are skipped.",
    fields: [
      { name: "list_id", label: "List id", type: "hidden" },
      { name: "members", label: "Members", type: "textarea", required: true },
    ],
  },
  {
    action: "audience_import",
    label: "Import one-time mail-merge audience",
    description: "Create a one-time audience from a CSV (header row with an email column). Every other column becomes a merge tag: a `body` column fills {{body}}. Quoted fields may span lines. Returns data.listId for queue.",
    fields: [
      { name: "name", label: "Audience name", type: "text", required: true },
      { name: "csv", label: "CSV", type: "textarea", required: true },
    ],
  },
  {
    action: "mail_merge",
    label: "Mail merge (one step)",
    description: "Everything up to the send button in one step: checks every merge tag for every row, imports the CSV as a one-time audience, saves the draft, queues it (held; nothing sends), emails you a test personalized as the first recipient, and creates a one-time approval link. You still approve the exact count yourself.",
    fields: [
      { name: "name", label: "Audience name", type: "text", required: true },
      { name: "csv", label: "CSV (email column plus one column per merge tag, e.g. subject, body)", type: "textarea", required: true },
      { name: "from", label: "From", type: "text", required: true, help: "e.g. Amol Sarva <amol@lifex.vc>" },
      { name: "replyTo", label: "Reply-To", type: "email" },
      { name: "subject", label: "Subject", type: "text", required: true, help: "e.g. {{subject}} to take each row's subject column" },
      { name: "html", label: "HTML body", type: "textarea", required: true, help: "e.g. <p>{{body}}</p> plus a signature; line breaks in a value become <br>" },
      { name: "campaigns", label: "Campaign labels (comma separated)", type: "text" },
      { name: "tags", label: "Tags (comma separated)", type: "text" },
      { name: "skip_test", label: "Skip the test email to me", type: "checkbox" },
      { name: "skip_approval_link", label: "Skip the approval link", type: "checkbox" },
      { name: "send_window", label: "Send window for the approval (optional, e.g. 07:00-21:00 America/New_York)", type: "text" },
      { name: "confirm_recent_contact", label: "Queue even if recipients were contacted recently", type: "checkbox" },
    ],
  },
  {
    action: "person_save",
    label: "Save person",
    description: "Record something in the master people database: correct a name, note a fact, link two people, merge duplicates. Finds the person by id (from find_people) or by an email or phone; adds a new person if a name is given and nobody matches. Corrections are permanent: imports never overwrite them, and a new name also updates the mailing lists' greetings. Emails already queued keep the old wording.",
    fields: [
      { name: "id", label: "Person id", type: "text" },
      { name: "handle", label: "Or any email or phone they use", type: "text" },
      { name: "name", label: "Correct full name", type: "text" },
      { name: "goes_by", label: "First name to greet them with", type: "text", help: "Only if it differs from the first word of the name" },
      { name: "company", label: "Company", type: "text" },
      { name: "add_handles", label: "Emails or phones to add (comma separated)", type: "text" },
      { name: "merge_ids", label: "Ids of duplicates to merge into this person (comma separated)", type: "text", help: "Cannot be undone automatically. Never merge on name alone." },
      { name: "note", label: "Note", type: "textarea" },
      { name: "related_id", label: "Person id the note connects them to", type: "text", help: "e.g. note 'Father of Tom', related_id = Tom's id" },
      { name: "no_bulk", label: "Mass email", type: "select", options: [{ value: "", label: "Leave as is" }, { value: "true", label: "Never: only write to them personally" }, { value: "false", label: "Allowed" }] },
      { name: "source", label: "Where this came from", type: "text", help: "e.g. Amol, 31 Dec 2026" },
    ],
  },
  {
    action: "people_import",
    label: "Refresh people from a source",
    description: "Bulk add or update people from a JSON array of {name, company, handles[], dunbar_rank, closeness, emails, messages, known_since, last_contact, note, note_kind, at}. Matches on a shared email or phone, never on name, and leaves hand-corrected fields alone. Send worst ranks first when splitting into batches (2,000 rows or fewer each).",
    fields: [
      { name: "rows", label: "JSON rows", type: "textarea", required: true },
      { name: "source", label: "Source name", type: "text", required: true },
    ],
  },
  {
    action: "member_suppress",
    label: "Suppress member",
    description: "Unsubscribe one member from this list.",
    fields: [
      { name: "list_id", label: "List id", type: "hidden" },
      { name: "member_id", label: "Member id", type: "text", required: true },
    ],
  },
  {
    action: "list_suppress_targets",
    label: "Clean up by domain or address",
    description: "Mark active members of this list at the given exact domains (no subdomains) or addresses as blocked (reversible; nothing is deleted). Blank confirm = dry-run count; type suppress to apply.",
    danger: true,
    fields: [
      { name: "list_id", label: "List id", type: "hidden" },
      { name: "targets", label: "Domains or addresses (comma/newline separated)", type: "textarea", required: true },
      { name: "confirm", label: "Type suppress to apply (blank = dry run)", type: "text" },
    ],
  },
];

export const ACTION_HANDLERS: Record<string, Handler> = {
  async login_password(input) {
    const target = await followRedirect(() => signInWithPassword(fd({ email: String(input.get("email") ?? ""), password: String(input.get("password") ?? "") })));
    return target && !target.includes("error=")
      ? { ok: true, message: "Signed in.", next: "/ai" }
      : { ok: false, message: `Sign-in failed (${new URL(target ?? "/login?error=unknown", "http://x").searchParams.get("error") ?? "unknown"}).`, next: "/ai/login" };
  },
  async login_bypass(input) {
    const target = await followRedirect(() => bypassLogin(fd({ password: String(input.get("password") ?? "") })));
    return target && !target.includes("error=")
      ? { ok: true, message: "Signed in with bypass.", next: "/ai" }
      : { ok: false, message: `Bypass sign-in failed (${new URL(target ?? "/x?error=unknown", "http://x").searchParams.get("error") ?? "unknown"}).`, next: "/ai/login" };
  },
  async logout() {
    await followRedirect(() => signOutAction());
    return { ok: true, message: "Signed out.", next: "/ai" };
  },
  async save_draft(input) {
    const emailId = id(input);
    const res = await saveDraftAction(fd({
      id: emailId || undefined,
      from: String(input.get("from") ?? ""),
      replyTo: String(input.get("replyTo") ?? input.get("reply_to") ?? ""),
      subject: String(input.get("subject") ?? ""),
      html: String(input.get("html") ?? ""),
      recipients: String(input.get("recipients") ?? ""),
      campaigns: String(input.get("campaigns") ?? ""),
      tags: String(input.get("tags") ?? ""),
    }));
    return { ok: true, message: emailId ? "Draft saved." : "Draft created.", next: campaignPage(res.id), data: { id: res.id } };
  },
  async template_from_campaign(input) {
    const res = await templateFromCampaign(id(input), String(input.get("name") ?? ""));
    return "error" in res ? { ok: false, message: res.error ?? "Could not save the template." } : { ok: true, message: `Saved template "${res.name}".`, data: { templateId: res.id, editUrl: `/email/templates/${res.id}` } };
  },
  async campaign_replace_link(input) {
    const res = await replaceCampaignLinkAction(fd({ id: id(input), find: String(input.get("find") ?? ""), replace: String(input.get("replace") ?? ""), templates: input.get("templates") === "yes" ? "yes" : "" }));
    return res.error
      ? { ok: false, message: res.error }
      : { ok: true, message: `Replaced ${res.campaignReplacements} occurrence(s) in the campaign and updated ${res.templatesUpdated} template(s). Approve again before it sends.`, next: campaignPage(id(input)), data: res };
  },
  async duplicate(input) {
    const { data: email, error } = await getSupabaseAdmin().from("emails").select("from_address, reply_to, subject, html, campaigns, tags").eq("id", id(input)).maybeSingle();
    if (error || !email) return { ok: false, message: error?.message ?? "Campaign not found" };
    const res = await saveDraftAction(fd({
      from: email.from_address,
      replyTo: email.reply_to ?? "",
      subject: email.subject,
      html: email.html,
      recipients: "",
      campaigns: (email.campaigns ?? []).join(","),
      tags: (email.tags ?? []).join(","),
    }));
    return { ok: true, message: "Duplicated into a new draft.", next: campaignPage(res.id), data: { id: res.id } };
  },
  async test_to_me(input) {
    const res = await sendQueuedTestAction(fd({ id: id(input) }));
    return res.error ? { ok: false, message: res.error } : { ok: true, message: `Test sent to ${res.sentTo}${res.personalizedAs ? `, personalized as ${res.personalizedAs}` : ""}.` };
  },
  async test_send(input) {
    const { data: email, error } = await getSupabaseAdmin().from("emails").select("from_address, reply_to, subject, html, text, campaigns, tags").eq("id", id(input)).maybeSingle();
    if (error || !email) return { ok: false, message: error?.message ?? "Campaign not found" };
    const res = await sendTestAction(fd({
      id: id(input),
      mode: "test",
      from: email.from_address,
      replyTo: email.reply_to ?? "",
      subject: email.subject,
      html: email.html,
      text: email.text ?? "",
      recipients: String(input.get("recipients") ?? ""),
      campaigns: (email.campaigns ?? []).join(","),
      tags: (email.tags ?? []).join(","),
    }));
    return res.error ? { ok: false, message: res.error } : { ok: true, message: `Test sent to ${res.sent} recipient(s).` };
  },
  async queue(input) {
    const listIds = input.getAll("list_id").map(String).filter(Boolean);
    if (!listIds.length) return { ok: false, message: "Select at least one list_id." };
    return queueToLists(id(input), listIds, input.get("confirm_recent_contact") === "yes");
  },
  async request_send(input) {
    const emailId = id(input);
    const res = await createSendRequestAction(fd({
      id: emailId,
      send_window: String(input.get("send_window") ?? ""),
      send_at: String(input.get("send_at") ?? ""),
      note: String(input.get("note") ?? ""),
    }));
    return res.error || !res.url
      ? { ok: false, message: res.error ?? "Could not create the approval link." }
      : {
          ok: true,
          message: `Approval link for ${res.unsent?.toLocaleString("en-US")} recipients (expires ${res.expiresAt}). Give this URL to the operator; it works once: ${res.url}`,
          next: campaignPage(emailId),
          data: { approvalUrl: res.url, expiresAt: res.expiresAt, unsent: res.unsent },
        };
  },
  async send(input) {
    const emailId = id(input);
    const res = await sendQueuedEmailAction(fd({
      id: emailId,
      releaseConfirmation: buildQueueReleaseConfirmation(emailId),
      expectedRecipients: String(input.get("confirm_recipients") ?? ""),
      sendAt: String(input.get("send_at") ?? ""),
      sendWindow: String(input.get("send_window") ?? ""),
      afterCampaignId: String(input.get("after_campaign_id") ?? ""),
      afterApprovalId: String(input.get("after_approval_id") ?? ""),
      afterDelayMinutes: String(input.get("after_delay_minutes") ?? "0"),
    }));
    return res.error
      ? { ok: false, message: res.error }
      : { ok: true, message: `Approved ${res.recipients} recipients. ${res.detail ?? ""}`, next: campaignPage(emailId), data: { recipients: res.recipients, dispatched: res.dispatched } };
  },
  async pause(input) {
    const res = await pauseQueuedEmailAction(fd({ id: id(input) }));
    return res.error ? { ok: false, message: res.error } : { ok: true, message: `Paused; ${res.paused} unsent kept, ${res.processing} in flight.` };
  },
  async unqueue(input) {
    const res = await cancelEmailAction(fd({ id: id(input) }));
    return res.error ? { ok: false, message: res.error } : { ok: true, message: "Unqueued; campaign is a draft again." };
  },
  async edit(input) {
    const res = await editQueuedEmailAction(fd({ id: id(input) }));
    return res.error ? { ok: false, message: res.error } : { ok: true, message: "Reopened as a draft; use save_draft to change content." };
  },
  async mark_sent(input) {
    const res = await markCampaignSentAction(fd({ id: id(input) }));
    return res.error ? { ok: false, message: res.error } : { ok: true, message: "Marked as sent." };
  },
  async retry_failed(input) {
    const res = await requeueDeadAction(fd({ emailId: id(input) }));
    return { ok: true, message: `Requeued ${res.requeued} failed recipients; campaign is back in the queue — use send.` };
  },
  async delete(input) {
    if (String(input.get("confirm") ?? "").trim().toLowerCase() !== "delete") return { ok: false, message: 'Type "delete" in confirm.' };
    const res = await deleteEmailAction(fd({ id: id(input) }));
    return res.error ? { ok: false, message: res.error } : { ok: true, message: "Deleted.", next: "/ai/campaigns" };
  },
  async list_upsert(input) {
    await upsertListAction(fd({ name: String(input.get("name") ?? ""), address: String(input.get("address") ?? ""), description: String(input.get("description") ?? "") }));
    return { ok: true, message: "List saved.", next: "/ai/lists" };
  },
  async list_import(input) {
    const listId = id(input, "list_id");
    const res = await importMembersAction(fd({ listId, members: String(input.get("members") ?? "") }));
    return { ok: true, message: `Imported: ${res.upserted} upserted, ${res.skippedInvalid} invalid, ${res.skippedDuplicate} duplicate.`, next: `/ai/lists/${listId}`, data: res };
  },
  async audience_import(input) {
    const res = await importOneTimeAudienceAction(fd({ name: String(input.get("name") ?? "").trim(), csv: String(input.get("csv") ?? "") }));
    if (!res.ok) return { ok: false, message: res.error ?? "Import failed." };
    return {
      ok: true,
      message: `Imported ${res.imported} recipient(s) (skipped ${res.skippedInvalid} invalid, ${res.skippedDuplicate} duplicate). Merge tags: ${res.headers.filter(Boolean).map((h) => `{{${h}}}`).join(" ")}.`,
      next: `/ai/lists/${res.list.id}`,
      data: { listId: res.list.id, imported: res.imported, skippedInvalid: res.skippedInvalid, skippedDuplicate: res.skippedDuplicate, headers: res.headers },
    };
  },
  async mail_merge(input) {
    const csv = String(input.get("csv") ?? "");
    const subject = String(input.get("subject") ?? "");
    const html = String(input.get("html") ?? "");
    const check = checkMailMerge(csv, subject, html);
    if (!check.ok) return { ok: false, message: check.message };

    const audience = await importOneTimeAudienceAction(fd({ name: String(input.get("name") ?? "").trim(), csv }));
    if (!audience.ok) return { ok: false, message: audience.error ?? "Import failed." };
    const listId = audience.list.id;
    const done: string[] = [`Imported ${audience.imported} recipient(s) (skipped ${audience.skippedInvalid} invalid, ${audience.skippedDuplicate} duplicate).`];
    const data: Record<string, unknown> = { listId, imported: audience.imported, skippedInvalid: audience.skippedInvalid, skippedDuplicate: audience.skippedDuplicate };
    const stop = (message: string, next?: string): ActionResult => ({ ok: false, message: `${done.join(" ")} Stopped: ${message}`, next, data });

    let emailId: string;
    try {
      const draft = await saveDraftAction(fd({
        from: String(input.get("from") ?? ""),
        replyTo: String(input.get("replyTo") ?? input.get("reply_to") ?? ""),
        subject,
        html,
        recipients: "",
        campaigns: String(input.get("campaigns") ?? ""),
        tags: String(input.get("tags") ?? ""),
      }));
      emailId = draft.id;
    } catch (error) {
      return stop(`saving the draft failed: ${errorMessage(error)}`);
    }
    data.id = emailId;
    data.emailId = emailId;
    done.push("Draft saved.");

    const queued = await queueToLists(emailId, [listId], yes(input, "confirm_recent_contact"));
    if (!queued.ok) return stop(queued.message, campaignPage(emailId));
    data.queued = queued.data?.queued;
    if (typeof queued.data?.queued !== "number") {
      done.push(queued.message);
      return { ok: true, message: done.join(" "), next: campaignPage(emailId), data };
    }
    done.push(`Queued ${queued.data.queued} (held; nothing sends until you approve).`);

    if (!yes(input, "skip_test")) {
      const test = await sendQueuedTestAction(fd({ id: emailId }));
      if (test.error) return stop(`the test email failed: ${test.error}`, campaignPage(emailId));
      data.testSentTo = test.sentTo;
      done.push(`Test sent to ${test.sentTo}${test.personalizedAs ? `, personalized as ${test.personalizedAs}` : ""}.`);
    }

    if (!yes(input, "skip_approval_link")) {
      const request = await createSendRequestAction(fd({ id: emailId, send_window: String(input.get("send_window") ?? ""), send_at: "", note: `Mail merge: ${audience.imported} personalized emails.` }));
      if (request.error || !request.url) return stop(request.error ?? "could not create the approval link.", campaignPage(emailId));
      data.approvalUrl = request.url;
      data.unsent = request.unsent;
      done.push(`Approve the send of ${request.unsent?.toLocaleString("en-US")} here (works once, expires ${request.expiresAt}): ${request.url}`);
    } else {
      done.push("When ready, press Send on the Queue page.");
    }
    return { ok: true, message: done.join(" "), next: campaignPage(emailId), data };
  },
  async list_suppress_targets(input) {
    const listId = id(input, "list_id");
    const res = await suppressListTargetsAction(fd({ listId, targets: String(input.get("targets") ?? ""), confirm: String(input.get("confirm") ?? "") }));
    if (res.error) return { ok: false, message: res.error };
    const detail = Object.entries(res.counts ?? {}).map(([key, n]) => `${key}: ${n}`).join(", ");
    return { ok: true, message: `${res.dryRun ? "Dry run: would block" : "Blocked"} ${res.total} member(s). ${detail}`, next: `/ai/lists/${listId}`, data: { dryRun: res.dryRun, counts: res.counts, total: res.total } };
  },
  async person_save(input) {
    const person = await savePerson(personInputFromForm(input));
    return { ok: true, message: `Saved ${person.name} (id ${person.id}).`, next: `/ai/people?q=id:${person.id}`, data: { person } };
  },
  async people_import(input) {
    const counts = await importPeople(String(input.get("rows") ?? ""), id(input, "source"));
    return { ok: true, message: `Added ${counts.added}, updated ${counts.updated}.`, next: "/ai/people", data: counts };
  },
  async member_suppress(input) {
    const listId = id(input, "list_id");
    await suppressListMemberAction(fd({ listId, memberId: id(input, "member_id") }));
    return { ok: true, message: "Member suppressed.", next: `/ai/lists/${listId}` };
  },
};

export const PUBLIC_ACTIONS = new Set(["login_password", "login_bypass", "logout"]);

export async function runAction(name: string, input: FormData): Promise<ActionResult> {
  const handler = ACTION_HANDLERS[name];
  if (!handler) return { ok: false, message: `Unknown action "${name}". See /ai for the catalog.` };
  try {
    return await handler(input);
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}
