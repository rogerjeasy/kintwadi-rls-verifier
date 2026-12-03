-- ============================================================================
-- Kintwadi — Daily AI (Bedrock) usage limits: lock-down + atomic counter
-- ----------------------------------------------------------------------------
-- Runs as the table OWNER (admin/migration connection), like 0043/0045.
--
-- ai_usage_daily  : RLS on, NO policies. The app role can't read, reset or delete a counter; its
--                   only access is consume_ai_usage(), which can only count up, within a limit.
-- ai_usage_unlock : a user may read their own row. No write policies, so only the privileged
--                   admin connection (/admin/users) can unlock an account.
-- ============================================================================

alter table "ai_usage_daily" enable row level security;
--> statement-breakpoint
alter table "ai_usage_unlock" enable row level security;
--> statement-breakpoint
create policy ai_usage_unlock_select on "ai_usage_unlock" for select
  using (user_id = current_app_user_id());
--> statement-breakpoint

-- Count one call against every bucket, or against none of them.
-- Returns 0 when allowed, otherwise the 1-based position of the first full bucket.
-- The conditional upsert locks each row, so parallel requests can't slip past a limit. Callers
-- pass the shared bucket last, which keeps the lock order consistent.
create or replace function consume_ai_usage(p_buckets text[], p_limits int[]) returns int
  language plpgsql security definer set search_path = public
as $$
declare
  v_day date := (now() at time zone 'utc')::date;
  v_full int := 0;
begin
  if coalesce(cardinality(p_buckets), 0) = 0
     or cardinality(p_buckets) is distinct from cardinality(p_limits) then
    raise exception 'consume_ai_usage: buckets and limits must be non-empty and the same length';
  end if;

  begin
    for i in 1 .. cardinality(p_buckets) loop
      v_full := i;
      if coalesce(p_limits[i], 0) <= 0 then
        raise exception using errcode = 'AI429';
      end if;
      insert into ai_usage_daily as u (usage_date, bucket, count)
        values (v_day, p_buckets[i], 1)
        on conflict (usage_date, bucket) do update
          set count = u.count + 1
          where u.count < p_limits[i];
      if not found then
        raise exception using errcode = 'AI429';
      end if;
    end loop;
  exception when sqlstate 'AI429' then
    -- This block's increments were rolled back; v_full keeps its value.
    return v_full;
  end;

  -- Keep 30 days. Small batches + SKIP LOCKED, so cleanup never blocks or deadlocks a request.
  delete from ai_usage_daily where ctid in (
    select ctid from ai_usage_daily
      where usage_date < v_day - 30
      limit 50
      for update skip locked
  );
  return 0;
end;
$$;
--> statement-breakpoint

-- ── Privileges for the least-privilege app role (guarded, like the other *_rls migrations) ──
-- RLS still limits it to the caller's own row. It gets nothing on ai_usage_daily.
do $$
begin
  if exists (select from pg_roles where rolname = 'carecircle_app') then
    grant select on "ai_usage_unlock" to carecircle_app;
    grant execute on function consume_ai_usage(text[], int[]) to carecircle_app;
  end if;
end
$$;
--> statement-breakpoint

-- The demo admin's password was published in the README. Remove it so nobody can sign in with it.
-- (The app also refuses admin access to any .demo address; see src/lib/admin/access.ts.)
update "user" set password_hash = null where lower(email) = 'admin@kintwadi.demo';
