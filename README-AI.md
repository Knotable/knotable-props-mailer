# README-AI.md — Agent Context for knotable-props-mailer

For Next.js behavior, read the version-matched bundled documentation under `node_modules/next/dist/docs/`; this checkout targets Next.js `16.3.4`. Do not rely on older framework conventions from memory.

> **For AI agents**: Read this file at the start of every task on this project. It is the authoritative, human-maintained snapshot of what this codebase is, how it's structured, and the conventions you must follow. It supersedes re-deriving structure from scratch. Update it when you learn something new or make a significant structural change.

> **Canonical AI guide**: This file consolidates the former `AGENTS.md`, `CLAUDE.md`, and `docs/ai-operator-runbook.md` instructions. Read this file completely at the start of every task; the other files are compatibility pointers only.

> **Startup behavior**: If the user's opening request is broad, vague, or asks what you can do in this project, offer the AI Startup Menu below. If the user asks for a specific task, do that task instead of showing the menu.

> **Commit and push edits**: When an AI agent makes repo edits, commit the intentional changes and push the branch to GitHub so the live Vercel deployment can pick them up, unless the user explicitly says not to. Stage only the files changed for the task; never sweep unrelated local work into the commit.

> **Parked-items prompt (updated 2026-09-28):** At the start of the next substantive Props Mailer interaction, check the **PARKED — needs a human or new permissions** list below and raise any still-open item in one or two sentences (merge to `master` first, then GitHub/Vercel/IAM settings). Remove items from that list as they are verified done. The older AWS-native (S3/DynamoDB/OIDC) plane is now optional hardening, not a prerequisite for sending.

---

## ONE-CLICK UNSUBSCRIBE (2026-12-31)

Every bulk send carries `List-Unsubscribe` + `List-Unsubscribe-Post` headers with a signed per-recipient link to `/api/unsubscribe/{address}/{signature}` (`scripts/lib/unsubscribe-link.mjs`). POST opts the address out of every list; GET only shows a confirm button, because link scanners open links. For the body, use `<a ses:no-track href="{{unsubscribe_url|mailto:a@sarva.co?subject=Unsubscribe}}">`: the worker fills the tag, and tests show the mailto fallback. The secret is `app_settings.unsubscribe_secret`, created by the first send; never change it, or links in sent email stop working.

## COMPACT LIST STORAGE (2026-12-31)

`list_members` is a **view** over `list_contacts` (one row per address) and `list_memberships` (one narrow row per list + contact, keyed by `lists.list_no`). Migrations `20261231_1_save_list_members.sql` then `20261231_2_compact_list_storage.sql`; deploy the app between them.

- Read, `.insert()`, `.update()` and `.delete()` on `list_members` work as before (INSTEAD OF triggers). **`.upsert(..., { onConflict })` does not**: use `saveListMembers()` (`src/lib/listMembers.ts`) / rpc `save_list_members`.
- `guard_list_membership` keeps globally blocked addresses blocked and never moves an opted-out membership back to `active` unless `metadata.resubscribed_at` changes.
- Do not store import leftovers in `metadata`: only what sending, suppression or the UI reads. Never put a rank in `name`/`display_name`; those reach greetings and the To line (importer now writes `list_rank`).
- `import_list_members`, `suppress_recipients` and the signup functions from the never-merged 2026-09-17 overnight build still exist in the live database. Nothing calls them, and those that use `ON CONFLICT` on `list_members` fail now that it is a view.

---

## MCP SERVER — `/api/mcp` (2026-12-16)

Remote MCP (Streamable HTTP, stateless JSON) so Claude and other agents drive the mailer as a connector, Resend-style. Code: `src/lib/mcp/server.ts`, `src/app/api/mcp/[[...token]]/route.ts`, tests `src/lib/mcp/server.test.ts`.

- **Auth:** `MCP_TOKEN` env (>= 24 chars). Send `Authorization: Bearer <token>`, or use `https://<app>/api/mcp/<token>` for clients that take only a URL (claude.ai custom connectors). Unset token = endpoint disabled.
- **How it works:** each call mints a 5-minute bypass cookie and calls the app's own `/ai` JSON pages and `/ai/do/<action>`, so every guard is identical to the UI. Requires the bypass password to be configured. With Vercel Deployment Protection on, set `VERCEL_AUTOMATION_BYPASS_SECRET`.
- **Tools:** reads `get_status`, `list_campaigns`, `get_campaign`, `get_campaign_log`, `get_campaign_outcomes`, `get_campaign_analytics`, `list_lists`, `get_list`; plus every `/ai` action from `ACTION_SPECS` (sign-in/out excluded), generated automatically — new actions appear as tools with no MCP change.

## AI PLANS — how an agent gets work done without reaching the app (2026-12-02)

Cloud agent sessions usually cannot reach `knotable-props-mailer.vercel.app` (network policy) and must never hold the operator's password. Instead the agent **writes a plan**, the operator reviews it on **Plans** (`/plans`, admin-only) and taps **Run** with their password. Code: `scripts/lib/plan-core.mjs` (format, sealing, references), `src/lib/plans.ts` (catalog, review checks, run), `src/app/(dashboard)/plans/`.

**Plan format** (JSON, `version: 1`):

```json
{
  "version": 1,
  "title": "Invite Veeral and Fernando",
  "summary": "Optional context shown on the review page.",
  "steps": [
    { "action": "invite_users", "fields": { "emails": "veeral@lifex.vc, fernando@lifex.vc" }, "note": "Shown under the step" },
    { "action": "save_draft", "fields": { "from": "Amol Sarva <a@sarva.co>", "subject": "…", "html": "…" } },
    { "action": "test_send", "fields": { "id": "{{step2.id}}", "recipients": "a@sarva.co" } }
  ]
}
```

- Actions: every `/ai` action except sign-in/out (field names exactly as in `ACTION_SPECS`, `src/lib/ai/actions.ts`), plus plan-only admin actions `invite_users` (`emails`, `can_send`) and `set_user_access` (`email`, `role` admin|user, `can_send` yes|no). Multi-value fields (e.g. `list_id`) take a list; checkboxes take `true` or `"yes"`.
- `{{stepN.path}}` inserts a value from an earlier step's result `data` (e.g. `{{step1.id}}` from `save_draft`/`duplicate`). A missing value fails the step instead of running it half-filled.
- Running: once per exact text (SHA-256 digest; any edit is a new plan), as the signed-in admin, top to bottom, stopping at the first failure. Same server actions as the UI, so exact-count send approval, content digest and subject guards all apply. The run log is saved as `app_settings` `ai_plan_run:<digest>`; the operator copies it back to the agent with **Copy results for Claude**.

**Delivery.** The repo is public, so plans are sealed (X25519 + HKDF-SHA256 + AES-256-GCM) to the app's key. The operator creates the key once on `/plans` (private half stays in `app_settings` `ai_plan_key`) and gives the agent the public half (`x25519:…`), which is committed as `plan-key.pub` on the `ai-plans` branch. To publish:

```bash
git worktree add ../ai-plans ai-plans   # or: git switch --orphan ai-plans in a fresh worktree
node scripts/plan-seal.mjs plan.json --key-file ../ai-plans/plan-key.pub --dir ../ai-plans
cd ../ai-plans && git add plans && git commit -m "Plan: <title>" && git push origin ai-plans
```

The operator taps **Check GitHub for new plans**. The index lists only file names; titles and contents are encrypted. `ai-plans` is never merged or deployed. Fallback with no key: the operator can paste plan JSON (sealed or plain) into **Paste a plan**. Optional env: `AI_PLAN_GITHUB_REPO`, `AI_PLAN_GITHUB_BRANCH`, `AI_PLAN_GITHUB_TOKEN` (only if the unauthenticated GitHub API rate limit is hit).

## ONE-STEP MAIL MERGE (2026-12-03)

A personalized send is now **one plan step**: `mail_merge`. It (1) checks the CSV and that every `{{tag}}` in the subject and HTML has a value for every row (or a `{{tag|fallback}}`), and that no rendered subject trips the draft/test/TBD guard: if anything fails, **nothing is written**; (2) imports the CSV as a one-time audience; (3) saves the draft; (4) queues it, held; (5) emails the signed-in operator a `[TEST]` personalized as the first recipient (`skip_test`); (6) creates a one-time approval link (`skip_approval_link`, `send_window`). It never approves or sends to the audience: the operator still approves the exact count. Result `data`: `listId`, `emailId`, `imported`, `queued`, `testSentTo`, `approvalUrl`, `unsent`. Also new: `audience_import` (just the import; returns `data.listId`).

```json
{ "version": 1, "title": "Dec 10 invites", "steps": [ { "action": "mail_merge", "fields": {
  "name": "One-time: Dec 10 invites", "csv": "email,first_name,subject,body\n…",
  "from": "Name <sender@domain>", "replyTo": "sender@domain",
  "subject": "{{subject}}", "html": "<div><p>{{body}}</p><p>signature…</p></div>",
  "send_window": "07:00-21:00 America/New_York" } } ] }
```

- **Multi-line values.** CSV fields may be quoted across lines (RFC 4180; tab-separated paste also works), so a `body` column can hold a whole email. Line breaks survive normalization (at most one blank line in a row) and render as `<br>` in HTML, as-is in text, and joined with spaces in subjects. Shared code: `scripts/lib/merge-value.mjs`, used by the app preview/test (`src/lib/personalization.ts`, `src/lib/client/oneTimeAudience.ts`) and the SES worker (`scripts/lib/ses-bulk-worker-core.mjs`), so preview, test and send match.
- **Sender copy.** The operator's `[SENDER COPY]` row now carries the first recipient's merge data (`buildSenderCopyQueueRow({ sample })`), so merge-only tags resolve in it.
- **One bad row no longer fails a batch.** The worker renders each recipient before the SES call; a row with an unresolved tag is parked `dead` ("Unresolved merge tag: …") and the rest send. (Before, one throw inside `SendBulkEmail` entry mapping aborted the whole batch.)
- **Size.** Server-action bodies are raised to 4 MB (`next.config.ts`), enough for several thousand personalized rows in a pasted plan. Vercel's request cap is 4.5 MB; split bigger audiences into several plans.
- Tests: `src/lib/ai/ai.test.ts` (merge check, never sends), `src/lib/client/oneTimeAudience.test.ts`, `src/lib/personalization.test.ts`, `scripts/lib/ses-bulk-worker-core.test.mjs`, `scripts/lib/queue-rows.test.mjs`, and an end-to-end worker scenario in `scripts/ses-bulk-worker.integration.test.mjs`. Verified against `npm run dev:fake`: `/ai/do/mail_merge` imported, drafted, queued and returned an approval link; a missing tag was refused before import.

## AGENT FRONT DOOR — `/ai` (2026-09-29)

A second, chrome-free interface for AI agents and browser-automation tools. Start at **`/ai`** (public catalog; also advertised by `/llms.txt` and a `ai-agent-interface` meta tag). Every page is script-free, server-rendered HTML with stable ids (`#result[data-ok]`, `#unsent[data-value]`, `#form-<action>`, `#<action>-<field>`, `#submit-<action>`, `dd[data-key=…]`), and the same page as JSON with `?format=json` or `Accept: application/json` (including the actions valid right now and their fields). Actions are form POSTs to `/ai/do/<action>` that call the **same server actions** as the human UI (so exact-count approval, content digest, and deliverability guards are identical); they 303 back with `?result=…&ok=1|0`, or return JSON when `format=json`. Cross-origin POSTs are rejected; sessions are the normal Supabase or bypass cookies (`/ai/login`). Pages: `/ai/status`, `/ai/campaigns[?status&q&limit]`, `/ai/campaigns/new`, `/ai/campaigns/{id}` (+`/log`, `/analytics`), `/ai/lists`, `/ai/lists/{id}[?q&status&page]`. Actions: login_password, login_bypass, logout, save_draft, duplicate, test_to_me, test_send, queue, send, pause, unqueue, edit, mark_sent, retry_failed, delete, list_upsert, list_import, audience_import, mail_merge, member_suppress. User/permission admin stays human-only. Code: `src/app/ai/`, `src/lib/ai/`. A full sign-in → draft → queue → send → pause run takes ~3 s against `npm run dev:fake`.

## NO PER-EMAIL DATABASE WRITES DURING A SEND (2026-10-19)

A 180k send knocked the free Nano Supabase instance over: every recipient
produced several webhook hits (Send, Delivery, Open, Click) plus our own open
pixel, each a database read or write, and failed writes added `error_logs` rows.

- `/api/webhooks/ses` persists only `Bounce`, `Complaint`, `Reject`,
  `Rendering Failure` (suppression + circuit breaker need them). Everything
  else returns 200 with no database access. Override with
  `SES_WEBHOOK_STORED_EVENTS` (comma-separated SES names).
- A failed `provider_events` insert no longer writes `error_logs`; SNS retries.
- `/api/email/open/[id]` returns the GIF without touching the database unless
  `OPEN_PIXEL_RECORDING=on`; the worker no longer injects the pixel unless
  `SES_OPEN_PIXEL=on`.
- Per-recipient delivered/opened/clicked rows stop accumulating. Campaign
  totals come from SES aggregate metrics instead:
  - SES configuration set → CloudWatch event destination, dimension
    `campaign_id` from the message tag the worker sets (never `queue_id`: one
    metric per recipient would cost real money). SNS keeps only
    BOUNCE/COMPLAINT/REJECT/RENDERING_FAILURE. Set up/verify with the
    "SES event destinations" workflow (`scripts/ses-event-destinations.mjs`,
    mode `check` or `apply`).
  - The worker reads the sums (`scripts/lib/ses-aggregate.mjs`) at most every
    `SES_STATS_EVERY_MINUTES` (10) per campaign, while sending and for 7 days
    after, and upserts one row: `app_settings` `ses_stats:<campaignId>`. Shown
    on `/ai/campaigns/<id>`; used by results reports (opens/clicks are totals,
    not unique) and as the breaker's delivered count. `SES_AGGREGATE_METRICS=off`
    disables.
  - The worker's AWS user needs `cloudwatch:ListMetrics` and
    `cloudwatch:GetMetricData`; without them the row records the error and the
    old database fallbacks apply.
  - Cost: SES publishing is free; CloudWatch bills ~$0.30 per metric-month,
    prorated hourly (first 10 free) plus $0.01 per 1,000 metrics read: cents
    per campaign.

## SIGN-IN EMAIL VIA SES + USER INVITES (2026-12-02)

Supabase Auth's built-in mailer allows only a few emails per hour for the whole project. Once spent, every signup/code request failed with a bare 429 that the app showed as "Too many account requests. Try again in 60 seconds" (60 was just the fallback; waiting never helped). Signup, login codes and invites now go through the app's SES SMTP sender instead (`src/lib/authEmail.ts`): `auth.admin.createUser` (email pre-confirmed) + `auth.admin.generateLink({ type: "magiclink" })` issue the one-time code and token without Supabase sending anything, and `sendEmail` delivers it. If SES SMTP env vars are missing, signup/login fall back to Supabase's mailer, and a quota 429 now says so plainly (`mailer-quota`). Limits: 6 requests per IP per 5 min (existing) plus 3 per address per 10 min. Sender: `AUTH_EMAIL_FROM`, else `SES_NOTIFY_FROM`, else the newest campaign's From.

- **Invites:** Users page → **Invite people** (comma/newline list, optional "Allow sending"). Creates missing accounts and emails a link and a 6-digit code; re-inviting an existing account sends a fresh sign-in email. Audited as `user.invite`. Human-only, like the rest of user admin.
- Emailed links open `/login/link` (a button page), not `/loginWithToken` directly, so mail scanners that prefetch links cannot spend the single-use token. The link carries Supabase's `verification_type` (an account left unconfirmed by an earlier signup attempt gets a `signup` token).
- `verifyLoginCode` tries OTP types `email`, then `magiclink`, then `signup`.
- Still recommended: Supabase Dashboard → Authentication → SMTP Settings → use the SES SMTP credentials, so password-reset emails (still sent by Supabase) are not capped either.

## EMAIL TEMPLATES (2026-10-18)

Templates tab at `/email/templates` (list, create, edit, delete, live preview) and a
"Template" menu in the Composer header (`/email/composer?template=<id>` starts a new draft
from it). Stored in `app_settings` as `email_template:<id>` — no migration. Two formats:
`html` (designed) and `plain` (phone-style: rendered as a bare `<div dir="ltr">` with `<br>`s
and auto-linked URLs, no styling). Built-ins live in `src/lib/emailTemplateCore.ts`
(`builtin-phone-note`); editing one stores an override, "Reset to default" removes it.
Agents: `POST /ai/do/template_from_campaign` (`id`, optional `name`) copies a campaign's
subject/sender/HTML into a template. Code: `src/lib/emailTemplates.ts`,
`src/app/(dashboard)/email/templates/`.

## HUMAN APPROVAL LINKS FOR AI-REQUESTED SENDS (2026-10-17)

Preferred way for an agent to get a queued campaign sent: POST `/ai/do/request_send`
(`id`, optional `send_window`, `send_at`, `note`). It sends nothing. It returns
`data.approvalUrl` — a one-time `/approve/<token>` link valid 24 h. Give that URL to the
operator verbatim. On that page the operator sees the rendered email, From/Reply-To, per-list
audience and exact unsent count, window/start and duration estimate, then approves with
their **account password** (agents must never enter it) or rejects. Approval calls the same
`sendQueuedEmailAction` as the Schedule page, pinned to the count shown.

- Only the SHA-256 of the token is stored (`app_settings` key `send_request:<hash>`).
- Single use: pending → approving → approved/rejected via compare-and-set; a failed send
  returns it to pending with `lastError`.
- If subject/From/Reply-To/body changes after the request, the link refuses (content digest).
- Signed-out visitors are sent to login and returned to the link afterwards (15-min
  `props_return_to` cookie; only `/approve/<token>` paths are honored).
- Code: `src/lib/sendApprovalRequests.ts`, `src/app/(dashboard)/approve/[token]/`.

## QUEUE CLEANUP AND AUDIENCE-MERGE GUARD (2026-10-17)

Incident 2026-10-16: a five-list queue built 187k held rows; **Unqueue** reported success twice but canceled none (one UPDATE over 187k rows hit the statement timeout and its error was ignored); a later six-list **Send Now** on the same campaign was upserted on top of the leftovers, and only the approved-count guard (189,693 > 35,334) stopped it from mailing the merged audience. Fixed:

- **Unqueue / Reopen for editing / Delete** stop sending first (approval + `emails.status`, one-row writes), then clear rows with `runBatchedCleanup` (`src/lib/queueCleanup.ts`): id-ordered batches of 5,000 that halve on timeouts, a 40 s budget (pages declare `maxDuration = 60`), and an honest error with progress if anything is left ("run it again to finish"). They never report success with rows remaining.
- **Held rows of a campaign that never mailed a list are deleted, not soft-canceled** (test sends have `list_id = null` and do not count). Campaigns that did mail a list keep soft-canceled rows for "resend to unsent".
- **No silent audience merge.** `queueCampaignAction` (given `audienceListIds`; Composer and `/ai` pass it), `prepareInCloudAction`, and the worker's `prepareQueue` refuse when unsent rows exist for lists outside the new audience. Unqueue first or Duplicate into a fresh draft.
- **The worker no longer un-cancels.** Preparation finishes only if its approval is still active, never flips a `draft` back to `queued`, and pauses instead of sending if the campaign was unqueued mid-preparation.
- Tests: `src/lib/queueCleanup.test.ts`, plus two worker integration scenarios.
- **Cross-campaign duplicate guard (same email, different campaign id).** Splitting an audience into batch campaigns (or re-creating a campaign as a copy) gives each copy its own id, so the per-campaign dedupe hash cannot stop someone on two batch lists from getting it twice. The worker now treats any campaign created in the last 120 days whose subject is identical or **>= 90% similar** (`scripts/lib/subject-similarity.mjs`: case, spacing, smart quotes and `[TEST]`/`Re:`/`Fwd:` prefixes ignored; Levenshtein ratio) as the same email. Just before each batch it cancels recipients such a campaign already sent to or is sending to (`last_error` "Skipped: already sent a same-subject email (campaign …)"), using queue rows and, for compacted campaigns, the delivery ledger. Test sends and the operator's sender copy never count. Address matching is exact or lowercase (list addresses are stored lowercase). "Oct 21" vs "Nov 18" style changes score below 0.9 and are treated as different emails.

## HOW SENDING WORKS NOW — CLOUD AUTOPILOT (2026-09-28)

**One click, no browser, no manual GitHub dispatch.** The operator prepares a campaign in the Composer (Queue), then on the **Queue** page presses **Send to N** and confirms. That is the whole job; the tab can be closed.

What happens behind the button:

1. `sendQueuedEmailAction` (`src/app/(dashboard)/email/actions.ts`) writes an **approval record** in `app_settings` under key `send_autopilot:<emailId>` (`src/lib/sendAutopilot.ts`). It binds the exact unsent count the operator saw (the server re-checks it) and a SHA-256 of from/reply-to/subject/HTML/text, then sets `emails.status = 'sending'`. If `GITHUB_ACTIONS_DISPATCH_TOKEN` is set in Vercel it also starts a worker immediately; otherwise the schedule picks it up.
2. `.github/workflows/ses-bulk-worker.yml` (**SES Autopilot**) runs every 5 minutes. A ~10-second, dependency-free probe (`scripts/autopilot-probe.mjs`) exits unless an approved campaign is due and no worker lease is live. Only then does the `drain` job `npm ci` and run `scripts/ses-bulk-worker.mjs --mode autopilot` in the account-wide `ses-sender` concurrency group (one sender at a time — SES quota is shared).
3. The worker drains approved campaigns oldest-approval first. Per campaign it: refuses if content changed since approval (**blocked**); parks crash-orphaned `processing` rows older than 10 minutes as `dead` with `last_error` prefix `ambiguous_claim:` (never resent; the SES webhook upgrades them to `succeeded` if SES's Send event later proves delivery); checks live SES quota minus a 500-recipient reserve; then claims ≤50 rows via two index range scans (due, then held — never scans sent rows), sends with `SendBulkEmail` at up to 13/s (token-bucket pacing, capped at 90% of the live SES rate), and checkpoints every claim.
4. It heartbeats every 15 s into the approval record (state, rate, ETA, run URL, quota), which the **Queue** and **Monitor** pages render live. **Pause** (or Edit/Unqueue/Delete) revokes the approval and the worker stops within ~15 s.
5. It survives everything that used to need a human: SES rolling-quota exhaustion → `waiting_quota` and an automatic re-check every 15 min; the 6-hour Actions ceiling → clean stop at 5.5 h and the next tick continues; SES throttling → retried (HTTP-rejected requests are provably unsent); a dropped SES connection → those recipients parked as ambiguous, never double-sent; slow Supabase → adaptive back-off instead of fixed 2-minute pauses; 5 consecutive worker errors → **blocked** with an email.
6. On completion (or a block) it emails the operator (`SES_OPERATOR_EMAIL`, default `a@sarva.co`) with totals and the Monitor link, and marks `emails.status = 'sent'`.

States in the approval record: `approved` → `running` → (`waiting_quota` | `waiting_reconcile` | `waiting_retry`)* → `complete`; or `paused` / `canceled` / `blocked`. `/api/health` warns about blocked campaigns and approvals with no worker activity for 20+ minutes.

**Speed.** The last manual run (2026-09-26) took 5 h 36 m for 13,444 recipients (~0.67/s) because of fixed 2-minute pauses every 100 sends; autopilot does the same send in ~17 minutes. SES caps the account at 15/s and 65,400 per rolling 24 h. Autopilot sustains ~13/s ≈ 46,800/hour, so a 12k list takes ~16 minutes (previously 4–5 hours at the old 2/s-plus-pauses default) and a 185k list completes automatically over ~3 quota windows with no operator action. Tune with GitHub repository variables `SES_AUTOPILOT_RATE` (default 13), `SES_QUOTA_RESERVE` (500), and — only if the SES webhook overloads Supabase — `SES_BULK_RECOVERY_PAUSE_EVERY` / `SES_BULK_RECOVERY_PAUSE_MS`.

**Safety invariants kept.** Nothing sends without a human approving the exact count in the app (or a manual `send` dispatch with `send:<emailId>`); a campaign that is `sending` without an approval record is shown as "Not sending — press Send" and is never picked up; claims are conditional so no row can be sent by two workers; ambiguous outcomes are never retried; Actions logs are public, so the worker never prints recipient addresses.

**Deliverability guards (automatic).** (1) *Canary:* for a fresh approval of more than 300 recipients, the first 300 go out, then the worker waits 3 minutes for SES bounce/complaint events before full speed. (2) *Circuit breaker:* every 2 minutes (and after the canary) it compares hard bounces (`bounceType = Permanent`) and complaints since this approval against the accepted count; above 5% hard bounces (SES's account-review line) or 0.3% complaints (after ≥300 sends; 0.3% is the level at which SES itself starts reviewing accounts) it stops the campaign as **blocked** and emails you. Pressing Send again is the deliberate override and starts a fresh baseline. (3) *Late suppression:* just before each batch it cancels recipients who unsubscribed, bounced, or complained on that list — or were blocked anywhere — after the queue was built. Tune with repository variables `SES_CANARY_RECIPIENTS`, `SES_CANARY_WAIT_SECONDS`, `SES_BREAKER_MAX_HARD_BOUNCE_RATE`, `SES_BREAKER_MAX_COMPLAINT_RATE`. The breaker relies on the SES → SNS → `/api/webhooks/ses` event path; if events stop flowing it cannot trip (health already warns on stale SNS events).

**Send windows.** The Send panel's "Only send 7am–9pm (your time zone)" option stores `sendWindow` on the approval (e.g. `07:00-21:00 America/New_York`). Outside it the worker parks the campaign as `waiting_window` with the exact reopening time, so a multi-day send resumes at 7am instead of 3am. A repository variable `SES_SEND_WINDOW` sets an account-wide default in the same format.

**Blind-breaker alarm.** If 1,000+ recipients are accepted since approval and no SES Delivery events have reached the app, the worker emails you once and the Monitor shows a red warning: sending continues, but bounce/complaint protection cannot see anything until the SNS → webhook path is fixed.

**Retry failed never resends ambiguous rows.** The Sends page's requeue of permanent failures skips rows parked as `ambiguous_claim:` (SES may already have delivered them) and moves the campaign back to the Queue page so a normal Send approval drives the retry.

**Test sends no longer finish the draft.** Composer "Send Test" used to mark a saved draft `sent`, which removed it from the Queue page; it now leaves the draft alone (direct sends to typed recipients still complete the email).

**24-hour results email.** A day after a campaign completes (repository variable `SES_REPORT_DELAY_HOURS`, default 24), the scheduled worker emails a results report — delivered, bounced, complaints, unique opens and clicks with rates — using the same `get_email_*_analytics_metric` RPCs as the Analytics page, and stores it on the approval record so the Monitor shows it. The report is claimed before it is sent, so it can never be sent twice.

**Controls where you look.** The Monitor has **Pause send** next to the live status. Queue rows have **Test to me** (emails you the exact queued content, personalized as the first unsent recipient, subject prefixed `[TEST]`), **Duplicate** (new draft from this email) and, for legacy campaigns stuck in queued/sending with nothing left to send, **Mark as sent** (refused while anything is unsent or in flight).

**Scheduled sends and estimates.** When Send is armed, the Queue row shows the estimated send time (minutes, or how many quota windows) and an optional "Send later" picker in the operator's local time. A scheduled approval stays `approved` with `startAt`/`nextCheckAt` in the future and shows **Scheduled**; the worker ignores it until then. Pause cancels it.

**Big lists never need the tab open.** For a list over 5,000 recipients the Composer queues only the first page in the browser (which runs the duplicate/recent-send check) and writes a `preparing` approval capped at the list's current active count. The worker pages the list by keyset, upserts held rows with the same builder the app uses (`scripts/lib/queue-rows.mjs`), and either stops at `prepared` (Queue → review → **Send to N**) or, for **Send Now**, sends immediately. Send refuses a campaign whose cloud preparation was paused midway.

**Local testing without production.** `npm run dev:fake` serves an in-memory Supabase REST + SES stand-in with demo campaigns and prints the env for `next dev` (bypass login) and `npm run worker:autopilot`. `scripts/ses-bulk-worker.integration.test.mjs` runs the real worker against the same fake for 14 failure scenarios.

**Storage model — what a send leaves in the database (2026-09-30).** A send used to keep a ~1 KB `mail_queue` row plus ~2 event rows per recipient forever (≈500 MB for 200k), and the queue table ballooned while sending. Measured on 200k recipients against Postgres 16 with this repo's schema: queue 145 MB after queueing → **417 MB** after the send (every row is rewritten twice, each rewrite leaves a dead copy + index entries) → **174 MB** with a `VACUUM` every 5,000 accepted. Now (migration `20260930_delivery_ledger.sql`, code falls back to the old behaviour until it is applied):
- **Delivery ledger** `email_deliveries(email_id, recipient_hash, outcome, flags)`: one ~115-byte row per recipient, written in the same transaction as the queue checkpoint (`finalize_ses_bulk_queue_batch`). `outcome`: 1 accepted, 2 failed, 3 canceled, 4 ambiguous. `flags` bitmask: 1 delivered, 2 opened, 4 clicked, 8 bounced, 16 complained. The key is `recipient_hash(address)` (64-bit md5 prefix of the lowercased address).
- **Webhook flags instead of rows.** Delivered/opened events set the ledger flag (`record_delivery_event`, HOT update) and a per-day counter in `ses_event_counters`; no `provider_events` row. Bounces, complaints and clicks still insert a row (evidence, link detail) and set the flag. Events are attributed by the `campaign_id` SES tag, not by the queue row, so late events still resolve after compaction. Account-wide totals and "last event" freshness (health, readiness, analytics tiles, `check:analytics`) add the counter table (`src/lib/eventActivity.ts`).
- **Compaction** (`compact_campaign_history`, called by the scheduled worker an hour after the results report; `SES_COMPACT_HISTORY=off` disables): writes the campaign's `email_history_rollups` row, folds the ledger into `email_delivery_archive` (sorted hashes + one state byte each, **~9 bytes per recipient: 1.75 MB for 200k**), then deletes the terminal queue rows and the delivered/opened event rows. It refuses unless the campaign has no unsent rows, has a ledger, and the ledger covers every queue row (so a campaign that started sending before the migration is left for the manual archive script). Bounce/complaint/click rows stay. Lookups: `get_delivery_state(email_id, recipient)` and `delivery_accepted_among(email_id, recipients[])`.
- **Never twice.** Because compaction deletes the queue rows (and their dedupe hashes), queue preparation (worker `prepareQueue` and the Composer's `queueCampaignAction`) first drops every recipient the ledger/archive says SES already accepted for that campaign. A lookup failure aborts the queue instead of risking a resend.
- **In-send cleanup.** The worker runs `VACUUM public.mail_queue` every `SES_QUEUE_VACUUM_EVERY` (default 5,000) accepted. **It needs the `SUPABASE_DB_CONNECTION` secret**; without it the worker warns and relies on autovacuum.
- `refresh_email_history_rollups` (used by `scripts/archive-database-history.mjs`) now skips compacted campaigns; it would otherwise have overwritten their rollup with near-zeros (verified).
- `/email/storage` shows all of this: size vs limit, per-table/index sizes, never-used indexes, and a peak projection for N recipients with and without the in-send cleanup.

### PARKED — needs a human or new permissions

Updated 2026-09-30. The autopilot branch is merged (PR #39, #40) and the scheduled probe is running cleanly on `master` with the production secrets (`{"leaseLive":false,"active":[],"due":[]}`), but **no real campaign has gone through autopilot yet**. Remove an item once verified.

- **Analytics refresh schedule (2026-12-02):** after merging, run **Actions → Analytics Refresh → Run workflow** once to fill every campaign's saved numbers; the 15-minute schedule keeps them warm. Account-wide open/click cards still count only database events, which stopped growing on 2026-10-19; per-campaign rows use SES CloudWatch.

**Launch checklist for a very large send (e.g. `Amols202604`, ~185k), in priority order:**

1. **Apply the storage migrations in the Supabase SQL editor, between sends, in this order:** `20260930_database_storage_stats.sql` (if not already), `20260930_delivery_ledger.sql`, `20260930_drop_redundant_queue_indexes.sql` (drops three strictly redundant `mail_queue` indexes). All are idempotent and were tested against a local Postgres 16 built from `schema.sql` plus every migration. The app and worker work without them, but the savings need them. **Also confirm the GitHub secret `SUPABASE_DB_CONNECTION` (pooler URL) is set:** the in-send `VACUUM` depends on it. **Supabase Pro is not required** with these in place: for 185k recipients on a ~150 MB database the projected peak is ≈327 MB of 500 MB (65%) with the cleanup, ≈544 MB (109%, would not fit) without it, and ≈1.6 MB is kept per campaign afterwards. Check `/email/storage` ("What if I send to 185,000") before pressing Send; if it says tight or over, stop and look at it rather than sending.
2. **Set `GITHUB_ACTIONS_DISPATCH_TOKEN` (+ `GITHUB_ACTIONS_REF=master`) in Vercel.** Scheduled ticks observed on 2026-09-30 land every 7–20 minutes rather than every 5. With the token, **Send** starts a worker within seconds. Use a fine-grained token for this repository only, with Actions: Read and write.
3. **Verify the audience before the first send to a large list that hasn't been verified recently.** Only hard bounces trip the breaker, and old lists contain dead mailboxes. Run the list through a bulk verifier (NeverBounce, ZeroBounce, MillionVerifier; roughly $0.001–0.008/address), then suppress the invalid addresses with **Suppress** or `list_import`. This is the single biggest protection for the SES account. The breaker now trips at **5%** hard bounces, SES's review line (it was 8%).
4. **Ask AWS again for more SES quota (free).** Request 200k/day and 30/s in the Service Quotas console or through an SES support case. Include the opt-in source, the unsubscribe mechanism, the recent bounce and complaint rates from the 24-hour reports, and the automatic breaker. At the current 65,400/24 h, a 185k send runs unattended over ~3 days (the worker waits for quota, then resumes on its own). A larger quota shortens that to hours. Do **not** buy a dedicated IP ($24.95/mo): it needs weeks of warm-up and does not raise the quota.
5. **Confirm the SES → SNS → `/api/webhooks/ses` path is live before a big send** (`/api/health` shows provider-event freshness). If it is not, the breaker is blind; the worker emails about this after 1,000 sends.
6. **IAM: allow `ses:SendEmail`** for the worker's AWS user so completion, blocker and 24-hour report emails go out. Sending works without it.
7. **Vercel plan check.** If the project is on Hobby, a 185k send produces ~370k webhook invocations in a few days, and Hobby terms exclude commercial use. Vercel Pro ($20/mo) removes both concerns.
8. **Leftover `sending` campaigns:** glance at the Queue page. Anything `sending` without an approval shows as "Not sending — press Send" and is never picked up automatically.
9. **Previously parked, still open:** `supabase/migrations/20260810_free_tier_load_reduction.sql` application status is unverified. The AWS-native plane (OIDC role, HMAC unsubscribe Lambda, S3/DynamoDB) remains unapproved and is optional hardening. SQS buffering of SES events is now unnecessary unless Supabase still struggles after the Pro upgrade.

**Storage page (2026-09-30):** `/email/storage` shows database size vs the plan limit, per-table and per-index sizes with dead-row counts, never-used indexes, and a "what if I send to N" peak projection (measured per-row costs once the tables have ≥1,000 rows). It needs `supabase/migrations/20260930_database_storage_stats.sql` applied once (read-only, service-role-only function); until then the page shows the equivalent SQL. Set `SUPABASE_DB_LIMIT_MB` if the plan changes.

**Done in code 2026-09-30 (storage):** see **Storage model** above. **Also done:** (a) the SES webhook stores a slim event payload (message id, timestamp, destination, custom tags and the event detail; not the ~2–3 KB of repeated headers) and no longer stores `Send` events, which nothing read. Stored event volume for a large send drops by more than 80%, and each event costs one fewer database query. (b) The hard-bounce circuit-breaker default is 5%. (c) A weekly `keepalive` job re-enables the SES Autopilot workflow, so GitHub's 60-day inactivity rule for public repositories cannot silently stop sends.

---

## AI STARTUP MENU

When the user opens this project without a specific task, offer this concise menu:

> I can help with common Props Mailer operations:
>
> 1. Draft or revise an email campaign.
> 2. Clone or adapt an existing campaign.
> 3. Create or update a mailing list.
> 4. Add, unsubscribe, block, or audit recipients.
> 5. Check whether a campaign went out and how it performed.
> 6. Queue a campaign safely without sending.
> 7. Run a send-readiness check before release.
> 8. Release, monitor, or troubleshoot a send.
> 9. Resend only to unsent or failed recipients.
> 10. Reconcile stale queued/sent statuses.
> 11. Check analytics/event accuracy.
> 12. Investigate UI, queue, SES, Supabase, or deployment errors.
>
> For anything that sends, releases, queues, or mutates production data, I will inspect first and ask for exact approval before the side effect.

---

## OPERATOR STATUS - READ THIS FIRST

> **2026-09-28:** The "how to send" instructions in the dated entries below (manual `ses-bulk-worker.yml` dispatch with `send:<emailId>`, Resume not starting a worker, fixed recovery pauses) are superseded by **HOW SENDING WORKS NOW — CLOUD AUTOPILOT** above once that branch is merged. The entries remain as incident history and for their campaign facts.

**2026-09-10 FINAL-REMINDER SEND POSTMORTEM AND NEXT-TIME RUNBOOK:** Two reviewed final-reminder campaigns completed through the legacy Supabase queue plus the durable, campaign-scoped GitHub **SES Bulk Worker**. LP campaign `f2a7dcb0-0850-40c0-9023-ed9271c19568` sent subject `Final Reminder: LifeX AGM: Health AI’s leading CEOs + Dr. Nir Barzilai` to `LP-prospects`; the queue contained `1,012` active list members plus the automatic owner copy `a@sarva.co`, and finished with `1,013` SES acceptances, `0` pending, `0` processing, and `0` failed/dead/canceled. Newsletter campaign `1200685f-f50f-475c-aa48-d62da3371a9c` sent the same subject to `LifeX newsletter`; the queue contained `12,336` then-active list members plus the automatic owner copy, and finished with `12,337` SES acceptances and `0` pending/processing/failed/dead/canceled. Its durable worker run was `https://github.com/Knotable/knotable-props-mailer/actions/runs/34384687202`. `succeeded` means SES accepted the message; it does not by itself prove inbox delivery. The canonical Amolworld draft is `e1ca5c92-8316-4070-b673-026041e51cbb`, subject `From Amolworld: LifeX AGM: Health AI’s leading CEOs + Dr. Nir Barzilai`, addressed to `Amols202604`; it remained an unqueued draft with `0` queue rows. The list had `184,983` active members at inspection time, but live size must be recounted before any future action.

The reviewed canonical content for these reminders removed the street address `2 Desbrosses Street, New York`, replaced the venue detail with `Location — Shared with registered guests`, changed `Program — Begins at 10:00am`, and changed the footer strapline to `AI x Health`. Draft variants cloned before these corrections were stale and must not be used. During this incident, stale/autosaved variants also appeared with `error ` prefixed subjects and inconsistent or absent `email_recipients` bindings. Amol deleted the obsolete drafts; future operators must identify a draft by exact UUID and audience binding, not merely by subject. Before queueing any derived campaign, compare its HTML and text with the approved canonical source and verify all four invariants: no street address, 10:00am program start, `AI x Health` footer, and the intended list address.

**What the production UI actually does:** Composer **Queue** saves the draft and materializes one `mail_queue` row per deduplicated active member, held at year 2999. It may display a legitimate recent/duplicate-send warning; for a deliberate reminder, review the overlap and use **Queue anyway** only when the operator has explicitly approved re-contact. The queue total may be one greater than the active list count because Props Mailer automatically adds `a@sarva.co` as a direct owner copy. Treat that as a real recipient and include it in the approval/count. On the Queue screen, **Resume / Confirm resume** changes the parent email to `sending` and opens the scoped monitor; it does **not** launch the durable SES worker. The Monitor page is status-only. The global `/email/monitor` explicitly never drains rows, and opening, closing, or refreshing either monitor does not start, stop, or sustain delivery. A campaign can therefore display `Sending` while every pending row is still held and SES accepted remains zero.

**What actually sends:** after the exact queue count, content, sender, list, and owner copy are approved, dispatch `.github/workflows/ses-bulk-worker.yml` for that single campaign UUID with `mode=send`, confirmation `send:<emailId>`, and a reviewed `max_recipients_per_second`. The September newsletter used `13/second`, below the verified SES maximum of `15/second`; the worker also performed configured recovery pauses. Verify the GitHub run reaches `in_progress` and then confirm the first `mail_queue.status = succeeded` rows before saying that delivery has started. Do not infer progress from the global monitor's `Sent last 7 days`, which is a historical aggregate. At terminal completion require `pending=0`, `processing=0`, a successful worker conclusion, and separately report failed/dead/canceled. Never blindly rerun a campaign with `processing > 0`; reconcile ambiguous claims first.

**Concurrency and quota rule:** never launch two campaign workers concurrently. SES quota is shared and rolling (`65,400` recipients per 24 hours at the last verified limit), while separate campaign workers can each observe the same apparent headroom. Serialize campaigns, wait for the first worker to become terminal, then re-read live SES headroom before dispatching the next. A `184,983`-recipient audience cannot fit in one quota window or the legacy worker's six-hour ceiling. Three equal batches would be about `61,661` recipients and would not preserve the 20% policy buffer under the current quota; use at least four immutable batches of roughly `46,246` recipients, with exact counts derived from the fresh deduplicated snapshot. Do not materialize or send that Amolworld campaign through the legacy browser/Vercel path. Complete the AWS-native deployment and canaries described below before its production send.

**Product gaps exposed by this incident:** add a canonical **Clone campaign** action; show a source-to-draft HTML/text diff; store event date, program start, venue visibility, and footer as structured fields; flag street addresses in broad campaigns; expose an explicit **Send owner copy** toggle; show the final deduplicated queue count before confirmation; distinguish `Held`, `Worker queued`, `Sending`, `SES accepted`, and `Delivered`; dispatch the durable worker from the authenticated app; default Monitor to one campaign and segregate historical aggregates; implement a global SES quota lease so workers cannot oversubscribe shared headroom; provide adaptive pacing/ETA and terminal notifications; and bind approval to an immutable content-and-audience digest. The Sends page also stalled on Supabase during lookup, so campaign identity/history queries need the same bounded, failure-explicit treatment as analytics.

**2026-09-10 postmortem guardrails implemented locally (deployment pending):** Queue creation now writes an immutable content snapshot and puts only its identifier plus a SHA-256 digest on each legacy `mail_queue` payload. The worker verifies the digest and sends from that frozen snapshot rather than a subsequently edited mutable draft. The previous implicit owner copy is replaced by an explicit, opt-in **Send owner copy** control; its message makes the extra recipient visible during preparation. Queue/readiness blocks likely precise street addresses with guidance to use “Location shared with registered guests.” Campaign-scoped Monitor labels now distinguish **Held**, **Preparing audience**, **Worker queued**, **Sending**, and terminal **SES accepted** states; account-wide historical figures are explicitly labeled and segregated. These are source changes only: do not claim an immutable audience digest, app-triggered legacy-worker dispatch, visual derived-draft diff, structured event fields, quota lease, or AWS production authorization until their distinct release gates are completed.

**Concise next-time sequence:** (1) identify the exact canonical source UUID; (2) clone one new draft per audience; (3) verify sender, reply-to, subject, HTML, text, list binding, privacy-sensitive location details, schedule, footer, and owner-copy behavior; (4) recount active and final deduplicated recipients; (5) review duplicate/recent-send evidence; (6) queue and verify all rows are held with `processing=0`; (7) obtain exact approval for the final queue count and immutable content; (8) set the parent to `sending`; (9) dispatch exactly one scoped durable worker; (10) verify first acceptances, monitor GitHub plus campaign-scoped queue counts, and do not launch another campaign until terminal; (11) report SES acceptance separately from provider delivery, bounce, complaint, open, and click events.

**2026-09-04 LAZY ANALYTICS LIVE:** The production 50-campaign aggregate returned PostgreSQL `57014`; the former banner incorrectly called that a missing migration and substituted zeros. The page now fetches only lightweight campaign identities, refreshes one campaign and one metric at a time, stores complete 15-minute browser snapshots, and displays explicit waiting/loading/updated/error states. The service-role-only `20260904_lazy_campaign_analytics.sql` migration was applied transactionally through the Supabase session pooler. `npm run check:analytics -- --email-id=4ea3511e-64e7-40a0-94af-08d5381bd110` then passed all six calls: accepted `12,399`, pending `0`, failed `0`, delivered `12,196`, unique opened `6,652`, unique clicked `3,100`, bounced `410`, complained `0`; provider events were fresh. `20260904_set_based_recent_analytics.sql` is optional. Future AWS-native status reads DynamoDB via `/email/aws-native`.

**2026-09-04 THREE-BATCH RELEASE IMPLEMENTATION:** Manifest schema v2 canonically partitions recipient ordinals into three non-overlapping batches. The snapshot builder refuses an email with any legacy `mail_queue` rows and initializes only four AWS control records, not one row per recipient. The native worker requires `--batch-number` plus `send:<campaignId>:<digest-prefix>:batch:<number>`, accepts only `READY_FOR_APPROVAL`/same-token `APPROVED`, checks rolling quota for the complete remaining batch plus one notice, maintains atomic per-batch counters with recipient checkpoints, and cannot cross ordinal boundaries. Completion atomically changes the next batch from `QUEUED_FOR_APPROVAL` to `READY_FOR_APPROVAL`; it does not send it. The worker conditionally claims the operator notice once, records an ambiguous outcome rather than retrying automatically, and includes a return-to-app URL. Each recipient gets signed HTTPS `List-Unsubscribe` and `List-Unsubscribe-Post` headers. `/email/aws-native` reads DynamoDB/SES status and dispatches a separately confirmed GitHub worker; Vercel stores no execution state. The workflow uses OIDC syntax and no static AWS keys. **Still blocked:** the CloudFormation OIDC role and public HMAC-validated unsubscribe Lambda URL are persistent security boundaries requiring Amol's explicit approval; they are not added or deployed. The existing audience builder can upload subscriber PII to private S3 only as a deliberate operator command; automating that export also requires explicit approval.

**2026-09-29 BYPASS RE-ENABLED WITHOUT VERCEL:** Bypass had been failing closed since the 2026-09-04 hardening because `BYPASS_PASSWORD_SHA256`/`BYPASS_COOKIE_HMAC_KEY` were never set in Vercel. Secrets now resolve from those env vars first, else from the service-role-only `app_settings` row `bypass_auth` (RLS on, no policies; cached 60 s; used by both the Node auth path and the edge proxy — `src/lib/bypassSecrets.ts`). To set or rotate: GitHub **Actions → Reset bypass password → Run workflow** with `confirm=rotate`. It uses repository secret `BYPASS_PASSWORD` if present, otherwise generates a strong password, and **emails** it to `SES_OPERATOR_EMAIL` (never printed: Actions logs are public). Locally: `BYPASS_NEW_PASSWORD=... npm run bypass:set -- --deliver none`. Rotating also rotates the cookie key, signing out all bypass sessions. The retired pre-September hardcoded values must still never be reused.

**2026-09-04 AUTH BYPASS HARDENING:** The repository no longer contains live bypass-password or cookie-HMAC constants. `BYPASS_PASSWORD_SHA256` and `BYPASS_COOKIE_HMAC_KEY` must both be valid 64-character hex values or bypass authentication is disabled in both Node and Edge paths. The bypass action now allows at most five attempts per 15 minutes per app instance. Before production use, create a new long password and independent random HMAC key in Vercel; never reuse the retired values in git history. Keep `AWS_NATIVE_CONTROL_ENABLED=false` until this and the AWS cutover gates are complete.

**2026-09-04 RELEASE DEPENDENCY HARDENING:** Next.js was upgraded from `16.2.2` to patched `16.3.4`, Nodemailer from `6.9.13` to `10.0.0`, Vitest from `2.1.8` to `5.0.0`, and Vite is pinned at `8.2.2`; Node types now target 22. The production build and 49 tests pass, lint has zero errors (three pre-existing warnings), and `npm audit` reports zero vulnerabilities. `next-env.d.ts` contains the Next 16.3 generated route/root-parameter references; do not revert them while this version is installed.

**2026-09-04 PRIOR CAMPAIGN TERMINAL:** Amol explicitly confirms campaign `4ea3511e-64e7-40a0-94af-08d5381bd110` completed and should be treated as terminal. The live analytics verification above independently found `12,399` accepted with `0` pending and `0` failed; provider events were fresh. The next intended send is approximately `150,000` recipients, with no browser tab and no Vercel or Supabase persistence in the delivery hot path.

**2026-09-03 preceding incident—closed historical context:** campaign `4ea3511e-64e7-40a0-94af-08d5381bd110` ("LifeX AGM: Health AI’s leading CEOs + Dr. Nir Barzilai", LifeX newsletter, `12,399` recipients) was released on 2026-09-02. A browser/Vercel worker initially stopped after claiming `35` recipients without recording outcomes, leaving `12,364` pending at that snapshot. The later durable worker completed the send; the live 2026-09-04 analytics verification and Amol's terminal confirmation supersede the incomplete incident snapshot.

**2026-09-03 worker architecture correction:** the old Monitor page was not a background worker. It was a browser `setTimeout` loop calling `POST /api/email/send-monitor` every 31 seconds; navigation, browser suspension, laptop sleep, a Vercel timeout, or a dropped request could end the drain. The route has now been converted to status-only and its POST worker endpoint fails closed. The monitor labels processing rows older than 15 minutes as **"Stalled — reconciliation required"**, rather than saying "Sending." The only existing truly durable sender is `.github/workflows/ses-bulk-worker.yml`, which runs campaign-scoped on GitHub Actions and refuses to proceed while `processing > 0`. Before automatic release can be enabled, provision a narrowly scoped `GITHUB_ACTIONS_DISPATCH_TOKEN` in Vercel (Actions: write for this repository only) and add a server-side dispatch integration; do not copy a developer's broad `gh` token into Vercel.

**2026-09-03 recovery runbook:** (1) record the exact campaign UUID and a queue snapshot; (2) reconcile every stale processing row against SES/provider evidence without changing its status; (3) only if non-acceptance is proven, return that exact row to pending; (4) preserve succeeded rows and then launch the GitHub Actions worker with `send:<emailId>`; (5) verify `mail_queue.status = succeeded` and that `pending = processing = 0`. Do not use a browser tab or the Vercel monitor to drain a campaign. Batch size is not the primary defect: at a safe `13/sec`, 12,399 recipients take roughly 16 minutes of SES acceptance time; durable ownership and checkpoints matter more than a 200-row browser invocation.

**Past-mailings reference:** The durable campaign-history package is [`docs/past-sends-package.md`](docs/past-sends-package.md). It contains the reviewed chronology, audience/content summaries, campaign IDs, and accepted/dead/canceled totals through 2026-07-23. It is historical evidence, not permission to send. Because row-level history was archived and purged from production, use the local archive or this package for recipient-level questions; do not infer prior contact from current queue rows.

**2026-08-11 VERIFIED LIVE STATE — supersedes all older queue counts in this file.** Direct SQL verification on 2026-08-11 ~09:00 UTC found: `mail_queue` has `0` rows (`pg_stat` shows `449,057` tuples deleted), `queue_metrics` `0` rows, `error_logs` `93` rows (`~804k` deleted, of which `454k` were rate-limiter sentinels removed by the applied 20260810 migration), and `provider_events` only `3,300` rows remain (`~143k` deleted) — surviving events are mostly bounces plus opens/clicks from 2026-08-09/10. `emails` (48 rows), `lists` (16), and `list_members` (246,691) are intact. The formerly paused LifeX campaign `837e2da9-...` now has `emails.status = 'sent'` (updated 2026-08-10T18:16Z) and no queue rows. **Explanation (verified):** commit `3780fe0` ("Rationalize archived mail history", 2026-08-10 22:21 +0200) ran a deliberate archive-and-purge via `scripts/archive-database-history.mjs` — history was exported as verified gzip NDJSON to gitignored `local-database-archives/` (81 MB across two runs on this machine) before deletion, and `email_history_rollups` keeps per-campaign totals online (48 campaigns, 313,624 succeeded sends). This was not data loss. Remaining consequence: **the duplicate/recent-send preflight is per-recipient and now has no recipient-level history to warn from — treat any new send to previously-mailed lists as a potential re-contact risk**, and consult the local archives for recipient-level questions about past sends. Database size is now ~147 MB (under the free-tier limit); the previously planned mail_queue archive/VACUUM work is moot.

**2026-08-11 global LifeX bounce suppression:** all `761` unique addresses represented by retained Bounce events for campaign `837e2da9-7907-42e3-8bfa-5432f2c52f2c` are globally suppressed. The operation inserted `761` blocked entries into `Block List` (`block-list@props.local`) and marked `1,857` matching memberships blocked across existing lists; there were `0` unsent queue rows to cancel. Live verification shows `0` matching active memberships, `761/761` present on the global block list, and `0` pending/processing queue rows. Migration `20260811_global_bounce_suppression_guard.sql` is applied: its trigger prevents later imports or membership updates from reactivating a globally blocked address, except protected owner `a@sarva.co`. A rolled-back reactivation test returned `status=blocked`, `source=global_block_list`. The private address-level CSV remains local at `reports/LifeX_newsletter_bounces_2026-08-10.csv` and must not be committed.

**Database budget (2027-01-01).** The database is a free-tier server with about 400 MB of RAM. Rules that keep it up:
- All server-side Supabase calls go through `src/lib/guardedFetch.ts`: 12 s deadline, and after 3 overload answers in a row nothing calls for 30 s. Create new clients with `global: { fetch: guardedFetch }`.
- Soft (Transient) bounces are never stored (`SES_WEBHOOK_STORE_SOFT_BOUNCES=on` restores them). SES reports them in one wave 14 hours after a send. Hard bounces and complaints are always stored; any the webhook misses are recovered by the daily SES suppression sync.
- The worker sends at 8/s by default (`SES_AUTOPILOT_RATE`), vacuums every 10,000, counts bounces in one query, and its slow-database back-off also watches the opt-out and duplicate lookups.
- List sizes come from `getListCounts()` (one stored count for all lists); list actions clear it.
- `supabase/migrations/20270101_lighter_database.sql` drops four redundant indexes and makes list counting 12x cheaper.

**2027-01-01 Monitor overload, fixed:** a Monitor tab left open re-ran `get_queue_campaign_summaries` and `get_mailer_runtime_limits` (4-5 s each over 144k queue rows) about once a minute all night; the starved database then failed under a wave of late bounce events. Rule: **status pages never count `mail_queue` on a timer.** The worker writes `queueCounts` on the approval record, and everything else goes through the shared stored counts in `src/lib/queueSnapshot.ts` (`app_settings` keys `monitor_cache:*`: recount on state change or button, at most once a minute, no retry for 2 minutes after a failure). `src/lib/monitorPolling.ts` sets the page's pace: 15 s sending, 60 s waiting, stopped when finished or hidden, backing off on errors.

**2026-08-10 Supabase overload + pending load-reduction migration:** the Supabase project (region `us-east-2`) was unresponsive (HTTP 522 on Auth and PostgREST) during the afternoon UTC. Commit `1c52d82` deployed code-side load reductions: 60s-cached `/api/health` with a 5-minute banner recheck, no-op worker runs no longer insert `queue_metrics` rows, the SES webhook and client-log routes use the in-memory rate limiter, the webhook dedupe pre-select was replaced by reliance on a partial unique index, and `getServerAuthContext` is request-deduped. **`supabase/migrations/20260810_free_tier_load_reduction.sql` is NOT yet applied** — apply it once the database is healthy; until then, SNS retry duplicates can slip into `provider_events` (the migration's dedupe step cleans them up before creating the unique index). Direct `db.<ref>.supabase.co` is IPv6-only from this network; use the pooler at `aws-1-us-east-2.pooler.supabase.com` (user `postgres.<ref>`, port 5432 session / 6543 transaction). Session `SET statement_timeout` does not persist through the pooler — wrap long statements in a transaction with `SET LOCAL`.

**2026-08-08 paused LifeX send:** campaign `837e2da9-7907-42e3-8bfa-5432f2c52f2c`, subject `The science budget survived. The operating system changed.`, is safely paused with parent status `queued`, `11,598` held pending, `0` due, `0` processing, `1,694` succeeded (including three earlier test sends), and `0` failed/dead. Do not resume without explicit approval. Migration `20260808_incremental_queue_drain.sql` is live: Resume is a one-row state change and workers claim at most 200 rows directly from the durable hold. Opening the monitor no longer auto-starts a competing browser worker.

**2026-08-08 SES bulk-worker rollout:** the codebase now contains a manually dispatched, campaign-scoped GitHub Actions worker at `.github/workflows/ses-bulk-worker.yml`. It calls SES v2 `SendBulkEmail` directly; Vercel is not in the drain path. The legacy Vercel-trigger workflow is manual-only to prevent competing workers. GitHub now has the verified `amolsAIagents` AWS API credentials, `AWS_REGION=us-east-1`, and `AWS_SES_CONFIGURATION_SET=knotable-tracking`; the SES account reports production access, a 65,400-recipient rolling quota, and a 15-recipient/second rate. The worker selects and conditionally marks 50 rows through the campaign/status/created-at index, checkpoints each 50-row claim once, and keeps SES requests paced at 13 recipients. This replaces the general-purpose held/due claim RPC in the hot path because its OR-and-sort plan exhausted the free PostgREST tier. Before resuming any interrupted run, verify `processing = 0`; never blindly retry an ambiguous claim/checkpoint.

**As of 2026-08-03, production health is green with `0` due pending, `0` processing, and `0` held pending queue rows. SES/SNS is fresh with `654` provider events received in the previous 7 days. The AWS SES quota is 65,400 recipients per rolling 24-hour period, with a separate maximum send rate of 15 recipients per second. App settings include `daily_send_limit = 65,400`; app code defaults `ses_max_send_rate_per_second` to 15 and migration `20260709_ses_quota_settings.sql` persists it. Do not open or auto-run the monitor casually; verify the exact email id first.**

**Hard sending rule, 2026-06-16:** Never use Gmail or the Gmail connector to send project, campaign, newsletter, list, test, or resend emails for this repo. Gmail may be used only for read-only mailbox lookup when explicitly relevant. All outbound mail must go through Props Mailer / SES using the app's queue, test-send, or monitor flows.

**Paris override update, 2026-05-31:** a separate `AmolsParis` campaign (`0949ffd6-044c-42e9-97ba-585a72281c6a`) was explicitly sent after the app cap was already full. SES accepted `414` recipients, then returned `454 Throttling failure: Daily message quota exceeded.` The remaining `103` Paris recipients are held at year 2999. Do not retry them until SES headroom is confirmed. The LifeX campaign remained isolated with `0` due and `0` processing rows when checked at `2026-05-31T22:03:54Z`.

When a task is operational or safety-sensitive, summarize the current posture from the exact OPERATOR STATUS line above instead of reusing old hardcoded counts. Mention due pending, processing, held pending, SES daily cap, SES send rate, and whether you will avoid side effects until approval.

Suggested status wording:

> Current posture from `README-AI.md`: production health was last recorded green with `0` due pending, `0` processing, and `2,486` held pending queue rows. SES quota is `65,400` emails per 24-hour period at `15` emails per second. I will not queue, release, send, or mutate production data without confirming the exact email/list and recipient count first.

Current live-send details:

- Released LifeX campaign email id: `532a06ae-c296-4f93-8483-e250d803f08d`
- Subject: `LifeX is getting loud: exits, London, and useful little machines`
- Source editable draft: `ec97551d-0bea-463f-8630-58ac2d246b81` (revision 3 snapshot written before AI-native edits)
- List: `Amols202604` (`dbd52a08-9a38-4573-bf06-09e401015ae9`), 185,907 active members at preparation time
- Current SES quota: `65,400` recipients per 24-hour period; maximum send rate: `15` emails per second. Live `app_settings.daily_send_limit` is `65,400`.
- Previous LifeX slice result: `53,998` accepted by SES, `1` dead malformed recipient, plus `2` earlier test sends counted toward that day's global quota.
- Additional run on 2026-05-31: `9,001` extra LifeX recipients released from the next slice and accepted by SES with `0` failures.
- Live check on 2026-06-15 showed LifeX has `0` pending and `0` processing rows. Its parent email still has status `queued`, likely because final status reconciliation timed out on the large success count.
- Invalid recipient marked terminal: `barbaraceñestealvarez@hotmail.com` (`501 Invalid RCPT TO address provided`)
- New-campaign screenshot asset: `https://yxmnqlxdxrtfnpcvvoww.supabase.co/storage/v1/object/public/email-assets/lifex/lifex-whatsapp-london-2026-05-30.jpg`
- Pre-release global queue state checked on 2026-05-31: `0` due pending rows, `0` processing rows, `192,018` held pending rows
- Old canceled campaign email id: `696a333a-4909-41e8-ad3e-81c2e11b39db`
- Old canceled campaign subject: `NY: birthday + LifeX Fund 2`
- Final old-campaign queue state after cancellation: `63,553` succeeded, `122,592` canceled, `1` dead, `0` pending, `0` processing
- Held follow-up email `aacdd257-4604-4f0c-b13d-54add0aff534`: `4,898` held pending, `102` canceled
- Held follow-up email `7b57066b-6400-4216-8ef0-12faa967cbee`: `1,213` held pending, `5` canceled
- Production health was green on 2026-06-21 with `0` critical failures and `0` warnings, `0` due pending, `0` processing, and `2,486` held pending rows. SES/SNS events are fresh.
- Live-schema drift note: `public.app_settings` returns `daily_send_limit = 65,400`. The live `mail_queue_dedupe_hash_unique_idx` repair was applied and verified on 2026-06-20, so the generic conflict-safe queue upsert path is available again.
- Release gotcha: `release_mail_queue_campaign` timed out when updating all 185,907 rows in one statement. The release schedule was applied in bounded chunks instead.
- Drain gotcha: the initial unpaced worker loop hit transient SES `454 Maximum sending rate exceeded` responses. Those addresses succeeded on retry. Run local scoped worker calls with a 5-second pause between batches.
- Continuation gotcha: `CRON_SECRET` no longer authorizes a campaign drain. `/api/email/send-monitor`, `/api/email/queue`, and `/api/workers/send-queued` POST routes now fail closed; use the durable GitHub Actions worker only after reconciliation.

Next-send checklist:

- No LifeX slice needs to be resumed based on the 2026-06-15 live check.
- Clean up stale parent email statuses if the UI still shows completed sends as queued. Known examples: LifeX `532a06ae...` and Paris `0949ffd6...` both have `0` pending and `0` processing rows but still show `emails.status = queued`.
- `mail_queue.dedupe_hash` uniqueness was repaired live on 2026-06-20 and the generic UI queue upsert conflict target was verified in a rolled-back transaction.
- Older unrelated queue rows no longer appear held in production health as of 2026-06-15.
- Before opening `/email/monitor`, verify the target email id and queue counts; the page is read-only and cannot drain unrelated campaigns.

### Running Repair / Readiness Checklist

Update this section as work progresses so future agents do not re-derive the state.

| Item | Status | Notes / Checks |
|---|---|---|
| Autopilot: send without browser or manual dispatch | Code done 2026-09-28; merge pending | Approval record + scheduled SES Autopilot workflow + live Queue/Monitor status + completion email. 14 end-to-end worker scenarios pass against a fake Supabase/SES; browser walkthrough verified locally. See PARKED list for the remaining human steps. |
| Replace browser-owned monitor worker | Done 2026-09-03 | Monitor is status-only; browser, `/api/email/send-monitor`, `/api/email/queue`, and `/api/workers/send-queued` cannot drain queue rows. |
| Disable accidental global queue drains | Done 2026-09-03 | All Vercel worker entry points fail closed with 410. The GitHub Actions worker requires one exact campaign UUID and rejects `processing > 0`. |
| Require explicit per-email release confirmation | Done 2026-05-21 | `Send Now` now requires a campaign-specific `release:<emailId>` confirmation token; the server action preflights email status plus due/held/processing counts before calling `release_mail_queue_campaign`. Direct action calls without the token fail before mutating queue rows. |
| Centralize strict email id parsing | Done 2026-05-21 | Worker/report endpoints now share `parseUuid`; malformed 36-character strings no longer pass the report endpoint's looser UUID check, and invalid monitor `emailId` query strings return 400 instead of behaving like a valid campaign filter. |
| Harden worker core against global mutation | Done 2026-09-03 | Production routes no longer expose `runQueueWorker`; automatic recovery/retry of stale processing rows is prohibited pending reconciliation. |
| Bound schedule page queue lookups | Done 2026-05-21 | `/email/schedule` no longer fetches every `mail_queue` row for visible emails just to render list badges; it samples at most 25 queue rows per email so a 186k queued campaign does not make the page pull a 186k-row result set. |
| Surface queue due snapshot in health | Done 2026-05-31 | `/api/health` includes a warning check with global due pending, processing, and held pending queue counts so readiness reviews see accidental due work without opening the monitor. The deployed 2026-05-31 safety fix makes count-query errors surface instead of rendering timed-out counts as zero. |
| Rationalize Queue page counts | Pending feature | The Queue screen currently repeats the same row count as page-level active queue rows, campaign queued recipients, held rows, and pending rows. Redesign the row summary to show one primary state such as `12,947 held recipients - 0 ready - 0 sending`, with list/direct-recipient breakdown separate and raw DB statuses de-emphasized or moved to details. |
| Model SES rolling quota and send rate | Done 2026-07-09 | Worker quota checks now use `mail_queue.updated_at` for the rolling 24-hour accepted count, not only `send_date = today UTC`. The monitor labels quota as rolling 24h and shows the configured SES max send rate plus the worker's 90% sustained target. |
| Ingest SES provider opens/clicks | Done 2026-07-09 code-side | `/api/webhooks/ses` maps SES `Open` and `Click` events into `provider_events` and no longer collapses repeated open/click events as duplicates. AWS still must publish Send/Delivery/Bounce/Complaint/Open/Click events from the configured SES configuration set to the SNS HTTPS subscription. |
| Commit/persist this operator status | Done 2026-09-10 | The final-reminder postmortem, exact campaign outcomes, UI/worker semantics, concurrency rule, and next-time runbook are committed in the canonical guide. |
| Decide fate of held follow-up queues | Done 2026-06-15 live check | Production health reports `0` held pending rows. `aacdd257...` has no email row/queue rows in the live check; `7b57066...` is `sent` with `1,206` succeeded, `1` dead, and `11` canceled. |
| Prepare AI-native LifeX full-list campaign | Done 2026-05-31 | Fresh email `532a06ae...` has a hosted screenshot asset and the updated AI-native copy. |
| Send first LifeX UTC-day slice | Done 2026-05-31 | Released exact email `532a06ae...`; 53,998 LifeX recipients were accepted by SES, 1 malformed address was marked dead, and 2 earlier tests counted toward that day's global quota. The current checked-in cap is now 65,400. |
| Continue future LifeX slices | Done 2026-06-15 live check | `532a06ae...` has `0` pending and `0` processing rows. Its parent email status still reads `queued`, so clean that status if it confuses the UI. |
| Repair live-schema queue/settings drift | Done 2026-06-20 | `public.app_settings` is live with `daily_send_limit = 65,400`. Applied `20260502_mail_queue_dedupe_unique.sql` to production; `mail_queue_dedupe_hash_unique_idx` is unique, ready, and valid, and the `ON CONFLICT (dedupe_hash)` path passed a rolled-back transaction test. |
| Apply Supabase security/IO repair | Needs Supabase Advisor verification | `app_settings` is live. `unsubscribe_requests` was missing despite the earlier status note; migration `20260611_unsubscribe_requests.sql` was applied live on 2026-06-21, API grants were verified, and PostgREST schema visibility was confirmed. Supabase Advisor RLS/Disk IO status is not visible through the app API; verify in the Supabase Dashboard. |
| Analytics reliability + iPhone mode | Lazy implementation ready 2026-09-04 | The bulk RPC is installed but its 50-row aggregate exceeds statement timeout (`57014`). The page now renders campaign identities immediately, refreshes one campaign/metric at a time, caches complete rows for 15 minutes, labels work/failures, and never substitutes zero for unavailable values. Apply `20260904_lazy_campaign_analytics.sql` and run the revised sequential `npm run check:analytics`; AWS-native status must still move to DynamoDB/S3. |
| Send readiness + campaign analytics detail | Follow-up migration ready 2026-08-03 | Operator applied the base analytics SQL. Live verification: recent summary and clicked-link RPCs work, SES/SNS is fresh, and the six-recipient detail/timeline works. The original detail and timeline queries time out on the 186k LifeX campaign; apply `20260803_optimize_campaign_analytics_detail.sql` to aggregate queue totals once, paginate before event aggregation, and correlate events by SES message ID. No mail was queued, released, or sent by this verification. |
| Suppress reminder-service domains | Enforced and live-verified 2026-08-08 | `*@followupthen.com` and `*@fut.io` are global block-list domains in app code. Imports mark them `blocked`, queue creation skips them, and the worker cancels stale queued rows. A live exact-count check found `0` active memberships at either domain. The Lists page shows this as automatic behavior and no longer exposes the obsolete manual backfill action. |
| Verify SES/SNS event freshness | Done 2026-05-31 | Production health is green and fresh provider events were observed on 2026-05-30. |
| Verify large-send RPCs in prod | Done 2026-05-21 | `/api/health` critical checks are green, including `claim_mail_queue_batch` and `release_mail_queue_campaign`. Re-check immediately before release. |
| Confirm queue is not accidentally due | Done 2026-06-15 live check | Production health reported `0` due pending, `0` processing, and `0` held pending. Re-check immediately before monitor use and only run the intended `emailId`; avoid the guarded global monitor except for explicit repair/debug. |
| Prepare next two LifeX newsletters | Drafted 2026-06-11 | Local HTML files in `/Users/MrAnonymous/Documents/01 LifeX/Newsletter work/` were updated to use Supabase-hosted images and reply-based unsubscribe footer. Supabase draft ids: `08df2ed7-a8a2-4ec4-9542-990d3a43c0e6` for June 11 Part 1 and `00440fb7-59a6-4730-8bfe-605f5442f1ee` for the June 25 / July Part 2 draft. Both are still `draft`; live check showed `0` queue rows. |
| Replace scheduled Vercel trigger with SES bulk worker | Code and AWS credentials ready 2026-08-08; DB migration pending | `.github/workflows/ses-bulk-worker.yml` is a manual, campaign-scoped long-running worker that calls SES v2 directly and checkpoints bounded batches in Supabase. `.github/workflows/mailer-cron.yml` is now manual-only. The verified AWS API credentials and `knotable-tracking` configuration-set variable are configured in GitHub. Apply `20260808_ses_bulk_worker.sql` before the first dry run or send. |
| Add reply-to unsubscribe logging | Table repaired 2026-06-21 | App code stores/sends `reply_to` and sets a mailto `List-Unsubscribe` header when reply-to is present. Applied `20260611_unsubscribe_requests.sql` live, granted the API roles, reloaded PostgREST, and verified `unsubscribe_requests` through the service-role REST API. |
| Run local checks after hardening | Partially done 2026-05-21 | `git diff --check` passed; conflict-marker scan is clean; code stale-reference scan no longer finds the old broad-drain UI/API paths; TypeScript `transpileModule` checks passed for touched TS/TSX files; direct `vitest run` passed 7 tests. Full `tsc --noEmit` runs but fails on the known stale Supabase generated types (`never` table rows across existing files), so regenerate `src/supabase/types.ts` before treating full typecheck as a release gate. `npm` is still not on PATH in this desktop shell; re-run `npm run lint`, `npm test`, and `npm run build` in a normal Node/npm shell before deploy. |

Suggested verification commands once Node/npm are available:

```bash
npm run lint
npm test
npm run build
curl -fsS https://knotable-props-mailer.vercel.app/api/health | jq '{ok, critical, warnings, failed: [.checks[] | select(.ok==false)]}'
```

---

## AWS-Native 150k Send Architecture

### Decision

For campaigns above `10,000` recipients, make AWS—not a browser tab, Vercel request, or Supabase queue—the execution authority. Keep the existing app for drafting, list maintenance, audience selection, and read-only status presentation. At launch, freeze the email and deduplicated audience into an immutable private S3 package. From that point through final SES/provider evidence, the worker reads and writes only AWS services.

This is a control-plane/data-plane separation:

```text
AUTHORING / CONTROL PLANE                         DURABLE AWS EXECUTION PLANE

Next.js composer + Supabase lists
        |
        | one read-only, deduplicated snapshot
        v
private versioned S3 campaign.json + recipients.ndjson.gz
        |
        | three fixed batch records; exact digest + batch approval token
        v
GitHub Actions worker (now) -> SES v2 SendBulkEmail
        |                         |
        | conditional claims      | configuration-set events
        v                         v
DynamoDB recipient state     SNS -> Lambda
        ^                         |-> DynamoDB latest provider state/suppression
        |                         `-> append-only S3 event JSON
        `-------------- restart/reconciliation evidence
```

The immediate autonomous runner is GitHub Actions because it already exists, has a campaign concurrency lock, and can run long enough for the present SES rate. The durable state is AWS-owned, so replacing Actions later with Step Functions plus ECS Fargate does not change campaign or recipient semantics. For a permanent first-class in-app launch, API Gateway/Lambda should validate the same digest-bound approval and start the AWS runner; Vercel may initiate that request, but it must never keep the send alive or own its checkpoint.

### Why this resolves the recurrent failures

| Recurrent problem | Architectural response |
|---|---|
| Browser monitor had to remain open | The GitHub/AWS worker is autonomous; browser closure has no effect. |
| Vercel request ceilings and cron fragility | No Vercel request is in the drain loop. |
| Supabase overload from hundreds of thousands of queue/event rows | S3 carries the immutable bulk payload; DynamoDB carries small conditional state; provider events are archived directly to S3. |
| Ambiguous database checkpoint after SES acceptance | A recipient is conditionally `CLAIMED` before SES; `ACCEPTED` stores the SES message id. An interrupted `CLAIMED` row is never retried automatically. |
| Duplicate recipients across lists | Snapshot construction normalizes email addresses and collapses the union before upload. The S3 object SHA-256 binds the audience to the approval. |
| Past bounce reactivation | SES bounce/complaint events create global DynamoDB `!SUPPRESSION` records; future workers check them before every send batch. |
| Artificial two-recipient/second recovery pacing | The native worker has no Supabase webhook-write dependency and defaults to `13` recipients/second, while remaining below 90% of the live SES rate. |
| SES daily quota cuts a campaign in half | One manifest is pre-partitioned into three fixed release batches. Send mode fails closed unless live rolling quota headroom covers every recipient in the explicitly approved batch; it never spills into the next one. |

### Implemented locally through 2026-09-04 (AWS plane not deployed)

- `scripts/build-ses-native-campaign.mjs` reads a saved campaign and selected active lists from Supabase once, validates every recipient's merge data, deduplicates normalized addresses across lists, writes a gzipped NDJSON audience, calculates SHA-256, and optionally uploads an immutable package to S3. It does not create `mail_queue` rows.
- `scripts/ses-native-worker.mjs` downloads and verifies that package before any send, reads live SES quota/rate, requires a digest-and-batch-bound token, refuses partial-batch quota, acquires a DynamoDB lease, conditionally claims at most 25 recipients inside the selected ordinal range, sends with SES v2, and atomically checkpoints recipient plus batch counters. It never crosses into another release batch.
- `.github/workflows/ses-native-worker.yml` runs the native worker for up to six hours with a per-campaign concurrency lock; dry-run is the default, an exact batch number is mandatory, GitHub OIDC is required, and static AWS keys are not accepted by the workflow.
- `infra/ses-native-worker/cloudformation.yml` currently defines a private versioned S3 bucket, encrypted/PITR DynamoDB table, SES configuration set, SNS event destination, and Lambda event consumer. The consumer updates latest provider state, creates global bounce/complaint suppressions, and writes each raw event as immutable S3 JSON. The least-privilege GitHub OIDC role, Secrets Manager key, and HMAC-validating unsubscribe Lambda URL are deliberately not yet in this file because their persistent security boundary awaits explicit approval.
- The AWS-native template omits the old Vercel-hosted open pixel. SES configuration-set open/click publishing supplies those events without an app callback.
- `/email/aws-native` is the authenticated status/control page. It reads campaign/batch state from DynamoDB, reads current SES quota, re-verifies the manifest key before dispatch, and submits the existing GitHub worker. Vercel is a transient initiator, never the execution checkpoint.
- The AWS control page and both server actions are additionally fail-closed behind `AWS_NATIVE_CONTROL_ENABLED=true`; leave it false until the cloud stack, narrowly scoped credentials, live readiness check, and canaries are complete.
- Unit/static safety coverage lives in `scripts/lib/ses-native-core.test.mjs`, `scripts/lib/ses-bulk-worker-core.test.mjs`, and `src/lib/awsNativeCampaign.test.ts`.
- `npm run check:150k` is a read-only acceptance test for repository gates and prints the deterministic three-batch plan. `npm run check:150k -- --live` additionally checks SES production access, per-batch quota/headroom, send rate, S3 versioning, DynamoDB/PITR, configuration-set events, unsubscribe secret, and the fail-closed unsubscribe endpoint. It never calls an SES send API. Static checks now pass for batching, notification, and app control; they remain red for the undeployed OIDC role and unsubscribe endpoint.

### Not yet done—the actual production cutover

1. **Prior campaign terminal—done.** Amol confirms `4ea3511e-64e7-40a0-94af-08d5381bd110` sent. Live bounded analytics found accepted `12,399`, pending `0`, failed `0`, with fresh provider events.
2. **Operate within the existing SES capacity.** Do not pursue a quota increase. Require at least `50,001` unused rolling headroom before each 50k release (batch plus its operator notice) and keep the worker at no more than `13/second`, below 90% of the last verified `15/second` grant. Expect roughly 24 hours between batches at the fixed `65,400/24h` rolling quota.
3. **Deploy the AWS stack.** Deploy `infra/ses-native-worker/cloudformation.yml` in the SES region. Preserve the retained S3 bucket and DynamoDB table on future stack changes.
4. **Configure GitHub and the app.** Read-only inspection on 2026-09-04 found only `AWS_REGION=us-east-1`; the native bucket/table/configuration-set/role/unsubscribe/operator/app variables are absent. Static `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` secrets still exist, but the revised native workflow deliberately ignores them. After explicit security-boundary approval, deploy the narrow OIDC role and set `AWS_SES_NATIVE_ROLE_ARN`, `AWS_SES_NATIVE_CONFIGURATION_SET`, `SES_CAMPAIGN_BUCKET`, `SES_CAMPAIGN_STATE_TABLE`, `SES_UNSUBSCRIBE_BASE_URL`, `SES_UNSUBSCRIBE_SECRET_ARN`, `SES_OPERATOR_EMAIL`, and `SES_APP_URL`. Give Vercel only read access to the campaign table and SES quota plus a fine-grained Actions-dispatch token; set `AWS_NATIVE_CONTROL_ENABLED=true` only after live readiness and canaries pass.
5. **Prove event and suppression flow.** Send only to SES mailbox simulator/canary addresses; verify `SEND`, `DELIVERY`, `BOUNCE`, and `COMPLAINT` records in S3, DynamoDB provider state, and new `!SUPPRESSION` items. Test that a suppressed recipient is canceled before SES.
6. **App control and batch state machine—implemented, deployment pending.** `/email/aws-native` shows exact digest/audience/batches/quota and requires a batch-specific typed token. The worker persists batch 1 as `READY_FOR_APPROVAL`, later batches as `QUEUED_FOR_APPROVAL`, and promotes only the next batch to ready after terminal reconciliation. No state transition sends the next batch without another app approval.
7. **One-click unsubscribe—worker side implemented; endpoint approval pending.** Recipient-specific HMAC URLs are emitted in both `List-Unsubscribe` and `List-Unsubscribe-Post`. Explicitly approve, add, and deploy the proposed public AWS Lambda URL: GET only shows confirmation; POST requires the signed recipient/campaign query and exact RFC 8058 body, then writes only the hashed/email `!SUPPRESSION` item in the campaign DynamoDB table.
8. **Terminal completion notice—implemented, deployment pending.** After every recipient in the batch is terminal and `CLAIMED=0`, `RETRY=0`, the worker atomically promotes the next batch to ready, conditionally claims the notice once, and emails campaign/digest/batch/outcome plus the app link. An ambiguous SES notice outcome is recorded and never retried automatically.
9. **Run graduated canaries.** Use the exact production HTML and configuration set for `100`, then `1,000`, then `10,000` opted-in recipients. Exercise the completion email and manual promotion during these canaries. Stop on abnormal bounce/complaint, rendering, event-loss, duplicate-notice, or batch-boundary signals. Only then freeze the 150k manifest.
10. **Retire the legacy hot path.** After two successful AWS-native campaigns, disable large-list creation of Supabase `mail_queue` rows and mark `.github/workflows/ses-bulk-worker.yml`, monitor auto-drain, and Vercel worker endpoints as legacy repair-only. Preserve read-only historical reporting.
11. **Move the runner into AWS.** GitHub Actions is an acceptable bridge, not the ultimate scheduler. Add Step Functions/ECS Fargate when the app launch path is ready, or sooner if sends may exceed the six-hour Actions ceiling.

### 150k capacity arithmetic and gates

- Deterministic partitioning by immutable recipient ordinal yields `50,000 + 50,000 + 50,000` for exactly 150k. For uneven totals, assign the remainder one recipient at a time starting with batch 1; the three batch counts must sum exactly to the manifest count and no recipient may appear twice.
- A 50k batch plus the 20% quota policy requires `60,000/24h` configured quota and at least `50,001` current rolling headroom for the recipients plus completion notice. Capacity is re-evaluated immediately before every batch, so unrelated sends may defer the next approval even though the account's maximum quota is adequate.
- At the last verified `15 recipients/second`, the worker's 90% safety ceiling is `13.5/second`; one 50k batch takes about `62 minutes`. The default readiness policy therefore uses a 75-minute ceiling and requires at least `13/second`.
- The 24-hour SES quota is rolling, not a midnight reset. At `65,400/24h`, successive 50k batches will ordinarily be approximately 24 hours apart unless prior sends age out sooner or AWS grants more capacity.
- The manifest must contain exactly the intended consented audience. Capacity engineering is not permission to contact people; duplicate, suppression, consent, and unsubscribe checks remain release gates.
- Each release requires live quota headroom for the entire approved batch. The worker must never “send as much as possible,” cross a batch boundary, or infer authorization for the next batch.

### Native snapshot and send runbook

Run the non-sending acceptance test first:

```bash
npm run check:150k
npm run check:150k -- --live
```

The default 150k policy plans `3` approval-gated batches, requires at least `60,000/24h`, enough current rolling headroom for the largest whole batch (`50,000`), and at least `13/second` so the worker's 90% ceiling can finish that batch within 75 minutes. Override only for diagnosis with `--audience=...`, `--batches=...`, `--max-minutes=...`, or `--quota-buffer=...`; changing a test threshold does not change the real SES grant or authorize a send.

Create and inspect a local, PII-bearing package (the `private/` tree is gitignored):

```bash
npm run campaign:snapshot -- \
  --email-id EMAIL_ID_HERE \
  --list-ids LIST_ID_1,LIST_ID_2
```

After reviewing the exact subject, lists, unique count, duplicate count, and local artifact, upload the immutable package:

```bash
npm run campaign:snapshot -- \
  --email-id EMAIL_ID_HERE \
  --list-ids LIST_ID_1,LIST_ID_2 \
  --upload true \
  --confirmation snapshot:EMAIL_ID_HERE
```

Run **SES Native Worker** in GitHub with `mode=dry-run`, the exact campaign UUID, emitted immutable `manifest_key`, and exact `batch_number`. The dry run verifies S3 SHA-256/count, merge rendering, DynamoDB batch state, unsubscribe signing secret, operator-notice destination, and live SES capacity; it prints `send:<campaignId>:<digest-prefix>:batch:<number>`. Only after a human rechecks the campaign/body/audience/count may the same workflow—or `/email/aws-native`—be run with `mode=send` and that exact token.

Native state meanings:

- `CLAIMED`: reserved immediately before an SES call. If it survives an interruption, it is ambiguous and blocks automatic retry.
- `ACCEPTED`: SES returned success and the exact SES message id is durable. This is not inbox delivery.
- `RETRY`: SES returned a known retryable per-recipient result and did not accept it; a later explicitly approved rerun may claim it.
- `DEAD`: permanent SES result or retry exhaustion.
- `CANCELED`: globally suppressed before SES.
- `provider_status`: latest event such as `DELIVERY`, `BOUNCE`, `COMPLAINT`, `OPEN`, or `CLICK`; raw immutable events remain under the S3 `events/` prefix.

Never auto-reset `CLAIMED`. Reconcile S3 SES events, provider message ids, and DynamoDB before deciding whether any ambiguous address can be retried.

### Rollback and coexistence

The new stack is additive and no production queue/schema was mutated. Until cutover, the legacy Supabase worker remains available for already-queued campaigns only. Do not materialize the same campaign in both systems. Rollback means stop launching the native workflow, retain S3/DynamoDB evidence, and leave any `CLAIMED` recipient untouched until reconciliation; it never means enqueueing the full audience into Supabase as an automatic fallback.

---

## What This Project Is

A Next.js 16 + Supabase email marketing console ("Props Mailer V2"), deployed on Vercel. It replaced a legacy Meteor codebase. The app lets admins compose HTML emails, manage mailing lists, and review analytics. Ordinary/test sends still use SES SMTP. Large-campaign execution is migrating to an AWS-native plane in which Supabase is a read-only authoring/audience source at snapshot time, S3 owns the immutable campaign, DynamoDB owns recipient state and suppression, SES sends, and SNS/Lambda/S3 persist provider events. Vercel and the browser are not part of that drain path.

**Owner:** Amol (a@sarva.co)
**Repo:** GitHub → Vercel auto-deploy
**Deployed at:** https://knotable-props-mailer.vercel.app (confirmed live; `props.knote.com` still points at the old Meteor app)

---

## Tech Stack

| Layer | Technology |
|---|---|
| Framework | Next.js 16.2.2, App Router, React 19 |
| Styling | Tailwind CSS v4, `tailwind-merge`, `class-variance-authority` |
| Database / Auth | Supabase (Postgres + Auth + Storage) |
| Mail sending | Amazon SES via SMTP for ordinary sends; SES v2 API bulk worker for large campaigns |
| Validation | Zod v4 |
| Icons | lucide-react |
| Testing | Vitest |
| Large-send persistence | Target: private versioned S3 manifests + DynamoDB state; legacy: Supabase `mail_queue` |
| Provider event persistence | Target: SES configuration set → SNS → Lambda → DynamoDB latest state + append-only S3 event JSON |
| Deployment | Vercel UI/API + autonomous GitHub Actions SES worker; later move orchestration to AWS Step Functions/ECS |

**Important:** This is **Next.js 16** — not the Next.js 14/15 you may know from training data. APIs and conventions may differ. Always read `node_modules/next/dist/docs/` before writing new Next.js-specific code (per `AGENTS.md`).

---

## Directory Map

```
src/
  app/
    (auth)/login/           # Supabase password login; /login/code for OTP; /login/bypass for fallback access
    (auth)/login/actions.ts # Server actions for Supabase auth
    (dashboard)/            # All authenticated pages
      layout.tsx            # Dashboard shell + nav
      email/
        actions.ts          # Server actions: save draft, queue, cancel, send test
        composer/           # Compose email (page.tsx + composer-form.tsx client component)
        schedule/           # Queue review: list queued emails, trigger send
        sends/              # Sent email history + per-recipient status
        analytics/          # Opens/clicks/bounces dashboard
        monitor/            # Real-time queue worker monitor (monitor-client.tsx polls)
      account/              # Logged-in account email/password management
      lists/                # Mailing list CRUD
        [listId]/           # List detail + member management
        actions.ts          # Server actions for list ops
      users/                # Admin-only user management
    api/
      email/
        queue/route.ts      # POST: run queue worker batch for a specific emailId; GET: quota + queue depth. Both require Bearer $CRON_SECRET.
        preview/[id]/route.ts # GET: render email HTML for preview iframe
        report/route.ts     # GET ?emailId=<uuid>: per-email send report (queue outcome counts + SES event counts + first 100 unsent recipients). Requires Bearer $CRON_SECRET.
      workers/send-queued/route.ts # POST: GitHub Actions cron trigger; drains one scoped batch for an email already marked sending. Requires Bearer $CRON_SECRET.
      health/route.ts       # GET: unauthenticated; checks env vars + DB tables/columns. Good smoke test after deploy.
      log/client/route.ts   # POST: receive client-side error logs
      webhooks/ses/route.ts # POST: ingest SES SNS delivery/bounce events
    loginWithToken/         # Magic-link token handler
    page.tsx                # Root → redirects to /email/composer
    layout.tsx              # Root layout
  lib/
    emailProvider.ts        # nodemailer SMTP singleton (pooled, 5 connections)
    deliveryLedger.ts       # Ledger helpers: record_delivery_event, already-accepted lookup, SES tag parsing
    eventActivity.ts        # Account-wide delivered/opened counters + "latest event" freshness
    databaseStorage.ts      # Storage page model: sizes, send-peak projection
    queueWorker.ts          # Core send logic: batches 200 items, 5 concurrent, ~14 msg/sec
    dailyQuota.ts           # Daily send cap enforcement (reads/writes mail_queue.send_date)
    featureFlags.ts         # Feature flag lookup from Supabase `feature_flags` table
    supabaseAdmin.ts        # Supabase service-role client (server-only)
    supabaseClient.ts       # Supabase anon client (browser)
    supabaseServer.ts       # Supabase server client (SSR, cookie-based)
    authAccess.ts           # Auth helpers for server components
    authAccessEdge.ts       # Auth helpers for Edge middleware
    rateLimit.ts            # Rate limiting: checkRateLimit() async/DB-backed (cross-instance); checkRateLimitSync() in-memory fallback
    logger.ts               # loglevel-based logger
    env.ts                  # Typed env var access
    nav.ts                  # Navigation config (tabs)
    client/                 # Client-safe utilities
  components/
    health-banner.tsx       # Shows health status at top of dashboard
    layout/                 # Shared layout components
  supabase/
    types.ts                # Generated Supabase TypeScript types
  proxy.ts                  # (Edge proxy helper, if used)

supabase/
  schema.sql                # Canonical Postgres schema (source of truth)
  migrations/               # Incremental SQL migrations (apply in date order)

scripts/
  ses-bulk-worker.mjs       # SES Autopilot worker (autopilot | send | dry-run); drains approved mail_queue campaigns
  autopilot-probe.mjs       # Dependency-free "is anything due?" check run by the scheduled workflow
  lib/autopilot-core.mjs    # Approval-record contract, pacing, back-off, quota, SES error classification
  dev-fake-stack.mjs        # `npm run dev:fake`: in-memory Supabase REST + SES stand-in with demo data
  lib/test-support/fake-backend.mjs # The fake used by dev:fake and the worker integration tests
  build-ses-native-campaign.mjs # Read-only Supabase audience snapshot -> immutable local/S3 package
  ses-native-worker.mjs     # S3 + DynamoDB + SES v2 autonomous large-send worker
  lib/ses-native-core.mjs   # Hashing, validation, confirmations, and outcome helpers
  update-schema-hash.mjs    # Hash the schema for drift detection
  verify-schema.mjs         # Verify schema matches hash

infra/ses-native-worker/
  cloudformation.yml        # S3, DynamoDB, SES events, SNS, and Lambda persistence stack

.github/workflows/
  ses-bulk-worker.yml       # "SES Autopilot": every 5 min + manual dispatch; the production sender
  ses-native-worker.yml     # Optional AWS-native (S3/DynamoDB) runner; not production-authorized

docs/
  ai-operator-runbook.md    # AI playbook for live-app, UI-adjacent, Supabase, analytics, send, and operator tasks
  requirements.md           # V2 data model and functional scope (historical)
  version2-plan.md          # Migration plan from Meteor (historical)
  legacy-readme.md          # Original Meteor app README
  ses-smtp-setup.md         # SES SMTP configuration notes

check-queue-logs.mjs        # Utility: query queue metrics from CLI
import_contacts.py          # One-off script: import contacts to Supabase
import_list.mjs             # One-off script: import mailing list
```

---

## Database Schema (Key Tables)

All tables are in the `public` schema. Full DDL in `supabase/schema.sql`.

| Table | Purpose |
|---|---|
| `emails` | Email drafts + sent history. Statuses: `draft`, `queued`, `sending`, `sent`, `failed`, `canceled` |
| `email_recipients` | Per-recipient delivery rows (linked to `emails`) |
| `draft_snapshots` | Autosave history for composer drafts |
| `mail_queue` | Outbound send queue. Statuses: `pending`, `processing`, `succeeded`, `failed`, `dead`, `canceled` |
| `queue_metrics` | Per-run metrics from queue worker |
| `lists` | Mailing lists |
| `list_members` | List membership (unique on `list_id + email`) |
| `provider_events` | SES/Mailgun webhook events (delivery, bounce, etc.) |
| `email_deliveries` | Hot per-recipient delivery ledger (hash key, outcome, flags) while/after a campaign sends; folded into `email_delivery_archive` by compaction |
| `email_delivery_archive` | One compact row per finished campaign: sorted recipient hashes + one state byte each (~9 B/recipient) |
| `ses_event_counters` | Per-day counts of delivered/opened events that were flagged on the ledger instead of stored as rows |
| `email_history_rollups` | Compact per-campaign queue and provider-event totals retained after verified row-level history is archived locally |
| `profiles` | User profile + role (`admin` only for now) |
| `feature_flags` | DB-backed feature flags; defaults to `true` if key missing |
| `error_logs` | Client + server error logs. Also used as the backing store for the DB-backed rate limiter (sentinel rows with `source = 'rate_limit:<key>'`) |
| `audit_logs` / `admin_audit` | Action audit trails |
| `files` | Supabase Storage metadata |

**Migrations** live in `supabase/migrations/` and are named `YYYYMMDD_*.sql`. Apply them in order on top of `schema.sql`.

**History retention (2026-08-10):** terminal queue rows and verbose operational history are exported as verified gzip NDJSON under gitignored `local-database-archives/` before deletion. `email_history_rollups` keeps campaign totals online; bounce and complaint evidence remains in `provider_events`. Use `scripts/archive-database-history.mjs` for future archive/purge cycles and never purge without a verified manifest.

**Supabase TypeScript types** (`src/supabase/types.ts`) are out of sync with the live schema — several tables (e.g. `mail_queue`, `error_logs`, `email_recipients`) resolve to `never` in the type system. This is a pre-existing drift issue; the code builds and runs correctly at runtime. Do not treat these TS errors as regressions. Regenerate types with `supabase gen types typescript` when doing a schema migration pass.

---

## How Email Sending Works

### Target path for large campaigns

1. Draft and select one or more lists in the app; Supabase remains the editable source at this stage.
2. Run the snapshot builder. It performs a read-only list traversal, normalized-email deduplication, merge-tag validation, and suppression-aware active-member selection.
3. Review the local package, then explicitly upload it to private S3. The SHA-256 and count make the audience immutable and reviewable.
4. Deterministically partition the immutable recipient ordinals into three non-overlapping release records. Only batch 1 begins `READY_FOR_APPROVAL`; later batches remain `QUEUED_FOR_APPROVAL`.
5. Run the GitHub **SES Native Worker** in `dry-run` for the selected batch. It verifies the whole artifact and batch boundary, reads DynamoDB state, and checks live SES quota/rate for the complete batch.
6. With exact approval, run `send` using a token bound to campaign digest and batch number. The runner persists claims/checkpoints in DynamoDB and needs no open tab, Vercel function, or Supabase write. It cannot cross into the next batch.
7. SES publishes provider events to SNS. Lambda writes latest state/suppression to DynamoDB and raw immutable events to S3.
8. When the batch is unambiguously terminal, a conditional, one-time operator notification links back to the app. The operator reviews current state and explicitly approves the next batch; notification alone never promotes or sends it.

### Supabase queue + cloud autopilot path (default for every campaign size)

1. **Composer** (`/email/composer`): User drafts an email. Server action in `email/actions.ts` saves to `emails` table as `draft`.
2. **Queue**: Queueing action creates held rows in `mail_queue` (one per deduplicated recipient) and sets `emails.status = 'queued'`. Re-queueing after Edit/Unqueue revives that campaign's canceled rows for current active members; succeeded/dead rows are never touched.
3. **Send** (Queue page, or Composer **Send Now**): writes the `send_autopilot:<emailId>` approval and sets `sending`. See **HOW SENDING WORKS NOW** at the top of this file.
4. **SES Autopilot** (`.github/workflows/ses-bulk-worker.yml` → `scripts/ses-bulk-worker.mjs`): scheduled every 5 minutes; also `workflow_dispatch` with `mode=autopilot|send|dry-run`. It is the only drain path.
5. **Monitor** (`/email/monitor?emailId=<uuid>`): read-only; shows the autopilot state, heartbeat, rate, ETA, run link, and the latest 50 recipient status changes.
6. **Legacy Vercel worker** (`src/lib/queueWorker.ts`): Retained as implementation history only. All public Vercel worker routes fail closed and must not be re-enabled as a campaign drain.
7. **SES Webhooks** (`/api/webhooks/ses`): SNS signature-verified; ingests delivery/bounce events into `provider_events`; auto-suppresses hard bounces and complaints in `list_members`; flips a `processing` or `ambiguous_claim:`-parked row to `succeeded` when SES's tagged Send event arrives.

**Daily send limit** is defined in `dailyQuota.ts` — check that file for the current cap constant.

---

## Common Operator Runbooks For AI Agents

Use this section before exploring the repo for routine operational tasks. Prefer the app UI and server actions when a browser flow exists. Use direct SQL only for bulk operations, repair, or when the operator explicitly asks for database-level work. Never use Gmail for any outbound project, campaign, list, newsletter, test, or resend email.

### Frequent task index

Use these as the default entry points for common requests:

- **Send readiness check**: health, exact queue counts, quota headroom, target list size, duplicate/recent-send risk.
- **Draft from existing campaign**: clone or update a prior email while preserving sender, reply-to, campaigns, tags, and list address.
- **Create a test send safely**: use Props Mailer/SES only, usually to `a@sarva.co`, and verify it in `mail_queue`.
- **Queue without sending**: create held `mail_queue` rows and report held/due/processing counts.
- **Release/send with confirmation**: require explicit approval naming the exact email, list, body, and recipient count.
- **Stop/cancel a send**: cancel only `pending`/`processing` rows; never delete `succeeded` history.
- **Resend to unsent only**: use `dead` and/or `canceled` recipients from the original `email_id`.
- **Bounce/complaint cleanup**: mark affected `list_members` rows suppressed and cancel unsent queue rows.
- **List health audit**: count active/unsubscribed/blocked/bounced/complained members and risky domains.
- **Image asset workflow**: store images in Supabase Storage or another stable public URL and verify email HTML renders them.
- **HTML/email QA**: check links, images, sender/reply-to, unsubscribe affordance, subject, retired phrases, and mobile-safe markup.
- **Status reconciliation**: fix stale `emails.status` only after `pending = 0`, `processing = 0`, and queue outcomes are confirmed.
- **Production incident triage**: start with health, exact queue counts, `error_logs`, queue `last_error`, and SES/SNS event freshness.
- **Analytics confidence check**: distinguish SES accepted, provider-delivered, opened, clicked, bounced, and complained.

### Fast ID lookups

Most tasks need an `email_id` and/or `list_id`. Use Supabase SQL Editor, a service-role client, or the authenticated UI.

```sql
-- Find lists by name/address.
select id, name, address, description, updated_at
from public.lists
where name ilike '%SEARCH_TEXT%'
   or address ilike '%SEARCH_TEXT%'
order by updated_at desc
limit 20;

-- Find recent emails by subject/status.
select id, subject, status, from_address, created_at, updated_at
from public.emails
where subject ilike '%SEARCH_TEXT%'
order by created_at desc
limit 20;
```

For API reads, set:

```bash
export APP_BASE_URL="${APP_BASE_URL:-https://knotable-props-mailer.vercel.app}"
# CRON_SECRET must be present in the shell or copied from the deployment env.
```

### Send readiness check

Run this before queueing or releasing any non-test campaign. This is read-only until the operator explicitly approves a queue/release/send action.

1. Confirm exact `email_id`, subject, from, reply-to, and body.
2. Confirm exact `list_id`, list name/address, and active recipient count.
3. Check global queue state: due pending, held pending, and processing.
4. Check daily cap headroom.
5. Check recent sends to the same list and exact duplicate sends for the same email/list.
6. Check `/api/health` and SES/SNS event freshness if analytics or deliverability is part of the task.

```bash
curl -fsS "$APP_BASE_URL/api/health" \
  | jq '{ok, critical, warnings, failed: [.checks[] | select(.ok==false)]}'

curl -fsS \
  -H "Authorization: Bearer $CRON_SECRET" \
  "$APP_BASE_URL/api/email/queue" | jq .
```

SQL checks:

```sql
-- Target email.
select id, subject, status, from_address, reply_to, campaigns, tags, created_at, updated_at
from public.emails
where id = 'EMAIL_ID_HERE'::uuid;

-- Target list active size.
select l.id, l.name, l.address, count(lm.id) filter (where lm.status = 'active') as active_members
from public.lists l
left join public.list_members lm on lm.list_id = l.id
where l.id = 'LIST_ID_HERE'::uuid
group by l.id, l.name, l.address;

-- Exact queue posture for this email.
select status,
       count(*) as rows,
       count(*) filter (where available_at <= now()) as due_now,
       count(*) filter (where available_at > now()) as held
from public.mail_queue
where email_id = 'EMAIL_ID_HERE'::uuid
group by status
order by status;

-- Recent sends to same list in the last 30 days.
select mq.email_id, e.subject, mq.send_date, count(*) as succeeded_rows
from public.mail_queue mq
join public.emails e on e.id = mq.email_id
where mq.list_id = 'LIST_ID_HERE'::uuid
  and mq.status = 'succeeded'
  and mq.send_date >= current_date - interval '30 days'
group by mq.email_id, e.subject, mq.send_date
order by mq.send_date desc, succeeded_rows desc
limit 20;
```

### Unsubscribe specific emails from a list

Best path for a small operator task: update `list_members`, log `unsubscribe_requests`, and cancel any unsent queue rows for the same list/email pair. Historical `succeeded` rows are audit history; do not delete them.

Replace `LIST_ID_HERE` and the `values` list, preview the selected rows, then commit.

```sql
begin;

create temp table ai_unsubscribe_input (
  email text primary key
) on commit drop;

insert into ai_unsubscribe_input(email)
values
  (lower('person1@example.com')),
  (lower('person2@example.com'));

-- Preview the exact list and current membership before mutating.
select l.id as list_id, l.name, l.address, lm.email, lm.status, lm.unsubscribed_at
from public.lists l
join public.list_members lm on lm.list_id = l.id
join ai_unsubscribe_input i on lower(lm.email) = i.email
where l.id = 'LIST_ID_HERE'::uuid
order by lm.email;

-- Mark members unsubscribed on this list.
with target_list as (
  select id from public.lists where id = 'LIST_ID_HERE'::uuid
)
update public.list_members lm
set status = 'unsubscribed',
    source = 'manual_unsubscribe',
    unsubscribed_at = now(),
    metadata = coalesce(lm.metadata, '{}'::jsonb)
      || jsonb_build_object('manual_unsubscribe_at', now(), 'manual_unsubscribe_source', 'ai_runbook')
from target_list tl
join ai_unsubscribe_input i on true
where lm.list_id = tl.id
  and lower(lm.email) = i.email
returning lm.list_id, lm.email, lm.status, lm.unsubscribed_at;

-- Cancel pending/processing queue rows that were already materialized.
-- The worker sends from mail_queue.payload; it does not re-check list_members status.
with target_list as (
  select id from public.lists where id = 'LIST_ID_HERE'::uuid
)
update public.mail_queue mq
set status = 'canceled',
    locked_at = null,
    last_error = 'Canceled after manual list unsubscribe.',
    updated_at = now()
from target_list tl
join ai_unsubscribe_input i on true
where mq.list_id = tl.id
  and mq.status in ('pending', 'processing')
  and lower(mq.payload->>'to') = i.email
returning mq.email_id, mq.list_id, mq.payload->>'to' as recipient, mq.status;

-- Keep an operator-readable unsubscribe log.
with target_list as (
  select id from public.lists where id = 'LIST_ID_HERE'::uuid
)
insert into public.unsubscribe_requests (
  email, list_id, request_type, status, notes, requested_at, handled_at
)
select i.email,
       tl.id,
       'manual',
       'handled',
       'Manual unsubscribe applied by AI/operator runbook.',
       now(),
       now()
from ai_unsubscribe_input i
cross join target_list tl;

commit;
```

If the operator asks for a global unsubscribe across all lists, remove the `target_list` filter from the `list_members` update and cancel all `pending`/`processing` `mail_queue` rows whose `payload->>'to'` matches the input emails.

### Create a list or add people to a list

Best UI path: `/lists`.

- Use **Create or update list** for list metadata. `address` is unique.
- Use the import form on the list card for pasted CSV/TSV or uploaded rows.
- The server action chunks imports at 500 rows, lowercases email addresses, skips invalid/duplicate rows, automatically includes `a@sarva.co`, and marks configured reminder-service domains as `blocked`.
- The domain block list source of truth is `src/lib/blockList.ts`.

Direct SQL path for bulk additions:

```sql
begin;

-- Create/update the list. Prefer the owner profile for a@sarva.co.
with owner_profile as (
  select id
  from public.profiles
  where lower(email) = 'a@sarva.co'
  order by created_at asc
  limit 1
)
insert into public.lists (owner_id, name, address, description, updated_at)
select owner_profile.id,
       'LIST_NAME_HERE',
       lower('list-address@example.com'),
       'Optional description',
       now()
from owner_profile
on conflict (address) do update
set name = excluded.name,
    description = excluded.description,
    updated_at = now()
returning id, name, address;

create temp table ai_import_members (
  email text primary key,
  display_name text
) on commit drop;

insert into ai_import_members(email, display_name)
values
  (lower('person1@example.com'), 'Person One'),
  (lower('person2@example.com'), null);

-- Direct SQL imports must manually preserve the owner auto-include behavior.
insert into ai_import_members(email, display_name)
values (lower('a@sarva.co'), 'Amol Sarva')
on conflict (email) do nothing;

with target_list as (
  select id from public.lists where address = lower('list-address@example.com')
),
normalized as (
  select lower(email) as email, nullif(trim(display_name), '') as display_name
  from ai_import_members
)
insert into public.list_members as lm (
  list_id, email, status, source, unsubscribed_at, metadata
)
select target_list.id,
       normalized.email,
       case
         when normalized.email like '%@followupthen.com'
           or normalized.email like '%@fut.io'
         then 'blocked'
         else 'active'
       end,
       case
         when normalized.email like '%@followupthen.com'
           or normalized.email like '%@fut.io'
         then 'block_list'
         else 'manual'
       end,
       case
         when normalized.email like '%@followupthen.com'
           or normalized.email like '%@fut.io'
         then now()
         else null
       end,
       case
         when normalized.display_name is null then '{}'::jsonb
         else jsonb_build_object('name', normalized.display_name, 'display_name', normalized.display_name)
       end
from target_list
cross join normalized
on conflict (list_id, email) do update
set status = excluded.status,
    source = excluded.source,
    unsubscribed_at = excluded.unsubscribed_at,
    metadata = coalesce(lm.metadata, '{}'::jsonb) || excluded.metadata
returning email, status, source;

commit;
```

### Bounce, complaint, and suppression cleanup

SES webhook ingestion already auto-suppresses hard bounces and complaints in `list_members` when the event is tied to a recipient. Use this runbook when the operator asks for a manual cleanup, a backfill, or a confidence check.

Read-only audit:

```sql
select
  pe.event_type,
  count(*) as events,
  count(distinct lower(pe.recipient)) as unique_recipients,
  max(pe.received_at) as newest_event
from public.provider_events pe
where pe.event_type in ('bounced', 'complained')
group by pe.event_type
order by pe.event_type;

select lm.status, count(*) as members
from public.list_members lm
where lm.list_id = 'LIST_ID_HERE'::uuid
group by lm.status
order by lm.status;
```

Manual suppression for a reviewed email set:

```sql
begin;

create temp table ai_suppress_input (
  email text primary key,
  reason text not null
) on commit drop;

insert into ai_suppress_input(email, reason)
values
  (lower('bad@example.com'), 'manual_bounce_cleanup'),
  (lower('complaint@example.com'), 'manual_complaint_cleanup');

update public.list_members lm
set status = case
      when i.reason ilike '%complaint%' then 'complained'
      else 'bounced'
    end,
    source = i.reason,
    unsubscribed_at = coalesce(lm.unsubscribed_at, now()),
    metadata = coalesce(lm.metadata, '{}'::jsonb)
      || jsonb_build_object('suppressed_at', now(), 'suppression_reason', i.reason)
from ai_suppress_input i
where lower(lm.email) = i.email
returning lm.list_id, lm.email, lm.status, lm.source;

update public.mail_queue mq
set status = 'canceled',
    locked_at = null,
    last_error = 'Canceled after manual suppression cleanup.',
    updated_at = now()
from ai_suppress_input i
where lower(mq.payload->>'to') = i.email
  and mq.status in ('pending', 'processing')
returning mq.email_id, mq.payload->>'to' as recipient, mq.status;

commit;
```

### List health audit

Use this before sending to a large or old list, or when the user asks whether a list is clean.

```sql
-- Status distribution.
select status, count(*) as members
from public.list_members
where list_id = 'LIST_ID_HERE'::uuid
group by status
order by members desc;

-- Reminder-service and likely automation domains.
select split_part(lower(email), '@', 2) as domain, status, count(*) as members
from public.list_members
where list_id = 'LIST_ID_HERE'::uuid
group by domain, status
having split_part(lower(email), '@', 2) in ('followupthen.com', 'fut.io')
order by members desc;

-- Duplicate emails across lists.
select lower(email) as email,
       count(distinct list_id) as list_count,
       array_agg(distinct status order by status) as statuses
from public.list_members
group by lower(email)
having count(distinct list_id) > 1
order by list_count desc, email
limit 100;

-- Recent bounce/complaint recipients that are still active.
select lm.list_id, lm.email, lm.status, pe.event_type, max(pe.received_at) as last_event
from public.provider_events pe
join public.list_members lm on lower(lm.email) = lower(pe.recipient)
where pe.event_type in ('bounced', 'complained')
  and lm.status = 'active'
  and pe.received_at >= now() - interval '90 days'
group by lm.list_id, lm.email, lm.status, pe.event_type
order by last_event desc
limit 100;
```

### Craft a new email and store it

Best UI path: `/email/composer`.

- Use **Save Draft** to store the email without sending.
- Use **Preview** for local visual review.
- Use **Send Test** only when the operator wants a real SES test send. Test sends go through SES, create `mail_queue` success rows, and may mark the draft `sent`.
- Never use the retired copy phrase `From the phone of Amol`.

Direct SQL path for creating a stored draft:

```sql
with author_profile as (
  select id
  from public.profiles
  where lower(email) = 'a@sarva.co'
  order by created_at asc
  limit 1
),
created_email as (
  insert into public.emails (
    author_id,
    from_address,
    reply_to,
    subject,
    html,
    text,
    status,
    campaigns,
    tags
  )
  select author_profile.id,
         'Kmail <noreply@knotable.com>',
         'a@sarva.co',
         'SUBJECT_HERE',
         '<p>HTML_BODY_HERE</p>',
         'Plain text fallback here',
         'draft',
         array['campaign-slug'],
         array['tag-slug']
  from author_profile
  returning id
)
insert into public.email_recipients (email_id, recipient_address)
select created_email.id, 'list-or-test-recipient@example.com'
from created_email
returning email_id;
```

For an existing draft, update `emails.html`, `emails.text`, `emails.subject`, `emails.reply_to`, `emails.campaigns`, and `emails.tags`; then replace `email_recipients` if the displayed "To" recipient should change. Prefer the composer for this because `saveDraftAction` preserves recipient rollback semantics.

### Clone or adapt an existing campaign

Use this when the operator wants a follow-up, "same list", "same format", or "make a new version of that email."

1. Identify the source `email_id`.
2. Read the source `from_address`, `reply_to`, `subject`, `html`, `text`, `campaigns`, `tags`, and selected list address from `email_recipients` or `mail_queue.list_id`.
3. Create a new `emails` row with `status = 'draft'`; do not reuse the old `email_id`.
4. Add one `email_recipients` row for the intended list address so the Composer can reopen it.
5. Verify the new draft has `0` `mail_queue` rows unless the operator explicitly asked to queue.

```sql
with source_email as (
  select *
  from public.emails
  where id = 'SOURCE_EMAIL_ID_HERE'::uuid
),
source_list as (
  select l.address as list_address
  from public.mail_queue mq
  join public.lists l on l.id = mq.list_id
  where mq.email_id = 'SOURCE_EMAIL_ID_HERE'::uuid
    and mq.list_id is not null
  order by mq.created_at asc
  limit 1
),
cloned as (
  insert into public.emails (
    author_id, from_address, reply_to, subject, html, text,
    status, scheduled_at, campaigns, tags
  )
  select author_id,
         from_address,
         reply_to,
         'NEW_SUBJECT_HERE',
         '<p>NEW_HTML_HERE</p>',
         'NEW_TEXT_HERE',
         'draft',
         null,
         coalesce(campaigns, '{}'),
         coalesce(tags, '{}')
  from source_email
  returning id
)
insert into public.email_recipients (email_id, recipient_address)
select cloned.id, coalesce(source_list.list_address, 'list-address@example.com')
from cloned
left join source_list on true
returning email_id;
```

### Create a test send safely

Use `/email/composer` **Send Test** when possible. It sends through SES, defaults the UI button to `a@sarva.co`, logs successful sends to `mail_queue`, and may set the draft `emails.status = 'sent'`.

Before a test send:

- Confirm this is a real SES send and counts against quota.
- Confirm the exact recipient, usually `a@sarva.co`.
- Confirm no list queue rows will be released.

After a test send:

```sql
select id, email_id, status, send_date, ses_message_id, payload, updated_at
from public.mail_queue
where email_id = 'EMAIL_ID_HERE'::uuid
  and campaign_label like 'test:%'
order by updated_at desc
limit 20;
```

### Image asset workflow

Use stable public image URLs in email HTML. Do not embed large base64 images in `emails.html`; it bloats queue payloads and hurts deliverability.

Recommended path:

1. Store the image in Supabase Storage or another stable public CDN.
2. Use the public URL directly in the email HTML.
3. Verify the URL opens without authentication.
4. Confirm the HTML uses meaningful `alt` text and fixed/responsive image dimensions.
5. Send a test before queueing the campaign.

Useful checks:

```bash
curl -I "PUBLIC_IMAGE_URL_HERE"
```

```sql
select id, subject
from public.emails
where id = 'EMAIL_ID_HERE'::uuid
  and html ilike '%PUBLIC_IMAGE_URL_FRAGMENT%';
```

### HTML and email QA

Run this before test sends, queueing, and final release.

- Sender and reply-to are correct.
- Subject is final and not a placeholder.
- The retired phrase `From the phone of Amol` is absent.
- HTML has no local file paths, localhost URLs, or private image URLs.
- Links are intentional and open without auth unless intentionally private.
- Images have stable public URLs and useful alt text.
- The copy includes a clear reply/unsubscribe affordance when appropriate.
- Body works as minimal HTML; avoid scripts, forms, external CSS dependencies, and fragile layout.
- `text` fallback roughly matches the HTML.
- For reply-looking follow-ups, remember true mailbox threading needs `In-Reply-To`/`References`, which this app does not currently carry through the queue.

Quick SQL checks:

```sql
select id, subject
from public.emails
where id = 'EMAIL_ID_HERE'::uuid
  and (
    html ilike '%From the phone of Amol%'
    or html ilike '%localhost:%'
    or html ilike '%file://%'
    or html ilike '%TODO%'
    or subject ilike '%TODO%'
  );
```

### Queue, release, and monitor a campaign

Queueing and releasing are separate operations.

- Queue from `/email/composer` after saving a draft and selecting a list.
- `queueCampaignAction` creates `mail_queue` rows with `status = 'pending'` and `available_at = '2999-12-31T23:59:59Z'`. Those rows are held and will not send yet.
- Duplicate/recent-send warnings are intentional. Do not bypass them unless the operator explicitly confirms the audience should be contacted.
- Release from `/email/schedule` with the row's **Send Now** action only after an exact campaign-specific confirmation. It must refuse when `processing > 0`.
- Launch the campaign-scoped GitHub Actions worker with `email_id`, `mode=send`, and `confirmation=send:<emailId>`. Never use `/api/email/send-monitor`, `/api/email/queue`, or `/api/workers/send-queued` to drain rows; their POST handlers return `410 Gone` by design.
- The monitor may be closed. It is status-only; the GitHub Actions job owns the send.

### Queue without sending

Use this when the operator wants to prepare a campaign but not send it yet.

Best UI path:

1. Save the draft in `/email/composer`.
2. Select the target list.
3. Use the queue action, handle duplicate/recent-send warnings only with explicit operator confirmation.
4. Stop there. Do not click **Send Now**. The monitor is safe to open for read-only status.

Expected result: `mail_queue` has `pending` rows held at year 2999, `pendingDue = 0`, and `processing = 0`.

```sql
select
  count(*) as total_rows,
  count(*) filter (where status = 'pending' and available_at > now()) as held_pending,
  count(*) filter (where status = 'pending' and available_at <= now()) as due_pending,
  count(*) filter (where status = 'processing') as processing
from public.mail_queue
where email_id = 'EMAIL_ID_HERE'::uuid;
```

### Release/send approval wording

Before any release or send, get explicit approval that names the side effect:

> Please confirm: release and start sending email `EMAIL_ID_HERE` / `SUBJECT_HERE` from `FROM_ADDRESS` to list `LIST_NAME` (`LIST_ID_HERE`), about `N` active recipients. This will send through Props Mailer / SES and count against quota.

Do not accept vague approvals like "go ahead" if the exact email/list/recipient count has not been stated in the same context.

### Stop or cancel a send

Use this when the operator asks to stop a queued or in-progress campaign. This preserves audit history.

- Cancel only `pending` and `processing` rows.
- Leave `succeeded`, `dead`, `failed`, and existing `canceled` rows intact.
- Set the parent email back to `draft` only if the operator wants it editable again, matching `cancelEmailAction`.

```sql
begin;

select status, count(*) as rows
from public.mail_queue
where email_id = 'EMAIL_ID_HERE'::uuid
group by status
order by status;

update public.mail_queue
set status = 'canceled',
    locked_at = null,
    last_error = 'Canceled by operator stop request.',
    updated_at = now()
where email_id = 'EMAIL_ID_HERE'::uuid
  and status in ('pending', 'processing')
returning id, payload->>'to' as recipient, status;

update public.emails
set status = 'draft',
    scheduled_at = null,
    updated_at = now()
where id = 'EMAIL_ID_HERE'::uuid
  and status in ('queued', 'sending')
returning id, subject, status;

commit;
```

After canceling, verify:

```sql
select status, count(*) as rows
from public.mail_queue
where email_id = 'EMAIL_ID_HERE'::uuid
group by status
order by status;
```

### Resend only to unsent recipients

Use this when a campaign partially sent and the operator wants a targeted resend. "Unsent" usually means original queue rows with `status in ('canceled', 'dead')`; confirm whether to include `dead` addresses, because permanent SMTP failures often should not be retried.

Create a reviewed resend list:

```sql
begin;

with owner_profile as (
  select id
  from public.profiles
  where lower(email) = 'a@sarva.co'
  order by created_at asc
  limit 1
),
created_list as (
  insert into public.lists (owner_id, name, address, description, updated_at)
  select owner_profile.id,
         'Resend unsent for EMAIL_ID_HERE',
         lower('resend-unsent-EMAIL_ID_HERE@props.local'),
         'Recipients from canceled/dead queue rows for EMAIL_ID_HERE.',
         now()
  from owner_profile
  on conflict (address) do update
  set name = excluded.name,
      description = excluded.description,
      updated_at = now()
  returning id
),
unsent as (
  select distinct lower(mq.payload->>'to') as email
  from public.mail_queue mq
  where mq.email_id = 'EMAIL_ID_HERE'::uuid
    and mq.status in ('canceled', 'dead')
    and mq.payload->>'to' is not null
)
insert into public.list_members as lm (list_id, email, status, source, metadata)
select created_list.id,
       unsent.email,
       'active',
       'resend_unsent',
       jsonb_build_object('source_email_id', 'EMAIL_ID_HERE')
from created_list
cross join unsent
on conflict (list_id, email) do update
set status = 'active',
    source = 'resend_unsent',
    metadata = coalesce(lm.metadata, '{}'::jsonb)
      || excluded.metadata
returning list_id, email, status;

commit;
```

Then clone or draft the resend email, queue it to the new list, and get explicit approval before release.

### Check queue status, mail status, and whether an email went out

Best single readout:

```bash
curl -fsS \
  -H "Authorization: Bearer $CRON_SECRET" \
  "$APP_BASE_URL/api/email/report?emailId=EMAIL_ID_HERE" | jq .
```

Interpretation:

- `succeeded` means SES accepted the message from the worker.
- `delivered`, `bounced`, `complained`, `opened`, and `clicked` come from `provider_events` via SES/SNS webhooks.
- `pending` plus `processing` greater than zero means the campaign is not drained.
- `dead` means permanent SMTP failure or retry exhaustion.
- `canceled` means the row was intentionally not sent, often because a queued draft was edited/canceled or a manual unsubscribe canceled unsent rows.
- `unsentRecipients` returns the first 100 `dead` or `canceled` recipients for targeted repair.

Live monitor snapshot:

```bash
curl -fsS \
  -H "Authorization: Bearer $CRON_SECRET" \
  "$APP_BASE_URL/api/email/send-monitor?emailId=EMAIL_ID_HERE" | jq .
```

Global queue/quota snapshot:

```bash
curl -fsS \
  -H "Authorization: Bearer $CRON_SECRET" \
  "$APP_BASE_URL/api/email/queue" | jq .
```

SQL fallback:

```sql
select *
from public.email_send_report
where email_id = 'EMAIL_ID_HERE'::uuid;

select status, count(*) as rows
from public.mail_queue
where email_id = 'EMAIL_ID_HERE'::uuid
group by status
order by status;

select id, subject, status, created_at, updated_at
from public.emails
where id = 'EMAIL_ID_HERE'::uuid;
```

If `mail_queue` has `pending = 0`, `processing = 0`, and `succeeded > 0` but `emails.status` is still `queued` or `sending`, the status reconciliation likely timed out. Confirm the report first, then clean the parent row:

```sql
update public.emails e
set status = 'sent',
    updated_at = now()
where e.id = 'EMAIL_ID_HERE'::uuid
  and exists (
    select 1 from public.mail_queue mq
    where mq.email_id = e.id and mq.status = 'succeeded'
  )
  and not exists (
    select 1 from public.mail_queue mq
    where mq.email_id = e.id and mq.status in ('pending', 'processing')
  )
returning id, subject, status;
```

### Check analytics performance and accuracy

Best UI path: `/email/analytics` for global summary, `/email/sends` for recent campaign history, and `/api/email/report?emailId=<uuid>` for one campaign.

**Server-saved campaign rows (2026-12-02).** The table no longer recomputes every campaign in each browser. Two `app_settings` rows per campaign, read in one query when the page renders:

- `analytics_snapshot:<emailId>` — database metrics (queue accepted/pending/failed, unique bounced/complained, and delivered/opened/clicked for campaigns from before those stopped being stored). Each metric keeps its own refresh time and last error; a failed metric keeps its last good value and shows a warning icon instead of blanking the row, and the other metrics still refresh. Freshness by campaign: live sends 5 min, under 3 days 30 min, under 30 days 12 h, older 7 days.
- `ses_stats:<emailId>` — SES CloudWatch totals written by the worker. Since 2026-10-19 the webhook no longer stores Delivery/Open/Click, so for newer campaigns these are the only delivered/opens/clicks figures; the table shows them with an **SES** / **SES total** tag (opens/clicks there count repeats, so no rate is shown). When present, the page does not query those three metrics from the database.

Rules live in `scripts/lib/analytics-core.mjs` (shared by the app and scripts). The open page refreshes only stale metrics, live sends first; **Update now** forces a row. `.github/workflows/analytics-refresh.yml` runs `scripts/refresh-analytics.mjs` every 15 minutes so rows are warm before anyone opens the page (scheduled runs need `master`). Rows under 10 accepted are hidden as test sends behind a toggle. The summary cards are cached as `analytics_summary` and recomputed with `after()` when over 15 minutes old. Locally: `npm run dev:fake` seeds SES stats and a test send; `FAKE_ANALYTICS_TIMEOUT=bounced` shows the failed-metric state; `SUPABASE_URL=http://127.0.0.1:54329 SUPABASE_SERVICE_ROLE_KEY=service node scripts/refresh-analytics.mjs` exercises the refresher.

The admin-only route `/api/email/analytics/<emailId>?metric=<metric>` recomputes one database metric, saves the merged snapshot and always returns it. It relies on `supabase/migrations/20260904_lazy_campaign_analytics.sql` (and the ledger-aware version in `20260930_delivery_ledger.sql`); validate one real campaign without mutations:

```bash
npm run check:analytics
npm run check:analytics -- --email-id=EMAIL_ID_HERE
```

Accuracy rules:

- "Sent" in the app is queue-side: `mail_queue.status = 'succeeded'`, meaning SES accepted the send.
- Provider performance is event-side: `provider_events` joined by `ses_message_id`.
- Opens/clicks are only as complete as SES event publishing and recipient tracking allow. Pixel blocking means "not opened" is not proof that a person did not read.
- Bounce/complaint/delivery freshness depends on SES -> SNS -> `/api/webhooks/ses`. Check `/api/health` before trusting event-side analytics after a deploy or AWS config change.
- The Analytics page uses bounded, campaign-scoped RPCs rather than an all-campaign aggregate. A failed metric remains unavailable instead of being rendered as zero. For AWS-native sends, DynamoDB/S3 will become the status authority; these Supabase metrics cover legacy history.

Useful validation SQL:

```sql
-- Event freshness by type.
select event_type, count(*) as events, max(received_at) as newest_event
from public.provider_events
group by event_type
order by newest_event desc nulls last;

-- One campaign: queue acceptance vs provider events.
select *
from public.email_send_report
where email_id = 'EMAIL_ID_HERE'::uuid;

-- Check whether succeeded queue rows can be joined to SES events.
select
  count(*) filter (where status = 'succeeded') as succeeded_rows,
  count(*) filter (where status = 'succeeded' and ses_message_id is not null) as succeeded_with_message_id,
  count(*) filter (where status = 'succeeded' and ses_message_id is null) as succeeded_missing_message_id
from public.mail_queue
where email_id = 'EMAIL_ID_HERE'::uuid;
```

Legacy/debug helper: `node check-queue-logs.mjs` reads `env.keys` and prints recent queue activity, queue metrics, error logs, and a quota summary. Its quota printout has been stale before, so prefer `getDailySendLimit()`/`app_settings` or `/api/email/queue` for the real daily cap.

### Production incident triage

Use this when the user says something is broken, hung, not sending, missing from analytics, or showing an internal error. Start read-only.

1. Identify the user action: Save Draft, Send Test, Queue, Send Now, Monitor, Analytics, Past Sends, Lists, or Login.
2. Capture the exact page URL, visible error, subject, list, and approximate timestamp.
3. Check `/api/health`.
4. Check exact queue counts for the target `email_id` and global due/processing counts.
5. Check `error_logs` around the timestamp, excluding `source like 'rate_limit:%'` unless rate limiting is the suspected issue.
6. Check `mail_queue.last_error` and stuck `processing` rows.
7. Check SES/SNS event freshness if analytics or delivery confirmation is the issue.
8. If editing Next.js code, read the relevant `node_modules/next/dist/docs/` guide first.

Useful SQL:

```sql
-- Recent real app errors.
select created_at, source, message, payload
from public.error_logs
where created_at >= now() - interval '6 hours'
  and source not like 'rate_limit:%'
order by created_at desc
limit 50;

-- Queue failures and stuck rows for one email.
select id,
       payload->>'to' as recipient,
       status,
       attempts,
       max_attempts,
       available_at,
       locked_at,
       last_error,
       updated_at
from public.mail_queue
where email_id = 'EMAIL_ID_HERE'::uuid
  and (
    status in ('failed', 'dead', 'processing')
    or last_error is not null
  )
order by updated_at desc
limit 100;

-- Provider event freshness.
select event_type, max(received_at) as newest_event, count(*) as events
from public.provider_events
where received_at >= now() - interval '7 days'
group by event_type
order by newest_event desc nulls last;
```

Common interpretations:

- Composer queue error with no `mail_queue` rows: likely validation, duplicate/recent-send confirmation, list lookup, or server-action error.
- Queue rows held at year 2999: queued but not released; this is expected after queue-only preparation.
- Due pending rows but monitor not draining: verify scoped `emailId`, `CRON_SECRET`, daily cap headroom, and `last_error`.
- `454 Maximum sending rate exceeded`: transient SES throttling; use scoped worker calls and allow backoff, do not switch to Gmail.
- `succeeded` rows with no provider events: SES accepted the mail, but SNS/event publishing may be missing or delayed.

---

## Auth Flow

- Supabase Auth supports both email/password and one-time email codes (OTP)
- Login page at `(auth)/login/` is the conventional username/password form; `/login/code` handles one-time codes; `/login/bypass` handles the emergency bypass password; token handler at `/loginWithToken`
- Authenticated users manage their sign-in email and password at `(dashboard)/account/`; bypass sessions can view access status there but cannot mutate Supabase account credentials
- Signup page at `(auth)/signup/`; new accounts get a `profiles` row with `role = user` and `can_send = false`
- Server components use `supabaseServer.ts` (cookie-based SSR client)
- Edge middleware uses `authAccessEdge.ts`
- `a@sarva.co` is the owner admin and is forced to `role = admin`, `can_send = true`
- Mail and list records are shared across authenticated users for drafting/review; server actions enforce `can_send` before queueing, test sends, release, requeue, or worker runs

---

## Environment Variables

```
NEXT_PUBLIC_SUPABASE_URL
NEXT_PUBLIC_SUPABASE_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY
SUPABASE_JWT_SECRET
AWS_SES_SMTP_USERNAME
AWS_SES_SMTP_PASSWORD
AWS_SES_SMTP_ENDPOINT
AWS_SES_SMTP_PORT          # default 587
APP_BASE_URL               # e.g. https://props-v2.vercel.app
GITHUB_ACTIONS_DISPATCH_TOKEN # fine-grained, this repository Actions:write only
GITHUB_REPOSITORY          # defaults Knotable/knotable-props-mailer
GITHUB_ACTIONS_REF         # defaults master
SES_CAMPAIGN_BUCKET
SES_CAMPAIGN_STATE_TABLE
SES_UNSUBSCRIBE_BASE_URL
SES_UNSUBSCRIBE_SECRET_ARN
SES_OPERATOR_EMAIL
SES_APP_URL
```

See `.env.example` for full list.

---

## Deployment

- **Git push → GitHub → Vercel** (auto-deploy, no manual step)
- No Vercel Cron jobs are configured. The monitor is read-only; existing Supabase campaigns drain through the legacy GitHub Actions worker, while the target large-send path uses **SES Native Worker**.
- `vercel.json` is currently empty `{}` — do not add Cron entries or restore a browser-owned worker. Vercel must not become the large-send scheduler or state store.
- No Docker in production; `.dockerignore` exists for local dev use
- The AWS-native CloudFormation stack is not deployed as of 2026-09-03. Deploy and verify it before setting the native workflow to `send`.

---

## Known TODOs / In-Progress Work

- **Operational status lives at the top of this file.** Check `OPERATOR STATUS - READ THIS FIRST` before queueing or releasing any large send.
- **Priority transition:** complete the production-cutover checklist in **AWS-Native 150k Send Architecture**. Three approval-gated batches, app dispatch/status, per-batch counters, per-recipient unsubscribe headers, and the at-most-once operator completion notice are implemented. Explicit approval/deployment of the narrow OIDC role and public signed unsubscribe endpoint, GitHub/Vercel variables, deliberate subscriber snapshot, and graduated canaries remain. Live SES quota/rate/headroom must be re-verified for each whole batch; do not request a quota increase.
- Verify SES/SNS tracking freshness before the next 186k send; production health was otherwise green but provider events were stale as of 2026-05-21.
- Verify `supabase/migrations/20260505_big_send_queue_rpcs.sql` is applied before large sends; it provides atomic queue claims and multi-day release scheduling.
- Supabase TypeScript types (`src/supabase/types.ts`) are stale — regenerate with `supabase gen types typescript` after any schema migration; many tables currently resolve to `never` (pre-existing, not a regression)
- RLS policies in `schema.sql` are commented out — need to be enabled manually in Supabase
- `provider_events` bounce/complaint data is stored and partially surfaced in analytics; detailed deliverability reporting still needs more operator UI.
- Analytics reliability + iPhone mode PRD lives at `docs/analytics-mobile-prd.md`. The production bulk summary RPC timed out on 2026-09-04. The lazy migration is now live and all six bounded metrics passed for the latest completed campaign. Keep unavailable UI totals blank on any future metric failure; `20260904_set_based_recent_analytics.sql` remains optional.
- Campaign detail and readiness UI require `supabase/migrations/20260714_campaign_analytics_detail.sql`, followed by `supabase/migrations/20260803_optimize_campaign_analytics_detail.sql` for six-figure campaigns. AWS/Vercel tracking setup and metric definitions are documented in `docs/analytics-tracking-setup.md`.
- Route protection via middleware is partially implemented
- One-time mail-merge audiences intentionally avoid Supabase schema changes for now: CSV imports are stored as `lists.access_level = 'one_time_csv'`, synthetic `one-time-...@props.sarva.co` list addresses, and per-row merge fields in `list_members.metadata.merge`; queued rows copy those fields into `mail_queue.payload.merge`. Future tax: add first-class `audiences` / `audience_members` tables, audience type enums, original CSV storage, cleanup/archive semantics, and migration of these shoehorned list records.

---

## Conventions & Gotchas

- **Supabase clients**: Use `supabaseAdmin` (service role) for server actions and queue worker. Use `supabaseServer` for SSR components that need user context. Never import `supabaseAdmin` in client components.
- **Server actions** live in `actions.ts` co-located with their page directory.
- **Zod** is used for all API input validation.
- **Never send through Gmail**: Do not use Gmail, Gmail drafts, or the Gmail connector for any outbound project/campaign/list/newsletter/test/resend email. Use Props Mailer / SES flows only.
- **No Vercel queue worker**: Do not add Vercel Cron entries or re-enable browser/Vercel queue drains. `vercel.json` intentionally stays `{}`. Existing Supabase campaigns use the legacy campaign-scoped GitHub Actions workflow; new large campaigns target the AWS-native workflow.
- **Large-send execution boundary**: For new campaigns above 10k recipients, the architectural target is S3 + DynamoDB + SES + SNS/Lambda. Supabase may be read once to build a frozen audience but must not receive one queue row per recipient or provider event in the native path. Until deployment/canaries are complete, do not treat this target as production-ready.
- **One execution system per campaign**: Never snapshot an audience for AWS-native send after also materializing that campaign in Supabase `mail_queue`, and never use the legacy worker as an automatic fallback for a native campaign.
- **Rate limiting**: Use `checkRateLimit(key, max, windowMs)` (async, DB-backed via `error_logs` sentinel rows) for any endpoint that needs cross-instance protection. Use `checkRateLimitSync` only where async is impossible (currently: login server action). The DB version writes rows with `source = 'rate_limit:<key>'` and `message = 'hit'` — don't mistake these for real errors when reading `error_logs`.
- **Monitor auth**: `/api/email/send-monitor` GET uses the signed-in session (or the legacy `CRON_SECRET`) for read-only snapshots. Its POST, `/api/email/queue` POST, and `/api/workers/send-queued` POST fail closed with `410 Gone`.
- **Scoped queue drains only**: The GitHub Actions worker requires a concrete campaign UUID and a `send:<emailId>` confirmation. It refuses if `processing > 0`; resolve ambiguity first rather than using a global repair drain.
- **Queue hold pattern**: When `queueCampaignAction` inserts queue rows, all rows get `available_at = '2999-12-31T23:59:59Z'` (the `QUEUE_HOLD_AT` constant). `sendQueuedEmailAction` requires a per-email release confirmation token, preflights counts, and then updates `available_at` to `now()` for the rows being released. This two-step pattern lets you inspect and cancel before anything goes out.
- **Feature flags**: Use `getFeatureFlag(key)` from `featureFlags.ts`; defaults to `true` if the key doesn't exist in the DB.
- **Email copy convention**: Never use the header phrase `From the phone of Amol` in drafts, templates, or sent email copy. Amol explicitly retired it on 2026-05-31.
- **Schema changes**: Add a new file to `supabase/migrations/` with the format `YYYYMMDD_description.sql`. Update `schema.sql` to match. Then regenerate types: `supabase gen types typescript > src/supabase/types.ts`.
- **Next.js version**: Always check `node_modules/next/dist/docs/` before using Next.js APIs — this is v16, not v14/15.

---

## Consolidated Operator Runbook

This section is the canonical runbook for operational, UI-adjacent, Supabase,
analytics, queue, and campaign work. It supersedes the former standalone
`docs/ai-operator-runbook.md`.

### Safety rules

- Never use Gmail or a Gmail connector for project, campaign, newsletter, list,
  test, resend, or follow-up mail. Outbound mail uses Props Mailer and SES.
- Inspect first. Sending, queue release, monitor runs, and production writes are
  external side effects. Require explicit approval naming the exact campaign,
  sender, body, audience, and recipient count before release or send.
- Confirm the exact `email_id` and `list_id`; ordinary monitor work uses
  `/email/monitor?emailId=<uuid>` as a read-only campaign snapshot.
- If code touches Next.js, read the relevant guide under
  `node_modules/next/dist/docs/` before editing.

### Standard sequence

1. Identify the exact campaign, list, or UI action.
2. Perform read-only checks: campaign status, active audience size, and exact
   pending/processing/held counts.
3. For queueing, keep rows held at `2999-12-31T23:59:59Z` until approved.
4. For release, verify SES headroom (`65,400` rolling 24-hour recipients and
   `15` recipients/second), obtain explicit approval, then use the scoped path.
5. After sending, report accepted, delivered, bounced/complained, failed,
   dead, canceled, pending, and processing counts separately.

### Reporting semantics

- `mail_queue.succeeded` means Props Mailer submitted the message and SES
  accepted it; it does not prove inbox placement.
- `provider_events.event_type = delivered` means SES/SNS confirmed acceptance
  by the recipient's receiving mail server.
- Opens and clicks are tracking signals, not proof of delivery.
- For row-level history after the 2026-08 archive purge, consult the gitignored
  `local-database-archives/` exports and
  [`docs/past-sends-package.md`](docs/past-sends-package.md).

### Troubleshooting and communication

For queue errors, verify the draft, audience, active count, duplicate warning,
`error_logs`, and partial queue insertion. For failed releases, inspect the
campaign's held/due/processing rows, confirmation, and quota headroom. For a
stalled monitor, verify the exact `emailId`, `CRON_SECRET`, stale `processing`
rows, `last_error`, and SES throttling; never blindly retry an ambiguous claim.
Keep “drafted,” “queued,” “released,” and “sent” distinct, and state what was
inspected, whether anything mutated, and the exact identifiers and counts.

---

## Composer UI Features

- **WYSIWYG HTML editor**: The composer defaults to a visual `contentEditable` editor with paragraph, heading, emphasis, list, link, and clear-format controls. The **HTML source** tab remains available for exact markup edits. Both modes synchronize into the existing `html` form value so autosave, preview, test sends, and queueing keep the same server-action contract.
- **Per-recipient merge tags**: Campaign subject, HTML, and text support `{{firstName}}`, `{{name}}`, and `{{email}}` placeholders. The queue worker renders them per recipient at send time using `mail_queue.payload.toName` and `payload.to`, so queued campaigns do not duplicate full HTML per recipient. `{{firstName|friend}}` style fallbacks are supported for recipients without stored names.
- **One-time mail merge audiences**: The composer can import/paste a CSV with an `email` header plus arbitrary fields such as `name`, `first_name`, `opener`, `company`, or `custom_note`. The UI validates valid/skipped rows, previews a selected row, imports the data as a one-time list without schema changes, and queues through the normal approval/SES path. Arbitrary CSV headers render as merge tags such as `{{opener}}` or `{{company|your team}}`.
- **List member management**: Each list detail page supports server-side email search with paginated results. Active rows have a **Suppress** action that marks that membership blocked and cancels only its pending/processing queue rows for the same list; successful send history remains intact. `20260808_list_member_suppression_lookup.sql` adds the partial expression index that keeps this queue cancellation bounded on large histories.
- **Preview button**: Opens a new `800×700` browser window and writes the current synchronized HTML content into it via `document.write`. Purely client-side — no save required. Added to `composer-form.tsx` alongside the other action buttons.
- **Send Test button**: Calls `sendTestAction` (in `email/actions.ts`) but overrides `recipients` in the FormData to `a@sarva.co` (owner address). Does not affect the To field or selected list. Test sends appear in Past Sends (`mail_queue` row with `status = 'succeeded'`). The action accepts any valid `recipients` value — the caller controls the destination.
