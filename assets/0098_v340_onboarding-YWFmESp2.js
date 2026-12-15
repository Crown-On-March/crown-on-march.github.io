const e=`-- 3.4 guided onboarding of new staff (approved previews staff-onboarding-previews 00-07, 2026-12-11):
--   * staff_access: contact e-mail, emergency contact (name / relation / phone), start date and onboard_at (the owner asked
--     for the tour again: a staff member whose finished tour is older than this sees it at their next sign-in)
--   * bp_staff_profile: the owner (or a manager with «add staff» / «change role») saves those fields
--   * bp_onboard_get / bp_onboard_done: the person's own progress (user_prefs.prefs.onboard) + the activity log line that
--     the owner's bell and phone read (category 'onboard': staff.onboarded / staff.onboard_help / staff.onboard_skip)
--   * bp_push_onboard: those lines for notify-push (the phone alert «{name} completed the POS tour»)
--   * sync: the new staff_access columns (pull only on the PC; staff_access stays read-only there). No sync_rules change.
-- Paste in the Supabase SQL Editor after 0096 (0097 when it ships first); it is safe to run twice.

alter table staff_access add column if not exists contact_email text;
alter table staff_access add column if not exists emergency_name text;
alter table staff_access add column if not exists emergency_relation text;
alter table staff_access add column if not exists emergency_phone text;
alter table staff_access add column if not exists start_date text;
alter table staff_access add column if not exists onboard_at timestamptz;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'staff_access_onboard_ok') then
    alter table staff_access add constraint staff_access_onboard_ok check (
      (contact_email is null or (length(contact_email) <= 120 and contact_email ~ '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$'))
      and (emergency_name is null or length(emergency_name) <= 60)
      and (emergency_relation is null or emergency_relation in ('father','mother','spouse','sibling','child','relative','friend','other'))
      and (emergency_phone is null or emergency_phone ~ '^\\+?[0-9 ]{5,20}$')
      and (start_date is null or start_date ~ '^\\d{4}-\\d{2}-\\d{2}$'));
  end if;
end $$;

-- the staff row the screens get back (bp_staff_save_access, bp_staff_set_pin, ...) carries the new fields too
create or replace function bp_staff_row(uid uuid) returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('user_id', sa.id, 'display_name', sa.display_name, 'username', sa.username, 'email', sa.email, 'role', sa.role,
    'active', sa.active = 1, 'preset', sa.preset, 'perms', sa.perms, 'has_pin', sa.pin_hash is not null, 'phone', sa.phone,
    'last_sign_in_at', u.last_sign_in_at, 'can_expenses', p.can_expenses, 'can_purchase', p.can_purchase, 'created_at', p.created_at,
    'contact_email', sa.contact_email, 'emergency_name', sa.emergency_name, 'emergency_relation', sa.emergency_relation,
    'emergency_phone', sa.emergency_phone, 'start_date', sa.start_date, 'onboard_at', sa.onboard_at)
  from staff_access sa left join profiles p on p.user_id = sa.id left join auth.users u on u.id = sa.id where sa.id = uid
$$;

-- a: {user_id, contact_email?, emergency_name?, emergency_relation?, emergency_phone?, start_date?, tour_again?: true}
-- Only the keys sent change ('' / null clears one). tour_again: true sets onboard_at = now (the wizard, Account › «أعد الجولة»),
-- false clears it (the wizard's step 3 «no tour for this person»).
create or replace function bp_staff_profile(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := bp_uuid_or_null(a->>'user_id'); b staff_access; t staff_access; d jsonb; v text; k text;
begin
  if bp_require(array['owner','staff']) <> 'owner'
     and not bp_staff_mgr_ok(auth.uid(), uid, 'staff_add', null) and not bp_staff_mgr_ok(auth.uid(), uid, 'staff_role', null) then
    perform bp_raise('FORBIDDEN');
  end if;
  select * into b from staff_access where id = uid and deleted_at is null;
  if b.id is null or b.role not in ('owner','staff') then perform bp_raise('NOT_FOUND'); end if;
  if b.role = 'owner' and b.id <> auth.uid() then perform bp_raise('CANNOT_CHANGE_OWNER'); end if;
  t := b;
  foreach k in array array['contact_email','emergency_name','emergency_relation','emergency_phone','start_date'] loop
    if a ? k then
      v := nullif(trim(coalesce(a->>k, '')), '');
      if k = 'contact_email' then v := lower(v); end if;
      if k = 'contact_email' and v is not null and (length(v) > 120 or v !~ '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$') then perform bp_raise('INVALID_EMAIL'); end if;
      if k = 'emergency_phone' and v is not null and v !~ '^\\+?[0-9 ]{5,20}$' then perform bp_raise('INVALID_PHONE'); end if;
      if k = 'emergency_relation' and v is not null and v not in ('father','mother','spouse','sibling','child','relative','friend','other') then perform bp_raise('INVALID_INPUT'); end if;
      if k = 'emergency_name' and v is not null and length(v) > 60 then perform bp_raise('TOO_LONG'); end if;
      if k = 'start_date' and v is not null and v !~ '^\\d{4}-\\d{2}-\\d{2}$' then perform bp_raise('INVALID_INPUT'); end if;
      t := jsonb_populate_record(t, jsonb_build_object(k, v));
    end if;
  end loop;
  if t.emergency_phone is distinct from b.emergency_phone and t.emergency_phone is not null and b.phone is not null
     and regexp_replace(t.emergency_phone, '[^0-9]', '', 'g') = regexp_replace(b.phone, '[^0-9]', '', 'g') then perform bp_raise('SAME_PHONE'); end if;
  update staff_access set contact_email = t.contact_email, emergency_name = t.emergency_name, emergency_relation = t.emergency_relation,
         emergency_phone = t.emergency_phone, start_date = t.start_date,
         onboard_at = case when not a ? 'tour_again' then onboard_at when (a->>'tour_again')::boolean then now() else null end, updated_at = now()
   where id = uid;
  d := bp_diff(jsonb_build_object('contact_email', b.contact_email, 'emergency_name', b.emergency_name, 'emergency_relation', b.emergency_relation,
                                  'emergency_phone', b.emergency_phone, 'start_date', b.start_date),
               jsonb_build_object('contact_email', t.contact_email, 'emergency_name', t.emergency_name, 'emergency_relation', t.emergency_relation,
                                  'emergency_phone', t.emergency_phone, 'start_date', t.start_date),
               array['contact_email','emergency_name','emergency_relation','emergency_phone','start_date']);
  if a ? 'tour_again' then d := coalesce(d, '{}') || jsonb_build_object('tour_again', (a->>'tour_again')::boolean); end if;
  if d is not null then perform bp_log('staff.profile', 'settings', 'staff', uid::text, b.display_name, d); end if;
  return bp_staff_row(uid);
end $$;

-- the signed-in person's own tour state: {st: prefs.onboard, need_at: onboard_at, role}
create or replace function bp_onboard_get(a jsonb default '{}') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); s staff_access; p jsonb;
begin
  select * into s from staff_access where id = auth.uid();
  select prefs into p from user_prefs where id = auth.uid() and deleted_at is null;
  return jsonb_build_object('st', coalesce(p->'onboard', 'null'::jsonb), 'need_at', s.onboard_at, 'role', r);
end $$;

-- a: {st: {...shared/onboard.mjs finish()}, tell: 'done' | 'help' | 'skip' | null, score, total}
create or replace function bp_onboard_done(a jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := bp_require(array['owner','staff']); cur jsonb; st jsonb := a->'st'; tell text := a->>'tell'; nm text;
begin
  if jsonb_typeof(st) <> 'object' or length(st::text) > 2000 then perform bp_raise('INVALID_INPUT'); end if;
  if tell is not null and tell not in ('done','help','skip') then perform bp_raise('INVALID_INPUT'); end if;
  select prefs into cur from user_prefs where id = auth.uid();
  cur := coalesce(cur, '{}') || jsonb_build_object('onboard', st);
  insert into user_prefs(id, prefs) values (auth.uid(), cur)
  on conflict (id) do update set prefs = excluded.prefs, deleted_at = null, updated_at = greatest(now(), user_prefs.updated_at + interval '1 millisecond');
  if tell is not null and r = 'staff' then
    select display_name into nm from staff_access where id = auth.uid();
    perform bp_log(case tell when 'done' then 'staff.onboarded' when 'help' then 'staff.onboard_help' else 'staff.onboard_skip' end, 'onboard',
                   'staff', auth.uid()::text, nm,
                   jsonb_build_object('score', (a->>'score')::int, 'total', (a->>'total')::int, 'tries', (st->>'tries')::int));
  end if;
  return st;
end $$;

-- notify-push: the onboarding lines of the last 30 minutes (shared/push-plan.mjs, kind 'onboard', owners)
create or replace function bp_push_onboard() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('onboard', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'action', l.action, 'user_id', l.entity_id,
           'name', l.entity_label, 'details', l.details, 'at', l.at))
         from activity_log l where l.category = 'onboard' and l.created_at > now() - interval '30 minutes'), '[]'))
$$;

-- ============================================================================ sync (pull only on the PC)
do $$ declare d text; begin
  d := pg_get_functiondef('bp_sync_cols(text)'::regprocedure);
  if position('''onboard_at''' in d) = 0 then
    d := regexp_replace(d, '(when ''staff_access''\\s+then array\\[[^\\]]*)\\]',
                        '\\1,''contact_email'',''emergency_name'',''emergency_relation'',''emergency_phone'',''start_date'',''onboard_at'']');
    if position('''onboard_at''' in d) = 0 then raise exception 'bp_sync_cols: the staff_access list was not found'; end if;
    execute d;
  end if;
end $$;

-- ============================================================================ grants
do $$ declare f text; begin
  revoke all on function bp_push_onboard() from public, anon, authenticated;
  grant execute on function bp_push_onboard() to service_role;
  foreach f in array array['bp_staff_profile(jsonb)','bp_onboard_get(jsonb)','bp_onboard_done(jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
`;export{e as default};
