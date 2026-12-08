const e=`-- 0065_v260_pcguard: PC start-up + staff-proof uninstall protection (Settings › النظام › التشغيل والحماية).
-- Cloud side only:
--   1. a new approval kind 'uninstall' (the PC asks the owner to allow removing the app; the owner approves from the phone)
--   2. pc_seen + bp_pc_seen: each PC says "I'm on" every 15 minutes, so the owner can be told when a PC has been off too long
--   3. bp_pcguard_ready: the PC asks this once to know the cloud understands 'uninstall' approvals
--   4. bp_push_pcguard: extra data for notify-push (removal attempts, wrong codes, pending requests, PCs off too long).
--      Kept apart from bp_push_due so other migrations can keep changing that one; notify-push merges both.
-- Nothing here can stop the Windows administrator: the guard lives on the PC and is only against staff.

-- ============================================================================ 1. approvals: kind 'uninstall'
alter table approvals drop constraint if exists approvals_kind_check;
alter table approvals add constraint approvals_kind_check check (kind in ('discount','refund','return_window','stock_count','uninstall'));
create or replace function bp_approval_kind(k text) returns text language plpgsql immutable as $$
begin
  if k is null or k not in ('discount','refund','return_window','stock_count','uninstall') then perform bp_raise('INVALID_INPUT'); end if;
  return k;
end $$;

-- ============================================================================ 2. the PC heartbeat
create table if not exists pc_seen (
  code text primary key,
  label text,
  seen_at timestamptz not null default now(),
  user_id uuid
);
alter table pc_seen enable row level security;
-- no policies: read and written only through the functions below

create or replace function bp_pc_seen(a jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare r text := bp_role(); c text := upper(trim(coalesce(a->>'code', '')));
begin
  if r is null or r not in ('owner','device') then perform bp_raise('FORBIDDEN'); end if;
  if c !~ '^[A-Z0-9]{1,8}$' then perform bp_raise('INVALID_INPUT'); end if;
  insert into pc_seen(code, label, seen_at, user_id) values (c, left(nullif(trim(coalesce(a->>'label', '')), ''), 60), now(), auth.uid())
  on conflict (code) do update set label = coalesce(excluded.label, pc_seen.label), seen_at = now(), user_id = excluded.user_id;
  return jsonb_build_object('ok', true);
end $$;

-- ============================================================================ 3. the PC checks this to know the cloud is ready
create or replace function bp_pcguard_ready(a jsonb default '{}') returns boolean language sql stable set search_path = public as $$ select true $$;

-- ============================================================================ 4. phone push data (service role only)
create or replace function bp_push_pcguard() returns jsonb language sql stable security definer set search_path = public as $$
  with cfg as (select coalesce(bp_sale_rules()->'pcguard', '{}'::jsonb) g)
  select jsonb_build_object(
    'pc_guard', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'action', l.action, 'actor_name', l.actor_name,
                          'device_label', l.device_label, 'device_code', l.device_code, 'at', l.at))
                        from activity_log l where l.category = 'pcguard' and l.created_at > now() - interval '30 minutes'
                          and l.action in ('pcguard.attempt','pcguard.bad_code','pcguard.allowed','pcguard.autostart_blocked')), '[]'),
    'pc_requests', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'device_code', p.device_code, 'requested_by_name', p.requested_by_name,
                          'device_label', p.details->>'device_label'))
                        from approvals p where p.kind = 'uninstall' and p.status = 'pending' and p.deleted_at is null
                          and p.created_at > now() - interval '15 minutes'), '[]'),
    'pc_offline', case when coalesce(nullif((select g->>'offline_h' from cfg), '')::int, 12) = 0 then '[]'::jsonb
                  else coalesce((select jsonb_agg(jsonb_build_object('code', s.code, 'label', s.label, 'seen_at', s.seen_at))
                        from pc_seen s where s.seen_at < now() - make_interval(hours => coalesce(nullif((select g->>'offline_h' from cfg), '')::int, 12))
                          and s.seen_at > now() - interval '7 days'), '[]') end)
$$;

-- ============================================================================ grants
revoke all on function bp_pc_seen(jsonb) from public, anon;
grant execute on function bp_pc_seen(jsonb) to authenticated;
revoke all on function bp_pcguard_ready(jsonb) from public, anon;
grant execute on function bp_pcguard_ready(jsonb) to authenticated;
revoke all on function bp_push_pcguard() from public, anon, authenticated;
grant execute on function bp_push_pcguard() to service_role;

-- ============================================================================ go-live (not run by this file)
-- Redeploy the Edge Function notify-push (it now also calls bp_push_pcguard; push-plan.mjs + notify.mjs copies updated).
-- Shop PCs pick the rest up with the app update. Running Uninstall.exe straight from the install folder is only guarded
-- after the PC has run the 2.6 installer once (over-the-air updates do not replace Uninstall.exe).
`;export{e as default};
