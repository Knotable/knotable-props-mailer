# Incident 2026-12-09: approved send stalled ~3 hours

**Impact:** "Q3 2026 LifeX Portfolio Insights" (`ae522ffe`), approved 11:00 ET for 169 recipients, did not start until after 13:07 ET. Later campaign `ce93dd03` completed at 14:03 ET (1,745 accepted, 0 failures). No mail lost; only delay.

## Root cause
Not a bad commit. Last code change was 2026-12-05 and ran fine.
1. Approval relies on `dispatchAutopilotWorker` for an instant start. `GITHUB_ACTIONS_DISPATCH_TOKEN` was **not set** in Vercel, so dispatch silently fell back to GitHub cron.
2. GitHub `schedule` is best-effort. SES Autopilot (`*/5`) actually ran 4-11 hours apart; last tick before the incident was 02:54 ET.
3. Nothing alerted. The UI showed a calm "Waiting for a cloud worker".

## Red herrings ruled out
Supabase free-plan banner (all usage <50%), GitHub secrets / Supabase URL mismatch, Mailgun secrets (unused; sends go through SES).

## Resolution
13:06 ET: token added in Vercel and production redeployed (env changes only apply after redeploy).

## Prevention (this PR)
- Failed dispatch now emails the operator immediately with the GitHub error (OPS_ALERT_EMAIL, default amol@lifex.vc; de-duplicated 2h).
- `/api/cron/autopilot-watchdog`: finds approved/running sends with no heartbeat for 10 min, re-dispatches the worker, emails an alert past 20 min.
- Health check: missing dispatch token is now **critical**.
- Vercel cron hits the watchdog daily (Hobby-plan limit). For 5-minute coverage, upgrade to Pro and change `vercel.json` to `*/5 * * * *`, or point any external pinger at the endpoint with `Authorization: Bearer $CRON_SECRET`.

## Lessons
- Env-var changes in Vercel need a redeploy.
- A silent fallback is a failure mode; fallbacks must alert.
- Rotate the dispatch token before it expires (fine-grained tokens expire).

## Follow-up (merged with this fix)
- Composer bug found the same day: a draft with several lists reopened as raw list addresses, so Send could mail the list aliases themselves. Fixed: lists restore correctly and the server refuses direct sends to list addresses.
- SES worker now emails the operator straight through SES when a run fails, times out or is cancelled (independent of the app and of Vercel).
- Remaining gap: the watchdog runs daily on Vercel Hobby. For 5-minute coverage, upgrade to Pro (`*/5` in `vercel.json`) or add an external pinger.
