/**
 * POST /api/webhooks/ses
 *
 * Receives SNS notifications from Amazon SES and writes events into
 * the `provider_events` table so the analytics page can display them.
 *
 * AWS setup (one-time, manual):
 *  1. In SES → Configuration Sets → your set → Event Destinations, add an
 *     SNS destination for the event types you care about.
 *  2. Create an SNS topic, subscribe this URL:
 *       https://<your-domain>/api/webhooks/ses
 *  3. SNS sends a SubscriptionConfirmation first — this handler auto-confirms it.
 *
 * Event deduplication: SNS delivers at-least-once, so retries after a 500 would
 * otherwise create duplicate rows; the partial unique index
 * provider_events_message_event_unique_idx rejects repeats. Delivered/opened
 * events are flagged on the campaign's delivery ledger instead of stored as rows
 * (see src/lib/deliveryLedger.ts).
 */

import { createVerify } from "crypto";
import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { logError } from "@/lib/logger";
import { checkRateLimitSync } from "@/lib/rateLimit";
import { isSoftBounce, slimSesEvent } from "@/lib/sesEventSlim";
import { firstTagUuid, markDeliveryAccepted, recordDeliveryEvent } from "@/lib/deliveryLedger";

// ── SNS message signature verification ────────────────────────────────────────
// Cache signing certs in memory so we don't fetch the same PEM on every event.
const certCache = new Map<string, string>();

async function fetchSigningCert(certUrl: string): Promise<string> {
  const cached = certCache.get(certUrl);
  if (cached) return cached;

  // Only accept HTTPS certs from SNS hostnames.
  const u = new URL(certUrl);
  if (u.protocol !== "https:" || !/^sns\.[a-z0-9-]+\.amazonaws\.com$/.test(u.hostname)) {
    throw new Error("Untrusted SigningCertURL");
  }

  const res = await fetch(certUrl, { next: { revalidate: 3600 } });
  if (!res.ok) throw new Error(`Failed to fetch signing cert: ${res.status}`);
  const pem = await res.text();
  certCache.set(certUrl, pem);
  return pem;
}

// Build the canonical string-to-sign per AWS SNS spec.
function buildStringToSign(msg: Record<string, unknown>): string {
  const type = msg["Type"] as string;
  const fields =
    type === "Notification"
      ? ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"]
      : ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];

  return fields
    .filter((k) => msg[k] !== undefined && msg[k] !== null)
    .map((k) => `${k}\n${msg[k]}\n`)
    .join("");
}

function verifyWithAlgorithm(algorithm: string, pem: string, stringToSign: string, signature: string): boolean {
  const verifier = createVerify(algorithm);
  verifier.update(stringToSign, "utf8");
  verifier.end();
  return verifier.verify(pem, Buffer.from(signature, "base64"));
}

async function verifySnsSignature(body: Record<string, unknown>): Promise<{ valid: boolean; reason?: string }> {
  try {
    const certUrl = body["SigningCertURL"] as string | undefined;
    const signature = body["Signature"] as string | undefined;
    const sigVer = body["SignatureVersion"] as string | undefined;
    if (!certUrl || !signature) return { valid: false, reason: "missing_cert_or_signature" };

    const algorithms = sigVer === "2"
      ? ["RSA-SHA256", "sha256WithRSAEncryption"]
      : ["RSA-SHA1", "sha1WithRSAEncryption"];
    const pem = await fetchSigningCert(certUrl);
    const stringsToSign = [buildStringToSign(body)];

    for (const stringToSign of stringsToSign) {
      for (const algorithm of algorithms) {
        if (verifyWithAlgorithm(algorithm, pem, stringToSign, signature)) {
          return { valid: true };
        }
      }
    }

    return { valid: false, reason: "signature_mismatch" };
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

function expectedSnsTopicArn(): string | null {
  return process.env.AWS_SES_SNS_TOPIC_ARN?.trim() || null;
}

function isExpectedTopic(body: Record<string, unknown>): boolean {
  const expected = expectedSnsTopicArn();
  if (!expected) return true;
  return body["TopicArn"] === expected;
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
}

function extractRecipient(sesEventType: string, sesEvent: Record<string, unknown>): string | null {
  const mail = sesEvent["mail"] as Record<string, unknown> | undefined;
  const destination = toStringArray(mail?.["destination"]);

  if (sesEventType === "Delivery") {
    const delivery = sesEvent["delivery"] as Record<string, unknown> | undefined;
    return toStringArray(delivery?.["recipients"])[0] ?? destination[0] ?? null;
  }

  if (sesEventType === "Bounce") {
    const bounce = sesEvent["bounce"] as Record<string, unknown> | undefined;
    const recipients = bounce?.["bouncedRecipients"] as Array<Record<string, unknown>> | undefined;
    return (recipients?.[0]?.["emailAddress"] as string | undefined) ?? destination[0] ?? null;
  }

  if (sesEventType === "Complaint") {
    const complaint = sesEvent["complaint"] as Record<string, unknown> | undefined;
    const recipients = complaint?.["complainedRecipients"] as Array<Record<string, unknown>> | undefined;
    return (recipients?.[0]?.["emailAddress"] as string | undefined) ?? destination[0] ?? null;
  }

  const commonHeaders = mail?.["commonHeaders"] as Record<string, unknown> | undefined;
  return toStringArray(commonHeaders?.["to"])[0] ?? destination[0] ?? null;
}

async function logWebhookFailure(message: string, payload: Record<string, unknown>) {
  try {
    await logError({
      source: "ses-webhook",
      message,
      payload,
    });
  } catch (err) {
    console.warn("[ses-webhook] failed to write error log", err);
  }
}

const SES_EVENT_MAP: Record<string, string> = {
  Send: "sent",
  Delivery: "delivered",
  Bounce: "bounced",
  Complaint: "complained",
  Open: "opened",
  Click: "clicked",
  Reject: "rejected",
  "Rendering Failure": "rendering_failure",
};

const MAX_WEBHOOK_BODY_BYTES = 256_000;

// SES event types the webhook persists. Override with SES_WEBHOOK_STORED_EVENTS
// (comma-separated SES names, e.g. "Bounce,Complaint,Delivery") to restore
// per-recipient engagement rows when the database can afford them.
const DEFAULT_STORED_SES_EVENTS = ["Bounce", "Complaint", "Reject", "Rendering Failure"];
function storedSesEventTypes(): Set<string> {
  const raw = process.env.SES_WEBHOOK_STORED_EVENTS?.trim();
  const names = raw ? raw.split(",").map((name) => name.trim()).filter(Boolean) : DEFAULT_STORED_SES_EVENTS;
  return new Set(names);
}
const SES_RECOVERY_DEFER_UNTIL = Date.parse("2026-08-10T11:18:00Z");

export async function POST(request: Request) {
  if (Date.now() < SES_RECOVERY_DEFER_UNTIL) {
    return NextResponse.json(
      { error: "SES event ingestion temporarily deferred for database recovery" },
      { status: 503, headers: { "Retry-After": "60" } },
    );
  }

  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0].trim() ??
    request.headers.get("x-real-ip") ??
    "unknown";
  // Avoid two database operations per SNS delivery. During a large campaign,
  // DB-backed webhook limiting amplifies SNS retries precisely when Supabase
  // is under pressure. SNS signature verification below remains authoritative.
  const { allowed } = checkRateLimitSync(`ses-webhook:${ip}`, 30, 60_000);
  if (!allowed) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  }

  let body: Record<string, unknown>;

  try {
    const text = await request.text();
    if (text.length > MAX_WEBHOOK_BODY_BYTES) {
      return NextResponse.json({ error: "Payload too large" }, { status: 413 });
    }
    body = JSON.parse(text);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const messageType = body["Type"] as string | undefined;

  // ── SNS signature verification ─────────────────────────────────────────────
  // Reject forged or tampered notifications before doing any DB work.
  const signatureVerification = await verifySnsSignature(body);
  if (!signatureVerification.valid) {
    console.warn("[ses-webhook] SNS signature verification failed");
    await logWebhookFailure("SNS signature verification failed", {
      messageType,
      topicArn: body["TopicArn"],
      signingCertUrl: body["SigningCertURL"],
      signatureVersion: body["SignatureVersion"],
      reason: signatureVerification.reason,
    });
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  if (!isExpectedTopic(body)) {
    console.warn("[ses-webhook] unexpected SNS topic", body["TopicArn"]);
    await logWebhookFailure("Unexpected SNS topic", {
      messageType,
      topicArn: body["TopicArn"],
      expectedTopicArn: expectedSnsTopicArn(),
    });
    return NextResponse.json({ error: "Unexpected topic" }, { status: 403 });
  }

  // ── SNS Subscription Confirmation ─────────────────────────────────────────
  if (messageType === "SubscriptionConfirmation") {
    const subscribeUrl = body["SubscribeURL"] as string | undefined;
    if (!subscribeUrl) {
      return NextResponse.json({ error: "Missing SubscribeURL" }, { status: 400 });
    }

    try {
      const url = new URL(subscribeUrl);
      // Accept only SNS service endpoints — not arbitrary *.amazonaws.com hosts.
      if (!/^sns\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname)) {
        return NextResponse.json({ error: "Invalid SubscribeURL host" }, { status: 400 });
      }
      if (url.protocol !== "https:") {
        return NextResponse.json({ error: "SubscribeURL must use HTTPS" }, { status: 400 });
      }
    } catch {
      return NextResponse.json({ error: "Malformed SubscribeURL" }, { status: 400 });
    }

    try {
      const confirmResponse = await fetch(subscribeUrl);
      if (!confirmResponse.ok) {
        throw new Error(`SNS confirmation returned HTTP ${confirmResponse.status}`);
      }
      console.info("[ses-webhook] SNS subscription confirmed");
    } catch (err) {
      console.error("[ses-webhook] Failed to confirm SNS subscription", err);
      await logWebhookFailure("Subscription confirmation failed", {
        error: err instanceof Error ? err.message : String(err),
        topicArn: body["TopicArn"],
      });
      return NextResponse.json({ error: "Subscription confirmation failed" }, { status: 500 });
    }

    return NextResponse.json({ ok: true, action: "subscription_confirmed" });
  }

  // ── SNS Notification ───────────────────────────────────────────────────────
  if (messageType !== "Notification") {
    return NextResponse.json({ ok: true, action: "ignored" });
  }

  let sesEvent: Record<string, unknown>;
  try {
    sesEvent = JSON.parse(body["Message"] as string);
  } catch {
    await logWebhookFailure("Could not parse SNS Message as JSON", {
      messageType,
      topicArn: body["TopicArn"],
      messageId: body["MessageId"],
    });
    return NextResponse.json({ error: "Could not parse SNS Message as JSON" }, { status: 400 });
  }

  const sesEventType = sesEvent["eventType"] as string | undefined;
  if (!sesEventType) {
    return NextResponse.json({ ok: true, action: "ignored_no_event_type" });
  }

  // Only events that change who we may email next (and feed the circuit
  // breaker) touch the database. Send/Delivery/Open/Click arrive once or more
  // per recipient; per-campaign totals for those come from SES aggregate
  // metrics polled by the worker, so a large send costs no per-email writes.
  if (!storedSesEventTypes().has(sesEventType)) {
    return NextResponse.json({ ok: true, action: "aggregate_only" });
  }

  // Soft bounces (full mailbox, server busy) change nothing: only permanent
  // bounces unsubscribe anyone or count toward the circuit breaker, and SES
  // keeps the totals. They are most of the stored volume, and SES gives up on
  // them 14 hours after the send, all at once, which took the database down on
  // 2027-01-01.
  if (isSoftBounce(sesEvent) && process.env.SES_WEBHOOK_STORE_SOFT_BOUNCES !== "on") {
    return NextResponse.json({ ok: true, action: "soft_bounce_not_stored" });
  }

  const eventType = SES_EVENT_MAP[sesEventType] ?? sesEventType.toLowerCase();
  const mail = sesEvent["mail"] as Record<string, unknown> | undefined;
  const messageId = (mail?.["messageId"] as string | undefined) ?? null;
  const recipient = extractRecipient(sesEventType, sesEvent);

  const supabase = getSupabaseAdmin();

  // The bulk worker tags every message with its campaign and durable queue id.
  // The campaign tag attributes the event without reading mail_queue, which
  // matters twice: it saves a query per event, and after a finished campaign is
  // compacted its queue rows no longer exist but late opens/clicks still arrive.
  const mailTags = mail?.["tags"] as Record<string, unknown> | undefined;
  let emailId: string | null = firstTagUuid(mailTags, "campaign_id");
  const queueId: string | null = firstTagUuid(mailTags, "queue_id");

  // Recovery path for the narrow crash window where SES accepted a batch but the
  // worker exited before it checkpointed. Rows the autopilot parked as ambiguous
  // (worker died or SES never answered) were never retried; SES's own Send event
  // proves they did go out. Only Send events need the queue row.
  if (queueId && (sesEventType === "Send" || !emailId)) {
    // The generated Supabase types for mail_queue are stale (resolve to never).
    type QueueRowFacts = { email_id: string | null; status: string | null; last_error: string | null };
    const { data: taggedData } = await supabase
      .from("mail_queue")
      .select("email_id, status, last_error")
      .eq("id", queueId)
      .maybeSingle();
    const taggedQueueRow = taggedData as QueueRowFacts | null;
    emailId = emailId ?? taggedQueueRow?.email_id ?? null;

    const parkedAsAmbiguous =
      taggedQueueRow?.status === "dead" && String(taggedQueueRow.last_error ?? "").startsWith("ambiguous_claim:");
    if (messageId && (taggedQueueRow?.status === "processing" || parkedAsAmbiguous) && sesEventType === "Send") {
      const now = new Date();
      const { data: flipped } = await supabase
        .from("mail_queue")
        .update({
          status: "succeeded",
          ses_message_id: messageId,
          send_date: now.toISOString().slice(0, 10),
          locked_at: null,
          last_error: null,
          updated_at: now.toISOString(),
        })
        .eq("id", queueId)
        .eq("status", parkedAsAmbiguous ? "dead" : "processing")
        .select("id");
      if (flipped?.length && taggedQueueRow?.email_id) {
        await markDeliveryAccepted(supabase, taggedQueueRow.email_id, recipient);
      }
    }
  }

  // Untagged sends (test sends, SMTP path): fall back to the stored message id.
  if (!emailId && messageId) {
    const { data: queueRow } = await supabase
      .from("mail_queue")
      .select("email_id")
      .eq("ses_message_id", messageId)
      .maybeSingle();
    emailId = queueRow?.email_id ?? null;
  }

  // A Send event only says SES accepted the message, which the worker already
  // recorded (and which the recovery above uses). Nothing reads stored Send
  // rows, and at one per recipient they are the bulk of a large campaign's
  // event volume, so they are not persisted.
  if (sesEventType === "Send") {
    return NextResponse.json({ ok: true, action: "send_not_stored" });
  }

  if (!emailId) {
    const commonHeaders = mail?.["commonHeaders"] as Record<string, unknown> | undefined;
    const subject = commonHeaders?.["subject"];
    if (typeof subject === "string" && subject.trim()) {
      const { data: matches } = await supabase
        .from("emails")
        .select("id")
        .eq("subject", subject.trim())
        .limit(2);
      if (matches?.length === 1) emailId = matches[0].id;
    }
  }

  // Delivered/opened events are the two every recipient produces. They are
  // folded into the campaign's delivery ledger (one tiny row per recipient)
  // instead of becoming ~500-byte rows each; bounces, complaints and clicks keep
  // their rows because they carry evidence and link detail. The ledger call also
  // sets the flag for those, and answers 'row' whenever a row should be stored.
  const ledger = await recordDeliveryEvent(supabase, { emailId, recipient, eventType });
  if (ledger === "flagged") {
    return NextResponse.json({ ok: true, event_type: eventType, stored: "ledger" });
  }

  // ── Insert event ───────────────────────────────────────────────────────────
  // Deduplication: SNS delivers at-least-once, so retries after a 500 would
  // create duplicate rows. The partial unique index
  // provider_events_message_event_unique_idx rejects repeats of the same
  // (message_id, event_type) — except Open/Click, which are engagement events
  // and intentionally keep one row per occurrence. Letting the index handle it
  // saves a pre-select round trip on every event.
  const { error } = await supabase.from("provider_events").insert({
    provider: "ses",
    event_type: eventType,
    message_id: messageId,
    recipient,
    email_id: emailId,
    payload: slimSesEvent(sesEvent) as import("@/supabase/types").Json,
  });

  if (error?.code === "23505") {
    return NextResponse.json({ ok: true, action: "duplicate_ignored" });
  }

  if (error) {
    // No error_logs write here: when the insert failed the database is usually
    // the problem, and a second write per failed event doubles the load while
    // SNS retries. SNS redelivers, so nothing is lost.
    console.error("[ses-webhook] Failed to insert provider_event", eventType, messageId, error.message);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  // ── Suppress on hard bounce or complaint ───────────────────────────────────
  if (recipient && (sesEventType === "Bounce" || sesEventType === "Complaint")) {
    const bounce = sesEvent["bounce"] as Record<string, unknown> | undefined;
    const bounceType = bounce?.["bounceType"] as string | undefined;

    if (sesEventType === "Complaint" || bounceType === "Permanent") {
      await supabase
        .from("list_members")
        .update({
          status: "unsubscribed",
          unsubscribed_at: new Date().toISOString(),
        })
        .eq("email", recipient)
        .eq("status", "active");
    }
  }

  return NextResponse.json({ ok: true, event_type: eventType });
}
