-- Close two application-only controls found in the security audit:
--
--  1. The scheduled-post approval gate lived only in app/api/meta/publish and
--     app/api/meta/calendar. A workspace member could set approval_status =
--     'approved' (or insert an already-approved post) through the Data API and
--     the scheduler would publish it with no approver. This migration makes the
--     invariant database-enforced: only the workspace owner, or a trusted
--     service-role worker, can release a post that a recurring slot holds for
--     approval, and a member cannot move a post into an approval window while
--     keeping it approved.
--
--  2. social_accounts exposed the AES-GCM access-token ciphertext to every
--     workspace member because the row policy is membership-wide and no column
--     grant narrowed it. SELECT is now column-scoped so authenticated clients
--     cannot read encrypted_token; the server reads it with the service role.

-- ── Approval gate ────────────────────────────────────────────────────

create or replace function private.is_workspace_owner(target_workspace uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from public.workspaces as w
    where w.id = target_workspace
      and w.owner_id = (select auth.uid())
  );
$function$;
revoke all on function private.is_workspace_owner(uuid) from public, anon, authenticated;

-- Mirrors matchesRecurringSlot() in lib/recurring-slots.ts: same weekday in the
-- slot's timezone and the same HH:MM.
create or replace function private.scheduled_post_requires_approval(
  target_workspace uuid,
  target_account uuid,
  scheduled_at timestamptz
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from public.recurring_content_slots as s
    where s.workspace_id = target_workspace
      and s.account_id = target_account
      and s.enabled
      and s.approval_required
      and extract(dow from (scheduled_at at time zone s.timezone))::int = s.weekday
      and pg_catalog.to_char((scheduled_at at time zone s.timezone), 'HH24:MI') = pg_catalog.to_char(s.local_time, 'HH24:MI')
  );
$function$;
revoke all on function private.scheduled_post_requires_approval(uuid, uuid, timestamptz) from public, anon, authenticated;

create or replace function private.enforce_scheduled_approval()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  requires_approval boolean;
begin
  -- The scheduler and other trusted workers run as service_role and keep full
  -- authority; this guard is for signed-in browser clients only.
  if (select auth.role()) is distinct from 'authenticated' then
    return new;
  end if;

  requires_approval := private.scheduled_post_requires_approval(new.workspace_id, new.account_id, new.scheduled_at);
  if not requires_approval then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.approval_status = 'approved' and not private.is_workspace_owner(new.workspace_id) then
      raise exception 'APPROVAL_REQUIRED: this slot needs the workspace owner to approve the post';
    end if;
    return new;
  end if;

  if not private.is_workspace_owner(new.workspace_id)
     and new.approval_status = 'approved'
     and (old.approval_status is distinct from 'approved' or new.scheduled_at is distinct from old.scheduled_at) then
    raise exception 'APPROVAL_REQUIRED: this slot needs the workspace owner to approve the post';
  end if;

  return new;
end;
$function$;
revoke all on function private.enforce_scheduled_approval() from public, anon, authenticated;

drop trigger if exists enforce_scheduled_approval on public.scheduled_posts;
create trigger enforce_scheduled_approval
  before insert or update on public.scheduled_posts
  for each row execute function private.enforce_scheduled_approval();

-- ── Token column confidentiality ─────────────────────────────────────

-- Column-level SELECT cannot be narrowed on top of a table-level grant, so the
-- table grant is replaced by an explicit column list that omits encrypted_token.
-- INSERT/UPDATE grants stay as they are: RLS still gates the rows, and the OAuth
-- callbacks must be able to write the ciphertext they receive.
revoke select on public.social_accounts from authenticated;
grant select (
  id,
  workspace_id,
  platform,
  handle,
  external_id,
  display_name,
  username,
  avatar_url,
  parent_account_id,
  token_expires_at,
  scopes,
  status,
  created_at,
  updated_at
) on public.social_accounts to authenticated;
