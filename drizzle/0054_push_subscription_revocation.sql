-- ============================================================================
-- Kintwadi — Stop push notifications when access ends
-- ----------------------------------------------------------------------------
-- Push notifications can contain care details and don't need a session. These triggers are
-- SECURITY DEFINER, so RLS can't hide rows from the cleanup (for example, a suspended member's).
-- They cover every code path, including the admin console. Trigger functions can't be called
-- directly.
--
-- Lock order: user -> membership -> push_subscription.
-- ============================================================================

-- 1) Signing an account out everywhere (a new session_version) unlinks all of its devices.
create or replace function push_unlink_on_session_revoke() returns trigger
  language plpgsql security definer set search_path = public
as $$
begin
  delete from push_subscription
    where membership_id in (select id from membership where user_id = new.id);
  return null;
end;
$$;
--> statement-breakpoint
create trigger user_session_revoked_push
  after update of session_version on "user"
  for each row when (old.session_version is distinct from new.session_version)
  execute function push_unlink_on_session_revoke();
--> statement-breakpoint

-- 2) Suspending or removing a member unlinks their devices in that circle.
create or replace function push_unlink_on_membership_end() returns trigger
  language plpgsql security definer set search_path = public
as $$
begin
  delete from push_subscription where membership_id = new.id;
  return null;
end;
$$;
--> statement-breakpoint
create trigger membership_ended_push
  after update of status, deleted_at on membership
  for each row when (new.status <> 'active' or new.deleted_at is not null)
  execute function push_unlink_on_membership_end();
--> statement-breakpoint

-- 3) Only an active member can link a device. The lock makes this take turns with (2). It's here
--    because under RLS most members can't lock their own membership row.
create or replace function push_require_active_membership() returns trigger
  language plpgsql security definer set search_path = public
as $$
begin
  perform 1 from membership
    where id = new.membership_id and status = 'active' and deleted_at is null
    for share;
  if not found then
    raise exception 'push_subscription: membership is not active';
  end if;
  return new;
end;
$$;
--> statement-breakpoint
create trigger push_subscription_active_member
  before insert or update on push_subscription
  for each row execute function push_require_active_membership();
--> statement-breakpoint

-- 4) One-time cleanup of devices these rules would already have unlinked: inactive members, and
--    accounts that have been signed out everywhere. Those accounts must turn push back on.
delete from push_subscription p
  using membership m, "user" u
  where m.id = p.membership_id
    and u.id = m.user_id
    and (m.status <> 'active' or m.deleted_at is not null or u.session_version > 0);
