-- Step 1 of 2: one entry point for bulk list imports.
--
-- PostgREST upserts (`Prefer: resolution=merge-duplicates`) need a unique
-- constraint on the relation they write to. Step 2 turns list_members into a
-- view, which cannot carry one, so the app now imports through this function.
-- This version works on the original table; step 2 replaces it. Safe to re-run.

create or replace function public.save_list_members(p_rows jsonb)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare v_count integer;
begin
  insert into public.list_members (list_id, email, status, source, unsubscribed_at, metadata)
  select distinct on (r.list_id, lower(trim(r.email)))
         r.list_id, lower(trim(r.email)), coalesce(r.status, 'active'), coalesce(r.source, 'manual'),
         r.unsubscribed_at, coalesce(r.metadata, '{}'::jsonb)
  from jsonb_to_recordset(p_rows)
    as r(list_id uuid, email text, status text, source text, unsubscribed_at timestamptz, metadata jsonb)
  where coalesce(trim(r.email), '') <> ''
  on conflict (list_id, email) do update
    set status = excluded.status, source = excluded.source,
        unsubscribed_at = excluded.unsubscribed_at, metadata = excluded.metadata;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.save_list_members(jsonb) from public, anon, authenticated;
grant execute on function public.save_list_members(jsonb) to service_role;
notify pgrst, 'reload schema';
