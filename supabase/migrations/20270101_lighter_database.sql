-- Less work per email and per list count. Safe to run again. Apply between sends.

-- 1. mail_queue carries 19 indexes and every claim and every finalize rewrites
--    the row in all of them. These three are strict prefixes of another index
--    on the same table, so no query loses its index.
--      mail_queue_campaign_label_idx -> mail_queue_campaign_label_status
--      mail_queue_list_id_idx        -> mail_queue_list_status_created
--      mail_queue_email_list_idx     -> mail_queue_email_list_status
--    provider_events_message_event_idx duplicates the unique index for every
--    event type still stored.
set lock_timeout = '5s';
drop index if exists public.mail_queue_campaign_label_idx;
drop index if exists public.mail_queue_list_id_idx;
drop index if exists public.mail_queue_email_list_idx;
drop index if exists public.provider_events_message_event_idx;

-- 2. Counting lists through the list_members view joins every address just to
--    throw it away: 4.5 s for all lists. The memberships alone give the same
--    answer in 0.4 s.
create or replace function public.get_list_member_status_summaries(p_list_ids uuid[])
returns table (list_id uuid, status text, member_count bigint)
language sql stable security definer set search_path = public
as $$
  select l.id, m.status, count(*)
  from public.lists l
  join public.list_memberships m on m.list_no = l.list_no
  where l.id = any(coalesce(p_list_ids, array[]::uuid[]))
  group by l.id, m.status;
$$;
